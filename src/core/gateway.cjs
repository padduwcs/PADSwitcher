'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const net=require('node:net');
const http=require('node:http');
const crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {WebSocketServer,WebSocket}=require('ws');
const {connect,WsRpc,MAX_FRAME}=require('./ws-rpc.cjs');
const {atomicWrite,assertDirectory,assertRegular}=require('./files.cjs');
const {UserError,publicError}=require('./errors.cjs');
const {helperSource}=require('./platform.cjs');
const {Recovery,continuation}=require('./recovery.cjs');
const {ModelRouter}=require('./model-router.cjs');
const {DesktopToolsPipe}=require('./desktop-tools.cjs');
const START_METHODS=new Set(['turn/start','review/start']);
const AUTH_METHODS=new Set(['account/login/start','account/login/cancel','account/logout']);
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const personalPlan=plan=>['free','plus','pro'].includes(String(plan||'').toLowerCase());
async function freePort(){const s=net.createServer();await new Promise((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r);});const port=s.address().port;await new Promise(r=>s.close(r));return port;}
function validBearer(value,token){const bytes=Buffer.from(String(value||''));const expected=Buffer.from('Bearer '+token);return bytes.length===expected.length&&crypto.timingSafeEqual(bytes,expected);}
class Gateway {
  constructor(service,options={}) {
    this.service=service;this.root=options.root||path.join(service.root,'gateway');this.options=options;
    this.status='stopped';this.profileId=null;this.pendingId=null;this.pendingSource=null;this.changing=false;this.clients=new Set();this.turns=new Map();this.error=null;this.refreshFlight=null;this.generation=0;this.selectionRequest=0;
    service.gateway=this;
    this.recovery=new Recovery(this);
    this.knownTurns=new Map();
  }
  // With a router, native auth only follows it for display; a sync in progress is not a pending user choice.
  get visiblePendingId(){return this.pendingSource==='route'?null:this.pendingId;}
  view(){const connected={vscode:0,cli:0,jetbrains:0,desktop:0,other:0};for(const c of this.clients)if(!c.startup&&c.initialized&&c.initializeAccepted&&c.front.readyState===WebSocket.OPEN&&c.back?.readyState===WebSocket.OPEN)connected[c.kind||'other']++;return {status:this.status,profileId:this.router?.profileId||this.profileId,pendingId:this.visiblePendingId,activeTurns:this.turns.size,clients:this.clients.size,connected,modelRouting:this.router?'request':'continuation',usage:this.router?{...this.router.usage}:null,lastError:this.error,helper:this.helper||null,version:this.version||null,recovery:this.recovery.view()};}
  changed(){this.service.changed();}
  log(type,fields={}){this.service.eventLog?.write({scope:this.options.scope||'shared',type,...fields});}
  async start(id){
    this.service.get(id);
    if(this.status==='ready'){await this.select(id);return;}
    if(!['stopped','error'].includes(this.status))throw new UserError('Gateway đang khởi động.', 'GATEWAY_BUSY');
    if(this.status==='error')await this.stop(true);
    this.status='starting';this.error=null;this.changed();
    try {
      await fs.mkdir(this.root,{recursive:true});await assertDirectory(this.root);await this.service.platform.protectDirectory(this.root);
      this.executable=this.options.executable||await this.service.platform.findGatewayCodex?.(this.service.state.settings.codexPath)||await this.service.executable();
      this.version=await this.service.platform.run(this.executable,['--version']);
      this.helper=path.join(this.root,this.service.platform.helperName);
      const helperBytes=await fs.readFile(this.options.helperSource||helperSource(this.service.platform));
      const oldHelper=await (async()=>{try{await assertRegular(this.helper);return await fs.readFile(this.helper);}catch(e){if(e.code==='ENOENT')return null;throw e;}})();
      if(!oldHelper?.equals(helperBytes))await atomicWrite(this.helper,helperBytes);
      if(this.service.platform.kind==='unix')await fs.chmod(this.helper,0o700);
      this.frontToken=crypto.randomBytes(32).toString('hex');this.backToken=crypto.randomBytes(32).toString('hex');
      await atomicWrite(path.join(this.root,'backend-capability'),this.backToken);
      await atomicWrite(path.join(this.root,'client-capability'),this.frontToken);
      const port=await freePort();this.backendUrl=`ws://127.0.0.1:${port}`;
      if(this.options.clientKind==='desktop'){this.desktopTools=new DesktopToolsPipe();this.desktopTools.start();}
      const env={...process.env,...this.options.environment,CODEX_HOME:this.service.state.settings.desktopHome,...(this.desktopTools?{CODEX_APP_TOOLS_PIPE_PATH:this.desktopTools.path}:{})};
      for(const name of ['CODEX_SQLITE_HOME','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN','ACCESS_TOKEN','OPENAI_BASE_URL','CODEX_INTERNAL_ORIGINATOR_OVERRIDE','CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY','BROWSER_USE_ACCESS_VERIFYING_IDENTITY'])delete env[name];
      if(this.options.isolatedState)env.CODEX_SQLITE_HOME=this.root;
      if(!this.options.disableRouter){
        const version=this.version.match(/^codex-cli (\d+)\.(\d+)\./);
        if(!version||(+version[1]===0&&+version[2]<160))throw new UserError('Cần Codex 0.160.0 trở lên cho bộ định tuyến model. Cập nhật extension Codex rồi thử lại.', 'GATEWAY_ROUTER_VERSION');
        this.router=this.options.sharedRouter||new ModelRouter(this,this.options.routerOptions);
        if(!this.options.sharedRouter){await this.router.start();this.router.select(id);}
      }
      const backendArgs=['app-server','--listen',this.backendUrl,'--ws-auth','capability-token','--ws-token-file',path.join(this.root,'backend-capability'),'-c','cli_auth_credentials_store="ephemeral"','-c','features.code_mode_host=true','-c','analytics.enabled=false',...(this.router?['-c','model_provider="openai"','-c','openai_base_url="'+this.router.baseUrl+'"']:[]),...(this.options.backendArgs||[])];
      const spawnOptions={env,cwd:this.service.state.settings.workspace,stdio:'ignore',windowsHide:true};
      this.backend=this.options.spawn?this.options.spawn(this.executable,backendArgs,spawnOptions):spawn(this.helper,['--host',String(process.pid),this.executable,...backendArgs],spawnOptions);
      this.backend.on('error',()=>this.backendFailed());this.backend.on('close',()=>{if(this.status!=='stopping'&&this.status!=='stopped')this.backendFailed();});
      let socket;
      for(let attempt=0;attempt<50;attempt++){try{socket=await connect(this.backendUrl,this.backToken);break;}catch{if(this.backend.exitCode!==null)break;await pause(100);}}
      if(!socket)throw new UserError('Không khởi động được Codex gateway. Kiểm tra phiên bản Codex.', 'GATEWAY_START');
      this.control=new WsRpc(socket);this.control.serverRequest=(m,p)=>this.serverRequest(m,p);
      this.control.on('notification',(m,p)=>this.observe(m,p));
      await this.control.initialize();
      this.control.on('closed',()=>{if(!['stopping','stopped'].includes(this.status))this.backendFailed();});
      this.pendingId=id;await this.applyPending();
      this.http=http.createServer((_req,res)=>{res.writeHead(404,{'Cache-Control':'no-store'});res.end();});
      this.wss=new WebSocketServer({noServer:true,maxPayload:MAX_FRAME,perMessageDeflate:false});
      this.http.on('upgrade',(req,socket,head)=>{
        if(this.status!=='ready'||req.headers.origin||!validBearer(req.headers.authorization,this.frontToken)||(this.options.clientCount?.()??this.clients.size)>=16){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;}
        this.wss.handleUpgrade(req,socket,head,client=>this.options.attach?this.options.attach(client):this.attach(client));
      });
      await new Promise((r,j)=>{this.http.once('error',j);this.http.listen(0,'127.0.0.1',r);});
      this.url=`ws://127.0.0.1:${this.http.address().port}`;
      await atomicWrite(path.join(this.root,'connection.json'),JSON.stringify({version:1,url:this.url,tokenFile:path.join(this.root,'client-capability'),executable:this.executable,home:this.service.state.settings.desktopHome}));
      this.status='ready';this.service.state.gatewayEnabled=true;await this.service.save();this.changed();
      this.pollTimer=setInterval(()=>{
        this.recovery.tick();
        this.syncRoute();
        if(this.status==='ready'&&(this.pendingId||this.turns.size)&&!this.changing)this.reconcile().then(()=>this.applyPending()).catch(e=>{if(this.status==='ready'){this.error=publicError(e).message;this.changed();}});
      },1000);
    } catch(e){await this.stop(true);this.status='error';this.error=publicError(e).message;this.changed();throw e;}
  }
  syncRoute(){
    // A later automatic rotation may supersede an auth sync waiting behind an
    // active desktop/IDE turn. Retarget the sync, never treat it as a user choice.
    if(this.pendingId&&this.pendingSource==='route'&&this.router?.profileId)this.pendingId=this.router.profileId;
    if(this.router?.profileId&&this.router.profileId!==this.profileId&&!this.router.active&&!this.turns.size&&!this.pendingId&&!this.changing&&this.status==='ready'&&Date.now()>=(this.syncRetryAt||0)){
      // A failing sync can mean starting Codex to refresh a token; do not repeat it every tick.
      this.pendingId=this.router.profileId;this.pendingSource='route';this.applyPending().catch(()=>{this.syncRetryAt=Date.now()+30000;});
    }
  }
  backendFailed(){this.log('backend_failed');this.recovery.cancel();if(!this.options.sharedRouter)this.router?.cancel();this.status='error';this.error='Codex gateway đã dừng. Mở lại gateway để kết nối.';for(const c of this.clients)c.front.close(1011,'Codex backend stopped');this.changed();}
  async select(id){
    this.service.get(id);if(this.status!=='ready')throw new UserError('Hãy bật gateway trước.', 'GATEWAY_STOPPED');
    this.recovery.cancel(this.recovery.busy?'Bạn đã chọn tài khoản thủ công; đã hủy tự tiếp tục.':null);
    if(this.router){await this.selectRouted(id);return;}
    this.pendingId=id;this.pendingSource='manual';this.error=null;this.changed();await this.applyPending();
  }
  async selectRouted(id){
    // Every model request carries the router's credential, so a choice takes effect
    // from the next model call, exactly like a quota rotation. A step already
    // streaming finishes normally. Native auth follows once this backend is idle.
    if(!this.options.sharedRouter){
      const generation=this.generation,request=++this.selectionRequest;
      const isCurrent=()=>this.generation===generation&&this.selectionRequest===request&&this.status==='ready';
      let bundle;
      try{bundle=await this.bundle(id);}catch(error){if(isCurrent())throw error;return;}
      if(!isCurrent())return;
      if(!personalPlan(bundle.chatgptPlanType))throw new UserError('Bộ định tuyến hiện hỗ trợ tài khoản cá nhân Free, Plus và Pro. Tài khoản tổ chức cần luồng kết nối riêng.', 'GATEWAY_ROUTER_PLAN');
      const from=this.router.profileId;
      if(from!==id){
        // An explicit choice overrides a cooldown; a real quota rejection sets it again.
        const {[id]:_cleared,...cooldowns}=this.service.state.quotaCooldowns||{};this.service.state.quotaCooldowns=cooldowns;
        this.router.select(id);this.service.state.gatewayProfileId=id;this.router.persist('Không lưu được tài khoản đã chọn; phiên hiện tại vẫn dùng tài khoản này.');
        if(this.turns.size||this.router.active)this.recovery.note('selected','Đã chọn tài khoản; lần gọi model tiếp theo sẽ dùng tài khoản này.',from,id);
      }
    }
    this.pendingId=this.router.profileId;this.pendingSource='route';this.error=null;this.changed();await this.applyPending();
  }
  async applyPending(){
    if(!['ready','starting'].includes(this.status)||this.changing||this.refreshFlight||this.turns.size||this.router?.active||!this.pendingId)return;
    if(this.options.sharedRouter&&this.pendingId!==this.router.profileId)return;
    this.changing=true;this.changed();const id=this.pendingId,source=this.pendingSource,generation=this.generation,control=this.control;
    try {
      await this.reconcile();
      if(this.generation!==generation||this.turns.size)return;
      const bundle=await this.bundle(id);
      if(this.generation!==generation||this.pendingId!==id||this.turns.size||!['ready','starting'].includes(this.status))return;
      if(this.router&&!personalPlan(bundle.chatgptPlanType))throw new UserError('Bộ định tuyến hiện hỗ trợ tài khoản cá nhân Free, Plus và Pro. Tài khoản tổ chức cần luồng kết nối riêng.', 'GATEWAY_ROUTER_PLAN');
      await control.request('account/login/start',{type:'chatgptAuthTokens',...bundle});
      if(this.options.verifyAccount){
        const auth=await control.request('getAuthStatus',{includeToken:true,refreshToken:false});
        const hash=value=>crypto.createHash('sha256').update(String(value||'')).digest();
        if(!['chatgpt','chatgptAuthTokens'].includes(auth.authMethod)||!crypto.timingSafeEqual(hash(auth.authToken),hash(bundle.accessToken)))throw new UserError('Chưa xác minh được tài khoản desktop. Giữ hội thoại và kiểm tra lại kết nối.', 'DESKTOP_AUTH_VERIFY');
      }
      if(this.generation!==generation)return;
      this.profileId=id;if(this.pendingId===id&&this.pendingSource===source)this.pendingId=null;
      // Synchronization follows the router. A slow native login must never
      // roll back a newer model-account selection made while it was pending.
      if(!this.options.sharedRouter&&source!=='route')this.router?.select(id);
      this.service.state.gatewayProfileId=source==='route'?this.router.profileId:id;await this.service.save();this.error=null;
    }catch(e){if(this.generation===generation){this.pendingId=null;this.pendingSource=null;this.error=publicError(e).message;if(this.options.verifyAccount&&e.code==='DESKTOP_AUTH_VERIFY'){this.status='error';for(const c of this.clients)c.front.close(1011,'Desktop account verification failed');}}throw e;}
    finally{if(this.generation===generation){this.changing=false;if(!this.pendingId)this.pendingSource=null;this.changed();}}
    if(this.pendingId)await this.applyPending();
  }
  async reconcile(){
    if(this.reconcileFlight)return this.reconcileFlight;
    const generation=this.generation,control=this.control;
    this.reconcileFlight=(async()=>{
      const loaded=await control.request('thread/loaded/list',{limit:500});
      if(!Array.isArray(loaded.data)||loaded.nextCursor)throw new UserError('Chưa kiểm tra được toàn bộ tác vụ Codex. Giữ phiên hiện tại.', 'GATEWAY_TASK_CHECK');
      const status=new Map();
      for(const id of loaded.data){const result=await control.request('thread/read',{threadId:id,includeTurns:false});status.set(id,result.thread?.status?.type);}
      if(this.generation!==generation)return;
      for(const [id,type]of status){
        if(!['idle','active','notLoaded','systemError'].includes(type))throw new UserError('Codex trả về trạng thái tác vụ chưa hỗ trợ.', 'GATEWAY_TASK_CHECK');
        if(type==='active'&&![...this.turns.values()].some(t=>t.threadId===id))this.turns.set('native:'+id,{client:null,threadId:id,turnId:null});
      }
      for(const [key,t]of this.turns){
        const state=status.get(t.threadId);
        if((t.client===null||t.disconnected)&&state!=='active')this.turns.delete(key);
        else if(t.turnId&&['idle','systemError'].includes(state)){this.turns.delete(key);if(this.router)this.knownTurns.delete(t.turnId);}
      }
      this.changed();
    })().finally(()=>{this.reconcileFlight=null;});
    return this.reconcileFlight;
  }
  async bundle(id,force=false){
    // The account lock queues this behind quota reads, so two copies never refresh together.
    return this.service.accessBundle(id,force);
  }
  async serverRequest(method,params){
    if(method!=='account/chatgptAuthTokens/refresh')throw new UserError('Yêu cầu không thuộc bộ quản lý phiên.', 'GATEWAY_REQUEST');
    if(!this.refreshFlight)this.refreshFlight=(async()=>{
      const bundle=await this.bundle(this.profileId,true);
      if(params?.previousAccountId&&params.previousAccountId!==bundle.chatgptAccountId)throw new UserError('Tài khoản làm mới không khớp.', 'IDENTITY_MISMATCH');
      return bundle;
    })().finally(()=>{this.refreshFlight=null;setImmediate(()=>this.applyPending().catch(()=>{}));});
    return this.refreshFlight;
  }
  observe(method,params){
    if(method==='error'){const known=this.knownTurns.get(params.turnId);if(known)known.lastError=params.error;for(const t of this.turns.values())if(t.turnId===params.turnId)t.lastError=params.error;}
    if(method==='turn/completed'){
      const finished=this.knownTurns.get(params.turn?.id)||[...this.turns.values()].find(t=>t.turnId===params.turn?.id);
      for(const [key,t]of this.turns)if(t.turnId===params.turn?.id)this.turns.delete(key);
      this.knownTurns.delete(params.turn?.id);
      if(finished&&!finished.completedObserved){finished.completedObserved=true;this.recovery.complete(finished,params.turn);}
      this.changed();this.applyPending().catch(()=>{});
    }
  }
  async attach(front,initialMessages=[]){
    const c={front,back:null,pending:new Map(),startContexts:new Map(),threadPending:new Map(),auxThreads:new Set(),internal:new Map(),approvals:new Map(),sequence:0};this.clients.add(c);this.changed();
    // Register immediately: extension initialize may arrive while connecting upstream.
    const queue=[...initialMessages];let forwarding=false,queuedBytes=queue.reduce((n,d)=>n+d.length,0);
    front.on('message',data=>{queuedBytes+=data.length;if(queue.length>=100||queuedBytes>MAX_FRAME){front.close(1009);return;}queue.push(data);drain();});
    const drain=()=>{if(!c.back||forwarding)return;forwarding=true;try{while(queue.length){const data=queue.shift();queuedBytes-=data.length;this.fromClient(c,data);}}finally{forwarding=false;}};
    front.on('close',code=>{this.log('client_closed',{kind:c.kind||'other',code,activeTurns:[...this.turns.values()].filter(t=>t.client===c).length});this.clients.delete(c);for(const [id,t]of this.knownTurns)if(t.client===c)this.knownTurns.delete(id);for(const p of c.internal.values())p.reject(new UserError('Client đã ngắt.', 'RECOVERY_DISCONNECTED'));c.internal.clear();if(this.recovery.active?.client===c||this.recovery.queue.some(j=>j.client===c))this.recovery.cancel('Codex đã ngắt kết nối; đã hủy tự tiếp tục.');for(const t of this.turns.values())if(t.client===c)t.disconnected=true;c.back?.terminate();if(this.status==='ready')this.interruptDisconnected(c).catch(()=>{});this.changed();});
    front.on('error',()=>{});
    try{
      c.back=await connect(this.backendUrl,this.backToken);
      if(front.readyState!==WebSocket.OPEN){c.back.terminate();return;}
      c.back.on('message',data=>this.fromBackend(c,data));
      c.back.on('close',()=>front.close(1011,'Codex connection ended'));drain();
    }catch{front.close(1011,'Codex connection failed');}
  }
  clientError(c,id,message){if(id!=null&&c.front.readyState===WebSocket.OPEN)c.front.send(JSON.stringify({id,error:{code:-32000,message}}));}
  fromClient(c,data){
    let m;try{m=JSON.parse(data.toString());}catch{c.front.close(1007);return;}
    if(!m||typeof m!=='object'||Array.isArray(m)||(m.id!=null&&!['string','number'].includes(typeof m.id))||(m.method!=null&&typeof m.method!=='string')){c.front.close(1007);return;}
    if(AUTH_METHODS.has(m.method)){this.clientError(c,m.id,'Manage accounts in PADSwitcher.');return;}
    if(typeof m.id==='string'&&m.id.startsWith('pad-auto-')){this.clientError(c,m.id,'Reserved request ID.');return;}
    if(!m.method&&m.id!=null)c.approvals.delete(m.id);
    if(['turn/start','review/start','turn/steer','turn/interrupt','thread/archive','thread/rollback','thread/resume','thread/compact/start'].includes(m.method))this.recovery.cancelThread(m.params?.threadId);
    // Realtime bypasses the relay. Goal turns use it like any other turn, so only
    // the continuation-based mode without a router has to refuse them.
    if((this.router?/^thread\/(realtime|background)\//:/^thread\/(realtime|goal|background)\//).test(m.method||'')){this.clientError(c,m.id,'Background and realtime sessions are not supported by PADSwitcher gateway.');return;}
    if(m.method==='initialize'){
      if(c.initializeId===undefined&&!c.initializeAccepted&&m.id!=null){
        const name=m.params?.clientInfo?.name;
        c.startup=m.params?._padswitcherStartup===true;
        c.kind=this.options.clientKind||(['jetbrains','desktop'].includes(m.params?._padswitcherClient)?m.params._padswitcherClient:['codex_vscode','codex_vscode_copilot'].includes(name)?'vscode':['codex_cli_rs','codex_cli'].includes(name)?'cli':'other');c.initializeId=m.id;
      }
      m.params={...m.params,capabilities:{...m.params?.capabilities,experimentalApi:true}};
      if(this.options.clientKind==='desktop'){
        c.desktopEnvironment={};
        for(const key of ['CODEX_APP_TOOLS_PIPE_PATH','CODEX_MCP_NODE_PATH']){const value=m.params._padswitcherDesktopEnvironment?.[key];if(typeof value==='string'&&path.isAbsolute(value)&&value.length<=4096&&!value.includes('\0'))c.desktopEnvironment[key]=value;}
        c.desktopToolsReady=!this.desktopTools||!c.desktopEnvironment.CODEX_APP_TOOLS_PIPE_PATH||this.desktopTools.bind(c.desktopEnvironment.CODEX_APP_TOOLS_PIPE_PATH,!this.turns.size);
        c.desktopConfig={};
        for(const key of ['plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled','plugins.code-review@openai-bundled.mcp_servers.code-review.enabled']){const value=m.params._padswitcherDesktopConfig?.[key];if(typeof value==='boolean')c.desktopConfig[key]=value;}
      }
      delete m.params._padswitcherClient;
      delete m.params._padswitcherStartup;
      delete m.params._padswitcherDesktopEnvironment;
      delete m.params._padswitcherDesktopConfig;
    }
    if(m.method==='initialized'){c.initializedReceived=true;c.initialized=!!c.initializeAccepted;this.changed();}
    if(this.router&&['thread/start','thread/resume','thread/fork','turn/start'].includes(m.method)&&m.params?.modelProvider&&m.params.modelProvider!=='openai'){
      this.clientError(c,m.id,'PADSwitcher routes the built-in OpenAI provider. Select OpenAI to use this connection.');return;
    }
    if(this.options.clientKind==='desktop'&&['thread/start','thread/resume','thread/fork'].includes(m.method)){
      if(!c.desktopToolsReady){this.clientError(c,m.id,'Desktop tools are not ready. Reopen desktop through PADSwitcher after the current turn finishes.');return;}
      // Forward desktop policy only. Adding env/enabled under a standalone
      // mcp_servers entry without a transport makes native thread resume fail.
      const config={...c.desktopConfig,...m.params?.config};
      m.params={...m.params,config};
    }
    if(['thread/start','thread/resume','thread/fork'].includes(m.method)&&m.id!=null)c.threadPending.set(m.id,m.params?.ephemeral===true||m.params?.threadSource==='thread_title');
    if(START_METHODS.has(m.method)){
      // A router gives each request its own credential, so account changes never
      // hold up a new turn. Continuation mode swaps the one native login instead.
      if(c.routeChanging||(!this.router&&(this.pendingId||this.changing||this.recovery.busy))||this.status!=='ready'){this.log('turn_rejected',{kind:c.kind||'other',reason:c.routeChanging?'route_changing':this.status!=='ready'?'gateway_'+this.status:'switching'});this.clientError(c,m.id,'PADSwitcher is switching accounts. Wait for the current turn to finish, then retry.');return;}
      if(m.id==null){c.front.close(1007);return;}
      if(c.pending.has(m.id)){this.clientError(c,m.id,'Duplicate active request ID.');return;}
      if(this.knownTurns.size>=256){this.clientError(c,m.id,'Too many tracked turns. Stop and restart the gateway.');return;}
      const key=crypto.randomUUID(),context={client:c,threadId:m.params?.threadId,turnId:null,method:m.method,startParams:this.router?null:continuation(m.params||{}),profileId:this.profileId,auxiliary:c.auxThreads.has(m.params?.threadId)};c.pending.set(m.id,key);c.startContexts.set(m.id,context);this.turns.set(key,context);this.changed();
    }
    if(c.back.readyState===WebSocket.OPEN)c.back.send(JSON.stringify(m));
  }
  fromBackend(c,data){
    let m;try{m=JSON.parse(data.toString());}catch{c.front.close(1007);return;}
    if(m.id!=null&&!m.method&&c.initializeId===m.id){c.initializeAccepted=!m.error;c.initialized=c.initializeAccepted&&(['jetbrains','desktop'].includes(c.kind)||!!c.initializedReceived);delete c.initializeId;this.changed();}
    if(m.id!=null&&!m.method&&c.threadPending.has(m.id)){const auxiliary=c.threadPending.get(m.id);c.threadPending.delete(m.id);if(m.result?.thread?.id&&auxiliary)c.auxThreads.add(m.result.thread.id);}
    if(m.id!=null&&!m.method&&c.internal.has(m.id)){const p=c.internal.get(m.id);c.internal.delete(m.id);if(m.error)p.reject(new UserError('Codex chưa nhận lượt tiếp tục.', 'RECOVERY_START'));else p.resolve(m.result);this.trackStart(c,m);return;}
    if(m.id!=null&&!m.method&&typeof m.id==='string'&&m.id.startsWith('pad-auto-')){this.trackStart(c,m);return;}
    if(m.id!=null&&m.method&&m.method!=='account/chatgptAuthTokens/refresh')c.approvals.set(m.id,m.params?.threadId||null);
    if(m.method==='serverRequest/resolved')c.approvals.delete(m.params?.requestId);
    if(m.method==='account/chatgptAuthTokens/refresh'&&m.id!=null){this.serverRequest(m.method,m.params).then(result=>{if(c.back.readyState===WebSocket.OPEN)c.back.send(JSON.stringify({id:m.id,result}));},()=>{if(c.back.readyState===WebSocket.OPEN)c.back.send(JSON.stringify({id:m.id,error:{code:-32000,message:'Reauthenticate this profile in PADSwitcher.'}}));});return;}
    this.trackStart(c,m);
    if(m.method==='turn/started'){
      const id=m.params?.turn?.id;
      const pending=[...this.turns.values()].find(t=>t.client===c&&!t.turnId&&(t.threadId===m.params?.threadId||!t.threadId));
      if(pending){pending.turnId=id;pending.threadId=m.params?.threadId;this.knownTurns.set(id,pending);}
      else if(id&&![...this.turns.values()].some(t=>t.turnId===id))this.turns.set(crypto.randomUUID(),this.knownTurns.get(id)||{client:c,threadId:m.params?.threadId,turnId:id});
      this.changed();
    }
    this.observe(m.method,m.params||{});
    if(c.front.readyState===WebSocket.OPEN)c.front.send(data.toString());
  }
  trackStart(c,m){
    if(m.id!=null&&!m.method&&c.pending.has(m.id)){
      const key=c.pending.get(m.id);c.pending.delete(m.id);const t=c.startContexts.get(m.id)||this.turns.get(key);c.startContexts.delete(m.id);
      if(m.error){this.turns.delete(key);this.changed();this.applyPending().catch(()=>{});}
      else if(t){t.turnId=m.result?.turn?.id||t.turnId;t.threadId=m.result?.reviewThreadId||m.result?.threadId||t.threadId;if(t.turnId)this.knownTurns.set(t.turnId,t);}
    }
  }
  startContinuation(job,params){
    if(this.router)throw new UserError('Request routing never creates an additional continuation turn.', 'GATEWAY_CONTINUATION_DISABLED');
    const c=job.client,id='pad-auto-'+crypto.randomUUID(),key=crypto.randomUUID();
    const context={client:c,threadId:params.threadId,turnId:null,method:'turn/start',startParams:params,profileId:this.profileId,attempted:job.attempted};c.pending.set(id,key);c.startContexts.set(id,context);this.turns.set(key,context);this.changed();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{c.internal.delete(id);context.noAutoRecovery=true;reject(new UserError('Chưa xác định được lượt tiếp tục. Không gửi lại tự động.', 'RECOVERY_TIMEOUT'));},25000);
      c.internal.set(id,{resolve:r=>{clearTimeout(timer);resolve(r);},reject:e=>{clearTimeout(timer);reject(e);}});
      c.back.send(JSON.stringify({id,method:'turn/start',params}));
    });
  }
  async interruptDisconnected(c){
    const lost=[...this.turns.entries()].filter(([,t])=>t.client===c);
    for(const [key,t]of lost){
      // Reconciliation releases this record once native reports the thread inactive.
      if(!t.threadId||!t.turnId){if(!this.router){this.error='Một kết nối mất khi yêu cầu chưa xác định trạng thái. Dừng gateway trước khi chuyển tài khoản.';this.changed();}continue;}
      try{
        await this.control.request('turn/interrupt',{threadId:t.threadId,turnId:t.turnId});
        for(let i=0;i<40;i++){
          const result=await this.control.request('thread/read',{threadId:t.threadId,includeTurns:true});
          const turn=result.thread?.turns?.find(x=>x.id===t.turnId);
          if(turn&&turn.status!=='inProgress'){this.turns.delete(key);break;}await pause(250);
        }
      }catch{if(!this.router)this.error='Chưa xác định được trạng thái yêu cầu sau khi mất kết nối.';}
    }
    this.changed();await this.applyPending();
  }
  async stop(force=false){
    if(!force&&this.status==='ready')await this.reconcile();
    if(this.turns.size&&!force)throw new UserError('Codex còn yêu cầu đang chạy. Dừng hoặc chờ hoàn tất trước khi tắt gateway.', 'GATEWAY_ACTIVE');
    if(this.status!=='stopped')this.log('gateway_stopping',{reason:force?'forced':'requested',activeTurns:this.turns.size});
    clearInterval(this.pollTimer);this.pollTimer=null;
    this.recovery.cancel();
    this.generation++;this.status='stopping';this.pendingId=null;this.changed();
    if(!this.options.sharedRouter)await this.router?.stop();this.router=null;
    for(const c of this.clients){c.front.terminate();c.back?.terminate();}this.clients.clear();this.control?.close();this.control=null;
    if(this.wss)await new Promise(r=>this.wss.close(r));this.wss=null;
    if(this.http)await new Promise(r=>this.http.close(r));this.http=null;
    if(this.backend&&this.backend.exitCode===null){const ended=new Promise(r=>this.backend.once('close',r));this.backend.kill();await Promise.race([ended,pause(3000)]);}this.backend=null;
    this.desktopTools?.stop();this.desktopTools=null;
    this.turns.clear();this.knownTurns.clear();this.profileId=null;this.pendingId=null;this.pendingSource=null;this.changing=false;this.status='stopped';
    for(const file of ['connection.json','client-capability','backend-capability'])await fs.unlink(path.join(this.root,file)).catch(()=>{});
    this.changed();
  }
}
module.exports={Gateway,validBearer,START_METHODS};
