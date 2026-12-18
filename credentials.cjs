const { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { link, readFile, rm, writeFile } = require('node:fs/promises');

const derive = promisify(scrypt);
const parameters = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const format = 'next-pro-settings-v1';
const localPrefix = 'local-v1:';

async function localKey(file, create) {
  try {
    const key = await readFile(file);
    if (key.length !== 32) throw new Error('本机凭据密钥已损坏');
    return key;
  } catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32);
  const temp = file + '.' + randomBytes(12).toString('hex');
  try {
    await writeFile(temp, key, { mode: 0o600, flag: 'wx' });
    try { await link(temp, file); }
    catch (error) {
      if (error.code === 'EEXIST') return await localKey(file, false);
      throw error;
    }
    return key;
  } finally { await rm(temp, { force: true }); }
}

async function encryptPanelPassword(storage, text, keyFile) {
  const secureBackend = () => storage.getSelectedStorageBackend?.() !== 'basic_text';
  try {
    if (await storage.isAsyncEncryptionAvailable() && secureBackend()) {
      return (await storage.encryptStringAsync(text)).toString('base64');
    }
  } catch {}
  try {
    if (storage.isEncryptionAvailable?.() && secureBackend()) {
      return storage.encryptString(text).toString('base64');
    }
  } catch {}
  if (!keyFile) throw new Error('系统安全存储暂不可用，无法保存面板登录密码');
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', await localKey(keyFile, true), iv);
    const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return localPrefix + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  } catch { throw new Error('无法写入本机凭据，请检查应用数据目录权限'); }
}

async function decryptPanelPassword(storage, value, keyFile) {
  if (value.startsWith(localPrefix)) {
    const bytes = Buffer.from(value.slice(localPrefix.length), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', await localKey(keyFile, false), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  }
  const encrypted = Buffer.from(value, 'base64');
  try {
    let decrypted = await storage.decryptStringAsync(encrypted);
    if (decrypted.shouldReEncrypt) decrypted = await storage.decryptStringAsync(encrypted);
    if (!decrypted.isTemporarilyUnavailable && typeof decrypted.result === 'string') return decrypted.result;
  } catch {}
  if (storage.isEncryptionAvailable?.()) return storage.decryptString(encrypted);
  throw new Error('系统安全存储暂不可用');
}

function checkPassword(password) {
  if (typeof password !== 'string' || !password.trim() || password.length > 128) {
    throw new Error('请输入有效密码');
  }
}

async function hashPassword(password) {
  checkPassword(password);
  const salt = randomBytes(16);
  const hash = await derive(password, salt, 32, parameters);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function validLock(lock) {
  return lock === undefined || (typeof lock?.salt === 'string' && /^[a-f\d]{32}$/.test(lock.salt) &&
    typeof lock.hash === 'string' && /^[a-f\d]{64}$/.test(lock.hash));
}

async function matches(password, lock) {
  if (typeof password !== 'string' || password.length > 128) return false;
  if (!lock) return password === '147';
  const hash = await derive(password, Buffer.from(lock.salt, 'hex'), 32, parameters);
  return timingSafeEqual(hash, Buffer.from(lock.hash, 'hex'));
}

function checkBackupPassword(password) {
  checkPassword(password);
  if (password.length < 8) throw new Error('备份密码至少需要 8 个字符');
}

async function encryptBackup(settings, password) {
  checkBackupPassword(password);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await derive(password, salt, 32, parameters);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(format));
  const data = Buffer.concat([cipher.update(JSON.stringify(settings), 'utf8'), cipher.final()]);
  return { format, salt: salt.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'),
    data: data.toString('base64') };
}

async function decryptBackup(backup, password) {
  checkPassword(password);
  if (backup?.format !== format || !/^[a-f\d]{32}$/.test(backup.salt) ||
      !/^[a-f\d]{24}$/.test(backup.iv) || !/^[a-f\d]{32}$/.test(backup.tag) ||
      typeof backup.data !== 'string') throw new Error('无法识别 Next Pro 备份文件');
  const key = await derive(password, Buffer.from(backup.salt, 'hex'), 32, parameters);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(backup.iv, 'hex'));
  decipher.setAAD(Buffer.from(format));
  decipher.setAuthTag(Buffer.from(backup.tag, 'hex'));
  try {
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(backup.data, 'base64')), decipher.final()]).toString('utf8'));
  } catch { throw new Error('备份密码错误或文件已损坏'); }
}

module.exports = { checkBackupPassword, decryptBackup, decryptPanelPassword, encryptBackup, encryptPanelPassword,
  hashPassword, matches, validLock };
