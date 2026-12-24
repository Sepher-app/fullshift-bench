// A connector's product: a tool the maker hands out behind a key. It is fetched on the computer that
// starts the run (never while an image is built), checked against SHA256SUMS and unpacked by a small
// tar.gz reader that refuses anything leaving the folder.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { checkHosts, checkProduct } from './images.mjs';

export function productOf(connectorModule) {
  const c = connectorModule?.default ?? connectorModule;
  if (!c) return null;
  checkHosts(c.hosts);
  return checkProduct(c.product);
}

export function productKeyProblem(product, value) {
  if (typeof value !== 'string' || value.length === 0) return `No key: set ${product.key} to the key for this tool.`;
  if (!new RegExp(product.keyPattern).test(value)) return `${product.key} is not a key of the right shape.`;
  return null;
}

function scrubber(key) {
  return (text) => {
    let s = String(text);
    if (key) s = s.split(key).join('[key]');
    return s;
  };
}

function octal(buf) {
  const s = buf.toString('latin1').replace(/\0.*$/s, '').trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error('The archive has a bad header');
  return parseInt(s, 8);
}

function cstr(buf) {
  return buf.toString('utf8').replace(/\0.*$/s, '');
}

function paxRecords(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString(), 10);
    if (!(len > 0)) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Reads a tar buffer into a list of checked entries. Throws on anything not allowed. */
export function readTar(buf) {
  const entries = [];
  let pos = 0;
  let longName = null;
  let longLink = null;
  let pax = {};
  const symlinks = new Set();
  while (pos + 512 <= buf.length) {
    const h = buf.subarray(pos, pos + 512);
    pos += 512;
    if (h.every((b) => b === 0)) break;
    const size = octal(h.subarray(124, 136));
    const type = String.fromCharCode(h[156] || 0x30);
    const mode = octal(h.subarray(100, 108));
    if (pos + size > buf.length) throw new Error('The archive is cut short');
    const data = buf.subarray(pos, pos + size);
    pos += Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = cstr(data); continue; }
    if (type === 'K') { longLink = cstr(data); continue; }
    if (type === 'x') { pax = paxRecords(data); continue; }
    if (type === 'g') continue;
    let name = longName ?? pax.path;
    if (name === undefined) {
      const prefix = cstr(h.subarray(345, 500));
      name = (prefix && cstr(h.subarray(257, 262)) === 'ustar' ? `${prefix}/` : '') + cstr(h.subarray(0, 100));
    }
    const link = longLink ?? pax.linkpath ?? cstr(h.subarray(157, 257));
    longName = null; longLink = null; pax = {};
    if (!['0', '\0', '5', '2', '1'].includes(type)) throw new Error(`The archive holds an entry of a kind not allowed: ${name}`);
    const rel = safeRelative(name);
    if (rel === '') {
      if (type === '5') continue;
      throw new Error('The archive has an entry with no name');
    }
    for (let p = path.posix.dirname(rel); p !== '.'; p = path.posix.dirname(p)) {
      if (symlinks.has(p)) throw new Error(`The archive writes through a link: ${rel}`);
    }
    if (symlinks.has(rel)) throw new Error(`The archive writes through a link: ${rel}`);
    if (type === '5') entries.push({ type: 'dir', rel, mode });
    else if (type === '2') {
      if (/^([/\\]|[A-Za-z]:)/.test(link) || link === '') throw new Error(`The archive has a link that leaves the folder: ${rel}`);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), link.replace(/\\/g, '/')));
      if (target === '..' || target.startsWith('../')) throw new Error(`The archive has a link that leaves the folder: ${rel}`);
      symlinks.add(rel);
      entries.push({ type: 'symlink', rel, link });
    } else if (type === '1') {
      const target = safeRelative(link);
      if (target === '') throw new Error(`The archive has a link that leaves the folder: ${rel}`);
      entries.push({ type: 'hardlink', rel, target });
    } else entries.push({ type: 'file', rel, mode, data: Buffer.from(data) });
  }
  return entries;
}

function safeRelative(name) {
  const n = String(name);
  if (/^([/\\]|[A-Za-z]:)/.test(n) || n.includes('\\') || n.includes('\0')) {
    throw new Error(`The archive has a path not allowed: ${n}`);
  }
  const parts = n.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) throw new Error(`The archive has a path not allowed: ${n}`);
  return parts.join('/');
}

function emptyFolder(folder) {
  fs.rmSync(folder, { recursive: true, force: true });
}

function writeEntries(entries, folder) {
  fs.mkdirSync(folder, { recursive: true });
  const at = (rel) => path.join(folder, ...rel.split('/'));
  for (const e of entries) {
    const dest = at(e.rel);
    if (e.type === 'dir') { fs.mkdirSync(dest, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (e.type === 'file') fs.writeFileSync(dest, e.data, { mode: e.mode & 0o755 || 0o644 });
    else if (e.type === 'symlink') fs.symlinkSync(e.link, dest);
    else {
      const src = at(e.target);
      if (!fs.existsSync(src)) throw new Error(`The archive has a link to a missing file: ${e.rel}`);
      fs.copyFileSync(src, dest);
    }
  }
}

/** The archive holds exactly one top folder, named like the last part of `into`; it is taken off. */
function takeOffTop(entries, top) {
  const out = [];
  const inside = (rel) => rel.startsWith(`${top}/`);
  const strip = (rel) => rel.slice(top.length + 1);
  for (const e of entries) {
    if (e.rel === top) {
      if (e.type !== 'dir') throw new Error(`The archive must hold the folder ${top}, not a file of that name`);
      continue;
    }
    if (!inside(e.rel)) throw new Error(`The archive must hold only the one top folder ${top}: found ${e.rel}`);
    if (e.type === 'symlink') {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(e.rel), e.link.replace(/\\/g, '/')));
      if (!inside(target) && target !== top) throw new Error(`The archive has a link that leaves the folder: ${e.rel}`);
      out.push({ ...e, rel: strip(e.rel) });
    } else if (e.type === 'hardlink') {
      if (!inside(e.target)) throw new Error(`The archive has a link that leaves the folder: ${e.rel}`);
      out.push({ ...e, rel: strip(e.rel), target: strip(e.target) });
    } else out.push({ ...e, rel: strip(e.rel) });
  }
  if (out.length === 0) throw new Error(`The archive must hold the one top folder ${top}`);
  return out;
}

export async function fetchProduct({ product, key, arch, folder, fetch = globalThis.fetch, signal: callerSignal, limitMs = 600000 } = {}) {
  const scrub = scrubber(key);
  const timer = AbortSignal.timeout(limitMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timer]) : timer;
  try {
    if (!['x64', 'arm64'].includes(arch)) throw new Error(`No build of this tool for ${String(arch)}`);
    if (!/^https:\/\//.test(product.url)) throw new Error('The product address must be https');
    const file = product[arch];
    const get = async (name) => {
      const res = await fetch(`${product.url}${name}`, {
        headers: { Authorization: `Bearer ${key}` }, redirect: 'manual', ...(signal ? { signal } : {}),
      });
      if (res.status < 200 || res.status > 299) throw new Error(`The maker's address answered ${res.status} for ${name}`);
      return Buffer.from(await res.arrayBuffer());
    };
    const sums = (await get('SHA256SUMS')).toString('utf8');
    let want = null;
    for (const line of sums.split(/\r?\n/)) {
      const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
      if (m && m[2] === file) want = m[1].toLowerCase();
    }
    if (!want) throw new Error(`SHA256SUMS has no line for ${file}`);
    const archive = await get(file);
    if (createHash('sha256').update(archive).digest('hex') !== want) throw new Error(`${file} does not match its SHA256SUMS line`);
    const entries = takeOffTop(readTar(zlib.gunzipSync(archive)), path.posix.basename(product.into));
    try {
      writeEntries(entries, folder);
    } catch (err) {
      emptyFolder(folder);
      throw err;
    }
  } catch (err) {
    emptyFolder(folder);
    if (timer.aborted && !callerSignal?.aborted) {
      throw new Error('fetching the product took longer than 10 minutes');
    }
    const e = new Error(scrub(err?.message ?? err));
    throw e;
  }
}
