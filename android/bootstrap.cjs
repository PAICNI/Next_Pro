const http = require('node:http');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Module = require('node:module');

const [userData, nativeDirectory, port, token] = process.argv.slice(2);
const binding = process._linkedBinding('nextpro_android');
function native(operation, payload = {}) {
  const reply = JSON.parse(binding.invoke(operation, JSON.stringify(payload)));
  if (reply.error) throw new Error(reply.error);
  return reply.data;
}

process.env.NEXT_PRO_ANDROID = '1';
process.env.MIHOMO_BIN = path.join(nativeDirectory, 'libmihomo.so');
globalThis.nextProAndroid = native;

const app = new EventEmitter();
app.getPath = key => {
  if (key !== 'userData') throw new Error('Unsupported Android data path');
  return userData;
};
app.getVersion = () => require('../package.json').version;
app.setName = () => {};
app.requestSingleInstanceLock = () => true;
app.whenReady = () => Promise.resolve();
app.quit = () => {
  let prevented = false;
  app.emit('before-quit', { preventDefault() { prevented = true; } });
  if (!prevented) server.close(() => process.exit(0));
};

const ipc = new Map();
const fileNames = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/renderer.js', ['renderer.js', 'text/javascript']],
  ['/android-client.js', ['android-client.js', 'text/javascript']]
]);
let browserWindow;
const server = http.createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  try {
    const file = request.method === 'GET' && fileNames.get(request.url);
    if (file) {
      response.setHeader('Content-Type', file[1]);
      response.end(await fs.readFile(path.join(__dirname, '..', 'ui', file[0])));
      return;
    }
    const origin = 'http://127.0.0.1:' + port;
    if (request.method !== 'POST' || request.url !== '/bridge' || request.headers.authorization !== 'Bearer ' + token ||
        request.headers.origin !== origin) {
      response.writeHead(404).end();
      return;
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 256 * 1024) throw new Error('请求过大');
      chunks.push(chunk);
    }
    const { action, payload } = JSON.parse(Buffer.concat(chunks));
    const contents = browserWindow.webContents;
    const handler = ipc.get('next-pro');
    const result = await handler({ sender: contents, senderFrame: contents.mainFrame }, action, payload);
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify(result));
  } catch {
    response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Android 请求失败' }));
  }
});

class BrowserWindow {
  constructor() {
    this.webContents = new EventEmitter();
    this.webContents.mainFrame = {};
    this.webContents.setWindowOpenHandler = () => {};
    browserWindow = this;
  }

  async loadFile() {
    await new Promise((resolve, reject) => server.once('error', reject).listen(Number(port), '127.0.0.1', resolve));
    native('ready');
  }
}

const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => Buffer.from(native('encrypt', { text }), 'base64'),
  decryptStringAsync: async bytes => ({ result: native('decrypt', { text: bytes.toString('base64') }) })
};

const dialog = {
  async showSaveDialog() {
    const uri = native('pick', { save: true });
    if (!uri) return { canceled: true };
    const filePath = path.join(userData, randomUUID() + '.nextpro');
    return { filePath, commit: () => native('writeDocument', { uri, path: filePath }), cleanup: () => fs.rm(filePath, { force: true }) };
  },
  async showOpenDialog() {
    const uri = native('pick', { save: false });
    if (!uri) return { canceled: true };
    const filePath = path.join(userData, randomUUID() + '.nextpro');
    try { native('readDocument', { uri, path: filePath }); }
    catch (error) {
      await fs.rm(filePath, { force: true });
      throw error;
    }
    return { filePaths: [filePath], cleanup: () => fs.rm(filePath, { force: true }) };
  }
};

const platform = {
  app, BrowserWindow, dialog, ipcMain: { handle: (channel, callback) => ipc.set(channel, callback) }, safeStorage,
  session: { defaultSession: { setPermissionRequestHandler() {} } }
};
const originalLoad = Module._load;
Module._load = function (id, ...args) {
  return id === 'electron' ? platform : originalLoad.call(this, id, ...args);
};
require('../main.cjs');
