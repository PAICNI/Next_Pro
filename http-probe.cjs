const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { performance } = require('node:perf_hooks');

function agentFor(port) {
  const agent = new https.Agent({ keepAlive: true });
  if (!port) return agent;
  agent.createConnection = (options, done) => {
    const target = options.host + ':' + options.port;
    const connect = http.request({ hostname: '127.0.0.1', port, method: 'CONNECT', path: target, headers: { Host: target } });
    connect.on('error', done);
    connect.on('connect', (reply, socket, head) => {
      if (reply.statusCode !== 200) {
        socket.destroy();
        done(new Error('代理连接失败'));
        return;
      }
      if (head.length) socket.unshift(head);
      const secure = tls.connect({ socket, servername: options.host });
      secure.once('error', done);
      secure.once('secureConnect', () => {
        secure.removeListener('error', done);
        done(null, secure);
      });
    });
    connect.setTimeout(4500, () => connect.destroy(new Error('代理连接超时')));
    connect.end();
  };
  return agent;
}

function request(agent, url, timeout, redirects = 0, capture = false) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const signal = AbortSignal.timeout(timeout);
    const call = https.get(url, { agent, signal }, response => {
      const status = response.statusCode;
      const headersAt = performance.now();
      const location = response.headers.location;
      if (redirects && status >= 300 && status < 400 && location) {
        response.resume();
        response.once('end', () => request(agent, new URL(location, url), timeout, redirects - 1, capture)
          .then(result => resolve({ ...result, total: Math.round(performance.now() - started) }), reject));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        if (!capture) return;
        size += chunk.length;
        if (size > 1024 * 1024) call.destroy(new Error('响应过大'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status, firstByte: Math.round(headersAt - started),
        total: Math.max(1, Math.round(performance.now() - started)), body: Buffer.concat(chunks).toString('utf8') }));
    });
    call.on('error', reject);
  });
}

async function latency(port, url) {
  const agent = agentFor(port);
  try {
    const first = await request(agent, url, 4500, 10);
    await new Promise(resolve => setTimeout(resolve, 100));
    const second = await request(agent, url, 4500, 10);
    return Math.min(first.total, second.total);
  } finally { agent.destroy(); }
}

async function fetchSite(port, url, capture = false) {
  const agent = agentFor(port);
  try { return await request(agent, url, 8000, 0, capture); }
  finally { agent.destroy(); }
}

module.exports = { latency, fetchSite };
