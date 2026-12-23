// A folder put in one file, encrypted with AES-256-GCM. The key comes from a secret by scrypt,
// with a fresh salt and nonce for every file. A file changed in one byte, or opened with another secret, is refused.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const KEY_ENV = 'FULLSHIFT_RECORDS_KEY';
export const MIN_SECRET_CHARS = 20;
const MAGIC = Buffer.from('FSSEAL1\n');
const SALT = 16;
const NONCE = 12;
const TAG = 16;

/** The secret of the environment, or an error that names it. */
export function secretFrom(env = process.env) {
  const secret = env[KEY_ENV];
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_CHARS) {
    throw new Error(`A real round needs the secret ${KEY_ENV} of the environment round, with at least ${MIN_SECRET_CHARS} characters.`);
  }
  return secret;
}

const deriveKey = (secret, salt) => scryptSync(secret, salt, 32);

function filesOf(dir, base = dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesOf(path, base));
    else if (entry.isFile()) found.push(relative(base, path).split(sep).join('/'));
  }
  return found.sort();
}

/** Encrypts bytes: magic, salt, nonce, tag, then the cipher text. */
export function seal(plain, secret) {
  const salt = randomBytes(SALT);
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, salt), nonce);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, nonce, cipher.getAuthTag(), body]);
}

/** Decrypts what seal made; refuses a changed file and a wrong secret the same plain way. */
export function unseal(sealed, secret) {
  const head = MAGIC.length + SALT + NONCE + TAG;
  if (sealed.length < head || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('The file is not an encrypted round file.');
  }
  const salt = sealed.subarray(MAGIC.length, MAGIC.length + SALT);
  const nonce = sealed.subarray(MAGIC.length + SALT, MAGIC.length + SALT + NONCE);
  const tag = sealed.subarray(MAGIC.length + SALT + NONCE, head);
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret, salt), nonce);
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(sealed.subarray(head)), decipher.final()]);
  } catch {
    throw new Error('The file cannot be opened: the secret is wrong or the file was changed.');
  }
}

/** Puts every file of a folder in one encrypted file. */
export function sealFolder(dir, file, secret) {
  const files = filesOf(dir).map((path) => ({ path, data: readFileSync(join(dir, path)).toString('base64') }));
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, seal(Buffer.from(JSON.stringify({ files })), secret));
  return files.length;
}

/** Opens one encrypted file into a folder. A path that would leave the folder is refused. */
export function openFile(file, target, secret) {
  let data;
  try {
    data = JSON.parse(unseal(readFileSync(file), secret).toString('utf8'));
  } catch (e) {
    if (e.message.startsWith('The file')) throw e;
    throw new Error('The file cannot be opened: its content is not a folder.');
  }
  if (!Array.isArray(data?.files)) throw new Error('The file cannot be opened: its content is not a folder.');
  const root = resolve(target);
  for (const f of data.files) {
    const path = resolve(root, String(f.path));
    const inside = relative(root, path);
    if (!f.path || inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
      throw new Error(`The file holds a path that leaves the folder: ${f.path}`);
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(String(f.data), 'base64'));
  }
  return data.files.length;
}
