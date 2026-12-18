import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

export const version = 'v1.19.35';
const names = {
  'darwin-arm64': 'darwin-arm64',
  'win32-x64': 'windows-amd64-v1',
  'win32-arm64': 'windows-arm64',
  'linux-x64': 'linux-amd64-v1',
  'android-arm64-v8a': 'android-arm64-v8',
  'android-armeabi-v7a': 'android-armv7'
};
let release;
export async function getCore(target, directory) {
  const variant = names[target];
  if (!variant) throw new Error('Unsupported mihomo target: ' + target);
  release ??= (async () => {
    const response = await fetch('https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/' + version);
    if (!response.ok) throw new Error('Mihomo release lookup failed: ' + response.status);
    return response.json();
  })();
  const extension = target.startsWith('win32-') ? 'zip' : 'gz';
  const archiveName = `mihomo-${variant}-${version}.${extension}`;
  const asset = (await release).assets.find(item => item.name === archiveName);
  if (!asset?.digest) throw new Error('Missing release asset or SHA-256: ' + archiveName);
  await mkdir(directory, { recursive: true });
  const archive = path.join(directory, archiveName);
  let buffer = await readFile(archive).catch(() => null);
  if (!buffer || 'sha256:' + createHash('sha256').update(buffer).digest('hex') !== asset.digest) {
    const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error('Mihomo download failed: ' + response.status);
    buffer = Buffer.from(await response.arrayBuffer());
    if ('sha256:' + createHash('sha256').update(buffer).digest('hex') !== asset.digest) {
      throw new Error('Mihomo SHA-256 mismatch: ' + archiveName);
    }
    await writeFile(archive, buffer);
  }
  const executable = path.join(directory, extension === 'zip' ? 'mihomo.exe' : 'mihomo');
  if (extension === 'zip') {
    const work = await mkdtemp(path.join(tmpdir(), 'next-pro-mihomo-'));
    try {
      const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split('\n');
      const entry = entries.find(name => /^[\w.-]+\.exe$/i.test(name));
      if (!entry) throw new Error('Mihomo archive contains no executable');
      await writeFile(executable, execFileSync('unzip', ['-p', archive, entry], { maxBuffer: 128 * 1024 * 1024 }), { mode: 0o755 });
    } finally { await rm(work, { recursive: true, force: true }); }
  } else {
    await writeFile(executable, gunzipSync(buffer), { mode: 0o755 });
  }
  return executable;
}
