const { CookieJar } = require('tough-cookie');
const { parse } = require('yaml');

function urlOf(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请输入完整的 HTTP(S) 地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请输入不含账号信息的 HTTP(S) 地址');
  }
  url.hash = '';
  return url;
}

async function getProfile({ panelUrl, password }) {
  const url = urlOf(panelUrl);
  const deadline = AbortSignal.timeout(35_000);
  const jar = new CookieJar();
  async function request(target, options = {}, redirects = 0) {
    if (redirects > 5 || target.origin !== url.origin) {
      throw new Error('订阅或面板发生跨站重定向，请填写最终地址');
    }
    const headers = new Headers(options.headers);
    headers.set('User-Agent', 'Clash.Meta/NextPro');
    const cookies = await jar.getCookieString(target.href);
    if (cookies) headers.set('Cookie', cookies);
    let response;
    try {
      response = await fetch(target, { ...options, headers, signal: deadline, redirect: 'manual' });
    } catch { throw new Error('访问 CFNext 失败，请检查地址和网络'); }
    for (const cookie of response.headers.getSetCookie()) await jar.setCookie(cookie, target.href);
    const location = response.headers.get('location');
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const preserve = [307, 308].includes(response.status);
      return request(new URL(location, target), preserve ? options : {}, redirects + 1);
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error('CFNext 响应超过 8 MB');
      chunks.push(Buffer.from(chunk));
    }
    return { status: response.status, text: Buffer.concat(chunks).toString('utf8'), url: target };
  }

  if (!password) throw new Error('请输入 CFNext 管理密码');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('远程面板登录需要 HTTPS');
  }
  let page = await request(url, { headers: { Accept: 'text/html' } });
  if (url.pathname === '/' && page.url.pathname === '/' && !isLoginPage(page.text)) {
    page = await request(new URL('/123', url), { headers: { Accept: 'text/html' } });
  }
  if (page.status !== 200) throw new Error(`读取面板登录页失败（HTTP ${page.status}）`);
  if (/<input\b[^>]*\bid\s*=\s*["']pwd2["']/i.test(page.text)) {
    throw new Error('请先在浏览器完成 CFNext 面板的首次密码设置');
  }
  if (!isLoginPage(page.text)) {
    throw new Error('未找到 CFNext 登录页，请填写浏览器实际登录时的完整前端地址（含入口路径）');
  }
  const endpoint = page.text.match(/fetch\(\s*["'](\/[^"']*)["']\s*,\s*\{\s*method\s*:\s*["']POST["']/)?.[1];
  const loginURL = endpoint ? new URL(endpoint, page.url) : page.url;
  const json = page.text.includes('application/json') && !page.text.includes('application/x-www-form-urlencoded');
  const login = await request(loginURL, {
    method: 'POST',
    headers: { 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
    body: json ? JSON.stringify({ password }) : new URLSearchParams({ password, next: page.url.pathname })
  });
  const signedIn = decodeJSON(login.text);
  if (login.status < 200 || login.status >= 300 || !signedIn?.ok) {
    throw new Error(`CFNext 登录失败（HTTP ${login.status}），请检查面板路径和密码`);
  }
  const panelURLs = new Set([page.url.href]);
  if (typeof signedIn.next === 'string') {
    const next = new URL(signedIn.next, page.url);
    if (next.origin === url.origin) panelURLs.add(next.href);
  }
  const backendsResponse = await request(new URL('/backends', url));
  const backendInfo = backendsResponse.status === 200 ? decodeJSON(backendsResponse.text) : null;
  const split = Array.isArray(backendInfo?.backends) && typeof backendInfo.multi === 'boolean';
  const attempted = new Set();
  let subscriptionError;
  async function download(path) {
    const target = new URL(path, url);
    if (attempted.has(target.href)) return;
    attempted.add(target.href);
    const response = await request(target, { headers: { Accept: 'text/yaml, */*' } });
    try { return parseProfile(response); } catch (error) { subscriptionError = error; }
  }
  if (split) {
    if (!backendInfo.backends.length) throw new Error('CFNext 前端未配置后端 Worker');
    const entry = page.url.pathname.replace(/\/$/, '');
    const profile = await download(entry + '/sub/clash');
    if (profile) return profile;
  }
  const roots = new Set();
  for (const address of panelURLs) {
    const panel = await request(new URL(address));
    const prefix = panel.text.match(/\b(?:var|let|const)\s+APIPATH\s*=\s*["']([^"']*)["']/)?.[1];
    if (prefix !== undefined) {
      const declared = new URL(prefix || '/', panel.url);
      if (declared.origin === url.origin) roots.add(declared.pathname);
    }
  }
  roots.add('/');
  for (const address of panelURLs) roots.add(new URL(address).pathname);
  let config;
  for (const root of roots) {
    const path = root.replace(/\/$/, '').replace(/\/api$/, '') + '/api/';
    for (const endpoint of ['config', 'bootstrap']) {
      const result = await request(new URL(path + endpoint, url));
      const body = decodeJSON(result.text);
      if (result.status !== 200 || body?.ok !== true) continue;
      const data = body.data?.config ?? body.config ?? body.data;
      if (data && typeof data === 'object' && !data._configError) {
        config = data;
        break;
      }
    }
    if (config) break;
  }
  if (!config && !subscriptionError) throw new Error('无法读取已登录面板的订阅配置');
  if (config) {
    // Older CFNext versions may serve subscriptions under the configured path instead of the UUID.
    const candidates = [config.subUrl, config.uuid || config.UUID, config.path]
      .map(segment => String(segment || '').trim()).filter(Boolean);
    for (const rawPath of candidates.length ? candidates : ['']) {
      const profile = await download(subscriptionPath(rawPath, url));
      if (profile) return profile;
    }
  }
  if (split) {
    throw new Error('CFNext 分离版 · ' + subscriptionError.message + '，请检查前端面板的后端连接及 Clash 订阅');
  }
  throw subscriptionError;
}

function subscriptionPath(rawPath, url) {
  let subscription = rawPath;
  if (/^https?:\/\//i.test(rawPath)) {
    const explicit = new URL(rawPath);
    if (explicit.origin !== url.origin) throw new Error('面板返回了跨站订阅地址，请检查 Pages 域名配置');
    subscription = explicit.pathname;
  }
  const segment = subscription.replace(/^\/+|\/+$/g, '').replace(/\/sub(?:\/clash)?$/i, '');
  const path = !segment || /^sub(?:\/clash)?$/i.test(segment) ? 'sub/clash' : segment + '/sub/clash';
  return '/' + path.split('/').map(part => {
    try { return encodeURIComponent(decodeURIComponent(part)); } catch { return encodeURIComponent(part); }
  }).join('/');
}

function isLoginPage(text) {
  return /<input\b[^>]*\btype\s*=\s*["']password["']/i.test(text) ||
    /fetch\(\s*["']\/[^"']*\/login["']\s*,/i.test(text);
}

function parseProfile(response) {
  if (response.status !== 200) throw new Error(`订阅下载失败（HTTP ${response.status}）`);
  let profile;
  try { profile = parse(response.text); } catch { throw new Error('订阅包含无效 YAML'); }
  if (!profile || !Array.isArray(profile.proxies) || !profile.proxies.length ||
      profile.proxies.some(proxy => !proxy || typeof proxy.name !== 'string' || !proxy.name.trim())) {
    throw new Error('面板订阅未包含可导入的 mihomo 节点');
  }
  return profile;
}

function decodeJSON(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function getProfileWithFallback(draft) {
  const addresses = [draft.panelUrl, ...(draft.fallbackUrls || [])];
  const labels = ['常用面板', '兜底面板 1', '兜底面板 2'];
  const failures = [];
  for (const [index, address] of addresses.entries()) {
    if (!address) continue;
    const source = labels[index];
    try {
      const password = await draft.passwordFor(index);
      return { profile: await getProfile({ panelUrl: address, password }), source };
    }
    catch (error) { failures.push(source + ' · ' + error.message); }
  }
  if (!failures.length) throw new Error('请填写 CFNext 面板地址');
  throw new Error(failures.join('；'));
}

module.exports = { getProfileWithFallback, urlOf };
