'use strict';
// Drive native Codex tools against local model, image and search fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ModelRouter, decodeRequest } = require('../src/core/model-router.cjs');
const { CodexRpc } = require('../src/core/rpc.cjs');
const { findGatewayCodex } = require('../src/core/windows.cjs');
const { assertFixtureHome } = require('./native-fixture.cjs');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNUybzDwMDAxAAGABBeAW0ccQ8hAAAAAElFTkSuQmCC';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = `${encode({ alg: 'HS256' })}.${encode({
  exp: Math.floor(Date.now() / 1000) + 3600,
  'https://api.openai.com/auth': {
    chatgpt_account_id: 'tool-fixture', chatgpt_user_id: 'tool-fixture', chatgpt_plan_type: 'plus',
  },
})}.fixture`;
const event = (type, data) => `data: ${JSON.stringify({ type, ...data })}\n\n`;
function sendModel(res, id, item) {
  const output = item ? [item] : [];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(event('response.created', { response: { id, status: 'in_progress', output: [] } }));
  if (item) {
    res.write(event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } }));
    res.write(event('response.function_call_arguments.done', { output_index: 0, item_id: item.id, arguments: item.arguments }));
    res.write(event('response.output_item.done', { output_index: 0, item }));
  }
  res.end(event('response.completed', { response: {
    id, status: 'completed', output, usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
  } }));
}

async function main() {
  const parent = path.resolve('artifacts/router-tools');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'run-'));
  const home = path.join(root, 'home'), reference = path.join(root, 'reference.png');
  await fs.mkdir(home);
  await fs.writeFile(reference, Buffer.from(png, 'base64'));
  let rpc, router, fixtureError;
  const calls = [], completions = new Map();
  const upstream = http.createServer(async (req, res) => {
    try {
      const route = new URL(req.url, 'http://127.0.0.1').pathname;
      if (route === '/models') { res.end('{"models":[]}'); return; }
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const body = decodeRequest(Buffer.concat(chunks), req.headers['content-encoding']);
      if (route === '/images/generations' || route === '/images/edits' || route === '/alpha/search') {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['chatgpt-account-id'], 'tool-fixture');
        calls.push(route);
        if (route === '/alpha/search') {
          assert.deepEqual(body.commands.search_query, [{ q: 'PADSwitcher fixture' }]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ output: 'Search fixture result', results: [] }));
          return;
        }
        assert.equal(body.prompt, 'A blue circle');
        if (route === '/images/edits') assert.match(body.images[0].image_url, /^data:image\/png;base64,/);
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-codex-imagegen-request-id': 'native-tool-fixture' });
        res.end(JSON.stringify({ created: 1, output_format: 'png', data: [{ b64_json: png }] }));
        return;
      }
      assert.equal(route, '/responses');
      const text = JSON.stringify(body.input);
      const mode = text.match(/FIXTURE_(EDIT|GENERATE|SEARCH)/)?.[1].toLowerCase();
      const title = text.includes('Generate a concise');
      if (!mode || title || text.includes(`tool_${mode}`)) {
        sendModel(res, `resp_done_${calls.length}`);
        return;
      }
      const search = mode === 'search', namespace = search ? 'web' : 'image_gen';
      assert(body.tools.some(tool => tool.name === namespace), `Native client did not offer ${namespace}`);
      const args = search ? { search_query: [{ q: 'PADSwitcher fixture' }] } : { prompt: 'A blue circle', ...(mode === 'edit' ? { referenced_image_paths: [reference] } : {}) };
      sendModel(res, `resp_${mode}`, { type: 'function_call', namespace, name: search ? 'run' : 'imagegen', id: `fc_${mode}`, call_id: `tool_${mode}`, arguments: JSON.stringify(args) });
    } catch (error) {
      fixtureError = error;
      if (!res.headersSent) res.writeHead(400);
      res.end('{}');
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const profiles = [{ id: 'tool-fixture', plan: 'plus', status: 'ready' }];
    const gateway = {
      profileId: 'tool-fixture', service: { state: { profiles }, running: new Map() },
      changed() {}, recovery: { note() {} },
      bundle: async () => ({ accessToken: token, chatgptAccountId: 'tool-fixture', chatgptPlanType: 'plus' }),
    };
    router = new ModelRouter(gateway, { upstream: `http://127.0.0.1:${upstream.address().port}/`, allowTestUpstream: true });
    await router.start();
    router.select('tool-fixture');
    await fs.writeFile(path.join(home, 'config.toml'), `model = "gpt-5.4"\nopenai_base_url = ${JSON.stringify(router.baseUrl)}\nweb_search = "cached"\n[features]\napps = false\nimage_generation = true\nstandalone_web_search = true\n[analytics]\nenabled = false\n`);
    const executable = process.env.PADSWITCHER_TOOLS_CODEX || await findGatewayCodex();
    rpc = new CodexRpc(executable, home, { isolated: true, ephemeralStore: true, spawn: (exe, args, options) => spawn(exe, args, {
      ...options, env: { ...options.env, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' },
    }) });
    const initialized = await rpc.request('initialize', { clientInfo: { name: 'codex_vscode', version: 'fixture' }, capabilities: { experimentalApi: true } });
    await assertFixtureHome(initialized, home, root);
    rpc.send({ method: 'initialized', params: {} });
    await rpc.request('account/login/start', { type: 'chatgptAuthTokens', accessToken: token, chatgptAccountId: 'tool-fixture', chatgptPlanType: 'plus' });
    rpc.listeners.add((method, params) => { if (method === 'turn/completed') completions.set(params.turn.id, params.turn.status); });
    const routes = [['GENERATE', '/images/generations'], ['EDIT', '/images/edits'], ['SEARCH', '/alpha/search']];
    for (const [mode, route] of routes) {
      const { thread } = await rpc.request('thread/start', { cwd: root, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
      const { turn } = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: `FIXTURE_${mode}` }] });
      for (let i = 0; i < 300 && !completions.has(turn.id) && !fixtureError; i++) await new Promise(resolve => setTimeout(resolve, 50));
      if (fixtureError) throw fixtureError;
      assert.equal(completions.get(turn.id), 'completed');
      assert.equal(calls.at(-1), route);
      if (mode !== 'SEARCH') {
        const file = path.join(home, 'generated_images', thread.id, `tool_${mode.toLowerCase()}.png`);
        assert.equal((await fs.readFile(file)).toString('base64'), png);
      }
    }
    assert.deepEqual(calls, routes.map(([, route]) => route));
    console.log(`Native image generation, editing and web search passed using ${initialized.userAgent || 'Codex'}.`);
  } finally {
    await rpc?.close();
    await router?.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
}
main().catch(error => { console.error('Native tools fixture failed:', error.message); process.exitCode = 1; });
