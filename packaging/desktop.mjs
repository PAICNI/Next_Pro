import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { getCore } from './mihomo.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = path.join(root, 'dist');
const cache = path.join(root, '.packaging-cache');
const targets = {
  'darwin-arm64': { label: 'macos-arm64', electron: '43.9.2', type: 'dmg' },
  'win32-x64': { label: 'windows-x64', electron: '45.7.0', type: 'zip' },
  'win32-arm64': { label: 'windows-arm64', electron: '45.7.0', type: 'zip' },
  'linux-x64': { label: 'linux-x64', electron: '45.7.0', type: 'tar.gz' }
};
const selected = process.argv.slice(2);
const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const version = metadata.version;
const work = await mkdtemp(path.join(tmpdir(), 'next-pro-desktop-'));
const source = path.join(work, 'source');
await mkdir(source);
await mkdir(release, { recursive: true });

const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });
async function windowsTun(arch) {
  const archive = path.join(cache, 'wintun-0.14.1.zip');
  const digest = '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51';
  let bytes = await readFile(archive).catch(() => null);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) {
    const response = await fetch('https://www.wintun.net/builds/wintun-0.14.1.zip');
    if (!response.ok) throw new Error('Wintun download failed: ' + response.status);
    bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Wintun SHA-256 mismatch');
    await writeFile(archive, bytes);
  }
  const folder = path.join(work, 'wintun-' + arch);
  await mkdir(folder);
  const files = [
    ['wintun/bin/' + (arch === 'x64' ? 'amd64' : arch) + '/wintun.dll', 'wintun.dll'],
    ['wintun/LICENSE.txt', 'WINTUN-LICENSE.txt']
  ];
  return Promise.all(files.map(async ([entry, name]) => {
    const output = path.join(folder, name);
    await writeFile(output, execFileSync('unzip', ['-p', archive, entry]));
    return output;
  }));
}
try {
  const files = ['main.cjs', 'preload.cjs', 'engine.cjs', 'panel.cjs', 'credentials.cjs', 'system-proxy.cjs', 'system-proxy-desktop.cjs', 'http-probe.cjs', 'ui', 'assets/next-pro.png'];
  await Promise.all(files.map(file => cp(path.join(root, file), path.join(source, file), { recursive: true })));
  const productionDependencies = ['tough-cookie', 'tldts', 'tldts-core', 'yaml'];
  await mkdir(path.join(source, 'node_modules'));
  await Promise.all(productionDependencies.map(name => cp(path.join(root, 'node_modules', name),
    path.join(source, 'node_modules', name), { recursive: true })));
  await writeFile(path.join(source, 'package.json'), JSON.stringify({
    name: metadata.name, productName: metadata.productName, description: 'Next Pro mihomo proxy client', author: 'Next Pro',
    version, main: metadata.main, dependencies: metadata.dependencies
  }, null, 2));
  await cp(path.join(root, 'LICENSE'), path.join(source, 'LICENSE'));
  await cp(path.join(root, 'packaging/THIRD-PARTY.txt'), path.join(source, 'THIRD-PARTY.txt'));
  await cp(path.join(root, 'packaging/MIHOMO-LICENSE.txt'), path.join(source, 'MIHOMO-LICENSE.txt'));
  const builds = await Promise.allSettled((selected.length ? selected : Object.keys(targets)).map(async key => {
    const target = targets[key];
    if (!target) throw new Error('Unknown desktop target: ' + key);
    const [platform, arch] = key.split('-');
    const core = await getCore(key, path.join(cache, key));
    const zipDir = path.join(cache, 'electron');
    const localElectron = await access(path.join(zipDir, `electron-v${target.electron}-${platform}-${arch}.zip`))
      .then(() => ({ electronZipDir: zipDir }), () => ({}));
    const resources = [core, path.join(root, 'assets/geodata'), ...(platform === 'win32' ? await windowsTun(arch) : [])];
    const temporaryPackagerDirectory = path.join(work, 'packager-' + key);
    await mkdir(temporaryPackagerDirectory);
    const [bundle] = await packager({
      dir: source, name: 'Next Pro', appVersion: version, appBundleId: 'com.nextpro.client',
      platform, arch, electronVersion: target.electron, executableName: platform === 'linux' ? 'next-pro' : 'Next Pro',
      ...(platform !== 'linux' && { icon: path.join(root, 'assets', platform === 'darwin' ? 'next-pro.icns' : 'next-pro.ico') }),
      ...localElectron, asar: true, prune: false, extraResource: resources, tmpdir: temporaryPackagerDirectory, out: path.join(work, 'output'),
      ...(platform === 'darwin' && { appCategoryType: 'public.app-category.utilities' })
    });
    const name = `Next-Pro-${version}-${target.label}`;
    const output = path.join(release, name + '.' + target.type);
    const temporary = path.join(work, name + '.' + target.type);
    if (target.type === 'dmg') {
      const volume = path.join(work, 'dmg');
      await mkdir(volume);
      const application = path.join(bundle, 'Next Pro.app');
      run('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', '--preserve-metadata=entitlements,flags', application]);
      run('codesign', ['--verify', '--deep', '--strict', application]);
      run('ditto', [path.join(bundle, 'Next Pro.app'), path.join(volume, 'Next Pro.app')]);
      run('ln', ['-s', '/Applications', path.join(volume, 'Applications')]);
      run('hdiutil', ['create', '-fs', 'HFS+', '-format', 'UDZO', '-volname', 'Next Pro', '-srcfolder', volume, temporary]);
    } else if (target.type === 'zip') {
      run('ditto', ['-c', '-k', '--keepParent', bundle, temporary]);
    } else {
      run('tar', ['-czf', temporary, '-C', path.dirname(bundle), path.basename(bundle)]);
    }
    await cp(temporary, output);
    console.log(output);
  }));
  const errors = builds.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Some desktop builds failed');
} finally {
  await rm(work, { recursive: true, force: true });
}
