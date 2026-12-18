import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const version = 'v1.19.35';
const platforms = { darwin: 'darwin', linux: 'linux', win32: 'windows' };
const architectures = { arm64: 'arm64', x64: 'amd64' };
const platform = platforms[process.platform];
const architecture = architectures[process.arch];
if (!platform || !architecture) throw new Error('请设置 MIHOMO_BIN 指向适用的 mihomo 可执行文件');
const variant = platform !== 'darwin' && architecture === 'amd64' ? '-v1' : '';
const extension = platform === 'windows' ? 'zip' : 'gz';
const asset = `mihomo-${platform}-${architecture}${variant}-${version}.${extension}`;
const response = await fetch(`https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/${version}`);
if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
const release = await response.json();
const entry = release.assets.find(item => item.name === asset);
if (!entry?.digest) throw new Error(`未找到带校验值的发行文件 ${asset}`);
const download = await fetch(entry.browser_download_url);
if (!download.ok) throw new Error(`下载失败 HTTP ${download.status}`);
const archive = Buffer.from(await download.arrayBuffer());
if ('sha256:' + createHash('sha256').update(archive).digest('hex') !== entry.digest) {
  throw new Error('发行文件 SHA-256 校验失败');
}
await mkdir('bin', { recursive: true });
if (extension === 'zip') {
  await writeFile('bin/mihomo.zip', archive);
  console.log('请将 bin/mihomo.zip 内的可执行文件解压并命名为 bin/mihomo.exe');
} else {
  await writeFile('bin/mihomo.tmp', gunzipSync(archive), { mode: 0o755 });
  await rename('bin/mihomo.tmp', 'bin/mihomo');
  console.log(`已安装 mihomo ${version}`);
}
