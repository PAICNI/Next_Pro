const { app, BrowserWindow, dialog, ipcMain, safeStorage, session } = require('electron');
const { mkdir, readFile, rename, rm, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { Engine, latencyConcurrency, testConnectivity, lookupIP } = require('./engine.cjs');
const { getProfileWithFallback, urlOf } = require('./panel.cjs');
const desktopProxy = require('./system-proxy-desktop.cjs');
const system = process.platform === 'darwin' ? require('./system-proxy.cjs') : desktopProxy;
const mobile = process.env.NEXT_PRO_ANDROID === '1';
const hasSystemProxy = !mobile && (process.platform === 'darwin' || desktopProxy.supported);
const { randomUUID } = require('node:crypto');
const credentials = require('./credentials.cjs');

app.setName('Next Pro');
const modes = new Set(['rule', 'global', 'direct']);
const ui = path.join(__dirname, 'ui', 'index.html');
let engine, window, dataFile, backupFile, backup, startedAt, activeTun, startupError;
let store = {};
let queue = Promise.resolve();
let exiting = false;
let settingsUnlocked = false;
const settingsActions = new Set(['settings', 'check', 'sync', 'saveSettings', 'changePassword', 'exportSettings', 'importSettings']);
const delays = new Map();
let profileRevision = 0;
let speedProgress;

function serialized(work) {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

async function readJSON(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function saveJSON(file, data) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

async function editableSettings() {
  const [panelUrl, ...fallbackUrls] = panelAddresses(store);
  const passwords = await Promise.all(savedPanelPasswords(store).map(password =>
    decryptPanelPassword(password).catch(() => null)));
  if (!settingsUnlocked) throw new Error('请先验证设置密码');
  return { panelUrl, fallbackUrls, passwords };
}

function hasSubscription(value) {
  return panelAddresses(value).some(Boolean);
}

function useTun() {
  return store.tun ?? mobile;
}

function status() {
  const nodes = store.profile ? [
    { id: null, name: '自动选择', type: 'mihomo URLTest', delay: delays.get(null) },
    ...store.profile.proxies.map(({ name, type }) => ({ id: name, name, type, delay: delays.get(name) }))
  ] : [];
  return { mobile, version: app.getVersion(), mode: store.mode || 'rule', tun: useTun(), speedProgress, connected: Boolean(startedAt && engine.child), startedAt, nodes,
    selected: store.selected ?? null, syncedAt: store.syncedAt,
    rate: engine.rate, port: startedAt && engine.child ? engine.mixed : null,
    systemProxy: Boolean(startedAt && backup), activeTun: Boolean(startedAt && activeTun), canSync: hasSubscription(store), startupError };
}

async function restoreSystem() {
  if (!backup) return;
  await system.restore(backup.entries, backup.port);
  await rm(backupFile, { force: true });
  backup = null;
}

async function disconnect() {
  await restoreSystem();
  await engine.stop();
  startedAt = null;
}

async function connect(ports) {
  if (!store.profile) throw new Error('请先在设置中同步 CFNext 面板');
  await restoreSystem();
  if (engine.child && useTun()) await engine.stop();
  if (!engine.child) await engine.launch(store.profile, store.selected, { ...ports, mode: store.mode, tun: useTun() });
  else if (store.mode) await engine.setMode(store.mode);
  if (hasSystemProxy && !useTun()) {
    try {
      const next = { entries: await system.snapshot(), port: engine.mixed };
      await saveJSON(backupFile, next);
      backup = next;
      await system.enable(backup.entries, backup.port);
    } catch (error) {
      await restoreSystem();
      await engine.stop();
      throw error;
    }
  }
  activeTun = useTun();
  startedAt = Date.now();
}

function panelAddresses(value) {
  return [value?.panelUrl || '', value?.fallbackUrls?.[0] || '', value?.fallbackUrls?.[1] || ''];
}

function savedPanelPasswords(value) {
  const legacyFallback = panelAddresses(value).slice(1).map(address => address ? value.password : undefined);
  return [value.password, ...(value.fallbackPasswords ?? legacyFallback)];
}

function readDraft(input) {
  const [panelUrl, ...fallbackUrls] = panelAddresses(input).map(address => String(address).trim());
  const [password, ...fallbackPasswords] = [input?.password, input?.fallbackPasswords?.[0], input?.fallbackPasswords?.[1]]
    .map(value => String(value || ''));
  for (const [index, address] of [panelUrl, ...fallbackUrls].entries()) {
    if (address) urlOf(address);
    else if ([password, ...fallbackPasswords][index]) throw new Error('请填写与管理密码对应的面板地址');
  }
  return { panelUrl, fallbackUrls, password, fallbackPasswords };
}

async function decryptPanelPassword(password) {
  if (!password) return '';
  try {
    return await credentials.decryptPanelPassword(safeStorage, password, panelKeyFile());
  } catch { throw new Error('无法读取本机保存的面板密码，请重新输入'); }
}

function panelKeyFile() {
  return mobile ? undefined : path.join(path.dirname(dataFile), 'panel-credentials.key');
}

async function encodePanelPassword(password) {
  if (!password) return undefined;
  return credentials.encryptPanelPassword(safeStorage, password, panelKeyFile());
}

function matchingSavedPasswords(draft, previous) {
  const previousAddresses = panelAddresses(previous);
  const passwords = savedPanelPasswords(previous);
  return panelAddresses(draft).map((address, index) => address && address === previousAddresses[index] ? passwords[index] : undefined);
}

function panelRequest(draft) {
  const saved = matchingSavedPasswords(draft, store);
  const entered = [draft.password, ...draft.fallbackPasswords];
  return { ...draft, passwordFor: index => entered[index] || decryptPanelPassword(saved[index]) };
}

async function persistedDraft(draft, previous = store) {
  const saved = matchingSavedPasswords(draft, previous);
  const entered = [draft.password, ...draft.fallbackPasswords];
  const encrypted = [];
  for (const [index, address] of panelAddresses(draft).entries()) {
    if (address && !entered[index] && !saved[index]) {
      const label = ['常用面板', '兜底面板 1', '兜底面板 2'][index];
      throw new Error('请填写' + label + '的管理密码');
    }
    encrypted.push(entered[index] ? await encodePanelPassword(entered[index]) : saved[index]);
  }
  const [password, ...fallbackPasswords] = encrypted;
  return { ...draft, password, fallbackPasswords };
}

async function saveSettings(next) {
  await saveJSON(dataFile, next);
  store = next;
}

function storeSyncInput() {
  const { panelUrl, fallbackUrls } = store;
  return { panelUrl, fallbackUrls };
}

async function sync(input) {
  const draft = readDraft(input);
  const { profile, source } = await getProfileWithFallback(panelRequest(draft));
  const selected = profile.proxies.some(proxy => proxy.name === store.selected) ? store.selected : null;
  const next = { ...store, ...await persistedDraft(draft), profile, selected, syncedAt: Date.now() };
  const test = new Engine(engine.directory);
  try { await test.launch(profile, selected, { validation: true }); }
  finally {
    await test.stop();
    await rm(path.join(engine.directory, 'validation.yaml'), { force: true });
  }

  const previous = store;
  const wasConnected = Boolean(startedAt);
  const ports = wasConnected ? { mixed: engine.mixed } : undefined;
  if (engine.child) await disconnect();
  store = next;
  try {
    if (wasConnected) await connect(ports);
    await saveJSON(dataFile, store);
  } catch (error) {
    await disconnect();
    store = previous;
    if (wasConnected) {
      try { await connect(ports); } catch { throw new Error('同步失败，原代理会话恢复失败，请重新连接'); }
    }
    throw error;
  }
  profileRevision++;
  delays.clear();
  return { status: status(), source };
}

async function speed() {
  if (speedProgress) throw new Error('正在测试节点延时');
  if (!store.profile) throw new Error('请先同步节点');
  const run = await serialized(async () => {
    if (speedProgress) throw new Error('正在测试节点延时');
    if (!engine.child) await engine.launch(store.profile, store.selected);
    const nodes = store.profile.proxies.map(proxy => proxy.name);
    speedProgress = { total: nodes.length, completed: 0 };
    return { nodes, child: engine.child, revision: profileRevision };
  });
  const { nodes, child, revision } = run;
  const isCurrent = () => child === engine.child && revision === profileRevision;
  const measure = async (node, slot) => {
    const delay = await engine.delay(node, slot).catch(() => null);
    if (isCurrent()) delays.set(node, delay);
    speedProgress.completed++;
  };
  try {
    for (let i = 0; i < nodes.length && isCurrent(); i += latencyConcurrency) {
      await Promise.all(nodes.slice(i, i + latencyConcurrency).map(measure));
    }
    if (!isCurrent()) throw new Error('节点或连接已更新，请重新测试');
    let fastest;
    for (const node of nodes) {
      const delay = delays.get(node);
      if (delay != null && (!fastest || delay < delays.get(fastest))) fastest = node;
    }
    await engine.setFastest(fastest);
    if (isCurrent()) delays.set(null, delays.get(fastest) ?? null);
  } finally { speedProgress = undefined; }
  return status();
}

const actions = {
  unlockSettings: password => serialized(async () => {
    settingsUnlocked = await credentials.matches(password, store.lock);
    if (!settingsUnlocked) throw new Error('设置密码错误');
    return editableSettings();
  }),
  lockSettings() { settingsUnlocked = false; },
  saveSettings: input => serialized(async () => {
    const draft = readDraft(input);
    await saveSettings({ ...store, ...await persistedDraft(draft) });
    if (!hasSubscription(store)) return { status: status() };
    try { return await sync(storeSyncInput()); }
    catch (error) { return { status: status(), syncError: error.message }; }
  }),
  ensureNodes: () => serialized(async () => {
    if (store.profile || !hasSubscription(store)) return { status: status() };
    const result = await sync(storeSyncInput());
    return { status: result.status, source: result.source };
  }),
  syncNodes: () => serialized(async () => {
    if (!hasSubscription(store)) throw new Error('请先在设置中保存面板地址');
    const { status: next, source } = await sync(storeSyncInput());
    return { status: next, source };
  }),
  changePassword: input => serialized(async () => {
    if (input?.password !== input?.confirmation) throw new Error('两次输入的密码不一致');
    const lock = await credentials.hashPassword(input?.password);
    await saveSettings({ ...store, lock });
    settingsUnlocked = false;
  }),
  exportSettings: password => serialized(async () => {
    credentials.checkBackupPassword(password);
    const result = await dialog.showSaveDialog(window, {
      title: '导出 Next Pro 设置', defaultPath: 'Next-Pro-settings.nextpro',
      filters: [{ name: 'Next Pro 加密备份', extensions: ['nextpro'] }]
    });
    if (result.canceled || !result.filePath) return false;
    const { panelUrl, fallbackUrls, lock } = store;
    const [panelPassword, ...fallbackPasswords] = await Promise.all(savedPanelPasswords(store).map(decryptPanelPassword));
    const backup = await credentials.encryptBackup({
      panelUrl, fallbackUrls, lock, password: panelPassword, fallbackPasswords
    }, password);
    try {
      await saveJSON(result.filePath, backup);
      await result.commit?.();
      return true;
    } finally { await result.cleanup?.(); }
  }),
  importSettings: password => serialized(async () => {
    credentials.checkBackupPassword(password);
    const result = await dialog.showOpenDialog(window, {
      title: '导入 Next Pro 设置', properties: ['openFile'],
      filters: [{ name: 'Next Pro 加密备份', extensions: ['nextpro'] }]
    });
    if (result.canceled) return false;
    try {
      const file = result.filePaths[0];
      if ((await stat(file)).size > 256 * 1024) throw new Error('备份文件过大');
      const backup = await credentials.decryptBackup(await readJSON(file), password);
      if (!backup || !credentials.validLock(backup.lock)) throw new Error('备份中的设置密码无效');
      const [, ...fallbackPasswords] = savedPanelPasswords(backup);
      const draft = readDraft({ ...backup, fallbackPasswords });
      await saveSettings({ ...store, ...await persistedDraft(draft, {}), lock: backup.lock });
      settingsUnlocked = false;
      return true;
    } finally { await result.cleanup?.(); }
  }),
  status,
  setMode: mode => serialized(async () => {
    if (!modes.has(mode)) throw new Error('无效的代理模式');
    const previousMode = store.mode || 'rule';
    if (mode === previousMode) return status();
    if (engine.child) await engine.setMode(mode);
    try { await saveSettings({ ...store, mode }); }
    catch (error) {
      if (engine.child) await engine.setMode(previousMode);
      throw error;
    }
    return status();
  }),
  setTun: enabled => serialized(async () => {
    if (typeof enabled !== 'boolean') throw new Error('无效的虚拟网卡状态');
    if (useTun() === enabled) return status();
    await saveSettings({ ...store, tun: enabled });
    return status();
  }),
  settings: editableSettings,
  power: () => serialized(async () => {
    if (startedAt) await disconnect();
    else await connect();
    return status();
  }),
  check: async input => {
    const { profile, source } = await getProfileWithFallback(panelRequest(readDraft(input)));
    return { count: profile.proxies.length, source };
  },
  sync: input => serialized(() => sync(input)),
  speed,
  ip: () => lookupIP(startedAt && engine.child ? engine.mixed : null),
  test: () => serialized(async () => {
    if (!store.profile) throw new Error('请先同步并选择一个节点');
    const needsCore = !engine.child;
    if (needsCore) await engine.launch(store.profile, store.selected);
    try {
      return { node: store.selected ?? '自动选择', sites: await testConnectivity(engine.probePort) };
    } finally {
      if (needsCore) await engine.stop();
    }
  }),
  select: node => serialized(async () => {
    if (!store.profile || (node !== null && !store.profile.proxies.some(proxy => proxy.name === node))) {
      throw new Error('节点已失效，请重新同步');
    }
    if (engine.child) await engine.select(node);
    const next = { ...store, selected: node };
    try { await saveJSON(dataFile, next); } catch (error) {
      if (engine.child) await engine.select(store.selected);
      throw error;
    }
    store = next;
    return status();
  })
};

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => window?.focus());
  app.whenReady().then(async () => {
    const dir = app.getPath('userData');
    dataFile = path.join(dir, 'settings.json');
    backupFile = path.join(dir, 'system-proxy-backup.json');
    const coreDir = path.join(dir, 'mihomo');
    await mkdir(coreDir, { recursive: true, mode: 0o700 });
    engine = new Engine(coreDir);
    try {
      store = await readJSON(dataFile) || {};
      delete store.subscription;
      delete store.systemProxy;
    } catch { startupError = '读取本机配置失败，请重新同步'; }
    if (hasSystemProxy) {
      try {
        backup = await readJSON(backupFile);
        await restoreSystem();
      } catch (error) { startupError = error.message; }
    }
    setInterval(() => {
      const vpnRevoked = () => mobile && activeTun && !globalThis.nextProAndroid('tunActive');
      if (startedAt && (!engine.child || vpnRevoked())) serialized(async () => {
        if (!startedAt || (engine.child && !vpnRevoked())) return;
        const message = engine.child ? 'Android 已关闭 VPN' : 'mihomo 已退出';
        await disconnect();
        startupError = message;
      }).catch(error => { startupError = error.message; });
    }, 1000).unref();
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ipcMain.handle('next-pro', async (event, action, value) => {
      if (event.senderFrame !== event.sender.mainFrame || event.sender !== window?.webContents ||
        !Object.hasOwn(actions, action)) return { error: '无效请求' };
      if (settingsActions.has(action) && !settingsUnlocked) return { error: '请先验证设置密码' };
      try { return { data: await actions[action](value) }; }
      catch (error) { return { error: error.message }; }
    });
    window = new BrowserWindow({
      width: 510, height: 810, minWidth: 360, minHeight: 520, title: 'Next Pro', icon: path.join(__dirname, 'assets', 'next-pro.png'),
      backgroundColor: '#0d111b', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    window.webContents.on('did-start-loading', () => { settingsUnlocked = false; });
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await window.loadFile(ui);
    if (process.argv.includes('--resume-proxy')) {
      serialized(connect).catch(error => { startupError = error.message; });
    }
  }).catch(error => {
    console.error(error);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (exiting || !engine) return;
    event.preventDefault();
    serialized(disconnect).catch(error => console.error(error.message)).finally(() => {
      exiting = true;
      app.quit();
    });
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.quit());
}
