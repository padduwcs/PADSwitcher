'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, clipboard } = require('electron');
const path = require('node:path');
const { ProfileService } = require('./core/service.cjs');
const { KaggleService, notebookRef } = require('./core/kaggle.cjs');
const { createQuotaRefresher } = require('./core/quota-refresh.cjs');
const { GatewayHub } = require('./core/gateway-hub.cjs');
const { Integration } = require('./core/integration.cjs');
const { JetBrainsIntegration } = require('./core/jetbrains.cjs');
const { DesktopIntegration } = require('./core/desktop.cjs');
const { syncManagerLauncher } = require('./core/manager-launcher.cjs');
const { Updater, RELEASE_PAGE, CHECK_INTERVAL } = require('./core/updater.cjs');
const { UserError, publicError } = require('./core/errors.cjs');
let window, service, kaggle, gateway, integration, jetbrains, desktop, updater, tray, timer, kaggleTimer, integrationTimer, updateTimer, integrationFlight, quitting = false, shutdown = false;
let uiLocale='vi';
const text=(vi,en)=>uiLocale==='en'?en:vi;
function updateTray() {
  if(!tray)return;
  tray.setToolTip(text('PADSwitcher — quản lý phiên Codex','PADSwitcher — Codex account manager'));
  tray.setContextMenu(Menu.buildFromTemplate([{label:text('Mở PADSwitcher','Open PADSwitcher'),click:()=>{if(window.isMinimized())window.restore();window.show();window.focus();}},{type:'separator'},{label:text('Thoát PADSwitcher','Quit PADSwitcher'),click:()=>app.quit()}]));
}
if(process.env.PADSWITCHER_APPDATA_DIR){if(!path.isAbsolute(process.env.PADSWITCHER_APPDATA_DIR))throw Error('PADSWITCHER_APPDATA_DIR must be absolute.');app.setPath('appData',process.env.PADSWITCHER_APPDATA_DIR);app.setPath('userData',path.join(process.env.PADSWITCHER_APPDATA_DIR,'PADSwitcher'));}
const rendererFile = path.join(__dirname,'renderer','index.html');
const trustedRenderer = require('./core/renderer-origin.cjs').rendererOrigin(rendererFile);
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance',(_event,argv) => { if (window && !argv.includes('--background')) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
  app.whenReady().then(start).catch(() => { dialog.showErrorBox('PADSwitcher','Không thể khởi động an toàn. Giữ nguyên thư mục dữ liệu và kiểm tra quyền truy cập Windows.'); app.quit(); });
}
async function openAuth(url) {
  let parsed; try { parsed = new URL(url); } catch { throw new UserError('Đường dẫn đăng nhập không hợp lệ.', 'LOGIN_URL'); }
  if (parsed.protocol !== 'https:' || !['auth.openai.com','chatgpt.com'].includes(parsed.hostname) || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) throw new UserError('Chỉ mở trang đăng nhập chính thức của OpenAI.', 'LOGIN_URL');
  await shell.openExternal(parsed.href);
}
const portableExecutable=()=>app.isPackaged?process.env.PORTABLE_EXECUTABLE_FILE||null:null;
function updateLauncher() {
  const executable=app.isPackaged?portableExecutable()||process.execPath:null;
  return syncManagerLauncher(service,executable).catch(()=>{}); // Only a convenience: never fail the action.
}
async function start() {
  service = new ProfileService(path.join(app.getPath('appData'),'PADSwitcher','data'));
  await service.init();
  kaggle = new KaggleService(service.root);
  try{await kaggle.init();}catch(error){kaggle.initError=publicError(error);}
  service.kaggle = kaggle;
  kaggle.on('change',()=>service.changed());
  updater=new Updater({current:app.getVersion(),executable:portableExecutable(),root:service.root,platform:service.platform,onChange:()=>service.changed()});service.updater=updater;
  gateway=new GatewayHub(service);integration=new Integration(service);jetbrains=new JetBrainsIntegration(service);desktop=new DesktopIntegration(service,gateway);await desktop.init();
  const checkIntegration=(freshDesktop=false)=>integrationFlight||(integrationFlight=(async()=>{const [next,jb,dt]=await Promise.all([integration.status(),jetbrains.status(),desktop.status({fresh:freshDesktop})]);if(JSON.stringify(service.vscode)!==JSON.stringify(next)||JSON.stringify(service.jetbrains)!==JSON.stringify(jb)||JSON.stringify(service.desktopStatus)!==JSON.stringify(dt)){service.vscode=next;service.jetbrains=jb;service.desktopStatus=dt;service.changed();}})().finally(()=>{integrationFlight=null;}));
  await checkIntegration();
  window = new BrowserWindow({ width: 1260, height: 840, minWidth: 1000, minHeight: 680, title: 'PADSwitcher', icon:path.join(__dirname,'assets','padswitcher.ico'), backgroundColor:'#F6F8FB', autoHideMenuBar:true, show:false, webPreferences: { preload:path.join(__dirname,'preload.cjs'), nodeIntegration:false, contextIsolation:true, sandbox:true, webSecurity:true, devTools:!app.isPackaged } });
  window.webContents.setWindowOpenHandler(() => ({ action:'deny' }));
  window.webContents.on('will-navigate',(event,url) => { if (!trustedRenderer.accept(url)) event.preventDefault(); });
  window.webContents.session.setPermissionRequestHandler((_webContents,_permission,callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.webRequest.onBeforeRequest({ urls:['http://*/*','https://*/*','ws://*/*','wss://*/*'] },(_details,callback) => callback({cancel:true}));
  const publish = state => { if (!window?.isDestroyed()) window.webContents.send('pad:state',state); };
  service.on('change',publish);
  const codexActive=()=>gateway.turns.size>0||gateway.all().some(g=>g.router?.inferring>0);
  let installingUpdate=false;
  ipcMain.handle('pad:action',async (event,command,args = {}) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !trustedRenderer.accept(event.senderFrame.url)) return { ok:false,error:{message:'Nguồn yêu cầu không hợp lệ.',code:'INVALID_ORIGIN'} };
    try {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new UserError('Yêu cầu không hợp lệ.', 'INVALID_REQUEST');
      if(['vi','en'].includes(args.locale)&&uiLocale!==args.locale){uiLocale=args.locale;updateTray();}
      let result;
      switch(command) {
        case 'kaggleAdd': result=await kaggle.add(args);break;
        case 'kaggleEdit': await kaggle.edit(args);break;
        case 'kaggleReorder': await kaggle.reorder(args.ids);break;
        case 'kaggleRemove': await kaggle.remove(args.id);break;
        case 'kaggleRefresh': await kaggle.refresh(args.id);break;
        case 'kaggleRefreshAll': await kaggle.refreshAll();break;
        case 'kaggleNotebooksMore': await kaggle.notebooksMore(args.id);break;
        case 'kaggleLaunch': await kaggle.launch(args.id,uiLocale);break;
        case 'kaggleTerminalStatus': result=await kaggle.terminalStatus();break;
        case 'kaggleTerminalConfigure': result=await kaggle.terminalConfigure(args.enabled);break;
        case 'kaggleTerminalCopy': clipboard.writeText(await kaggle.terminalCommand(args.id));break;
        case 'kaggleSettings': await kaggle.settings(args);break;
        case 'kaggleTools': result=await kaggle.checkTools(true);break;
        case 'kaggleWatch': await kaggle.watch(args.id,args.ref,args.remove===true);break;
        case 'kaggleSetupCopy': {
          const tool=await kaggle.checkTools();
          const python=tool.executable||kaggle.state.settings.pythonPath;
          clipboard.writeText(require('./core/kaggle-setup.cjs').installCommand({root:kaggle.root,python,custom:kaggle.state.settings.pythonPath}));break;
        }
        case 'kaggleOpen': {
          const urls={settings:'https://www.kaggle.com/settings',docs:'https://github.com/Kaggle/kaggle-cli',python:'https://www.python.org/downloads/windows/'};
          const url=args.ref?'https://www.kaggle.com/code/'+notebookRef(args.ref):urls[args.kind];
          if(!url)throw new UserError('Đường dẫn Kaggle không hợp lệ.','KAGGLE_REF');
          await shell.openExternal(url);break;
        }
        case 'state': result = service.view(); break;
        case 'import': result = await service.importCurrent(args.label); break;
        case 'add': result = await service.addAccount(args.label,openAuth,args.device === true,args.id || null,device => window.webContents.send('pad:device',device)); break;
        case 'cancelLogin': service.cancelLogin(); break;
        case 'recoverLogin': result = await service.recoverLogin(); break;
        case 'refresh': result = await service.refresh(args.id); break;
        case 'refreshAll': result = await service.refreshAll(); break;
        case 'sayHi': if (typeof args.id !== 'string') throw new UserError('Không tìm thấy hồ sơ.', 'PROFILE_MISSING'); result = service.sayHi.start(args.id); break;
        case 'sayHiAll': result = service.sayHi.start(); break;
        case 'sayHiStop': service.sayHi.stop(); break;
        case 'sayHiDismiss': service.sayHi.dismiss(); break;
        case 'prepareReset': result = await service.prepareReset(args.id,args.creditId ?? null); break;
        case 'consumeReset': result = await service.consumeReset(args.id,args.key,args.confirmed); break;
        case 'switch': result = await service.switchDesktop(args.id); break;
        case 'restore': result = await service.restoreDesktop(); break;
        case 'launch': result = await service.launchCli(args.id,args.resume === true); break;
        case 'gateway': await gateway.start(args.id,args.scope);await updateLauncher(); break;
        case 'clientRoute': result=await gateway.configure(args);break;
        case 'autoSwitchSettings': await service.autoSwitchSettings(args);break;
        case 'cancelRecovery': gateway.route(args.scope)?.recovery.cancel('Đã hủy các lượt tự tiếp tục đang chờ.');gateway.changed();break;
        case 'stopGateway': await gateway.stop();service.state.gatewayEnabled=false;await service.save();await updateLauncher();break;
        case 'forceStopGateway': {
          const answer=await dialog.showMessageBox(window,{type:'warning',buttons:[text('Giữ gateway','Keep connected'),text('Dừng và ngắt các lượt đang chạy','Disconnect and interrupt active turns')],defaultId:0,cancelId:0,message:text('Dừng toàn bộ gateway?','Disconnect all Codex sessions?'),detail:text('Các kết nối CLI/extension và lượt Codex đang chạy qua PADSwitcher sẽ bị ngắt. Thao tác này không đóng VS Code.','CLI/extension connections and Codex turns through PADSwitcher will be interrupted. VS Code stays open.')});
          if(answer.response===1){await gateway.stop(true);service.state.gatewayEnabled=false;await service.save();await updateLauncher();}break;
        }
        case 'configureVSCode': await integration.configure(gateway.helper);await checkIntegration();break;
        case 'restoreVSCode': await integration.restore();await checkIntegration();break;
        case 'configureJetBrains': result=await service.exclusive(()=>jetbrains.configure(gateway.helper));await checkIntegration();break;
        case 'restoreJetBrains': await service.exclusive(()=>jetbrains.restore());await checkIntegration();break;
        case 'desktopLaunch': result=await desktop.launch(args.id);await checkIntegration();break;
        case 'desktopDisconnect': await desktop.disconnect();await checkIntegration();break;
        case 'desktopHome': await desktop.setHome(args.home);await checkIntegration();break;
        case 'copyCLI': {
          if(gateway.status!=='ready')throw new UserError('Bật gateway trước.', 'GATEWAY_STOPPED');
          clipboard.writeText('& "'+gateway.helper.replace(/"/g,'""')+'"');break;
        }
        case 'launchGateway': {
          if(gateway.status!=='ready')throw new UserError('Bật gateway trước.', 'GATEWAY_STOPPED');
          const {spawn}=require('node:child_process');
          const script='Set-Location -LiteralPath $env:PADSWITCHER_WORKSPACE; & $env:PADSWITCHER_HELPER';
          const env={...process.env,PADSWITCHER_HELPER:gateway.helper,PADSWITCHER_WORKSPACE:service.state.settings.workspace};
          const outer="Start-Process -WindowStyle Normal -FilePath $env:PADSWITCHER_POWERSHELL -ArgumentList @('-NoLogo','-NoProfile','-NoExit','-EncodedCommand',$env:PADSWITCHER_SCRIPT)";
          env.PADSWITCHER_SCRIPT=Buffer.from(script,'utf16le').toString('base64');env.PADSWITCHER_POWERSHELL=service.platform.powershell;
          const child=spawn(service.platform.powershell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(outer,'utf16le').toString('base64')],{env,stdio:'ignore',windowsHide:true});
          await new Promise((r,j)=>{child.once('error',j);child.once('close',code=>code===0?r():j(new UserError('Không mở được terminal.', 'CLI_START')));});break;
        }
        case 'updateCheck': result = await updater.check(); break;
        case 'updateDownload': result = await updater.download(); break;
        case 'updateCancel': updater.cancel(); break;
        case 'updateInstall': {
          if(codexActive())throw new UserError('Chờ các lượt Codex hoàn tất rồi cài bản cập nhật.', 'UPDATE_ACTIVE_TURNS');
          if(installingUpdate||shutdown||service.foregroundBusy||service.sayHi.flight||gateway.flight||desktop.flight||kaggle.editing)throw new UserError('Thao tác đang hoàn tất. Hãy thử cài bản cập nhật sau.', 'BUSY');
          installingUpdate=true;
          try{await updater.install();}finally{installingUpdate=false;}
          setImmediate(()=>app.quit());break;
        }
        case 'openRelease': await shell.openExternal(RELEASE_PAGE); break;
        case 'edit': result = await service.edit(args.id,args.label,args.notes); break;
        case 'reorderProfiles': await service.reorderProfiles(args.ids); break;
        case 'remove': result = await service.remove(args.id); break;
        case 'listTrash': result = await service.listTrash(); break;
        case 'restoreProfile': result = await service.restoreProfile(args.id); break;
        case 'settings': result = await service.settings(args); break;
        case 'diagnostics': result = await service.diagnostics(); break;
        case 'pick': {
          if (!['codexPath','workspace','desktopHome','kaggleWorkspace','kagglePython','desktopCodexHome'].includes(args.kind)) throw new UserError('Loại đường dẫn không hợp lệ.');
          const executable=['codexPath','kagglePython'].includes(args.kind);
          const selected = await dialog.showOpenDialog(window,{ title: args.kind === 'kagglePython' ? text('Chọn Python 3.11+ (python.exe)','Choose Python 3.11+ (python.exe)') : executable ? text('Chọn codex.exe chính thức','Choose official codex.exe') : text('Chọn thư mục','Choose folder'), properties: executable ? ['openFile'] : ['openDirectory'], ...(executable ? { filters:[{name:'Executable',extensions:['exe']}] } : {}) });
          result = selected.canceled ? null : selected.filePaths[0]; break;
        }
        case 'openData': await shell.openPath(service.root); break;
        case 'openDesktop': {
          const executable = await service.executable();
          // Invoke the supported launcher, without credentials or environment overrides.
          const { spawn } = require('node:child_process');
          const child = spawn(executable,['app',service.state.settings.workspace],{ windowsHide:true,stdio:'ignore',detached:true });
          await new Promise((resolve,reject) => { child.once('spawn',resolve); child.once('error',reject); }); child.unref(); break;
        }
        default: throw new UserError('Thao tác chưa được hỗ trợ.', 'UNKNOWN_ACTION');
      }
      return { ok:true,result,state:service.view() };
    } catch(error) { return { ok:false,error:publicError(error),state:service.view() }; }
  });
  await window.loadFile(rendererFile);
  try{tray=new Tray(path.join(__dirname,'assets','padswitcher.ico'));tray.setToolTip('PADSwitcher — quản lý phiên Codex');}catch{tray=null;}
  // Opened by the helper for a waiting Codex client: stay in the tray.
  if(!tray||!process.argv.includes('--background'))window.show();
  const showWindow=()=>{if(window.isMinimized())window.restore();window.show();window.focus();};
  tray?.on('double-click',showWindow);
  updateTray();
  if(service.state.gatewayEnabled&&service.state.profiles.some(p=>p.id===service.state.gatewayProfileId)){
    await gateway.start(service.state.gatewayProfileId).catch(error=>{if(!window.isDestroyed())window.webContents.send('pad:refresh-error',publicError(error));});
    await updateLauncher();
  }
  const refreshQuota = createQuotaRefresher(service);
  const refresh = reason => { refreshQuota(reason).catch(error => {
    if (!window?.isDestroyed()) window.webContents.send('pad:refresh-error',publicError(error));
  }); };
  refresh('startup');
  window.on('focus',() => refresh('focus'));
  window.on('focus',()=>checkIntegration(true));
  integrationTimer=setInterval(()=>checkIntegration(),3000);
  timer = setInterval(() => refresh('periodic'), 60 * 1000);
  const refreshKaggle=()=>{if(kaggle.state.settings.autoRefresh)kaggle.refreshAll(true).catch(error=>{if(!window?.isDestroyed())window.webContents.send('pad:refresh-error',publicError(error));});};
  refreshKaggle(); kaggleTimer=setInterval(refreshKaggle,120000);
  const checkUpdate=()=>{if(service.state.settings.autoUpdate)updater.check();};
  setTimeout(checkUpdate,15000); updateTimer=setInterval(checkUpdate,CHECK_INTERVAL);
  window.on('close',event => {
    if (quitting) return;
    if(tray&&['ready','starting'].includes(gateway.status)){event.preventDefault();window.hide();return;}
    if ((service.foregroundBusy && !service.login)||desktop.flight||kaggle.editing) { event.preventDefault(); dialog.showMessageBox(window,{type:'info',message:text('Thao tác đang hoàn tất','Operation in progress'),detail:text('Hãy chờ lưu tài khoản xong trước khi đóng PADSwitcher.','Wait for the account operation to finish before closing PADSwitcher.')}); return; }
    if (service.running.size) {
      const response = dialog.showMessageBoxSync(window,{type:'question',buttons:['Giữ PADSwitcher mở','Đóng trình quản lý'],defaultId:0,cancelId:0,message:'CLI vẫn đang chạy',detail:'Nếu đóng trình quản lý, các cửa sổ CLI tiếp tục chạy. Phiên riêng sẽ được mã hóa lại khi đóng CLI bình thường; mở PADSwitcher lại để kiểm tra trạng thái sau đó.'});
      if (response === 0) { event.preventDefault(); return; }
    }
    if (service.login) { event.preventDefault(); service.cancelLogin(); const wait = setInterval(() => { if (!service.login) { clearInterval(wait); quitting = true; window.close(); } },100); }
  });
  app.on('window-all-closed',() => { clearInterval(timer); clearInterval(integrationTimer); clearInterval(kaggleTimer); clearInterval(updateTimer); app.quit(); });
  app.on('before-quit',event => {
    if(quitting)return;
    if(service?.foregroundBusy||desktop?.flight||kaggle?.editing){event.preventDefault();if(service.login)service.cancelLogin();return;}
    if(codexActive()){event.preventDefault();window.show();dialog.showMessageBox(window,{type:'info',message:text('Codex còn lượt đang chạy','Codex has active turns'),detail:text('Chờ hoàn tất hoặc chọn Dừng gateway trong PADSwitcher trước khi thoát.','Wait for completion or disconnect Codex in PADSwitcher before quitting.')});return;}
    if(service.busy||service.sayHi.flight||gateway.status!=='stopped'||kaggle.flights.size||kaggle.toolFlight||kaggle.saveFlight){
      event.preventDefault();if(shutdown)return;shutdown=true;
      gateway.stop().then(()=>{
        clearInterval(timer);clearInterval(kaggleTimer);clearInterval(integrationTimer);clearInterval(updateTimer);
        return Promise.all([service.close(),kaggle.shutdown()]);
      }).then(()=>{quitting=true;tray?.destroy();app.quit();},error=>{shutdown=false;window.show();dialog.showMessageBox(window,{type:'info',message:publicError(error).message});});
    }else{quitting=true;clearInterval(timer);tray?.destroy();}
  });
}
