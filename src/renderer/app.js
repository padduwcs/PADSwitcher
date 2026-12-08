'use strict';
const $ = selector => document.querySelector(selector);
const e = value => String(value ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let state, selectedId = null, page = 'services', privacy = localStorage.getItem('pad-hide-email') === '1', modalSubmit;
let accountScope=localStorage.getItem('pad-account-scope')||'shared',renderQueued=false,focusCard=null;
let accountCards;
// Each action tracks itself: only its own button waits, never the whole window.
const running=new Map(),runKey=(command,args={})=>command+':'+(args.id||args.scope||'');
const isRunning=(command,id='')=>running.has(command+':'+id);
function mark(selector,busy){const el=$(selector);if(!el)return;if(busy)el.disabled=true;el.classList.toggle('is-loading',!!busy);el.setAttribute('aria-busy',String(!!busy));}
if(!['shared','vscode','jetbrains','cli'].includes(accountScope))accountScope='shared';
const scopeName=k=>({shared:'Dùng chung',vscode:'VS Code',jetbrains:'JetBrains',cli:'CLI'}[k]);
const gatewayForScope=()=>accountScope==='shared'?state?.gateway:state?.gateway?.scopes?.[accountScope]||state?.gateway;
const policyForScope=()=>accountScope==='shared'?state?.autoSwitch:state?.gateway?.scopes?.[accountScope]?.autoSwitch||state?.autoSwitch;
const api = window.pad;
const ui = window.padUI;
function toast(message,error = false) {
  const el = document.createElement('div'); el.className = `toast${error ? ' error' : ''}`;
  const text = document.createElement('span'); text.textContent = ui.t(message); el.append(text);
  const close = document.createElement('button'); close.textContent = '×'; close.setAttribute('aria-label','Đóng thông báo'); close.onclick = () => el.remove(); el.append(close);
  $('#toasts').append(el); ui.apply(el); setTimeout(() => el.remove(),error ? 25000 : 7000);
}
async function call(command,args = {},success = null) {
  const key=runKey(command,args),tracked=!['state','pick'].includes(command);
  if(tracked){running.set(key,(running.get(key)||0)+1);if(state)render();}
  try {
    const response = await api.action(command,{...args,locale:ui.language});
    if (response.state) { state = response.state; render(); }
    if (!response.ok) { if (response.error.code !== 'CANCELLED') toast(ui.error(response.error),true); return null; }
    if (success) toast(success);
    return response;
  } catch { toast('Không kết nối được PADSwitcher. Hãy mở lại ứng dụng.',true); return null; }
  finally { if(tracked){const left=running.get(key)-1;if(left)running.set(key,left);else running.delete(key);if(state)render();} }
}
function time(value) {
  const date = new Date(value); if (!Number.isFinite(date.getTime())) return 'Chưa xác định';
  return new Intl.DateTimeFormat(ui.language === 'en' ? 'en-GB' : 'vi-VN',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Bangkok'}).format(date);
}
function windowName(w) {
  if (w.windowDurationMins >= 10080) return `${Math.round(w.windowDurationMins/10080)} tuần`;
  if (w.windowDurationMins >= 1440) return `${Math.round(w.windowDurationMins/1440)} ngày`;
  if (w.windowDurationMins >= 60) return `${Math.round(w.windowDurationMins/60*10)/10} giờ`;
  return w.windowDurationMins ? `${w.windowDurationMins} phút` : w.kind === 'primary' ? 'Giới hạn chính' : 'Giới hạn bổ sung';
}
function windows(p) { return (p.quota || []).flatMap(b => (b.windows || []).map(w => ({...w,bucket:b.name,bucketId:b.id}))); }
function stale(p) { const fetched = Date.parse(p.quotaAt); return p.status !== 'ready' || !Number.isFinite(fetched) || Date.now() - fetched > 10 * 60000 || windows(p).some(w => w.resetsAt && w.resetsAt * 1000 <= Date.now()); }
function quotaAge(p) {
  const fetched = Date.parse(p.quotaAt); if (!Number.isFinite(fetched)) return 'Chưa cập nhật';
  const minutes = Math.max(0,Math.floor((Date.now()-fetched)/60000));
  return minutes < 1 ? 'Cập nhật vừa xong' : minutes < 60 ? `Cập nhật ${minutes} phút trước` : minutes < 1440 ? `Cập nhật ${Math.floor(minutes/60)} giờ trước` : `Cập nhật ${Math.floor(minutes/1440)} ngày trước`;
}
function quotaKnown(p) { return p.status === 'ready' && windows(p).length && !stale(p); }
function initials(p) { return (p.label || 'P').split(/\s+/).slice(0,2).map(s => s[0]).join('').toUpperCase(); }
function email(p) { return privacy && p.email ? '••••••@••••••' : p.email || 'Tài khoản ChatGPT'; }
function planName(plan) { const map = { plus:'Plus',pro:'Pro',free:'Free',team:'Team',business:'Business',enterprise:'Enterprise',edu:'Edu',go:'Go' }; return map[plan] || plan || 'ChatGPT'; }
function badge(p) {
  if(gatewayForScope()?.pendingId===p.id)return '<span class="badge error">Chờ lượt xong</span>';
  if(gatewayForScope()?.profileId===p.id&&gatewayForScope()?.status==='ready')return '<span class="badge active">Đang dùng</span>';
  if (p.running) return '<span class="badge active">CLI đang mở</span>';
  if (p.status === 'reauth') return '<span class="badge error">Cần đăng nhập</span>';
  if (p.status === 'error') return '<span class="badge error">Chưa cập nhật</span>';
  return `<span class="badge">${e(planName(p.plan))}</span>`;
}
function progress(w,mini = false) {
  const used = Math.max(0,Math.min(100,Number(w.usedPercent) || 0)), remaining = 100-used;
  return `<div class="${mini ? 'mini-quota' : 'quota-window'}"><div class="quota-label"><span>${e(ui.t(windowName(w)))}${!mini && w.bucketId !== 'codex' ? ' · '+e(w.bucket) : ''}</span><b>${Math.round(remaining)}<span class="quota-unit">%</span></b></div><div class="progress${remaining <= 10 ? ' low' : ''}"><progress max="100" value="${remaining}" aria-label="${e(ui.t(windowName(w)))}: ${Math.round(remaining)}% ${ui.language==='en'?'remaining':'còn lại'}"></progress></div>${!mini ? `<div class="quota-reset">${w.resetsAt ? (ui.language==='en'?'Resets ':'Đặt lại ')+e(time(w.resetsAt*1000)) : ui.t('Chưa có thời gian đặt lại')}</div>` : ''}</div>`;
}
function render() {
  if (!state) return;
  if (window.padReorder?.dragging) { renderQueued=true; return; }
  renderQueued=false;
  $('#account-scope').value=accountScope;
  $('#account-target').classList.toggle('hidden',!state.gateway?.scopes||!state.profiles.length);
  const own=accountScope!=='shared'&&state.clientRoutes?.[accountScope]?.mode==='private';
  $('#account-target-hint').textContent=own?'Tài khoản và tự đổi riêng cho kết nối này.':'Áp dụng cho các kết nối đang dùng chung.';
  $('#account-target').title=ui.t($('#account-target-hint').textContent);
  $('#total').textContent = state.profiles.length; $('#list-count').textContent = state.profiles.length;
  const known = state.profiles.filter(quotaKnown), available = known.filter(p => windows(p).every(w => w.usedPercent < 100));
  $('#available').textContent = known.length ? available.length : '—';
  $('#available-caption').textContent = known.length ? `${known.length}/${state.profiles.length} hồ sơ có dữ liệu mới` : 'Cập nhật để xem trạng thái';
  const active = state.profiles.find(p => p.id===gatewayForScope()?.profileId);
  $('#active-name').textContent = active?.label || 'Chưa chọn tài khoản'; $('#active-caption').textContent = active ? email(active) : 'Chọn tài khoản để bắt đầu';
  $('#privacy').textContent = privacy ? 'Hiện email' : 'Ẩn email'; $('#privacy').setAttribute('aria-pressed',String(privacy));
  const times = state.profiles.filter(p => p.quotaAt).map(p => new Date(p.quotaAt).getTime()).filter(Number.isFinite);
  $('#last-update').textContent = state.busy ? 'Đang xử lý…' : times.length ? 'Cập nhật gần nhất '+time(Math.max(...times)) : 'Chưa có dữ liệu quota';
  $('#recovery-banner').classList.toggle('hidden',!state.recoveryPending);
  $('#empty').classList.toggle('hidden',state.profiles.length > 0);
  for(const selector of ['.session-grid','.toolbar','.list-heading'])$(selector).classList.toggle('hidden',!state.profiles.length);
  const query = $('#search').value.toLowerCase().trim();
  const profiles = state.profiles.filter(p => `${p.label} ${p.email} ${p.notes}`.toLowerCase().includes(query));
  if (!profiles.some(p => p.id === selectedId)) selectedId = profiles.find(p=>p.id===state.gateway?.profileId)?.id || profiles[0]?.id || null;
  $('#account-layout').classList.toggle('hidden',!profiles.length);
  $('#no-results').classList.toggle('hidden',!state.profiles.length || profiles.length > 0);
  const list=$('#account-list');
  const focused=list.contains(document.activeElement)?document.activeElement.dataset.id:null;
  const cards=profiles.map(p => `<button class="account-card${p.id === selectedId ? ' selected' : ''}" data-id="${e(p.id)}" ${query?'':`data-reorder-id="${e(p.id)}" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"`} aria-pressed="${p.id === selectedId}"><div class="card-head"><span class="drag-grip" aria-hidden="true"></span><div class="avatar">${e(initials(p))}</div><div class="card-identity" data-literal><strong>${e(p.label)}</strong><small>${e(email(p))}</small></div>${p.refreshing?'<span class="card-sync" role="img" aria-label="Đang cập nhật"></span>':''}${badge(p)}</div><div class="card-quota">${windows(p).length ? windows(p).slice(0,2).map(w => progress(w,true)).join('') : '<span class="quota-unavailable">Cập nhật để xem quota</span>'}</div><div class="timestamp${stale(p) ? ' stale' : ' fresh'}">${e(quotaAge(p))}${p.quotaAt && stale(p) ? ' · Dữ liệu cũ' : ''}</div></button>`).join('');
  if(cards!==accountCards){
    accountCards=cards;list.innerHTML=cards;
    for(const card of list.children)card.onclick=()=>{selectedId=card.dataset.id;render();list.querySelector('.account-card.selected')?.focus({preventScroll:true});};
  }
  $('#reorder-hint').classList.toggle('hidden',state.profiles.length<2||!!query);
  const nextFocus=focusCard||focused;
  if(nextFocus){[...list.children].find(card=>card.dataset.id===nextFocus)?.focus({preventScroll:true});focusCard=null;}
  const p = state.profiles.find(p => p.id === selectedId); renderDetail(p);
  const g=gatewayForScope()||{status:'stopped'};
  renderConnectionStatus(state.gateway||g);
  renderRoutes();
  $('#shared-auto-status').textContent='Tự chuyển khi hết quota: '+(state.autoSwitch?.enabled?'Bật':'Tắt');
  const desktop=state.desktop||{},desktopProfile=state.profiles.find(p=>p.id===desktop.profileId);
  $('.desktop-card').classList.remove('hidden');
  $('#desktop-state').textContent=desktop.connected?(desktop.pendingId?'Đang chờ đổi tài khoản':'Đang kết nối'):desktop.launching?'Đang mở desktop…':desktop.configuration==='configured'?'Chờ desktop':'Chưa kết nối';
  $('#desktop-next').textContent=desktop.lastError||(desktop.connected?'Codex desktop đang dùng '+(desktopProfile?.label||'tài khoản đã chọn')+'.':!desktop.available?'Cài ChatGPT/Codex desktop chính thức để kết nối.':desktop.running?'Lưu công việc và thoát hẳn desktop trước lần kết nối đầu tiên.':'Mở desktop qua PADSwitcher rồi mở lại hội thoại Codex cũ.');
  if(ui.language==='en'&&desktop.connected&&!desktop.lastError)$('#desktop-next').textContent='Codex desktop is using '+(desktopProfile?.label||'the selected account')+'.';
  $('#desktop-home-value').textContent=desktop.home||'';
  $('#open-desktop-connected').disabled=desktop.launching||!desktop.available||!state.gateway?.profileId||!!desktop.connected;
  const desktopOpen=!!(desktop.running||desktop.connected);
  $('#disconnect-desktop').disabled=desktop.launching||desktopOpen||desktop.configuration!=='configured';
  $('#desktop-home-pick').disabled=desktop.launching||desktopOpen;
  $('#desktop-disconnect-blocked').classList.toggle('hidden',!desktopOpen||desktop.configuration!=='configured');
  mark('#open-desktop-connected',desktop.launching);mark('#disconnect-desktop',isRunning('desktopDisconnect'));

  $('#gateway-status').textContent=({stopped:'Chưa bật kết nối',starting:'Đang khởi động Codex…',ready:'Đã kết nối Codex',stopping:'Đang dừng…',error:'Kết nối cần khởi động lại'}[g.status]||g.status);
  const pending=state.profiles.find(x=>x.id===g.pendingId);
  $('#gateway-detail').textContent=g.lastError|| (g.status==='ready'?`${g.clients} kết nối · ${g.activeTurns} lượt đang chạy${pending?' · Sẽ dùng '+pending.label+' khi lượt hiện tại xong':''}`:'Chọn tài khoản bên dưới → Dùng tài khoản này.');
  if(ui.language==='en'&&g.status==='ready'&&!g.lastError)$('#gateway-detail').textContent=`${g.clients} connections · ${g.activeTurns} active turns${pending?' · Switching to '+pending.label+' after the current turn':''}`;
  $('#gateway-detail').classList.toggle('hidden',!g.lastError&&!pending);
  $('#connection-dot').className='status-dot '+(g.status==='ready'?'ready':g.status==='error'?'error':'');
  $('.gateway-panel').classList.toggle('problem',g.status==='error');
  $('#connection-state').textContent=g.status==='ready'?'Đang kết nối':'Chưa sẵn sàng';
  $('#connection-state').classList.toggle('active',g.status==='ready');
  $('#connection-hint').textContent=g.status==='ready'?`Đang dùng ${active?.label||'tài khoản đã chọn'}. Chọn cách bạn dùng Codex bên dưới.`:g.lastError||'Chọn một tài khoản trong trang Tài khoản để bật kết nối.';
  $('#connection-hint').classList.toggle('hidden',g.status==='ready'&&!g.lastError);
  for(const id of ['connect-vscode','connect-jetbrains','copy-cli','open-gateway-cli'])$('#'+id).disabled=g.status!=='ready';
  $('#connect-jetbrains').disabled||=!!state.gateway?.connected?.jetbrains;
  $('#restore-jetbrains').disabled=state.jetbrains?.configuration!=='configured';
  $('#stop-gateway').disabled=['stopped','starting','stopping'].includes(g.status);
  for(const [selector,command]of [['#connect-vscode','configureVSCode'],['#connect-jetbrains','configureJetBrains'],['#restore-jetbrains','restoreJetBrains'],['#restore-vscode','restoreVSCode'],['#open-gateway-cli','launchGateway']])mark(selector,isRunning(command));
  mark('#stop-gateway',isRunning('stopGateway')||isRunning('forceStopGateway'));
  const recovery=g.recovery||{},policy=policyForScope()||{enabled:false,order:[]};
  $('#recovery-title').textContent='Tự chuyển khi hết quota: '+(policy.enabled?'Bật':'Tắt');
  $('#configure-auto').setAttribute('aria-label','Thiết lập tự đổi khi hết quota: '+(policy.enabled?'đang bật':'đang tắt'));
  $('#recovery-detail').textContent=recovery.message||(policy.enabled?`${policy.order.length} tài khoản theo thứ tự ưu tiên. Thử lại lần gọi bị hết quota.`:state.profiles.length<2?'Thêm một tài khoản dự phòng để bật tự đổi.':'Chọn tài khoản dự phòng để công việc tiếp tục.');
  $('.recovery-panel').classList.toggle('enabled',policy.enabled);
  $('#recovery-detail').classList.remove('hidden');
  $('#cancel-recovery').disabled=!(recovery.queued||recovery.active);$('#recovery-history').disabled=!recovery.events?.length;
  $('#recovery-history').classList.toggle('hidden',!recovery.events?.length);
  $('#cancel-recovery').classList.toggle('hidden',!(recovery.queued||recovery.active));
  $('#add-account').disabled=!!state.login;
  for(const id of ['import-current','empty-import'])mark('#'+id,isRunning('import'));
  for(const id of ['import-current','empty-import'])if(!isRunning('import'))$('#'+id).disabled=false;
  const refreshingAll=isRunning('refreshAll');
  $('#refresh-all').disabled=!state.profiles.length;$('#refresh-all').classList.toggle('is-refreshing',refreshingAll);mark('#refresh-all',refreshingAll);
  $('#check-system').disabled=false;mark('#check-system',isRunning('diagnostics'));
  $('#recover-login').disabled=false;mark('#recover-login',isRunning('recoverLogin'));
  $('#say-hi-all').disabled = !!state.sayHi?.active || !state.profiles.length;
  renderSayHi();
  renderUpdate();
  $('#restore').disabled = !state.canRestore;
  $('#login-bar').classList.toggle('hidden',!state.login);
  if (!state.login) $('#login-detail').textContent = 'Chọn đúng tài khoản trên trình duyệt. Phiên hiện tại vẫn được giữ.';
  if (!$('#settings-form').dataset.dirty) fillSettings();
  window.padKaggleUI.render(state.kaggle, state.settings.workspace);
  window.padServicesUI.render(state,page);
  syncAppearance(); ui.apply();
}
function renderDetail(p) {
  if (!p) { $('#detail').innerHTML = ''; return; }
  const previous=$('#detail').dataset.profileId===p.id?new Set([...$('#detail').querySelectorAll('details[open]')].map(el=>el.id)):new Set();
  $('#detail').dataset.profileId=p.id;
  const disabled = '';
  const switching=isRunning('gateway',p.id),refreshing=p.refreshing||isRunning('refresh',p.id);
  const current=gatewayForScope()?.profileId===p.id&&gatewayForScope()?.status==='ready'&&!gatewayForScope()?.pendingId&&!gatewayForScope()?.recovery?.active&&!gatewayForScope()?.recovery?.queued;
  $('#detail').innerHTML = `
    <div class="detail-top"><div class="detail-profile"><div class="avatar">${e(initials(p))}</div><div data-literal><h2>${e(p.label)}</h2><p>${e(email(p))}</p></div></div><div class="detail-meta"><span class="badge">${e(planName(p.plan))}</span></div></div>
    <div class="detail-body">
      <div class="detail-label quota-title"><span>Quota còn lại</span><span class="timestamp${stale(p) ? ' stale' : ' fresh'}">${e(quotaAge(p))}${p.quotaAt&&stale(p)?' · Dữ liệu cũ':''}</span></div>
      ${p.lastError ? `<div class="inline-error">${e(ui.error({message:p.lastError,code:p.status==='reauth'?'AUTH_INVALID':'QUOTA_REFRESH'}))}</div>` : ''}
      <div class="detail-quotas">${windows(p).length ? windows(p).map(w => progress(w)).join('') : '<p class="field-help">Chưa có dữ liệu quota.</p>'}</div>
      <div class="detail-actions"><button class="button primary${switching?' is-loading':''}" id="use-gateway" ${current||switching||['starting','stopping'].includes(gatewayForScope()?.status)?'disabled':''}>${current?'Đang sử dụng':'Dùng tài khoản này'}</button><button class="button secondary" id="say-hi-one" ${state.sayHi?.active?'disabled':''} title="Gửi một lời chào ngắn để bắt đầu chu kỳ quota sớm."><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5a8 8 0 0 1-8 8H4l-1 2v-10a8 8 0 0 1 8-8h1a8 8 0 0 1 8 8Z"/><path d="M7 11.5h.01M11.5 11.5h.01M16 11.5h.01"/></svg><span>Say hi</span></button></div>
      <p class="field-help say-hi-hint">Say hi tiêu hao một ít quota.</p>
      ${resetPanel(p,disabled)}
      <details class="detail-management" id="profile-management" ${previous.has('profile-management')?'open':''}><summary>Tùy chọn tài khoản</summary><div class="detail-bottom"><button class="button ghost" id="edit-profile" ${disabled}>Sửa tên</button><button class="button ghost" id="reauth-profile" ${state.login?'disabled':''}>Đăng nhập lại</button><button class="button ghost danger-text" id="remove-profile">Xóa</button></div><button class="button ghost refresh-detail${refreshing?' is-loading':''}" id="refresh-one" ${refreshing?'disabled':''}>Làm mới quota tài khoản này</button>${p.notes ? `<p class="detail-note" data-literal>${e(p.notes)}</p>` : ''}
      <details class="legacy-actions" id="profile-legacy" ${previous.has('profile-legacy')?'open':''}><summary>Nâng cao</summary><p class="field-help">${ui.language==='en'?'Source: Codex service':'Nguồn: dịch vụ Codex'}${p.quotaAt?' · '+e(time(p.quotaAt)):''}. ${windows(p).map(w=>e(ui.t(windowName(w)))+': '+Math.round(w.usedPercent)+(ui.language==='en'?'% used':'% đã dùng')).join(' · ')}. ${ui.language==='en'?'The options below do not support auto-switching.':'Các cách dùng bên dưới không hỗ trợ tự đổi.'}</p><button class="button secondary" id="use-desktop" ${p.desktopActive ? 'disabled' : ''}>${p.desktopActive ? 'Phiên dùng chung hiện tại' : 'Đổi phiên chung · cần đóng Codex'}</button><div class="cli-actions"><button class="button secondary" id="launch-cli" ${p.running ? 'disabled' : ''}>${p.running ? 'CLI riêng đang mở' : 'Mở CLI riêng'}</button><button class="button secondary" id="resume-cli" ${p.running ? 'disabled' : ''}>Tiếp tục CLI riêng</button></div></details></details>
    </div>`;
  document.querySelectorAll('[data-reset-credit]').forEach(button => button.onclick = () => resetModal(p,button.dataset.resetCredit || null));
  $('#use-gateway').onclick = async()=>{
    const scope=accountScope;
    if(!await call('gateway',{id:p.id,scope}))return;
    const g=scope==='shared'?state.gateway:state.gateway?.scopes?.[scope];
    if(g?.pendingId===p.id)toast('Sẽ chuyển khi lượt đang chạy hoàn tất.');
    else if(g?.profileId===p.id)toast(g.activeTurns?'Đã chuyển sang '+p.label+'. Lần gọi model tiếp theo sẽ dùng tài khoản này.':'Đang dùng '+p.label+'.');
  };
  if(state.platform==='unix'){
    $('#use-desktop').textContent='Dùng trong Codex desktop';
    $('#use-desktop').disabled=state.desktop?.launching||!state.desktop?.available;
    $('#profile-legacy .field-help').textContent=ui.language==='en'?'Desktop uses the shared account and supports auto-switching. Private CLI sessions stay separate.':'Desktop dùng tài khoản chung và hỗ trợ tự đổi. CLI riêng giữ lựa chọn độc lập.';
    $('#use-desktop').onclick=()=>desktopLaunchDialog(p.id);
  }else $('#use-desktop').onclick = () => showModal('Dùng cho desktop',`<p>Chuyển sang <span class="confirm-name" data-literal>${e(p.label)}</span>.</p><p class="field-help">Kết thúc tác vụ và thoát Codex/ChatGPT cùng IDE đang dùng Codex trước khi chuyển. Phiên trước được lưu để khôi phục; lịch sử và cấu hình được giữ nguyên.</p>`,async () => { closeModal(); const response = await call('switch',{id:p.id},'Đã đổi phiên. Mở lại desktop và kiểm tra tài khoản đang hiển thị.'); if (response) showModal('Đã chuyển phiên', '<p>Mở Codex desktop để tiếp tục. Kiểm tra tên tài khoản trong ứng dụng trước khi gửi yêu cầu mới.</p>',async () => { closeModal(); await call('openDesktop'); },'Mở Codex desktop'); },'Chuyển tài khoản');
  $('#launch-cli').onclick = () => call('launch',{id:p.id},'Đã mở CLI. Đóng cửa sổ CLI khi xong để khóa lại phiên.');
  $('#resume-cli').onclick = () => call('launch',{id:p.id,resume:true},'Đã mở bộ chọn hội thoại CLI.');
  $('#refresh-one').onclick = () => call('refresh',{id:p.id},'Đã cập nhật quota.');
  $('#say-hi-one').onclick = () => call('sayHi',{id:p.id});
  if (state.sayHi?.active && (state.sayHi.activeProfileId===p.id || state.sayHi.rows.some(r=>r.id===p.id&&r.status==='queued'))) {
    for (const id of ['reauth-profile','remove-profile']) { $('#'+id).disabled=true; $('#'+id).title=ui.t('Chờ Say hi hoàn tất trước khi thay phiên tài khoản này.'); }
  }
  $('#edit-profile').onclick = () => showModal('Sửa hồ sơ',`<label for="profile-label">Tên dễ nhớ</label><input id="profile-label" type="text" maxlength="80" required value="${e(p.label)}"><label for="profile-notes">Ghi chú</label><textarea id="profile-notes" maxlength="500">${e(p.notes)}</textarea>`,async () => { const label = $('#profile-label').value, notes = $('#profile-notes').value; closeModal(); await call('edit',{id:p.id,label,notes},'Đã lưu hồ sơ.'); },'Lưu thay đổi');
  $('#reauth-profile').onclick = () => accountModal(p);
  $('#remove-profile').onclick = () => showModal('Xóa khỏi danh sách?',`<p>Hồ sơ <span class="confirm-name">${e(p.label)}</span> sẽ được chuyển vào thư mục trash trên máy. Tài khoản OpenAI vẫn giữ nguyên.</p><p class="field-help">Không thể xóa hồ sơ đang dùng cho desktop hoặc đang mở CLI.</p>`,async () => { closeModal(); await call('remove',{id:p.id},'Đã chuyển hồ sơ vào trash.'); },'Xóa hồ sơ');
}
const UPDATE_LABELS={available:'Tải về',downloading:'Hủy tải',ready:'Cài đặt và khởi động lại'};
function renderUpdate() {
  const u=state.update||{status:'idle',supported:false},v=u.version;
  const lines={checking:'Đang kiểm tra bản mới…',current:'Bạn đang dùng bản mới nhất.',available:'Có bản mới '+v+'.',downloading:'Đang tải '+v+' · '+u.progress+'%',ready:'Đã tải '+v+'. Sẵn sàng cài đặt.'};
  $('#update-status').textContent='PADSwitcher '+(u.current||state.version||'')+(lines[u.status]?' · '+ui.t(lines[u.status]):'');
  const action=u.supported||u.status!=='available'?UPDATE_LABELS[u.status]:'Mở trang phát hành';
  $('#update-action').classList.toggle('hidden',!action);if(action)$('#update-action').textContent=ui.t(action);
  const waiting=u.status==='ready'&&!!state.gateway?.activeTurns;
  $('#update-action').disabled=waiting;
  $('#update-check').disabled=['checking','downloading'].includes(u.status);mark('#update-check',u.status==='checking');
  $('#update-progress').classList.toggle('hidden',u.status!=='downloading');$('#update-progress').value=u.progress||0;
  $('#update-error').classList.toggle('hidden',!u.error&&!waiting);$('#update-error').textContent=u.error?ui.error({message:u.error}):waiting?ui.t('Chờ các lượt Codex hoàn tất rồi cài bản cập nhật.'):'';
  const notes=u.notes?.[ui.language]||'';$('#update-notes').classList.toggle('hidden',!notes);$('#update-notes-text').textContent=notes;
  $('#update-pill').classList.toggle('hidden',!['available','downloading','ready'].includes(u.status));
  if(v)$('#update-pill').textContent=u.status==='ready'?ui.t('Cài bản '+v):ui.t('Có bản '+v);
  $('#auto-update').checked=state.settings.autoUpdate!==false;
}
function installUpdate(){
  showModal('Cài đặt bản cập nhật?',`<p>PADSwitcher sẽ đóng rồi tự mở bản ${e(state.update.version)}. Shortcut của bạn được chuyển sang bản mới; bản cũ vẫn nằm trên máy.</p><p class="field-help">Mở lại kết nối Codex nếu ứng dụng yêu cầu sau khi cập nhật.</p>`,async()=>{closeModal();await call('updateInstall');},'Cài đặt và khởi động lại');
}
$('#update-check').onclick=async()=>{const r=await call('updateCheck');if(r&&r.result?.status==='current')toast('Bạn đang dùng bản mới nhất.');};
$('#update-action').onclick=()=>{
  const status=state.update?.status;
  if(status==='ready')installUpdate();else if(status==='downloading')call('updateCancel');
  else if(status==='available')call(state.update.supported?'updateDownload':'openRelease');
};
$('#auto-update').onchange=()=>call('settings',{autoUpdate:$('#auto-update').checked});
function renderSayHi() {
  const job=state.sayHi||{rows:[]},rows=job.rows||[];
  $('#say-hi-panel').classList.toggle('hidden',!rows.length);
  if (!rows.length) return;
  const done=rows.filter(r=>!['queued','sending'].includes(r.status)).length;
  const sent=rows.filter(r=>r.status==='sent').length;
  $('#say-hi-summary').textContent=job.active
    ? (ui.language==='en'?`Say hi · ${done}/${rows.length} processed${job.stopping?' · Stopping after this turn':''}`:`Say hi · Đã xử lý ${done}/${rows.length}${job.stopping?' · Sẽ dừng sau lượt này':''}`)
    : (ui.language==='en'?`Say hi · ${sent}/${rows.length} sent`:`Say hi · Đã gửi ${sent}/${rows.length}`);
  $('#say-hi-progress').max=rows.length;$('#say-hi-progress').value=done;
  $('#say-hi-stop').classList.toggle('hidden',!job.active);$('#say-hi-stop').disabled=!!job.stopping;
  $('#say-hi-dismiss').classList.toggle('hidden',!!job.active);
  const names={queued:'Đang chờ',sending:'Đang say hi…',sent:'Đã say hi',skipped:'Đã bỏ qua',failed:'Chưa gửi được',uncertain:'Chưa rõ kết quả',cancelled:'Đã dừng'};
  $('#say-hi-rows').innerHTML=rows.map(r=>{
    const p=state.profiles.find(p=>p.id===r.id);
    const reset=p&&r.status==='sent'&&r.quotaRefreshed?windows(p).find(w=>w.bucketId==='codex'&&w.kind==='primary')?.resetsAt:null;
    return `<div class="say-hi-row ${r.status}"><strong data-literal>${e(r.label)}</strong><div><span>${e(ui.t(names[r.status]||r.status))}</span>${r.sentAt?`<small data-literal>${e(time(r.sentAt))}</small>`:''}${r.error?`<p data-literal>${e(ui.error(r.error))}</p>`:r.status==='sent'?`<p>${e(reset?ui.t('Đặt lại '+time(reset*1000)):ui.t('Chưa có thời gian đặt lại'))}</p>`:''}</div></div>`;
  }).join('');
}
function renderConnectionStatus(g) {
  const live=g.status==='ready'&&(g.connected?.vscode||0)>0,configured=state.vscode?.configuration==='configured',unknown=!state.vscode||state.vscode.configuration==='unknown';
  const status=live?'VS Code · Đang kết nối':unknown?'VS Code · Chưa rõ cấu hình':!configured?'VS Code · Chưa thiết lập':g.status!=='ready'?'VS Code · Kết nối đã dừng':'VS Code · Chờ extension';
  $('#vscode-status').textContent=status;
  $('#vscode-dot').className='status-dot '+(live?'ready':configured?'waiting':'');
  $('#vscode-pill').classList.toggle('connected',live);
  $('#vscode-pill').title=live?'Extension đã kết nối qua PADSwitcher.':'Mở trang Kết nối để kiểm tra VS Code.';
  $('#vscode-config').textContent=unknown?'Không đọc được cấu hình':configured?'Đã thiết lập':'Chưa thiết lập';
  $('#vscode-config').className=configured?'status-good':'status-waiting';
  $('#vscode-live').textContent=live?'Đang kết nối':g.status!=='ready'?'Kết nối đã dừng':'Chưa kết nối';
  $('#vscode-live').className=live?'status-good':'status-waiting';
  $('#vscode-next').textContent=live?'':unknown?'Kiểm tra settings.json của VS Code rồi mở lại PADSwitcher.':!configured?'Bấm Thiết lập VS Code rồi Reload Window một lần.':g.status!=='ready'?'Chọn tài khoản → Dùng tài khoản này để bật kết nối.':!state.vscode.helperPresent?'Chọn tài khoản để tạo lại cầu nối, rồi Reload Window.':'Mở extension Codex. Nếu vẫn chưa kết nối, lưu công việc rồi chạy Developer: Reload Window.';
  $('#vscode-next').classList.toggle('hidden',live);
  $('#vscode-config').title='Kiểm tra cài đặt User của VS Code bản thường, hồ sơ mặc định.';
  const cli=g.status==='ready'?(g.connected?.cli||0):0;
  $('#cli-status').textContent=cli?ui.language==='en'?`${cli} CLI connections`:`${cli} CLI đang kết nối`:'Chưa có CLI kết nối';
  $('#cli-dot').className='status-dot '+(cli?'ready':'');
  const jb=g.status==='ready'&&(g.connected?.jetbrains||0)>0,setup=state.jetbrains?.configuration==='configured';
  $('#jetbrains-config').textContent=state.jetbrains?.configuration==='unknown'?'Không đọc được cấu hình':setup?'Đã thiết lập':'Chưa thiết lập';
  $('#jetbrains-config').className=setup?'status-good':'status-waiting';
  $('#jetbrains-live').textContent=jb?'Đang kết nối':g.status!=='ready'?'Kết nối đã dừng':'Chưa kết nối';
  $('#jetbrains-live').className=jb?'status-good':'status-waiting';
  $('#jetbrains-next').textContent=jb?'':!setup?'Thiết lập rồi chọn Codex · PADSwitcher trong AI Chat.':!state.jetbrains.runtimePresent?'Bấm Thiết lập JetBrains để sửa runtime bị thiếu.':g.status!=='ready'?'Chọn tài khoản → Dùng tài khoản này để bật kết nối.':'Chọn Codex · PADSwitcher và mở chat mới. Nếu chưa thấy agent, mở lại IDE.';
  $('#jetbrains-next').classList.toggle('hidden',jb);
}
function renderRoutes(){
  for(const scope of ['vscode','jetbrains','cli']){
    const g=state.gateway?.scopes?.[scope]||state.gateway,own=state.clientRoutes?.[scope]?.mode==='private';
    const p=state.profiles.find(p=>p.id===g?.profileId),next=state.profiles.find(p=>p.id===g?.pendingId);
    $('#route-'+scope).dataset.literal='';
    $('#route-'+scope).textContent=ui.t(own?'Tài khoản riêng':'Dùng chung')+' · '+(next?ui.t('Chờ lượt xong')+': '+next.label:p?.label||ui.t('Chưa chọn tài khoản'));
    $('#route-'+scope).title=g?.lastError||'';
    document.querySelector('[data-route="'+scope+'"]').disabled=state.gateway?.routingBusy||state.gateway?.status!=='ready';
  }
}
function routeModal(scope){
  const config=state.clientRoutes?.[scope]||{mode:'shared'},g=state.gateway?.scopes?.[scope]||state.gateway;
  showModal(ui.t('Tài khoản cho')+' '+scopeName(scope),`<label for="route-mode">Chế độ</label><select id="route-mode"><option value="shared" ${config.mode==='shared'?'selected':''}>Dùng chung</option><option value="private" ${config.mode==='private'?'selected':''}>Tài khoản riêng</option></select><div id="route-profile-field"><label for="route-profile">Tài khoản</label><select id="route-profile">${state.profiles.map(p=>`<option value="${e(p.id)}" ${p.id===(g?.profileId||selectedId)?'selected':''} data-literal>${e(p.label)}</option>`).join('')}</select></div><p class="field-help">Đổi chế độ khi không có lượt đang chạy. Sau đó Reload Window trong VS Code, mở lại chat JetBrains hoặc CLI một lần. Những lần đổi tài khoản tiếp theo không cần mở lại.</p><p class="field-help">Tài khoản riêng có danh sách tự đổi riêng. Chọn kết nối ở trang Tài khoản để thiết lập.</p>`,async()=>{
    const mode=$('#route-mode').value,profileId=$('#route-profile').value;
    const r=await call('clientRoute',{scope,mode,profileId});if(!r)return;
    accountScope=mode==='private'?scope:'shared';localStorage.setItem('pad-account-scope',accountScope);closeModal();render();
    if(r.result?.reconnect)toast('Đã đổi chế độ. Mở lại kết nối này một lần để áp dụng.');
  },'Lưu thiết lập');
  const update=()=>$('#route-profile-field').classList.toggle('hidden',$('#route-mode').value==='shared');$('#route-mode').onchange=update;update();
}
function resetPanel(p,disabled) {
  const summary=p.resetCredits, pending=p.resetAttempt?.status==='pending';
  const credits=(summary?.credits||[]).filter(c=>c.status==='available');
  return `<section class="reset-panel" aria-label="Lượt reset"><div class="reset-heading"><div><span class="reset-icon" aria-hidden="true">↺</span><span>Lượt reset</span><b>${summary ? e(summary.availableCount) : '—'}</b></div>${pending || summary?.availableCount > 0 ? `<button class="button reset-button" data-reset-credit="" ${disabled}>${pending?'Kiểm tra reset':'Dùng reset'}<span aria-hidden="true">↗</span></button>` : ''}</div>
    ${pending?'<p class="reset-note">Lần reset đang chờ xác định kết quả.</p>':!summary?'<p class="reset-note">Chưa có dữ liệu</p>':!summary.availableCount?'<p class="reset-note">Không có lượt reset</p>':`<details class="reset-list" id="reset-list" ${document.querySelector('#reset-list')?.open?'open':''}><summary>Xem lượt reset</summary>${credits.length?credits.map(c=>`<div class="reset-row"><div><strong>${e(c.title || 'Reset')}</strong><small>${c.expiresAt?'Hết hạn '+e(time(c.expiresAt*1000)):'Không có hạn dùng'}</small></div><button class="button ghost" data-reset-credit="${e(c.id)}" ${disabled || (c.resetType!=='codexRateLimits'||c.expiresAt&&c.expiresAt*1000<=Date.now()?'disabled':'')}>Dùng reset</button></div>`).join(''):'<p class="reset-note">Chỉ biết số lượt; Codex chưa cung cấp chi tiết.</p>'}${summary.availableCount>credits.length&&credits.length?`<p class="reset-note">${e(ui.language==='en'?`${summary.availableCount-credits.length} more resets available.`:`Còn ${summary.availableCount-credits.length} lượt khác.`)}</p>`:''}</details>`}
  </section>`;
}
async function resetModal(p,creditId) {
  const response=await call('prepareReset',{id:p.id,creditId}); if(!response)return;
  const attempt=response.result;
  showModal(attempt.retry?'Kiểm tra lần reset trước?':'Dùng một lượt reset?',`<div class="reset-confirm-account" data-literal><div class="avatar">${e(initials(p))}</div><div><strong>${e(p.label)}</strong><p>${e(email(p))}</p></div></div><p>${attempt.retry?'Lần trước chưa rõ kết quả. Kiểm tra lại với cùng mã yêu cầu để tránh dùng thêm lượt.':'Một lần dùng sẽ tiêu thụ 1 lượt reset của tài khoản này.'}</p><p class="field-help">Reset không tự chạy lại lượt hội thoại đã dừng.</p>`,async()=>{
    // Keep the modal and its bound account/key during the request. Never retry
    // automatically; an uncertain result is retried explicitly with the same key.
    const result=await call('consumeReset',{id:p.id,key:attempt.key,confirmed:true});
    if(!result)return;
    closeModal();
    toast(({reset:'Reset đã dùng. Quay lại Codex và nhắn tiếp tục nếu cần.',alreadyRedeemed:'Lần reset này đã hoàn tất trước đó. Không dùng thêm lượt.',nothingToReset:'Chưa có giới hạn nào đủ điều kiện reset.',noCredit:'Tài khoản không còn lượt reset.'})[result.result.outcome]);
    if(!result.result.quotaRefreshed)toast('Kết quả đã có; cần làm mới quota.');
  },attempt.retry?'Kiểm tra reset':'Xác nhận dùng reset');
}
function syncAppearance() {
  $('#language-toggle').textContent=ui.language==='vi'?'EN':'VI';
  $('#language-select').value=ui.language;$('#theme-select').value=ui.theme;
  $('#theme-toggle').setAttribute('aria-pressed',String(ui.theme==='dark'));
}
function changeAppearance(kind,value) {
  if(kind==='language')ui.setLanguage(value);else ui.setTheme(value);
  syncAppearance();render();ui.apply();
  if(kind==='language')call('state'); // Keep native dialogs and tray in sync.
}
$('#language-toggle').onclick=()=>changeAppearance('language',ui.language==='vi'?'en':'vi');
$('#theme-toggle').onclick=()=>changeAppearance('theme',ui.theme==='light'?'dark':'light');
$('#language-select').onchange=event=>changeAppearance('language',event.target.value);
$('#theme-select').onchange=event=>changeAppearance('theme',event.target.value);
syncAppearance();
document.addEventListener('DOMContentLoaded',()=>ui.apply());
function showModal(title,body,submit,button = 'Tiếp tục') {
  $('#modal-title').textContent = title; $('#modal-body').innerHTML = body; $('#modal-submit').textContent = button; $('#modal-submit').disabled = false; modalSubmit = submit;
  ui.apply($('#modal')); $('#modal').showModal(); $('#modal-body input')?.focus();
}
function clearModalSecrets() { document.querySelectorAll('#modal-body input[type=password]').forEach(input => { input.value = ''; }); }
function closeModal() { clearModalSecrets(); $('#modal').close(); modalSubmit = null; }
$('#modal').addEventListener('cancel',clearModalSecrets);
$('#modal').addEventListener('cancel',event=>{if(modalSubmit&&$('#modal-submit').disabled)event.preventDefault();});
$('#modal').addEventListener('close',clearModalSecrets);
function accountModal(p = null) {
  showModal(p ? 'Đăng nhập lại' : 'Thêm tài khoản',`<p>Trình duyệt sẽ mở trang đăng nhập chính thức của OpenAI. Chọn ${p ? `<span class="confirm-name">${e(email(p))}</span>` : 'tài khoản bạn muốn thêm'}.</p>${p ? '' : '<label for="profile-label">Tên dễ nhớ (tùy chọn)</label><input id="profile-label" type="text" maxlength="80" placeholder="Ví dụ: Cá nhân · Plus">'}<label class="check-label"><input type="checkbox" id="device-login"> Dùng mã thiết bị nếu đăng nhập trình duyệt lỗi</label><p class="field-help">PADSwitcher không nhận mật khẩu. Mã thiết bị cần được bật trong cài đặt bảo mật ChatGPT.</p>`,async () => {
    const args = { label:p?.label || $('#profile-label').value, device:$('#device-login').checked, id:p?.id || null };
    closeModal(); const response = await call('add',args,'Đã lưu phiên đăng nhập được mã hóa.');
    if (response) { selectedId = response.result; render(); await call('refresh',{id:selectedId}); }
  },'Mở trang OpenAI');
}
function fillSettings() {
  if (!state) return;
  for (const key of ['workspace','desktopHome','codexPath']) $('#'+key).value = state.settings[key];
  $('#autoRefresh').checked = state.settings.autoRefresh;
}
function navigate(next) {
  if(!document.getElementById(next+'-page')?.classList.contains('page'))return;
  page = next;
  document.querySelectorAll('.page').forEach(el => el.classList.toggle('hidden',el.id !== next+'-page'));
  const topPage=window.padServicesUI.serviceFor(next)?'services':next;
  document.querySelectorAll('.nav').forEach(el => {el.classList.toggle('active',el.dataset.page === topPage);if(el.dataset.page===topPage)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});
  window.padServicesUI.context(next);
  if (next === 'codex-settings'&&!$('#settings-form').dataset.dirty) fillSettings();
  ui.apply();
  document.documentElement.scrollTop=0;
  if(next==='kaggle')window.padKaggleUI.layout();
  document.querySelector('#'+next+'-page h1')?.focus({preventScroll:true});
}
document.addEventListener('click',event=>{const button=event.target.closest('button[data-page]');if(button&&!button.disabled)navigate(button.dataset.page);});
document.querySelectorAll('[data-help-service]').forEach(button=>button.onclick=()=>{
  const service=button.dataset.helpService;
  document.querySelectorAll('[data-help-service]').forEach(item=>{item.classList.toggle('active',item===button);item.setAttribute('aria-pressed',String(item===button));});
  for(const id of ['codex','kaggle'])$('#help-'+id).classList.toggle('hidden',id!==service);
});
$('#search').oninput = render;
$('#privacy').onclick = () => { privacy = !privacy; localStorage.setItem('pad-hide-email',privacy ? '1' : '0'); $('.account-menu').open=false; render(); };
$('#add-account').onclick = () => accountModal();
const importCurrent = async () => { const response = await call('import',{},'Đã lưu tài khoản hiện tại.'); if (response) { selectedId = response.result; render(); await call('refresh',{id:selectedId}); } };
$('#import-current').onclick = () => { $('.account-menu').open=false; return importCurrent(); }; $('#empty-import').onclick = importCurrent;
document.addEventListener('click',event=>{const menu=$('.account-menu');if(menu.open&&!menu.contains(event.target))menu.open=false;});
document.addEventListener('keydown',event=>{const menu=$('.account-menu');if(event.key==='Escape'&&menu.open){menu.open=false;menu.querySelector('summary').focus();}});
$('#refresh-all').onclick = async () => { const response = await call('refreshAll'); if (response) toast(state.profiles.some(p => p.lastError) ? 'Đã cập nhật các hồ sơ có thể kết nối. Xem chi tiết hồ sơ bị lỗi.' : 'Đã cập nhật quota các tài khoản.'); };
$('#say-hi-all').onclick = () => call('sayHiAll');
$('#say-hi-stop').onclick = () => call('sayHiStop');
$('#say-hi-dismiss').onclick = () => call('sayHiDismiss');
$('#modal-close').onclick = closeModal; $('#modal-cancel').onclick = closeModal;
$('#modal-form').onsubmit = async event => { event.preventDefault(); if (modalSubmit&&!$('#modal-submit').disabled) { const submit = modalSubmit; $('#modal-submit').disabled = true; $('#modal-close').disabled=true; $('#modal-cancel').disabled=true; try { await submit(); } finally { $('#modal-submit').disabled = false; $('#modal-close').disabled=false; $('#modal-cancel').disabled=false; } } };
$('#cancel-login').onclick = () => call('cancelLogin');
document.querySelectorAll('[data-pick]').forEach(button => button.onclick = async () => { const response = await call('pick',{kind:button.dataset.pick}); if (response?.result) { $('#'+button.dataset.pick).value = response.result; $('#settings-form').dataset.dirty = '1'; } });
$('#autoRefresh').onchange = () => { $('#settings-form').dataset.dirty = '1'; };
$('#settings-form').onsubmit = async event => { event.preventDefault(); const result = await call('settings',{ workspace:$('#workspace').value,desktopHome:$('#desktopHome').value,codexPath:$('#codexPath').value,autoRefresh:$('#autoRefresh').checked },'Đã lưu cài đặt.'); if (result) { delete $('#settings-form').dataset.dirty; fillSettings(); } };
function usageDiagnostics(info) {
  if(!info.modelUsage?.length)return '';
  const en=ui.language==='en',names={shared:en?'Shared connection':'Kết nối chung',vscode:'VS Code',jetbrains:'JetBrains',cli:'CLI'};
  const rows=info.modelUsage.map(v=>{const cache=v.inputTokens?Math.round(v.cachedInputTokens/v.inputTokens*100)+'%':'—';return `<p data-literal><b>${e(names[v.scope]||v.scope)}</b><br>${en?'Client requests':'Yêu cầu từ client'}: ${e(v.requests)} · ${en?'Upstream attempts':'Lần gửi tới model'}: ${e(v.attempts)}<br>${en?'Quota retries':'Thử tài khoản khác vì quota'}: ${e(v.quotaRetries)} · ${en?'Authentication refreshes':'Làm mới đăng nhập'}: ${e(v.authRefreshes)}<br>${en?'Automatic replays blocked':'Lần chặn tự gửi lại'}: ${e(v.blockedReplays??0)}<br>${en?'Cached input reported':'Ngữ cảnh dùng lại được báo'}: ${e(cache)}${v.lastModel?'<br>'+e(v.lastModel)+(v.lastEffort?' · '+e(v.lastEffort):''):''}</p>`;}).join('');
  return `<br><details><summary data-literal>${en?'Model activity · this connection session':'Hoạt động model · phiên kết nối này'}</summary>${rows}<p data-literal>${en?'Attempts include rejected requests. Cached input comes from reported completed responses; these are not quota charges. Counts reset when the connection restarts.':'Số lần gửi gồm cả yêu cầu bị từ chối. Tỷ lệ dùng lại lấy từ phản hồi đã hoàn thành, không phải số quota bị trừ. Số liệu bắt đầu lại khi khởi động lại kết nối.'}</p></details>`;
}
$('#check-system').onclick = async () => {
  const response = await call('diagnostics'); if (!response) return;
  const info = response.result;
  $('#diagnostics').innerHTML = `<b>${e(info.version)}</b><br>${e(info.codex)}<br><br><b>Trước khi chuyển desktop</b><br>${info.blockers.length ? (ui.language==='en'?'Close: ':'Cần đóng: ')+e(info.blockers.join(', ')) : 'Không phát hiện ứng dụng dùng Codex đang chạy.'}<br><br><b>Kho dữ liệu riêng</b><br>${e(info.storage)}<br><br><b>Nhật ký kết nối</b><br>${e(info.eventLog||'')}${info.loginRecovery ? '<br><br>Có phiên đăng nhập chưa lưu. Dùng Khôi phục đăng nhập bên dưới.' : ''}${usageDiagnostics(info)}`; ui.apply($('#diagnostics'));
};
$('#restore').onclick = () => showModal('Khôi phục phiên trước', '<p>Khôi phục tài khoản trước lần chuyển desktop gần nhất. Hãy thoát Codex/ChatGPT và IDE đang dùng Codex trước khi tiếp tục.</p>',async () => { closeModal(); await call('restore',{},'Đã khôi phục phiên desktop trước. Mở lại Codex để kiểm tra.'); },'Khôi phục');
$('#recover-login').onclick = async () => { const response = await call('recoverLogin',{},'Đã lưu lại phiên đăng nhập còn tồn.'); if (response) { selectedId = response.result; navigate('accounts'); render(); } };
$('#open-data').onclick = () => call('openData');
$('#connect-vscode').onclick=()=>showModal('Kết nối VS Code', '<p>PADSwitcher sẽ đặt đường dẫn Codex của extension trong cài đặt User của VS Code. Giá trị trước được giữ để khôi phục.</p><p class="field-help">Áp dụng cho VS Code bản thường, hồ sơ mặc định. Sau lần thiết lập này, lưu công việc rồi chạy “Developer: Reload Window” một lần trong VS Code. Giữ gateway bật khi dùng extension; đổi tài khoản tiếp theo không cần tải lại cửa sổ.</p>',async()=>{closeModal();await call('configureVSCode',{},'Đã thiết lập. Lưu công việc và Reload Window một lần trong VS Code.');},'Thiết lập VS Code');
$('#connect-jetbrains').onclick = () => call('configureJetBrains',{},'Đã thêm agent. Chọn Codex · PADSwitcher trong AI Chat.');
$('#restore-jetbrains').onclick = () => call('restoreJetBrains',{},'Đã gỡ agent PADSwitcher. Chọn lại Codex bình thường.');
$('#restore-vscode').onclick=()=>call('restoreVSCode',{},'Đã khôi phục đường dẫn Codex trước. Reload Window để áp dụng.');
document.querySelectorAll('[data-route]').forEach(button=>button.onclick=()=>routeModal(button.dataset.route));
$('#account-scope').onchange=()=>{accountScope=$('#account-scope').value;localStorage.setItem('pad-account-scope',accountScope);render();};
$('#copy-cli').onclick=()=>call('copyCLI',{},'Đã sao chép. Dán lệnh vào terminal PowerShell của VS Code.');
$('#open-gateway-cli').onclick=()=>call('launchGateway',{},'Đã mở Codex CLI qua PADSwitcher.');
$('#configure-auto').onclick=()=>{
  const policy=policyForScope()||{enabled:false,order:[]},order=policy.order.length?policy.order:state.profiles.map(p=>p.id);
  const profiles=[...state.profiles].sort((a,b)=>(order.indexOf(a.id)<0?999:order.indexOf(a.id))-(order.indexOf(b.id)<0?999:order.indexOf(b.id)));
  showModal('Tự đổi khi hết quota',`<div class="auto-switch-toggle"><label class="check-label"><input type="checkbox" id="auto-enabled" ${policy.enabled?'checked':''} ${profiles.length<2?'disabled':''}> Tự đổi tài khoản khi hết quota</label></div><p class="auto-hint">${profiles.length<2?'Thêm ít nhất hai tài khoản để bật tính năng này.':'Chọn ít nhất hai tài khoản. Số ưu tiên nhỏ được thử trước; tài khoản hết quota sẽ được bỏ qua.'}</p><p class="auto-hint">Giữ nguyên yêu cầu đang gửi, thử tài khoản dự phòng. Không thêm tin nhắn vào hội thoại.</p><div class="auto-heading"><span>Tài khoản dự phòng</span><span>Ưu tiên</span></div><div class="auto-accounts">${profiles.map((p,i)=>`<div class="auto-row"><label class="check-label"><input type="checkbox" data-auto-id="${e(p.id)}" ${order.includes(p.id)?'checked':''}> <span data-literal>${e(p.label)}</span></label><input type="number" min="1" max="200" value="${i+1}" data-auto-priority="${e(p.id)}" aria-label="Ưu tiên ${e(p.label)}"></div>`).join('')}</div><p class="auto-hint">Dùng cho Codex đã kết nối qua PADSwitcher. Không tự phát lại khi câu trả lời đã bắt đầu hoặc kết quả chưa rõ.</p>`,async()=>{
    const enabled=$('#auto-enabled').checked;
    const chosen=[...document.querySelectorAll('[data-auto-id]:checked')].map(el=>({id:el.dataset.autoId,priority:Number(document.querySelector('[data-auto-priority="'+el.dataset.autoId+'"]').value)}));
    if(chosen.some(x=>!Number.isInteger(x.priority)||x.priority<1||x.priority>200)){toast('Ưu tiên phải là số từ 1 đến 200.',true);return;}
    const response=await call('autoSwitchSettings',{scope:accountScope,enabled,order:chosen.sort((a,b)=>a.priority-b.priority).map(x=>x.id)},'Đã lưu cấu hình tự đổi tài khoản.');if(response)closeModal();
  },'Lưu thiết lập');
};
$('#open-shared-auto').onclick=()=>{accountScope='shared';localStorage.setItem('pad-account-scope',accountScope);navigate('accounts');render();$('#configure-auto').click();};
$('#cancel-recovery').onclick=()=>call('cancelRecovery',{scope:accountScope},'Đã hủy tự tiếp tục đang chờ. Lượt đã chạy vẫn do Codex điều khiển.');
$('#recovery-history').onclick=()=>{
  const events=gatewayForScope()?.recovery?.events||[],label=id=>state.profiles.find(p=>p.id===id)?.label||'Tài khoản';
  showModal('Lịch sử tự đổi',events.slice().reverse().map(x=>`<div class="history-entry"><small>${e(time(x.at))}${x.from?' · '+e(label(x.from)):''}${x.to?' → '+e(label(x.to)):''}</small><p>${e(ui.language==='en'?ui.t(x.message)===x.message?'Auto-switch event: '+x.type:ui.t(x.message):x.message)}</p></div>`).join('')||'<p>Chưa có lần tự đổi nào trong phiên này.</p>',async()=>closeModal(),'Đóng');
};
$('#stop-gateway').onclick=()=>showModal('Dừng kết nối Codex?', '<p>CLI và extension qua PADSwitcher sẽ mất kết nối. Để bật lại, chọn một tài khoản rồi bấm “Dùng tài khoản này”.</p>',async()=>{closeModal();await call(state.gateway?.activeTurns?'forceStopGateway':'stopGateway');},'Dừng kết nối');
$('#restore-trash').onclick = async () => {
  const response = await call('listTrash'); if (!response) return;
  if (!response.result.length) { toast('Chưa có hồ sơ nào trong trash.'); return; }
  showModal('Khôi phục hồ sơ đã xóa',`<p>Chọn hồ sơ để đưa lại vào danh sách tài khoản.</p><label for="trash-profile">Hồ sơ trong trash</label><select id="trash-profile">${response.result.map(p => `<option value="${e(p.id)}">${e(p.label)}</option>`).join('')}</select>`,async () => {
    const id = $('#trash-profile').value; closeModal(); const restored = await call('restoreProfile',{id},'Đã khôi phục hồ sơ.');
    if (restored) { selectedId = restored.result; navigate('accounts'); render(); }
  },'Khôi phục hồ sơ');
};
window.padKaggleUI.init({call,showModal,closeModal,toast});
api.onState(next => { state = next; render(); });
api.onDevice(device => { $('#login-detail').textContent = ui.t(`Mã thiết bị: ${device.userCode} · Nhập mã trên trang OpenAI vừa mở.`); });
api.onRefreshError?.(error => toast(ui.error(error),true));
call('state').then(response => { if (response) { state = response.result; render(); } });
setInterval(() => { if (state && ['accounts','kaggle'].includes(page) && !$('#modal').open) render(); },30000);
window.padReorder.attach($('#account-list'),{enabled:()=>!$('#search').value.trim(),onEnd:()=>{if(renderQueued)render();},onChange:async(ids,moved)=>{
  const previous=state.profiles,byId=new Map(previous.map(p=>[p.id,p]));
  state.profiles=ids.map(id=>byId.get(id));focusCard=moved||null;render();
  if(!await call('reorderProfiles',{ids})){state.profiles=previous;render();}
}});

function desktopLaunchDialog(id){
  const label=state.profiles.find(p=>p.id===id)?.label||'';
  showModal('Kết nối Codex desktop','<p><span>Tài khoản</span>: <strong data-literal>'+e(label)+'</strong>.</p><p>Desktop sẽ dùng tài khoản chung đã chọn qua PADSwitcher và giữ kho hội thoại Codex hiện tại.</p><p>Áp dụng cùng tài khoản cho các kết nối đang dùng chung.</p><p class="field-help">Lần đầu: lưu công việc và thoát hẳn desktop trước khi mở. Các lần đổi tài khoản sau có hiệu lực từ lần gọi model tiếp theo và không cần đóng desktop. Áp dụng cho Codex cục bộ; lịch sử ChatGPT thông thường không chuyển giữa tài khoản.</p>',async()=>{
    closeModal();const r=await call('desktopLaunch',{id});
    if(r)toast(r.result?.launched&&r.result?.connected?'Đã mở và kết nối Codex desktop.':r.result?.connected?'Đã gửi yêu cầu chọn tài khoản cho desktop.':'Đã yêu cầu mở desktop. Chờ trạng thái Đang kết nối.');
  },'Mở desktop qua PADSwitcher');
}
$('#open-desktop-connected').onclick=()=>desktopLaunchDialog(state.gateway?.profileId);
$('#disconnect-desktop').onclick=()=>showModal('Gỡ kết nối desktop','<p>Thoát desktop trước khi tiếp tục. Sau khi gỡ, mở ChatGPT/Codex từ menu hệ thống để dùng lại đăng nhập ban đầu. Hội thoại và tệp đăng nhập cũ được giữ nguyên.</p>',async()=>{closeModal();await call('desktopDisconnect',{},'Đã gỡ kết nối desktop.');},'Gỡ kết nối desktop');
$('#desktop-home-pick').onclick=async()=>{const r=await call('pick',{kind:'desktopCodexHome'});if(r?.result)await call('desktopHome',{home:r.result});};
