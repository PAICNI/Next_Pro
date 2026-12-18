'use strict';

const $ = id => document.getElementById(id);
const put = (id, text) => { $(id).textContent = text; };
const sheets = [$('sheetNodes'), $('sheetSettings'), $('sheetUnlock'), $('sheetPublicSettings'), $('sheetAbout')];
const results = $('result');
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
let model = { nodes: [] };
let settings = {};
let sort = 'lat';
let powerBusy = false;
let lastFocus;
let toastTimer;
let testRevision = 0;
let lastStartupError;
let pendingNodeSync;
let nodeSyncError;
let nodeSyncMessage;
let versionClicks = 0;
let lastVersionClick = 0;
let pendingBackup;

async function call(action, payload) {
  const reply = await window.nextPro.call(action, payload);
  if (reply.error) throw new Error(reply.error);
  return reply.data;
}

function notify(message) {
  put('toast', message);
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4200);
}

function openSheet(sheet, button) {
  lastFocus = button;
  sheet.classList.add('show');
  sheet.inert = false;
  $('scrim').classList.add('show');
  $('toast').classList.add('above');
  $('appMain').inert = true;
  $('appHeader').inert = true;
}

function closeSheets() {
  pendingBackup = undefined;
  if ($('sheetSettings').classList.contains('show')) call('lockSettings').catch(() => {});
  settings = {};
  for (const id of ['panelPwd', 'fallbackPwd1', 'fallbackPwd2', 'settingsPassword', 'newPassword', 'confirmPassword', 'backupPassword']) $(id).value = '';
  for (const sheet of sheets) {
    sheet.classList.remove('show');
    sheet.inert = true;
  }
  $('scrim').classList.remove('show');
  $('toast').classList.remove('above');
  $('appMain').inert = false;
  $('appHeader').inert = false;
  lastFocus?.focus();
}
for (const sheet of sheets) sheet.inert = true;
for (const id of ['scrim', 'closeNodes', 'closeSettings', 'btnCancel', 'btnUnlockCancel', 'closePublicSettings']) $(id).onclick = closeSheets;
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('scrim').classList.contains('show')) closeSheets();
});

function latClass(node) {
  if (node?.delay == null) return 'na';
  if (node.delay <= 300) return 'ok';
  if (node.delay <= 500) return 'yellow';
  if (node.delay <= 700) return 'orange';
  return 'red';
}
const latText = node => node?.delay != null ? node.delay + ' ms' : node?.delay === null ? '超时' : '—';
const nodeCount = () => Math.max(0, model.nodes.length - 1);
const syncedCountText = () => '已同步 ' + nodeCount() + ' 个节点';
function syncFailureText(error = '') {
  let stage = '同步失败';
  if (/登录失败/.test(error)) stage = '面板登录失败，请检查管理密码';
  else if (/访问 CFNext|读取面板登录页|跨站重定向/.test(error)) stage = '无法访问面板，请检查网络和登录路径';
  else if (/无法读取已登录面板/.test(error)) stage = '已登录，读取订阅配置失败';
  else if (/订阅/.test(error)) stage = '读取节点订阅失败';
  if (/mihomo|规则资源/i.test(error)) stage = '节点已下载，Mihomo 导入失败';
  return stage + ' · 本地 ' + nodeCount() + ' 个节点';
}
const formatRate = rate => rate < 1024 ? Math.round(rate) + ' B/s' :
  rate < 1048576 ? (rate / 1024).toFixed(1) + ' KB/s' : (rate / 1048576).toFixed(1) + ' MB/s';

function clearProbe() {
  testRevision++;
  results.classList.remove('show');
  put('ipAddr', '—');
  put('ipRegion', '连接后查询出口 IP');
  put('ipIsp', '');
  $('ipDot').className = 'dot';
}

function paint(sections = true) {
  for (const button of $('proxyModes').querySelectorAll('[data-mode]')) {
    const active = button.dataset.mode === (model.mode || 'rule');
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  }
  $('tunMode').checked = Boolean(model.tun);
  put('appVersion', model.version || '—');
  const node = model.nodes.find(item => item.id === model.selected);
  $('dial').dataset.state = powerBusy ? 'connecting' : model.connected ? 'on' : 'off';
  put('stateText', powerBusy ? (model.connected ? '正在断开' : '正在连接') : model.connected ? '已连接' : '未连接');
  put('stateSub', model.connected
    ? (model.systemProxy ? '系统代理已开启' : model.activeTun ? '虚拟网卡模式' : '本地代理 127.0.0.1:' + model.port) + ' · ' + (node?.name || '自动选择')
    : '本地代理未启动');
  put('btnLabel', powerBusy ? 'WAIT' : model.connected ? 'DISCONNECT' : 'CONNECT');
  $('btnPower').setAttribute('aria-label', model.connected ? '断开' : '连接');
  $('stats').classList.toggle('show', model.connected);
  put('statUp', formatRate(model.rate?.up ?? 0));
  put('statDown', formatRate(model.rate?.down ?? 0));
  const seconds = model.startedAt ? Math.max(0, Math.floor((Date.now() - model.startedAt) / 1000)) : 0;
  put('statTime', [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':'));
  if (!sections) return;
  put('nodeCode', !node ? '—' : node.id === null ? 'AUTO' : '节点');
  put('nodeName', node?.name || '尚无节点');
  put('nodeSub', node?.type || '在设置中同步订阅');
  put('nodeLat', latText(node));
  $('nodeLat').className = 'lat ' + latClass(node);
  $('nodeMeter').className = 'meter ' + latClass(node);
  const synced = model.syncedAt ? dateFormat.format(model.syncedAt) : '';
  put('footSync', synced ? (model.nodes.length - 1) + ' 个节点 · ' + synced :
    pendingNodeSync ? '正在获取云端节点…' : nodeSyncError ? '节点同步失败 · 打开节点列表重试' : '尚未同步节点');
  put('syncTitle', synced ? '上次同步 ' + synced : '尚未同步');
  const progress = model.speedProgress;
  $('listNote').classList.toggle('testing', Boolean(progress));
  put('listNote', progress ? '正在测试全部节点 · ' + progress.completed + '/' + progress.total :
    nodeSyncMessage?.at === model.syncedAt ? nodeSyncMessage?.text || '延迟由 mihomo 实测' :
    model.nodes.length ? '延迟由 mihomo 实测' :
    pendingNodeSync ? '正在获取云端节点…' : nodeSyncError ? syncFailureText(nodeSyncError) : '同步订阅后显示节点');
  if ($('sheetNodes').classList.contains('show')) renderList();
}

function update(next, sections = true) {
  const routeChanged = model.connected !== next.connected || model.selected !== next.selected || model.mode !== next.mode || model.syncedAt !== next.syncedAt;
  if (routeChanged) clearProbe();
  model = next;
  paint(sections);
  if (routeChanged && next.connected) {
    const revision = testRevision;
    call('ip').then(ip => {
      if (revision === testRevision) paintIP(ip);
    }).catch(() => {});
  }
  if (next.startupError && lastStartupError !== next.startupError) {
    lastStartupError = next.startupError;
    notify(next.startupError);
  }
}

function renderList() {
  const query = $('nodeSearch').value.trim().toLowerCase();
  const nodes = model.nodes.filter(node => (node.name + ' ' + node.type).toLowerCase().includes(query));
  nodes.sort((a, b) => {
    if (a.id === null) return -1;
    if (b.id === null) return 1;
    const byName = a.name.localeCompare(b.name, 'zh-CN');
    return sort === 'name' ? byName : (a.delay ?? Infinity) - (b.delay ?? Infinity) || byName;
  });
  put('nodesCnt', nodes.length);
  const list = $('nodeList');
  list.replaceChildren();
  for (const node of nodes) {
    const button = document.createElement('button');
    button.className = 'row' + (node.id === model.selected ? ' sel' : '');
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(node.id === model.selected));
    button.innerHTML = '<span class="nm"><b></b><span></span></span><span class="lr"><span class="meter"><i></i><i></i><i></i></span><span class="lat"></span></span><span class="pick" aria-hidden="true"></span>';
    button.querySelector('.nm b').textContent = node.name;
    button.querySelector('.nm span').textContent = node.type;
    button.querySelector('.lat').textContent = latText(node);
    for (const el of button.querySelectorAll('.lat,.meter')) el.classList.add(latClass(node));
    button.onclick = () => busy(button, async () => { update(await call('select', node.id)); closeSheets(); });
    list.append(button);
  }
  if (!nodes.length) {
    const empty = document.createElement('div');
    empty.className = 'grp';
    empty.textContent = pendingNodeSync ? '正在获取云端节点…' :
      query ? '没有匹配的节点' : '尚无节点，请在设置中检查订阅';
    list.append(empty);
  }
}

async function busy(button, job) {
  if (button.disabled) return;
  button.disabled = true;
  button.querySelector('svg')?.classList.add('spin');
  try { await job(); } catch (error) { notify(error.message); }
  finally {
    button.disabled = false;
    button.querySelector('svg')?.classList.remove('spin');
  }
}

$('proxyModes').onclick = event => {
  const button = event.target.closest('[data-mode]');
  if (button) busy(button, async () => update(await call('setMode', button.dataset.mode)));
};
$('tunMode').onchange = () => busy($('tunMode'), async () => {
  try {
    update(await call('setTun', $('tunMode').checked));
    put('tunFeedback', '设置已保存，下次连接时生效。');
  } finally { $('tunMode').checked = Boolean(model.tun); }
});

$('btnPower').onclick = () => busy($('btnPower'), async () => {
  powerBusy = true;
  paint(false);
  try { update(await call('power')); } finally { powerBusy = false; paint(false); }
});
$('btnNodes').onclick = () => {
  openSheet($('sheetNodes'), $('btnNodes'));
  renderList();
  $('nodeSearch').focus();
  ensureNodes();
};
$('nodeSearch').oninput = renderList;
$('sortSeg').onclick = event => {
  const button = event.target.closest('[data-sort]');
  if (!button) return;
  sort = button.dataset.sort;
  for (const option of $('sortSeg').querySelectorAll('button')) option.classList.toggle('on', option === button);
  renderList();
};
$('btnSyncNodes').onclick = () => busy($('btnSyncNodes'), async () => {
  put('nodeSyncLabel', '同步中…');
  put('listNote', '正在获取云端节点…');
  try {
    const { status } = await call('syncNodes');
    nodeSyncError = '';
    nodeSyncMessage = { at: status.syncedAt, text: '已同步 ' + Math.max(0, status.nodes.length - 1) + ' 个节点' };
    update(status);
    put('listNote', syncedCountText());
    notify(syncedCountText());
  } catch (error) {
    put('listNote', syncFailureText(error.message));
    notify(syncFailureText(error.message));
  } finally { put('nodeSyncLabel', '同步'); }
});
$('btnSpeed').onclick = () => busy($('btnSpeed'), async () => {
  nodeSyncMessage = undefined;
  put('speedLabel', '测试中…');
  $('listNote').classList.add('testing');
  put('listNote', '正在测试全部节点…');
  try {
    update(await call('speed'));
    put('listNote', '已完成全部 ' + (model.nodes.length - 1) + ' 个节点的延时测试');
  } finally {
    $('listNote').classList.remove('testing');
    put('speedLabel', '延时测试');
  }
});

function draft() {
  return { panelUrl: $('panelUrl').value, fallbackUrls: [$('fallbackUrl1').value, $('fallbackUrl2').value], password: $('panelPwd').value,
    fallbackPasswords: [$('fallbackPwd1').value, $('fallbackPwd2').value] };
}

const panelFields = [['panelUrl', 'panelPwd'], ['fallbackUrl1', 'fallbackPwd1'], ['fallbackUrl2', 'fallbackPwd2']];
for (const [index, [address, password]] of panelFields.entries()) {
  $(address).addEventListener('input', () => {
    const savedAddress = index === 0 ? settings.panelUrl : settings.fallbackUrls?.[index - 1];
    if ($(address).value.trim() !== savedAddress && $(password).value === settings.passwords?.[index]) {
      $(password).value = '';
    }
  });
}

function syncFeedback(message = '') {
  $('syncFeedback').hidden = !message;
  put('syncFeedback', message);
}

function showSettings(next) {
  settings = next;
  $('panelUrl').value = settings.panelUrl || '';
  $('fallbackUrl1').value = settings.fallbackUrls?.[0] || '';
  $('fallbackUrl2').value = settings.fallbackUrls?.[1] || '';
  for (const [index, [, id]] of panelFields.entries()) $(id).value = settings.passwords?.[index] ?? '';
  chip('', '未检测');
  syncFeedback(settings.passwords?.includes(null) ? '有面板密码暂时无法读取，可以重新输入并保存。' : '');
}

function openPublicSettings() {
  put('tunFeedback', model.mobile ? '连接时会请求 Android VPN 权限。' : '启用虚拟网卡需要系统管理员权限。');
  openSheet($('sheetPublicSettings'), $('btnSettings'));
  $('tunMode').focus();
}
$('btnSettings').onclick = openPublicSettings;
$('btnAbout').onclick = () => {
  closeSheets();
  versionClicks = 0;
  lastVersionClick = 0;
  openSheet($('sheetAbout'), $('btnSettings'));
  $('btnVersion').focus();
};
$('btnAboutBack').onclick = () => {
  closeSheets();
  openPublicSettings();
};
function openUnlock(action) {
  closeSheets();
  pendingBackup = action;
  $('unlockWrap').classList.remove('bad');
  put('unlockError', '');
  openSheet($('sheetUnlock'), $('btnSettings'));
  $('settingsPassword').focus();
}
$('btnVersion').onclick = () => {
  const now = Date.now();
  if (now - lastVersionClick > 3000) versionClicks = 0;
  lastVersionClick = now;
  if (++versionClicks >= 5) openUnlock();
};
$('settingsPassword').oninput = () => {
  $('unlockWrap').classList.remove('bad');
  put('unlockError', '');
};
$('unlockForm').onsubmit = event => {
  event.preventDefault();
  busy($('btnUnlock'), async () => {
    let next;
    const backup = pendingBackup;
    try {
      next = await call('unlockSettings', $('settingsPassword').value);
    } catch (error) {
      $('unlockWrap').classList.add('bad');
      put('unlockError', error.message);
      $('settingsPassword').select();
      return;
    }
    if (!$('sheetUnlock').classList.contains('show')) {
      await call('lockSettings');
      return;
    }
    closeSheets();
    if (backup) {
      openPublicSettings();
      try {
        const [action, password] = backup;
        if (await call(action, password)) notify(action === 'exportSettings'
          ? '已导出加密备份' : '已恢复设置，请使用备份中的设置密码');
      } finally { await call('lockSettings'); }
      return;
    }
    showSettings(next);
    openSheet($('sheetSettings'), $('btnSettings'));
    $('panelUrl').focus();
  });
};
function chip(kind, text) {
  $('connChip').className = 'chip ' + kind;
  $('connChip').lastChild.textContent = text;
}
$('btnCheck').onclick = () => busy($('btnCheck'), async () => {
  chip('', '正在检查…');
  try {
    const { count, source } = await call('check', draft());
    chip('ok', source + ' · ' + count + ' 个节点');
  }
  catch (error) { chip('err', '检查失败'); throw error; }
});
$('btnSync').onclick = () => busy($('btnSync'), async () => {
  syncFeedback('正在同步云端节点…');
  try {
    const { status } = await call('sync', draft());
    nodeSyncError = '';
    update(status);
    if ($('sheetSettings').classList.contains('show')) showSettings(await call('settings'));
    syncFeedback(syncedCountText());
  } catch (error) {
    syncFeedback(syncFailureText(error.message));
  }
});
$('btnSave').onclick = () => busy($('btnSave'), async () => {
  const button = $('btnSave');
  put('btnSave', '正在保存并同步…');
  syncFeedback('正在保存设置并获取云端节点…');
  try {
    const result = await call('saveSettings', draft());
    if (result.syncError) {
      nodeSyncError = result.syncError;
      if ($('sheetSettings').classList.contains('show')) showSettings(await call('settings'));
      syncFeedback('设置已保存 · ' + syncFailureText(result.syncError));
      return;
    }
    nodeSyncError = '';
    if (result.status) update(result.status);
    closeSheets();
    notify(result.source ? syncedCountText() : '设置已保存');
  } catch (error) {
    syncFeedback('保存失败 · ' + error.message);
  } finally {
    button.textContent = '保存并同步';
  }
});
$('btnChangePassword').onclick = () => busy($('btnChangePassword'), async () => {
  await call('changePassword', { password: $('newPassword').value, confirmation: $('confirmPassword').value });
  closeSheets();
  notify('设置密码已更新');
});
for (const [id, action] of [['btnExport', 'exportSettings'], ['btnImport', 'importSettings']]) {
  $(id).onclick = () => {
    const password = $('backupPassword').value;
    if (password.length < 8) {
      notify('备份密码至少需要 8 个字符');
      $('backupPassword').focus();
      return;
    }
    openUnlock([action, password]);
  };
}

function paintIP({ ip, city, region, country, org }) {
  put('ipAddr', ip || '—');
  put('ipRegion', [...new Set([city, region, country].filter(Boolean))].join(' · ') || '暂未获取出口信息');
  put('ipIsp', org || '');
  $('ipDot').className = ip ? 'dot ok' : 'dot';
}

$('btnTest').onclick = () => busy($('btnTest'), async () => {
  const revision = testRevision;
  results.classList.remove('show');
  $('btnTest').querySelector('span').textContent = '测试中';
  try {
    const result = await call('test');
    if (revision !== testRevision) return;
    put('testedNode', '测试节点 · ' + result.node);
    for (const site of result.sites) {
      const target = $('site' + site.id);
      target.textContent = site.state === 'reachable' ? '可达 · ' + site.latency + ' ms' :
        site.state === 'http' ? 'HTTP ' + site.code :
        site.state === 'timeout' ? '超时' : '连接失败';
      target.className = site.state === 'reachable' ? 'ok' : site.state === 'http' ? 'mid' : 'err';
    }
    results.classList.add('show');
  } finally { $('btnTest').querySelector('span').textContent = '连通性测试'; }
});

function ensureNodes() {
  if (model.nodes.length || !model.canSync || pendingNodeSync) return;
  nodeSyncError = '';
  pendingNodeSync = call('ensureNodes').then(result => {
    update(result.status);
  }).catch(error => {
    nodeSyncError = error.message;
  }).finally(() => {
    pendingNodeSync = null;
    paint();
  });
  paint();
}

call('status').then(status => {
  update(status);
  ensureNodes();
}).catch(error => notify(error.message));
async function poll() {
  try {
    const next = await call('status');
    const changed = next.connected !== model.connected || next.startedAt !== model.startedAt || next.syncedAt !== model.syncedAt || next.mode !== model.mode || next.tun !== model.tun ||
      next.speedProgress?.completed !== model.speedProgress?.completed;
    update(next, changed);
  } catch (error) {
    if (lastStartupError !== error.message) notify(error.message);
    lastStartupError = error.message;
  } finally { setTimeout(poll, 1000); }
}
setTimeout(poll, 1000);
