const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const windows = process.platform === 'win32';
const supported = windows || (process.platform === 'linux' && /GNOME/i.test(process.env.XDG_CURRENT_DESKTOP || ''));
const registry = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

async function powershell(script) {
  const encoded = Buffer.from('$ErrorActionPreference="Stop";' + script, 'utf16le').toString('base64');
  try {
    return (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 15000 })).stdout.trim();
  } catch { throw new Error('Windows 无法修改当前用户的系统代理'); }
}

function literal(value) { return "'" + value.replaceAll("'", "''") + "'"; }

const refresh = `
Add-Type -Namespace NextPro -Name Internet -MemberDefinition '
[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError=true)]
public static extern bool InternetSetOption(System.IntPtr handle, int option, System.IntPtr buffer, int length);';
[void][NextPro.Internet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0);
[void][NextPro.Internet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0);
`;

const keys = [
  ['org.gnome.system.proxy', 'mode'],
  ...['http', 'https', 'socks'].flatMap(scheme => ['host', 'port'].map(key => ['org.gnome.system.proxy.' + scheme, key]))
];

async function gsettings(...args) {
  try { return (await run('gsettings', args, { timeout: 5000 })).stdout.trim(); }
  catch { throw new Error('无法修改当前 GNOME 桌面的系统代理'); }
}

async function snapshot() {
  if (windows) {
    const values = JSON.parse(await powershell(`
      $key=Get-Item -LiteralPath '${registry}';
      $result=@{};
      foreach($name in @('ProxyEnable','ProxyServer','AutoConfigURL')) {
        $result[$name]=$key.GetValue($name);
      }
      $result | ConvertTo-Json -Compress
    `));
    if (values.AutoConfigURL) throw new Error('Windows 已启用代理自动配置，请关闭后重试');
    return values;
  }
  const values = await Promise.all(keys.map(([schema, key]) => gsettings('get', schema, key)));
  if (values[0] === "'auto'") throw new Error('GNOME 已启用代理自动配置，请关闭后重试');
  return values;
}

async function enable(_entries, port) {
  if (windows) {
    const target = '127.0.0.1:' + port;
    await powershell(`
      $path='${registry}';
      Set-ItemProperty -LiteralPath $path -Name ProxyServer -Value '${target}' -Type String;
      Set-ItemProperty -LiteralPath $path -Name ProxyEnable -Value 1 -Type DWord;
      ${refresh}
    `);
    return;
  }
  for (const [schema, key] of keys.slice(1)) {
    await gsettings('set', schema, key, key === 'host' ? "'127.0.0.1'" : String(port));
  }
  await gsettings('set', ...keys[0], "'manual'");
}

async function restore(entries, port) {
  if (windows) {
    const script = ['ProxyEnable', 'ProxyServer'].map(name => {
      const value = entries[name];
      return value == null ? `Remove-ItemProperty -LiteralPath $path -Name ${name} -ErrorAction SilentlyContinue;` :
        `Set-ItemProperty -LiteralPath $path -Name ${name} -Value ${name === 'ProxyEnable' ? Number(value) : literal(String(value))};`;
    }).join('\n');
    await powershell(`
      $path='${registry}';
      $key=Get-Item -LiteralPath $path;
      if($key.GetValue('ProxyServer') -eq '127.0.0.1:${port}') {
        ${script}
        ${refresh}
      }
    `);
    return;
  }
  const values = await Promise.all(keys.map(([schema, key]) => gsettings('get', schema, key)));
  const ownedPairs = keys.slice(1).map(([schema], index) => ({
    schema, index: index + 1, owned: index % 2 === 0 && values[index + 1] === "'127.0.0.1'" &&
      [String(port), entries[index + 2]].includes(values[index + 2])
  })).filter(pair => pair.owned);
  if (ownedPairs.length && values[0] === "'manual'") await gsettings('set', ...keys[0], entries[0]);
  for (const { schema, index } of ownedPairs) {
    if (values[index + 1] === String(port)) await gsettings('set', schema, 'port', entries[index + 1]);
    await gsettings('set', schema, 'host', entries[index]);
  }
}

module.exports = { supported, snapshot, enable, restore };
