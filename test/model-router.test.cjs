'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),net=require('node:net'),zlib=require('node:zlib');
const {ModelRouter,UNCERTAIN_ATTEMPT_LIMIT}=require('../src/core/model-router.cjs');
const quota={error:{type:'usage_limit_reached',message:'Fixture quota',resets_in_seconds:900}};
const event=(type,value={})=>'event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n';
const completed=event('response.completed',{response:{id:'resp_ok',status:'completed',output:[]}});
async function fixture(t,handler,enabled=true,options={}){
  const seen=[],events=[],state={profiles:[{id:'a',plan:'plus',status:'ready'},{id:'b',plan:'pro',status:'ready'},{id:'c',plan:'free',status:'ready'}],autoSwitch:{enabled,order:['a','b','c']},quotaCooldowns:{}};
  const upstream=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const bytes=Buffer.concat(chunks);const entry={account:req.headers['chatgpt-account-id'],headers:req.headers,bytes,url:req.url};seen.push(entry);await handler(req,res,entry,seen);});
  await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
  const g={profileId:'a',service:{state,running:new Map(),save:async()=>{}},recovery:{note:(type,message,from,to)=>events.push({type,message,from,to})},changed:()=>{},bundle:async(id,force)=>({accessToken:'token-'+id+(force?'-fresh':''),chatgptAccountId:id,chatgptPlanType:state.profiles.find(p=>p.id===id)?.plan})};
  const r=new ModelRouter(g,{...options,upstream:'http://127.0.0.1:'+upstream.address().port+'/v1/',allowTestUpstream:true});await r.start();r.select('a');
  t.after(async()=>{await r.stop();upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));});
  const call=(body,headers={},path='responses')=>fetch(r.baseUrl+'/'+path,{method:'POST',headers:{authorization:'Bearer native-fixture','content-type':'application/json',...headers},body:Buffer.isBuffer(body)?body:JSON.stringify(body)});
  return {r,g,seen,events,call};
}
test('standalone native image and search requests preserve their JSON, selected account and response metadata',async t=>{
  const logs=[];
  const f=await fixture(t,(req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json','x-codex-imagegen-request-id':'fixture-image-request'});
    res.end('{"data":[{"b64_json":"fixture"}]}');
  });
  f.g.log=(type,fields)=>logs.push({type,...fields});
  f.r.select('b');
  f.g.service.state.quotaCooldowns.b=Date.now()+10000;
  for(const [route,body] of [
    ['images/generations',{prompt:'Fixture generation'}],
    ['images/edits',{prompt:'Fixture edit',images:[{generation_id:'fixture-reference'}]}],
    ['alpha/search',{commands:[{search_query:[{q:'Fixture search'}]}]}],
  ]){
    const bytes=Buffer.from(JSON.stringify(body));
    const response=await f.call(bytes,{'x-codex-image-turn-id':'fixture-turn'},route);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('x-codex-imagegen-request-id'),'fixture-image-request');
    assert.deepEqual(await response.json(),{data:[{b64_json:'fixture'}]});
    const request=f.seen.at(-1);
    assert.equal(request.account,'b');assert.equal(request.url,'/v1/'+route);
    assert.deepEqual(request.bytes,bytes);assert.equal(request.headers['x-codex-image-turn-id'],'fixture-turn');
  }
  assert.equal(f.r.usage.requests,0);
  const invalid=await f.call({}, {}, 'private/fixture-secret?token=fixture-secret');
  assert.equal(invalid.status,404);assert.equal(f.seen.length,3);
  assert.deepEqual(logs,[{type:'model_route_rejected',route:'unknown',reason:'unknown_route'}]);
});
test('standalone quota rejection stays with the original account, even when auto-switch is enabled',async t=>{
  const f=await fixture(t,(_req,res)=>{res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));});
  for(const route of ['images/generations','images/edits','alpha/search']){
    const response=await f.call({prompt:'Fixture request'}, {}, route);
    assert.equal(response.status,429);assert.deepEqual(await response.json(),quota);
  }
  assert.deepEqual(f.seen.map(x=>x.account),['a','a','a']);assert.equal(f.r.profileId,'a');
});
test('initial and post-tool quota retry exactly the same request bytes, without a continuation message',async t=>{
  for(const input of [[{role:'user',content:'Start project'}],[{role:'user',content:'Finish project'},{type:'function_call',call_id:'call_1',name:'write_file',arguments:'{}'},{type:'function_call_output',call_id:'call_1',output:'File written once'}]]){
    const f=await fixture(t,(req,res,entry)=>{if(entry.account==='a'){res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));}else {res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);}});
    const body={model:'fixture-model',input,tools:[{type:'function',name:'write_file',parameters:{type:'object'}}],reasoning:{effort:'high'},store:false,stream:true};
    const response=await f.call(body);assert.equal(response.status,200);assert.equal(await response.text(),completed);
    assert.deepEqual(f.seen.map(x=>x.account),['a','b']);assert(f.seen[0].bytes.equals(f.seen[1].bytes));assert.deepEqual(JSON.parse(f.seen[1].bytes),body);
    assert.equal(f.seen[1].headers.authorization,'Bearer token-b');assert.equal(f.r.profileId,'b');assert.equal(f.g.service.state.gatewayProfileId,'b');
    assert(f.events.some(x=>x.type==='routed'));assert(!JSON.stringify(f.events).includes('Finish project'));assert(!JSON.stringify(f.events).includes('token-'));
  }
});
test('split CRLF SSE quota prelude is hidden and retried before committing any output',async t=>{
  const f=await fixture(t,(req,res,entry)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if(entry.account==='a'){const s=(event('response.created',{response:{id:'failed-a'}})+event('response.failed',{response:{error:quota.error}})).replaceAll('\n','\r\n');for(const byte of Buffer.from(s))res.write(Buffer.from([byte]));res.end();}
    else res.end(completed);
  });
  assert.equal(await (await f.call({input:[],stream:true})).text(),completed);assert.deepEqual(f.seen.map(x=>x.account),['a','b']);
});
test('disabled switching or an account reference forwards early SSE quota intact',async t=>{
  const payload=event('response.created')+event('response.failed',{response:{error:quota.error}});
  for(const [enabled,body]of [[false,{input:[]}],[true,{input:[],previous_response_id:'resp_private'}]]){
    const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(payload);},enabled);
    assert.equal(await (await f.call(body)).text(),payload);assert.equal(f.seen.length,1);assert.equal(f.r.active,0);
  }
});
test('disabling switching during a quota response prevents a late automatic retry',async t=>{
  let release,arrived;const gate=new Promise(r=>release=r),received=new Promise(r=>arrived=r);
  const f=await fixture(t,async(req,res)=>{arrived();await gate;res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));});
  const pending=f.call({input:[]});await received;
  f.g.service.state.autoSwitch.enabled=false;release();
  assert.equal((await pending).status,429);assert.equal(f.seen.length,1);
});
test('a quota rejection after a manual choice moves to exactly that account, with or without auto-switch',async t=>{
  for(const enabled of [true,false]){
    let release,arrived;const gate=new Promise(r=>release=r),received=new Promise(r=>arrived=r);
    const f=await fixture(t,async(req,res,entry)=>{if(entry.account==='a'){arrived();await gate;res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));}else{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);}},enabled);
    const pending=f.call({input:[{role:'user',content:'Keep'}],stream:true});await received;
    f.r.select('c');release();
    assert.equal(await (await pending).text(),completed);assert.deepEqual(f.seen.map(x=>x.account),['a','c']);assert(f.seen[0].bytes.equals(f.seen[1].bytes));assert.equal(f.r.profileId,'c');
  }
});
test('the next model call uses a manual choice while the step already streaming finishes on its account',async t=>{
  let finish;const f=await fixture(t,(req,res,entry)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(event('response.created',{response:{id:'one'}}));res.write(event('response.output_text.delta',{delta:'Streaming'}));if(entry.account==='a')finish=()=>res.end(completed);else res.end(completed);});
  const first=await f.call({input:[],stream:true}),reader=first.body.getReader();await reader.read();
  f.r.select('b');assert.equal(f.r.active,1,'the running step is not interrupted');
  assert.match(await (await f.call({input:[],stream:true})).text(),/response.completed/);
  finish();for(;;){const {done}=await reader.read();if(done)break;}
  assert.deepEqual(f.seen.map(x=>x.account),['a','b']);assert.equal(f.r.profileId,'b');
});
test('an older request finishing or rotating can never overwrite a newer manual choice',async t=>{
  let release,arrived;const gate=new Promise(r=>release=r),received=new Promise(r=>arrived=r);
  const f=await fixture(t,async(req,res,entry)=>{if(entry.account==='a'){arrived();await gate;}res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);});
  const pending=f.call({input:[],stream:true});await received;
  f.r.select('b');release();await (await pending).text();
  assert.equal(f.r.profileId,'b');assert.equal(f.g.service.state.gatewayProfileId,undefined);assert(!f.events.some(x=>x.type==='routed'));
});
test('a choice made during the credential lookup applies before anything is sent',async t=>{
  let release,arrived;const gate=new Promise(r=>release=r),received=new Promise(r=>arrived=r);
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);});
  const bundle=f.g.bundle;f.g.bundle=async(id,force)=>{if(id==='a'){arrived();await gate;}return bundle(id,force);};
  const pending=f.call({input:[],stream:true});await received;f.r.select('b');release();
  assert.equal(await (await pending).text(),completed);assert.deepEqual(f.seen.map(x=>x.account),['b']);
});
test('a catalog read counts as activity but only a model request counts as inference',async t=>{
  let release;const gate=new Promise(r=>release=r);
  const f=await fixture(t,async(req,res)=>{await gate;res.writeHead(200,{'Content-Type':'application/json'});res.end('{}');});
  const catalog=fetch(f.r.baseUrl+'/models',{headers:{authorization:'Bearer test'}}),step=f.call({input:[]});
  for(let i=0;i<50&&f.seen.length<2;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(f.r.active,2);assert.equal(f.r.inferring,1);release();await Promise.all([(await catalog).text(),(await step).text()]);
  for(let i=0;i<50&&f.r.active;i++)await new Promise(r=>setTimeout(r,10));assert.equal(f.r.active,0);assert.equal(f.r.inferring,0);
});
test('native retries of one interrupted step all reach the model and success resets the count',async t=>{
  const logged=[];let failures=UNCERTAIN_ATTEMPT_LIMIT-1;
  const f=await fixture(t,(req,res)=>{if(failures>0){failures--;req.socket.destroy();}else{res.writeHead(200);res.end(completed);}});f.g.log=(type,fields)=>logged.push({type,...fields});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"same-step"}'},body={input:[{role:'user',content:'private prompt'}],stream:true};
  for(let i=0;i<UNCERTAIN_ATTEMPT_LIMIT-1;i++){const r=await f.call(body,headers);assert.equal(r.status,502);await r.text();}
  assert.equal(await (await f.call(body,headers)).text(),completed);assert.equal(f.seen.length,UNCERTAIN_ATTEMPT_LIMIT);assert.equal(f.r.failedRequests.size,0);assert.equal(f.r.usage.blockedReplays,0);
  assert.equal(logged.length,UNCERTAIN_ATTEMPT_LIMIT-1);assert.deepEqual(logged[1],{type:'model_step_uncertain',route:'responses',reason:'upstream_transport',attempt:2});assert(!JSON.stringify(logged).includes('private prompt'));
});
test('the limit sits above the native default budget of thirty attempts and then stops a runaway loop',async t=>{
  assert(UNCERTAIN_ATTEMPT_LIMIT>30);
  const f=await fixture(t,req=>req.socket.destroy()),headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"same-step"}'};
  for(let i=0;i<UNCERTAIN_ATTEMPT_LIMIT;i++){const r=await f.call({input:[],stream:true},headers);assert.equal(r.status,502);await r.text();}
  const blocked=await f.call({input:[],stream:true},headers);assert.equal(blocked.status,400);assert.equal((await blocked.json()).error.code,'model_replay_blocked');assert.equal(f.seen.length,UNCERTAIN_ATTEMPT_LIMIT);assert.equal(f.r.usage.blockedReplays,1);
});
test('after a text delta or a tool item is committed, quota is forwarded and never retried',async t=>{
  for(const type of ['response.output_text.delta','response.output_item.added']){
    const payload=event('response.created')+event(type,{delta:'Already delivered'})+event('response.failed',{response:{error:quota.error}});
    const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(payload);});
    assert.equal(await (await f.call({input:[],stream:true})).text(),payload);assert.equal(f.seen.length,1);assert.equal(f.r.profileId,'a');
  }
});
test('bare 429, non-quota 403, network errors and disabled auto-switch do not rotate',async t=>{
  for(const [status,body,enabled] of [[429,{error:{type:'rate_limit_exceeded'}},true],[403,quota,true],[429,quota,false]]){
    const f=await fixture(t,(req,res)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(body));},enabled);
    const response=await f.call({input:[]});assert.equal(response.status,status);assert.deepEqual(await response.json(),body);assert.equal(f.seen.length,1);
  }
  const f=await fixture(t,(req,res)=>req.socket.destroy());assert.equal((await f.call({input:[]})).status,502);assert.equal(f.seen.length,1);
});
test('an account-bound server reference prevents cross-account replay',async t=>{
  for(const body of [{previous_response_id:'resp_private',input:[]},{input:[{type:'item_reference',id:'msg_private'}]},{conversation:'conv_private',input:[]}]){
    const f=await fixture(t,(req,res)=>{res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));});
    assert.equal((await f.call(body)).status,429);assert.equal(f.seen.length,1);assert(f.events.some(x=>x.type==='blocked'));
  }
});
test('managed or unknown plans do not auto-rotate across account policies',async t=>{
  for(const plan of ['business','enterprise',null]){
    const f=await fixture(t,(req,res)=>{res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));});
    f.g.service.state.profiles[0].plan=plan;assert.equal((await f.call({input:[]})).status,409);assert.equal(f.seen.length,0);assert(f.events.some(x=>x.type==='blocked'));
  }
  const f=await fixture(t,(req,res)=>{res.writeHead(req.headers['chatgpt-account-id']==='a'?429:200,{'Content-Type':'application/json'});res.end(JSON.stringify(req.headers['chatgpt-account-id']==='a'?quota:{}));});
  const bundle=f.g.bundle;f.g.bundle=async id=>({...await bundle(id),...(id==='b'?{chatgptPlanType:'enterprise'}:{})});
  assert.equal((await f.call({input:[]})).status,200);assert.deepEqual(f.seen.map(x=>x.account),['a','c']);assert(f.events.some(x=>x.type==='skipped'));
});
test('compressed full-history request is replayed byte-for-byte, compact stays a compact request',async t=>{
  const f=await fixture(t,(req,res,entry)=>{res.writeHead(entry.account==='a'?429:200,{'Content-Type':'application/json'});res.end(JSON.stringify(entry.account==='a'?quota:{output:[]}));});
  const bytes=zlib.zstdCompressSync(Buffer.from(JSON.stringify({input:[{role:'user',content:'Long history'}]})));
  assert.equal((await f.call(bytes,{'content-encoding':'zstd'},'responses/compact')).status,200);
  assert(f.seen[0].bytes.equals(f.seen[1].bytes));assert.equal(f.seen[1].headers['content-encoding'],'zstd');assert.equal(f.seen[1].url,'/v1/responses/compact');
});
test('refresh a rejected credential once, do not rotate accounts for authentication failures',async t=>{
  const f=await fixture(t,(req,res,entry)=>{if(entry.headers.authorization==='Bearer token-a'){res.writeHead(401);res.end('{}');}else {res.writeHead(200);res.end('{}');}});
  assert.equal((await f.call({input:[]})).status,200);assert.deepEqual(f.seen.map(x=>x.account),['a','a']);assert.equal(f.seen[1].headers.authorization,'Bearer token-a-fresh');
});
test('all exhausted accounts are tried at most once and the caller receives a quota error',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));});
  const response=await f.call({input:[]});assert.equal(response.status,429);assert.equal((await response.json()).error.type,'usage_limit_reached');assert.deepEqual(f.seen.map(x=>x.account),['a','b','c']);assert(f.events.some(x=>x.type==='exhausted'));
});
test('loopback relay rejects browsers, missing capability, redirects and unsupported endpoints',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(302,{Location:'http://example.test/steal'});res.end();});
  assert.equal((await f.call({input:[]},{Origin:'https://example.test'})).status,401);
  assert.equal((await fetch('http://'+f.r.host+'/responses',{headers:{authorization:'Bearer test'}})).status,401);
  assert.equal((await f.call({}, {}, 'oauth/token')).status,404);assert.equal(f.seen.length,0);
  assert.equal((await f.call({input:[]})).status,502);assert.equal(f.seen.length,1);
  assert(!JSON.stringify(f.g.service.state).includes(f.r.capability));
});
test('WebSocket attempts receive 426 for native full-input HTTP fallback',async t=>{
  const f=await fixture(t,()=>{});
  const reply=await new Promise((resolve,reject)=>{const socket=net.connect(Number(f.r.host.split(':')[1]),'127.0.0.1',()=>socket.write('GET /'+f.r.capability+'/responses HTTP/1.1\r\nHost: '+f.r.host+'\r\nAuthorization: Bearer test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));let text='';socket.on('data',x=>text+=x);socket.on('end',()=>resolve(text));socket.on('error',reject);});
  assert(reply.startsWith('HTTP/1.1 426'));assert.equal(f.seen.length,0);
});
test('disconnect aborts upstream and never sends another account request',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(event('response.output_text.delta',{delta:'partial'}));});
  const abort=new AbortController();const response=await fetch(f.r.baseUrl+'/responses',{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json'},body:'{"input":[]}',signal:abort.signal});
  await response.body.getReader().read();abort.abort();await new Promise(r=>setTimeout(r,50));assert.equal(f.seen.length,1);
});

test('preserve native cache affinity, lite/subagent headers and response metadata, without leaking auth or cookies',async t=>{
  const f=await fixture(t,(req,res)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream','x-codex-turn-state':'state-a','x-codex-primary-used-percent':'12.5','x-codex-bengalfox-primary-used-percent':'30','x-codex-bengalfox-limit-name':'fixture-model','openai-model':'fixture-model','x-models-etag':'catalog-1','x-reasoning-included':'true','x-codex-safety-buffering-enabled':'true','Set-Cookie':'secret=private','Authorization':'Bearer private'});res.end(completed);
  });
  const headers={'session-id':'stable-cache-affinity','thread-id':'stable-thread','x-client-request-id':'stable-thread','x-openai-subagent':'collab_spawn','x-openai-internal-codex-responses-lite':'true','x-responsesapi-include-timing-metrics':'true','cookie':'do-not-forward','chatgpt-account-id':'do-not-trust','x-unrecognized-secret':'do-not-forward'};
  const body={input:[],prompt_cache_key:'unchanged-cache-key',stream:true};
  const response=await f.call(body,headers);assert.equal(await response.text(),completed);
  for(const key of ['session-id','thread-id','x-client-request-id','x-openai-subagent','x-openai-internal-codex-responses-lite','x-responsesapi-include-timing-metrics'])assert.equal(f.seen[0].headers[key],headers[key]);
  assert.deepEqual(JSON.parse(f.seen[0].bytes),body);
  assert.equal(f.seen[0].headers.authorization,'Bearer token-a');assert.equal(f.seen[0].headers['chatgpt-account-id'],'a');
  for(const key of ['cookie','x-unrecognized-secret'])assert.equal(f.seen[0].headers[key],undefined);
  for(const [key,value]of Object.entries({'x-codex-turn-state':'state-a','x-codex-primary-used-percent':'12.5','x-codex-bengalfox-primary-used-percent':'30','x-codex-bengalfox-limit-name':'fixture-model','openai-model':'fixture-model','x-models-etag':'catalog-1','x-reasoning-included':'true','x-codex-safety-buffering-enabled':'true'}))assert.equal(response.headers.get(key),value);
  assert.equal(response.headers.get('set-cookie'),null);assert.equal(response.headers.get('authorization'),null);
});

test('native first-token lock keeps per-account sticky state across two mid-turn rotations',async t=>{
  const f=await fixture(t,(req,res,entry,seen)=>{
    const index=seen.length;
    if([2,5].includes(index)){res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));return;}
    res.writeHead(200,{'Content-Type':'text/event-stream','x-codex-turn-state':'state-'+entry.account+(index===4||index===7?'-next':'')});res.end(completed);
  });
  const body={input:[{role:'user',content:'Fixture context'}],prompt_cache_key:'same-cache-key',stream:true};
  assert.equal(await (await f.call(body,{'session-id':'same-session'})).text(),completed);
  // Native Codex ignores later response tokens because its turn state is OnceLock.
  for(let i=0;i<4;i++)assert.equal(await (await f.call(body,{'session-id':'same-session','x-codex-turn-state':'state-a'})).text(),completed);
  assert.deepEqual(f.seen.map(x=>x.account),['a','a','b','b','b','c','c']);
  assert.deepEqual(f.seen.map(x=>x.headers['x-codex-turn-state']),[undefined,'state-a',undefined,'state-b','state-b-next',undefined,'state-c']);
  for(const entry of f.seen){assert.equal(entry.headers['session-id'],'same-session');assert(entry.bytes.equals(f.seen[0].bytes));}
  assert(!JSON.stringify(f.events).includes('state-a'));assert(!JSON.stringify(f.g.service.state).includes('state-a'));
});

test('unknown tokens are dropped, tracked tokens survive long approval waits and a new turn starts without old state',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream','x-codex-turn-state':'fresh-state'});res.end(completed);});
  await (await f.call({input:[]},{'x-codex-turn-state':'unknown-old-account-state'})).text();
  const now=Date.now;Date.now=()=>now()+86400000;
  try{assert(f.r.turnState('fresh-state'));}finally{Date.now=now;}
  await (await f.call({input:[]},{'x-codex-turn-state':'fresh-state'})).text();
  await (await f.call({input:[]})).text();
  assert.deepEqual(f.seen.map(x=>x.headers['x-codex-turn-state']),[undefined,'fresh-state',undefined]);
});

test('routing-state storage is bounded, retains the active first-token alias and clears on shutdown',async t=>{
  const f=await fixture(t,()=>{}),response=token=>({headers:new Headers({'x-codex-turn-state':token})});
  f.r.rememberTurnState(response('active-native-token'),'a',{});
  for(let i=0;i<1100;i++){assert(f.r.turnState('active-native-token'));f.r.rememberTurnState(response('old-turn-'+i),'a',{});}
  assert.equal(f.r.turnStates.size,1024);assert(f.r.turnState('active-native-token'));assert.equal(f.r.turnState('old-turn-0'),null);
  await f.r.stop();assert.equal(f.r.turnStates.size,0);
});

test('saving fallback metadata cannot discard an already successful inference or trigger an extra request',async t=>{
  const f=await fixture(t,(req,res,entry)=>{
    if(entry.account==='a'){res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));}
    else{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);}
  });
  f.g.service.save=async()=>{throw Error('Fixture disk failure');};
  const response=await f.call({input:[],stream:true});assert.equal(response.status,200);assert.equal(await response.text(),completed);
  assert.deepEqual(f.seen.map(x=>x.account),['a','b']);assert.equal(f.r.profileId,'b');assert.equal(f.r.active,0);
  assert(f.g.service.state.quotaCooldowns.a>Date.now());assert(f.events.some(x=>x.type==='error'));assert(!f.events.some(x=>x.type==='continued'));
});

test('a healthy stream can outlive the inactivity timeout without being cut off or repeated',async t=>{
  const f=await fixture(t,(req,res)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(event('response.output_text.delta',{delta:'start'}));
    let count=0;const timer=setInterval(()=>{if(++count===12){clearInterval(timer);res.end(completed);}else res.write(event('response.output_text.delta',{delta:'progress'}));},60);
    res.once('close',()=>clearInterval(timer));
  },true,{idleTimeoutMs:300});
  const response=await f.call({input:[],stream:true}),text=await response.text();
  assert(text.endsWith(completed));assert.equal((text.match(/event: response.output_text.delta/g)||[]).length,12);assert.equal(f.seen.length,1);
});

test('a stalled partial stream times out without rotating or replaying the model request',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(event('response.output_text.delta',{delta:'partial'}));},true,{idleTimeoutMs:300});
  const response=await f.call({input:[],stream:true});await assert.rejects(response.text());
  assert.equal(f.seen.length,1);assert.equal(f.r.profileId,'a');
});

test('persistent authentication rejection is refreshed only once and never becomes a model retry loop',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(401,{'Content-Type':'application/json'});res.end('{"error":{"type":"authentication_error"}}');});
  const response=await f.call({input:[]});assert.equal(response.status,401);await response.text();assert.deepEqual(f.seen.map(x=>x.account),['a','a']);
  assert.deepEqual([f.r.usage.requests,f.r.usage.attempts,f.r.usage.authRefreshes,f.r.usage.quotaRetries],[1,2,1,0]);
});

test('numeric diagnostics distinguish native requests, quota retries and reported cached input without changing payloads',async t=>{
  const payload=event('response.completed',{response:{output:[],usage:{input_tokens:100,input_tokens_details:{cached_tokens:90},output_tokens:10}}});
  const f=await fixture(t,(req,res,entry)=>{if(entry.account==='a'){res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify(quota));}else{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(payload);}});
  const body={model:'gpt-fixture',reasoning:{effort:'medium'},input:[{role:'user',content:'Private prompt must not appear in diagnostics'}],stream:true};
  assert.equal(await (await f.call(body)).text(),payload);assert.equal(await (await f.call(body)).text(),payload);
  assert.deepEqual(f.r.usage,{requests:2,attempts:3,quotaRetries:1,authRefreshes:0,blockedReplays:0,completed:2,inputTokens:200,cachedInputTokens:180,outputTokens:20,lastModel:'gpt-fixture',lastEffort:'medium'});
  assert(!JSON.stringify(f.r.usage).includes('Private prompt'));assert(!JSON.stringify(f.g.service.state).includes('cachedInputTokens'));
  assert(f.seen[0].bytes.equals(f.seen[1].bytes));
  const invalid=await fixture(t,(req,res)=>{res.writeHead(400,{'Content-Type':'application/json'});res.end('{"error":{"type":"invalid_request"}}');});
  for(const value of [null,'invalid-top-level',{model:{toString:'not-a-function'}}]){const response=await invalid.call(value);assert.equal(response.status,400);await response.text();}
  assert.equal(invalid.r.usage.attempts,3);assert.equal(invalid.r.usage.lastModel,null);
});

test('past the limit, an interrupted step stays blocked even when its body changes; an explicit new turn remains usable',async t=>{
  const f=await fixture(t,(req,res)=>{if(f.seen.length===1)req.socket.destroy();else{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);}},true,{uncertainAttemptLimit:1});
  const headers=turn=>({'thread-id':'fixture-thread','x-codex-turn-metadata':JSON.stringify({turn_id:turn})});
  const first=await f.call({input:[{role:'user',content:'private prompt'}]},headers('first'));assert.equal(first.status,502);await first.text();
  const repeat=await f.call({input:[{role:'user',content:'private prompt'},{role:'assistant',content:'partial recovery'}]},headers('first'));assert.equal(repeat.status,400);assert.equal((await repeat.json()).error.code,'model_replay_blocked');assert.equal(f.seen.length,1);
  assert.equal(await (await f.call({input:[{role:'user',content:'private prompt'}]},headers('second'))).text(),completed);assert.equal(f.seen.length,2);
  assert(!JSON.stringify([...f.r.failedRequests]).includes('private prompt'));assert.equal(f.r.failedRequests.size,1);assert.equal(f.r.usage.blockedReplays,1);
  await f.r.stop();assert.equal(f.r.failedRequests.size,0);
});

test('explicit HTTP rejections remain native errors and do not poison a later retry of the same model step',async t=>{
  for(const status of [400,403,429,500,503]){
    const f=await fixture(t,(_req,res)=>{if(f.seen.length===1){res.writeHead(status,{'Content-Type':'application/json'});res.end('{"error":{"type":"server_rejection"}}');}else {res.writeHead(200);res.end(completed);}});
    const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"same-step"}'},body={input:[{role:'user',content:'Original task'}],stream:true};
    const first=await f.call(body,headers);assert.equal(first.status,status);await first.text();
    const next=await f.call(body,headers);assert.equal(next.status,200,'HTTP '+status+' must not become model_replay_blocked');assert.equal(await next.text(),completed);
    assert.deepEqual(f.seen.map(x=>x.account),['a','a']);assert.equal(f.r.failedRequests.size,0);
  }
});

test('a definitive early SSE rejection permits native retry while partial output still stops replay',async t=>{
  const f=await fixture(t,(_req,res)=>{res.writeHead(200);res.end(f.seen.length===1?event('response.created')+event('response.failed',{response:{error:{type:'server_error'}}}):completed);});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"same-step"}'},body={input:[{role:'user',content:'Original task'}],stream:true};
  await (await f.call(body,headers)).text();const next=await f.call(body,headers);assert.equal(next.status,200);assert.equal(await next.text(),completed);assert.equal(f.seen.length,2);assert.equal(f.r.failedRequests.size,0);
});

test('new inter-agent messages are real progress; delivery timestamps alone do not authorize replay',async t=>{
  const f=await fixture(t,(req,res)=>{if(f.seen.length===1)req.socket.destroy();else{res.writeHead(200);res.end(completed);}},true,{uncertainAttemptLimit:1});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"same-step"}'},user={role:'user',content:'Original task'};
  const agent=text=>({type:'agent_message',id:'agent-message-fixture',author:'worker',recipient:'parent',content:[{type:'input_text',text}],internal_chat_message_metadata_passthrough:{turn_id:'delivery',create_time:1}});
  const first=await f.call({input:[user,agent('First result')],stream:true},headers);assert.equal(first.status,502);await first.text();
  const metadataOnly=agent('First result');metadataOnly.internal_chat_message_metadata_passthrough.create_time=999;
  assert.equal((await f.call({input:[user,metadataOnly],stream:true},headers)).status,400);assert.equal(f.seen.length,1);
  const advanced=await f.call({input:[user,agent('New completed work')],stream:true},headers);assert.equal(advanced.status,200);assert.equal(await advanced.text(),completed);assert.equal(f.seen.length,2);
});

test('partial SSE ending normally or failing explicitly blocks a retry, while successful tool follow-ups remain allowed',async t=>{
  for(const end of ['',event('response.failed',{response:{error:{type:'server_error'}}})]){
    const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(event('response.output_text.delta',{delta:'partial'})+end);},true,{uncertainAttemptLimit:1});
    const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
    await (await f.call({input:[]},headers)).text();assert.equal((await f.call({input:[{role:'assistant',content:'partial'}]},headers)).status,400);assert.equal(f.seen.length,1);
  }
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed);});
  const headers={'x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  for(let i=0;i<3;i++)assert.equal(await (await f.call({input:[]},headers)).text(),completed);assert.equal(f.seen.length,3);
});

test('a stalled metadata write cannot hold successful inference or create another attempt',async t=>{
  const f=await fixture(t,(req,res,entry)=>{res.writeHead(entry.account==='a'?429:200,{'Content-Type':entry.account==='a'?'application/json':'text/event-stream'});res.end(entry.account==='a'?JSON.stringify(quota):completed);});
  f.g.service.save=()=>new Promise(()=>{});
  const text=await Promise.race([f.call({input:[],stream:true}).then(r=>r.text()),new Promise((_,reject)=>setTimeout(()=>reject(Error('Metadata write stalled the stream')),1000))]);
  assert.equal(text,completed);assert.deepEqual(f.seen.map(x=>x.account),['a','b']);assert.equal(f.r.active,0);
});

test('a connection reset after response.completed does not block successful tool follow-ups',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(completed);setTimeout(()=>res.destroy(),30);});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  for(let i=0;i<2;i++){const response=await f.call({input:[]},headers);await response.text().catch(()=>{});}
  assert.equal(f.seen.length,2);assert.equal(f.r.failedRequests.size,0);
});

test('successful native SSE without Content-Type permits the next model step in the same turn',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200);res.end(completed);});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  for(let i=0;i<3;i++){
    const response=await f.call({input:[{role:'user',content:'Fixture context'}],stream:true},headers);
    assert.equal(response.status,200,'a completed model step must not poison the next tool follow-up');assert.equal(await response.text(),completed);
  }
  assert.equal(f.seen.length,3);assert.equal(f.r.failedRequests.size,0);assert.equal(f.r.usage.blockedReplays,0);
});

test('missing MIME does not hide an early quota fallback or allow incomplete-stream replay',async t=>{
  const f=await fixture(t,(req,res,entry)=>{res.writeHead(200);res.end(entry.account==='a'?event('response.failed',{response:{error:quota.error}}):completed);});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  assert.equal(await (await f.call({input:[],stream:true},headers)).text(),completed);
  assert.deepEqual(f.seen.map(x=>x.account),['a','b']);assert(f.seen[0].bytes.equals(f.seen[1].bytes));assert.equal(f.r.failedRequests.size,0);
  assert.equal(await (await f.call({input:[],stream:true},headers)).text(),completed);assert.equal(f.seen.length,3);
  const broken=await fixture(t,(req,res)=>{res.writeHead(200);res.end(event('response.output_text.delta',{delta:'partial'}));},true,{uncertainAttemptLimit:1});
  await (await broken.call({input:[],stream:true},headers)).text();assert.equal((await broken.call({input:[],stream:true},headers)).status,400);assert.equal(broken.seen.length,1);
});

test('valid non-streaming JSON responses are not classified as uncertain failures',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end('{"output":[],"status":"completed"}');});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  for(let i=0;i<2;i++){const response=await f.call({input:[],stream:false},headers);assert.equal(response.status,200);assert.equal((await response.json()).status,'completed');}
  assert.equal(f.seen.length,2);assert.equal(f.r.failedRequests.size,0);
});

test('an SSE event missing its final separator is incomplete and does not authorize a duplicate inference',async t=>{
  const f=await fixture(t,(req,res)=>{res.writeHead(200);res.end(completed.trimEnd());},true,{uncertainAttemptLimit:1});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  const response=await f.call({input:[],stream:true},headers);assert.equal(await response.text(),completed.trimEnd());
  assert.equal((await f.call({input:[],stream:true},headers)).status,400);assert.equal(f.seen.length,1);
});

test('data-only large completion events are terminal without retaining their payload',async t=>{
  const payload='data: '+JSON.stringify({type:'response.completed',response:{output:[{text:'x'.repeat(2*1024*1024)}]}})+'\n\n';
  const f=await fixture(t,(req,res)=>{res.writeHead(200);res.end(payload);});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  for(let i=0;i<2;i++){const response=await f.call({input:[],stream:true},headers);assert.equal(response.status,200);assert.equal(await response.text(),payload);}
  assert.equal(f.seen.length,2);assert.equal(f.r.failedRequests.size,0);
  const broken=await fixture(t,(req,res)=>{res.writeHead(200);res.end(payload.slice(0,-4)+'INVALID\n\n');},true,{uncertainAttemptLimit:1});
  await (await broken.call({input:[],stream:true},headers)).text();assert.equal((await broken.call({input:[],stream:true},headers)).status,400);assert.equal(broken.seen.length,1);
});

test('steering input, a completed tool result and separate compact routes are progress, not automatic replay',async t=>{
  for(const next of [
    {input:[{role:'user',content:'First request'},{role:'user',content:[{type:'input_text',text:'New instruction while running'}]}],stream:true},
    {input:[{role:'user',content:'First request'},{type:'function_call_output',call_id:'done-once',output:'Verified tool result'}],stream:true},
  ]){
    const f=await fixture(t,(req,res)=>{if(f.seen.length===1)req.socket.destroy();else{res.writeHead(200);res.end(completed);}},true,{uncertainAttemptLimit:1});
    const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
    assert.equal((await f.call({input:[{role:'user',content:'First request'}],stream:true},headers)).status,502);
    const response=await f.call(next,headers);assert.equal(response.status,200);assert.equal(await response.text(),completed);assert.equal(f.seen.length,2);
  }
  const f=await fixture(t,(req,res)=>{if(f.seen.length===1){res.writeHead(503);res.end('{}');}else {res.writeHead(200);res.end(completed);}});
  const headers={'thread-id':'fixture-thread','x-codex-turn-metadata':'{"turn_id":"fixture-turn"}'};
  assert.equal((await f.call({input:[]},headers,'responses/compact')).status,503);
  assert.equal((await f.call({input:[],stream:true},headers)).status,200);assert.equal(f.seen.length,2);
});
