import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAndroidCore, writeAndroidCoreSource } from './android-core.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || path.join(homedir(), 'Library/Android/sdk');
const buildTools = path.join(sdk, 'build-tools/35.0.0');
const ndk = path.join(sdk, 'ndk/28.2.13676358/toolchains/llvm/prebuilt/darwin-x86_64/bin');
const androidJar = path.join(sdk, 'platforms/android-35/android.jar');
const cache = path.join(root, '.packaging-cache');
const mobileCache = path.join(cache, 'android-node');
const testOutput = process.env.NEXT_PRO_ANDROID_TEST_OUTPUT;
const releaseDirectory = testOutput ? path.resolve(testOutput) : path.join(root, 'dist');
if (testOutput && (releaseDirectory === root || releaseDirectory.startsWith(path.join(root, 'dist')))) {
  throw new Error('Android test builds must use an output directory outside dist');
}
const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const releaseTag = 'v24.22.1-0';
const sdkArchive = 'nodejs-mobile-android-lite-24.22.1-0.zip';
const abiTargets = { 'arm64-v8a': 'aarch64-linux-android26-clang++', 'armeabi-v7a': 'armv7a-linux-androideabi26-clang++' };
const targets = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(abiTargets);
const work = await mkdtemp(path.join(tmpdir(), 'next-pro-android-'));
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });

async function walk(dir, name) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const current = path.join(dir, item.name);
    if (item.name === name) return current;
    if (item.isDirectory()) {
      const found = await walk(current, name);
      if (found) return found;
    }
  }
}

async function ensureNodeSdk() {
  const archive = path.join(mobileCache, sdkArchive);
  const sumsFile = path.join(mobileCache, 'SHA256SUMS');
  const origin = 'https://github.com/fogtape/nodejs-mobile/releases/download/' + releaseTag;
  await mkdir(mobileCache, { recursive: true });
  if (!await readFile(sumsFile).catch(() => null)) {
    run('curl', ['-fLsS', '--retry', '2', origin + '/SHA256SUMS', '-o', sumsFile]);
  }
  const sums = await readFile(sumsFile, 'utf8');
  const checksum = sums.split('\n').find(line => line.trim().split(/\s+/)[1]?.replace(/^\*/, '') === sdkArchive)?.split(/\s+/)[0];
  const verified = async () => {
    const bytes = await readFile(archive).catch(() => null);
    return Boolean(bytes && checksum && createHash('sha256').update(bytes).digest('hex') === checksum);
  };
  if (!await verified()) {
    run('curl', ['-fLsS', '--retry', '2', origin + '/' + sdkArchive, '-o', archive]);
    if (!await verified()) throw new Error('Android Node SDK SHA-256 mismatch');
  }
  run('unzip', ['-qo', archive, '-d', mobileCache]);
  const header = await walk(mobileCache, 'node.h');
  if (!header) throw new Error('Android Node SDK headers missing');
  return path.dirname(header);
}

async function signing() {
  const key = path.join(cache, 'android-test-key.p12');
  const password = path.join(cache, 'android-test-key.password');
  if (!await readFile(key).catch(() => null)) {
    const secret = randomBytes(24).toString('hex');
    await writeFile(password, secret + '\n', { mode: 0o600 });
    run('keytool', ['-genkeypair', '-keystore', key, '-storetype', 'PKCS12', '-storepass:file', password,
      '-alias', 'nextpro', '-keyalg', 'RSA', '-keysize', '3072', '-validity', '3650',
      '-dname', 'CN=Next Pro Android Test']);
  }
  return { key, password };
}

try {
  await mkdir(releaseDirectory, { recursive: true });
  const nodeInclude = await ensureNodeSdk();
  const signer = await signing();
  const assets = path.join(work, 'assets');
  const runtime = path.join(assets, 'runtime');
  const classes = path.join(work, 'classes');
  const dex = path.join(work, 'dex');
  await Promise.all([runtime, classes, dex, path.join(runtime, 'android'), path.join(runtime, 'node_modules')]
    .map(directory => mkdir(directory, { recursive: true })));
  const sourceFiles = ['main.cjs', 'engine.cjs', 'panel.cjs', 'credentials.cjs', 'system-proxy.cjs', 'system-proxy-desktop.cjs', 'ui', 'package.json',
    'android/bootstrap.cjs', 'http-probe.cjs', 'assets/geodata'];
  await Promise.all(sourceFiles.map(file => cp(path.join(root, file), path.join(runtime, file), { recursive: true })));
  await Promise.all(['tough-cookie', 'tldts', 'tldts-core', 'yaml'].map(name =>
    cp(path.join(root, 'node_modules', name), path.join(runtime, 'node_modules', name), { recursive: true })));
  await cp(path.join(root, 'android/client.js'), path.join(runtime, 'ui/android-client.js'));
  await cp(path.join(root, 'LICENSE'), path.join(runtime, 'LICENSE'));
  await cp(path.join(root, 'packaging/THIRD-PARTY.txt'), path.join(runtime, 'THIRD-PARTY.txt'));
  await cp(path.join(root, 'packaging/MIHOMO-LICENSE.txt'), path.join(runtime, 'MIHOMO-LICENSE.txt'));
  const nodeLicense = await walk(mobileCache, 'LICENSE');
  if (nodeLicense) await cp(nodeLicense, path.join(runtime, 'NODE-MOBILE-LICENSE.txt'));
  const htmlFile = path.join(runtime, 'ui/index.html');
  const html = (await readFile(htmlFile, 'utf8')).replace("script-src 'self'", "connect-src 'self'; script-src 'self'")
    .replace('<script src="renderer.js">', '<script src="android-client.js"></script><script src="renderer.js">');
  await writeFile(htmlFile, html);
  const javaFiles = (await readdir(path.join(root, 'android/src/com/nextpro/client'))).filter(file => file.endsWith('.java'))
    .map(file => path.join(root, 'android/src/com/nextpro/client', file));
  run('javac', ['-encoding', 'UTF-8', '--release', '8', '-classpath', androidJar, '-d', classes, ...javaFiles]);
  const classJar = path.join(work, 'classes.jar');
  run('jar', ['cf', classJar, '-C', classes, '.']);
  run(path.join(buildTools, 'd8'), ['--min-api', '26', '--lib', androidJar, '--output', dex, classJar]);
  const compiled = path.join(work, 'resources.zip');
  run(path.join(buildTools, 'aapt2'), ['compile', '--dir', path.join(root, 'android/res'), '-o', compiled]);
  const unsignedBase = path.join(work, 'base.apk');
  const manifest = path.join(work, 'AndroidManifest.xml');
  let manifestText = await readFile(path.join(root, 'android/AndroidManifest.xml'), 'utf8');
  if (testOutput) manifestText = manifestText
    .replace('package="com.nextpro.client"', 'package="com.nextpro.client.test"')
    .replace('android:name=".MainActivity"', 'android:name="com.nextpro.client.MainActivity"')
    .replace('android:name=".TunnelService"', 'android:name="com.nextpro.client.TunnelService"')
    .replace('<application ', '<application android:debuggable="true" ');
  await writeFile(manifest, manifestText);
  run(path.join(buildTools, 'aapt2'), ['link', '-I', androidJar, '--manifest', manifest,
    '--version-name', metadata.version, '-A', assets, '-o', unsignedBase, compiled]);

  for (const abi of targets) {
    if (!abiTargets[abi]) throw new Error('Unsupported Android ABI: ' + abi);
    const architecture = path.join(work, abi);
    const libraries = path.join(architecture, 'lib', abi);
    await mkdir(libraries, { recursive: true });
    const nodeLibrary = (await (async function findAbi(dir) {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const next = path.join(dir, item.name);
        if (item.name === abi) {
          const found = await walk(next, 'libnode.so');
          if (found) return found;
        }
        const found = await findAbi(next);
        if (found) return found;
      }
    })(mobileCache));
    if (!nodeLibrary) throw new Error('Android Node library missing for ' + abi);
    await cp(nodeLibrary, path.join(libraries, 'libnode.so'));
    const triple = abi === 'arm64-v8a' ? 'aarch64-linux-android' : 'arm-linux-androideabi';
    await cp(path.join(ndk, '..', 'sysroot', 'usr', 'lib', triple, 'libc++_shared.so'),
      path.join(libraries, 'libc++_shared.so'));
    run(path.join(ndk, abiTargets[abi]), ['-std=c++20', '-shared', '-fPIC', '-Wl,-z,max-page-size=16384',
      '-I' + nodeInclude, '-L' + libraries, path.join(root, 'android/bridge.cc'), '-lnode', '-o', path.join(libraries, 'libnextpro.so')]);
    await cp(await buildAndroidCore(abi, ndk), path.join(libraries, 'libmihomo.so'));
    await cp(path.join(dex, 'classes.dex'), path.join(architecture, 'classes.dex'));
    const unsigned = path.join(work, abi + '-unsigned.apk');
    await cp(unsignedBase, unsigned);
    run('zip', ['-q', '-6', '-r', unsigned, 'classes.dex', 'lib'], { cwd: architecture });
    const aligned = path.join(work, abi + '-aligned.apk');
    run(path.join(buildTools, 'zipalign'), ['-P', '16', '-f', '4', unsigned, aligned]);
    const filename = `Next-Pro-${metadata.version}-android-${abi}.apk`;
    const output = path.join(work, filename);
    run(path.join(buildTools, 'apksigner'), ['sign', '--ks', signer.key, '--ks-key-alias', 'nextpro',
      '--ks-pass', 'file:' + signer.password, '--out', output, aligned]);
    run(path.join(buildTools, 'apksigner'), ['verify', '--min-sdk-version', '26', output]);
    const deliverable = path.join(releaseDirectory, filename);
    await cp(output, deliverable);
    console.log(deliverable);
  }
  if (!testOutput) {
    await writeAndroidCoreSource(path.join(releaseDirectory, `Next-Pro-${metadata.version}-android-mihomo-source.tar.gz`));
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
