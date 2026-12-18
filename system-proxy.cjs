const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function command(...args) {
  try {
    return (await run('/usr/sbin/networksetup', args)).stdout;
  } catch {
    throw new Error('macOS 拒绝修改网络代理，请检查当前用户权限');
  }
}

async function read(service, kind) {
  const output = await command('-get' + kind, service);
  const value = key => output.match(new RegExp('^' + key + ': (.*)$', 'm'))?.[1]?.trim();
  const enabled = value('Enabled');
  const authentication = value('Authenticated Proxy Enabled');
  if (!enabled || !authentication) throw new Error('无法读取 macOS 代理状态');
  return { service, kind, enabled: enabled === 'Yes', server: value('Server'), port: Number(value('Port')), authenticated: authentication !== '0' };
}

async function snapshot() {
  const networkState = await new Promise((resolve, reject) => {
    const child = execFile('/usr/sbin/scutil', { timeout: 3000 }, (error, stdout) =>
      error ? reject(new Error('无法读取当前 macOS 网络服务')) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end('show State:/Network/Global/IPv4\nshow State:/Network/Global/IPv6\n');
  });
  const interfaces = new Set([...networkState.matchAll(/PrimaryInterface\s*:\s*(\S+)/g)].map(match => match[1]));
  const order = await command('-listnetworkserviceorder');
  const services = [...order.matchAll(/^\(\d+\) (.+)\r?\n\(Hardware Port: [^\r\n]*, Device: ([^)]*)\)/gm)]
    .filter(match => interfaces.has(match[2])).map(match => match[1].trim());
  if (!services.length) throw new Error('无法找到可设置系统代理的当前网络服务');
  const entries = [];
  for (const service of services) {
    const [pac, discovery] = await Promise.all([
      command('-getautoproxyurl', service), command('-getproxyautodiscovery', service)
    ]);
    if (/Enabled:\s*Yes|Auto Proxy Discovery:\s*On/i.test(pac + '\n' + discovery)) {
      throw new Error('当前网络已经启用代理自动配置，请关闭后重试');
    }
    for (const kind of ['webproxy', 'securewebproxy']) {
      const entry = await read(service, kind);
      if (entry.authenticated) throw new Error('当前网络已设置需要认证的代理，无法安全接管');
      entries.push(entry);
    }
  }
  return entries;
}

async function enable(entries, port) {
  for (const { service, kind } of entries) {
    await command('-set' + kind, service, '127.0.0.1', String(port), 'off');
    await command('-set' + kind + 'state', service, 'on');
    const current = await read(service, kind);
    if (!current.enabled || current.server !== '127.0.0.1' || current.port !== port) {
      throw new Error('macOS 系统代理未能启用');
    }
  }
}

async function restore(entries, port) {
  let failed = false;
  for (const entry of entries) {
    try {
      const { service, kind, enabled, server, port: oldPort } = entry;
      const current = await read(service, kind);
      if (current.server !== '127.0.0.1' || current.port !== port) {
        if (current.server === server && current.port === oldPort && current.enabled !== enabled) {
          await command('-set' + kind + 'state', service, enabled ? 'on' : 'off');
        }
        continue;
      }
      if (server && oldPort > 0) await command('-set' + kind, service, server, String(oldPort), 'off');
      await command('-set' + kind + 'state', service, enabled ? 'on' : 'off');
      if ((await read(service, kind)).enabled !== enabled) failed = true;
    } catch { failed = true; }
  }
  if (failed) throw new Error('部分系统代理设置恢复失败，请在 macOS 网络设置中检查');
}

module.exports = { snapshot, enable, restore };
