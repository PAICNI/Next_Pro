import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { version } from './mihomo.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cache = path.join(root, '.packaging-cache/android-core');
const patch = path.join(root, 'packaging/mihomo-android-vpn.patch');
const sourceName = 'mihomo-' + version + '.tar.gz';
const sourceHash = 'e12ba99db5c0d551c32d1701e86e06827942c2e87e675570cdcffacc08fa5647';
const sourceURL = 'https://codeload.github.com/MetaCubeX/mihomo/tar.gz/refs/tags/' + version;
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });

async function archivePath() {
  await mkdir(cache, { recursive: true });
  const file = path.join(cache, sourceName);
  const verified = async () => {
    const bytes = await readFile(file).catch(() => null);
    return bytes && createHash('sha256').update(bytes).digest('hex') === sourceHash;
  };
  if (!await verified()) {
    run('curl', ['-fLsS', '--retry', '2', sourceURL, '-o', file]);
    if (!await verified()) throw new Error('Mihomo source SHA-256 mismatch');
  }
  return file;
}

export async function buildAndroidCore(abi, ndkBin) {
  const arm64 = abi === 'arm64-v8a';
  if (!arm64 && abi !== 'armeabi-v7a') throw new Error('Unsupported Android ABI ' + abi);
  const sdkGo = path.join(root, '.packaging-cache/go-sdk/go/bin/go');
  const go = process.env.GO_EXE || await access(sdkGo).then(() => sdkGo, () => 'go');
  const revision = createHash('sha256').update(await readFile(patch)).digest('hex').slice(0, 12);
  const output = path.join(cache, `mihomo-${version}-${abi}-${revision}.so`);
  if (await access(output).then(() => true, () => false)) return output;
  const work = await mkdtemp(path.join(tmpdir(), 'next-pro-mihomo-build-'));
  try {
    run('tar', ['-xzf', await archivePath(), '-C', work]);
    const source = path.join(work, 'mihomo-' + version.slice(1));
    run('patch', ['-p1', '-i', patch], { cwd: source });
    const cc = path.join(ndkBin, arm64 ? 'aarch64-linux-android26-clang' : 'armv7a-linux-androideabi26-clang');
    const ldflags = '-w -s -buildid= -extldflags=-Wl,-z,max-page-size=16384 ' +
      '-X github.com/metacubex/mihomo/constant.Version=' + version + '-nextpro';
    const binary = path.join(work, 'libmihomo.so');
    run(go, ['build', '-mod=readonly', '-p', '6', '-tags', 'with_gvisor', '-trimpath', '-ldflags', ldflags, '-o', binary, '.'],
      { cwd: source, env: { ...process.env, GOOS: 'android', GOARCH: arm64 ? 'arm64' : 'arm',
        ...(arm64 ? {} : { GOARM: '7' }), CGO_ENABLED: '1', CC: cc } });
    await cp(binary, output);
    return output;
  } finally { await rm(work, { recursive: true, force: true }); }
}

export async function writeAndroidCoreSource(destination) {
  const work = await mkdtemp(path.join(tmpdir(), 'next-pro-mihomo-source-'));
  try {
    run('tar', ['-xzf', await archivePath(), '-C', work]);
    const source = path.join(work, 'mihomo-' + version.slice(1));
    run('patch', ['-p1', '-i', patch], { cwd: source });
    await cp(patch, path.join(source, 'next-pro-android-vpn.patch'));
    await writeFile(path.join(source, 'NEXT-PRO-BUILD.txt'),
      'Build with Go 1.26.12 and Android NDK API 26. Set GOOS=android, CGO_ENABLED=1, ' +
      'GOARCH=arm64 or arm (GOARM=7), and CC to the matching API-26 NDK clang.\n' +
      'Run: go build -mod=readonly -tags with_gvisor -trimpath -ldflags "-w -s -extldflags=-Wl,-z,max-page-size=16384" .\n');
    run('tar', ['-czf', destination, '-C', work, path.basename(source)]);
  } finally { await rm(work, { recursive: true, force: true }); }
}
