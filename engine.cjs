const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { networkInterfaces } = require('node:os');
const { constants } = require('node:fs');
const { copyFile, readFile, rename, rm, stat, writeFile } = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { stringify } = require('yaml');

const latencyTestURL = 'https://www.google.com/generate_204';
const latencyExpectedStatus = 204;
const { latency, fetchSite } = require('./http-probe.cjs');
const mobile = process.env.NEXT_PRO_ANDROID === '1';
const latencyConcurrency = 6;
const coreFilename = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo';
const packagedDesktop = process.versions.electron && !process.defaultApp;
const coreDirectory = packagedDesktop ? process.resourcesPath : path.join(__dirname, 'bin');
const binary = process.env.MIHOMO_BIN || path.join(coreDirectory, coreFilename);

function prepare(profile) {
  const groups = Array.isArray(profile['proxy-groups']) ? structuredClone(profile['proxy-groups']) : [];
  const rules = Array.isArray(profile.rules) ? [...profile.rules] : [];
  const names = profile.proxies.map(proxy => proxy.name);
  const used = new Set([...names, ...groups.map(group => group.name)]);
  function unique(base) {
    let name = base;
    for (let i = 2; used.has(name); i++) name = base + ' ' + i;
    used.add(name);
    return name;
  }
  const auto = unique('Next Pro 自动选择');
  const healthAuto = unique('Next Pro 自动测速');
  const finalTarget = rules.findLast(rule => typeof rule === 'string' && /^(MATCH|FINAL),/i.test(rule))?.split(',')[1]?.trim();
  let group = groups.find(item => item.type === 'select' && item.name === finalTarget);
  if (!group && !finalTarget) group = groups.find(item => item.type === 'select');
  if (group) {
    group.proxies = [...new Set([auto, ...names, ...(group.proxies || [])])];
  } else {
    group = { name: unique('Next Pro 节点'), type: 'select', proxies: [auto, ...names] };
    groups.push(group);
    if (finalTarget && used.has(finalTarget)) {
      const index = rules.findLastIndex(rule => /^(MATCH|FINAL),/i.test(rule));
      rules[index] = rules[index].replace(/^((?:MATCH|FINAL),)[^,]+/i, '$1' + group.name);
    }
  }
  groups.push({ name: healthAuto, type: 'url-test', proxies: names, url: latencyTestURL,
    'expected-status': latencyExpectedStatus, interval: 300, tolerance: 0, lazy: false, hidden: true });
  groups.push({ name: auto, type: 'select', proxies: [healthAuto, ...names], hidden: true });
  const latencyGroups = Array.from({ length: latencyConcurrency }, (_, index) => {
    const name = unique('Next Pro 延时测试 ' + (index + 1));
    groups.push({ name, type: 'select', proxies: names, hidden: true });
    return name;
  });
  if (!finalTarget) rules.push('MATCH,' + group.name);
  return { auto, healthAuto, group: group.name, latencyGroups, settings: {
    proxies: profile.proxies,
    'proxy-groups': groups,
    rules,
    ...Object.fromEntries(['proxy-providers', 'rule-providers', 'ipv6', 'geodata-mode', 'geox-url'].filter(key => key in profile).map(key => [key, profile[key]]))
  } };
}

async function seedGeodata(directory, profile) {
  const geoDirectory = path.join(packagedDesktop ? process.resourcesPath : path.join(__dirname, 'assets'), 'geodata');
  const stampFile = path.join(directory, 'bundled-geodata-version');
  const stamp = 'meta-rules-dat-2026-12-13';
  const oldStamp = await readFile(stampFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const sources = profile['geox-url'] || {};
  const official = ['geosite', 'mmdb'].every(key =>
    !sources[key] || String(sources[key]).startsWith('https://github.com/MetaCubeX/meta-rules-dat/releases/download/'));
  for (const name of ['GeoSite.dat', 'geoip.metadb']) {
    const source = path.join(geoDirectory, name);
    const destination = path.join(directory, name);
    const current = await stat(destination).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!current || (official && (oldStamp !== stamp || current.size < 1024))) {
      const temporary = destination + '.next-pro-' + randomBytes(6).toString('hex');
      try {
        await copyFile(source, temporary, constants.COPYFILE_EXCL);
        await rename(temporary, destination);
      } finally { await rm(temporary, { force: true }); }
    }
  }
  if (official && oldStamp !== stamp) await writeFile(stampFile, stamp, { mode: 0o600 });
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

class Engine {
  constructor(directory) {
    this.directory = directory;
    this.secret = randomBytes(32).toString('hex');
    this.rate = { up: 0, down: 0 };
  }

  async request(route, options = {}) {
    const response = await fetch(`http://127.0.0.1:${this.controller}${route}`, {
      ...options,
      signal: options.signal || AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + this.secret, 'Content-Type': 'application/json' }
    });
    if (!response.ok) throw new Error(`mihomo API HTTP ${response.status}`);
    return response;
  }

  async launch(profile, selected, ports = {}) {
    await seedGeodata(this.directory, profile);
    this.profile = profile;
    this.layout = prepare(profile);
    this.controller = ports.controller || await freePort();
    this.mixed = ports.mixed || await freePort();
    while (this.mixed === this.controller) this.mixed = await freePort();
    const usedPorts = new Set([this.controller, this.mixed]);
    async function addListener(name, proxy) {
      let port;
      do { port = await freePort(); } while (usedPorts.has(port));
      usedPorts.add(port);
      return { name, type: 'http', listen: '127.0.0.1', port, proxy };
    }
    const siteListener = await addListener('next-pro-site-test', this.layout.group);
    this.probePort = siteListener.port;
    const latencyListeners = [];
    for (const [index, group] of this.layout.latencyGroups.entries()) {
      latencyListeners.push(await addListener('next-pro-latency-' + (index + 1), group));
    }
    this.latencyListeners = latencyListeners;
    const tunDevice = ports.tun && !mobile ?
      (process.platform === 'darwin' ? 'utun' + (100 + this.probePort % 800) : 'NextProTun') : null;
    if (tunDevice && networkInterfaces()[tunDevice]) throw new Error('Next Pro 虚拟网卡名称已被占用');
    const config = path.join(this.directory, ports.validation ? 'validation.yaml' : 'mihomo.yaml');
    await writeFile(config, stringify({
      ...this.layout.settings,
      'external-controller': `127.0.0.1:${this.controller}`,
      'mixed-port': this.mixed,
      listeners: [siteListener, ...latencyListeners],
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      'log-level': ports.tun ? 'info' : 'warning',
      mode: 'rule',
      ...(ports.tun && {
        tun: { enable: true, ...(mobile ? { 'file-descriptor': 3 } : { device: tunDevice }),
          stack: mobile ? 'gvisor' : 'mixed', 'auto-route': !mobile, 'auto-detect-interface': !mobile,
          'dns-hijack': ['any:53'] },
        dns: { enable: true, 'enhanced-mode': 'fake-ip',
          nameserver: ['https://dns.google/dns-query', 'https://cloudflare-dns.com/dns-query'] }
      }),
      secret: this.secret
    }), { mode: 0o600 });
    let launchError;
    const stdio = ports.tun ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'ignore'];
    if (mobile && ports.tun) {
      try { stdio.push(globalThis.nextProAndroid('openTun')); }
      catch (error) {
        globalThis.nextProAndroid('closeTun');
        throw error;
      }
      this.mobileTun = true;
    }
    const child = spawn(binary, ['-d', this.directory, '-f', config], { stdio, windowsHide: true });
    this.child = child;
    let tunReady = false;
    const tunMessages = [];
    if (ports.tun) {
      for (const stream of [child.stdout, child.stderr]) {
        const lines = createInterface({ input: stream });
        lines.on('line', line => {
          if (/\[TUN\]|Start TUN listening error/i.test(line)) {
            if (tunMessages.length < 20) tunMessages.push(line.slice(0, 500));
            if (/adapter listening at/i.test(line)) tunReady = true;
          }
        });
      }
    }
    child.once('error', error => { launchError = error; if (this.child === child) this.child = null; });
    child.once('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.closeMobileTun();
      }
    });
    try {
      const deadline = Date.now() + 45_000;
      while (true) {
        if (launchError?.code === 'ENOENT') throw new Error('未安装 mihomo，请运行 npm run core:install');
        if (launchError || this.child !== child) throw new Error('mihomo 启动失败，请检查订阅配置或端口占用');
        try {
          await this.request('/version', { signal: AbortSignal.timeout(500) });
          break;
        } catch {
          if (Date.now() >= deadline) throw new Error('mihomo 启动超时，请检查规则资源是否可下载');
          await sleep(150);
        }
      }
      await this.choose(this.layout.auto, this.layout.healthAuto);
      await this.select(selected);
      if (ports.mode && ports.mode !== 'rule') await this.setMode(ports.mode);
      if (ports.tun) {
        const ready = () => tunReady && (!tunDevice || Boolean(networkInterfaces()[tunDevice]));
        for (let i = 0; i < 30 && this.child === child && !ready(); i++) await sleep(100);
        if (!ready()) {
          await writeFile(path.join(this.directory, 'tun-error.log'), tunMessages.join('\n'), { mode: 0o600 }).catch(() => {});
          throw new Error(mobile ? 'Android VPN 已授权，但 Mihomo 未能接入虚拟网卡' :
            '虚拟网卡未创建，请以系统管理员权限运行 Next Pro 后重试');
        }
      }
      this.traffic = new AbortController();
      this.streamTraffic(this.traffic.signal).catch(() => {});
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async streamTraffic(signal) {
    while (!signal.aborted && this.child) {
      try {
        const response = await this.request('/traffic', { signal });
        const lines = createInterface({ input: Readable.fromWeb(response.body) });
        for await (const line of lines) this.rate = JSON.parse(line);
      } catch {
        this.rate = { up: 0, down: 0 };
      }
      if (!signal.aborted) await sleep(500);
    }
  }

  async choose(group, name) {
    await this.request('/proxies/' + encodeURIComponent(group), {
      method: 'PUT',
      body: JSON.stringify({ name })
    });
  }

  async select(node) {
    await this.choose(this.layout.group, node ?? this.layout.auto);
  }

  async setMode(mode) {
    if (mode === 'global' && this.layout.group !== 'GLOBAL') await this.choose('GLOBAL', this.layout.group);
    await this.request('/configs', { method: 'PATCH', body: JSON.stringify({ mode }) });
  }

  async setFastest(node) {
    clearTimeout(this.fastestTimer);
    const { auto, healthAuto } = this.layout;
    const child = this.child;
    await this.choose(auto, node ?? healthAuto);
    if (node) {
      this.fastestTimer = setTimeout(() => {
        if (this.child === child) this.choose(auto, healthAuto).catch(() => {});
      }, 300_000);
      this.fastestTimer.unref();
    }
  }

  async delay(node, slot) {
    const { port, proxy } = this.latencyListeners[slot];
    await this.choose(proxy, node);
    return latency(port, latencyTestURL);
  }

  closeMobileTun() {
    if (!this.mobileTun) return;
    this.mobileTun = false;
    try { globalThis.nextProAndroid('closeTun'); } catch {}
  }

  async stop() {
    clearTimeout(this.fastestTimer);
    this.traffic?.abort();
    this.rate = { up: 0, down: 0 };
    const child = this.child;
    if (!child?.pid) { this.closeMobileTun(); return; }
    const exited = once(child, 'exit');
    child.kill();
    if (!await Promise.race([exited.then(() => true), sleep(2500, false, { ref: false })])) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}

async function lookupIP(port) {
  try {
    const { body } = await fetchSite(port, 'https://ipinfo.io/json', true);
    const { ip, city, region, country, org } = JSON.parse(body);
    return net.isIP(ip) ? { ip, city, region, country, org } : {};
  } catch { return {}; }
}

const testSites = [
  { id: 'Google', url: 'https://www.google.com/' },
  { id: 'GitHub', url: 'https://github.com/' },
  { id: 'Netflix', url: 'https://www.netflix.com/' }
];

async function testConnectivity(port) {
  if (!port) throw new Error('节点测试代理尚未启动');
  return Promise.all(testSites.map(async ({ id, url }) => {
    try {
      const result = await fetchSite(port, url);
      return { id, state: result.status >= 200 && result.status < 400 ? 'reachable' : 'http',
        code: result.status, latency: result.firstByte };
    } catch (error) {
      return { id, state: error.name === 'AbortError' ? 'timeout' : 'failed' };
    }
  }));
}

module.exports = { Engine, latencyConcurrency, testConnectivity, lookupIP };
