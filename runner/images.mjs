// One image per connector: the base image of docker/tool.Dockerfile with the connector's
// packages installed, named by a hash of the Dockerfile and the packages. Built once.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isCodeHost, isPlainHostName, normalizeHost } from './host-lists.mjs';

export const GATE_IMAGE = 'fullshift-gate:latest';

const SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export function checkPackages(packages) {
  if (packages === undefined) return [];
  if (!Array.isArray(packages)) throw new Error('Packages must be a list');
  for (const spec of packages) {
    if (typeof spec !== 'string' || !SPEC.test(spec)) {
      throw new Error(`Package not allowed: ${String(spec)} (it needs one exact version, name@x.y.z)`);
    }
  }
  return [...packages].sort();
}

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

export function baseTag(dockerfileText) {
  return `fullshift-tool-${hash(dockerfileText)}`;
}

const DOWNLOAD_FOLDER = /^\/opt\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const HTTPS_URL = /^https:\/\/\S+$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;

export function checkDownloads(downloads) {
  if (downloads === undefined) return [];
  if (!Array.isArray(downloads)) throw new Error('Downloads must be a list');
  return downloads.map((d, i) => {
    const where = `Download ${i + 1}`;
    if (d === null || typeof d !== 'object') throw new Error(`${where} must be an object`);
    if (typeof d.into !== 'string' || !DOWNLOAD_FOLDER.test(d.into) || d.into.split('/').some((p) => p === '.' || p === '..')) {
      throw new Error(`${where}: into must be a folder under /opt, got ${String(d.into)}`);
    }
    if (!Number.isInteger(d.strip) || d.strip < 0) throw new Error(`${where}: strip must be a whole number 0 or more`);
    const out = { into: d.into, strip: d.strip };
    for (const arch of ['x64', 'arm64']) {
      const a = d[arch];
      if (a === null || typeof a !== 'object') throw new Error(`${where}: ${arch} is missing`);
      if (typeof a.url !== 'string' || !HTTPS_URL.test(a.url)) throw new Error(`${where}: ${arch} url must start with https://`);
      if (typeof a.sha256 !== 'string' || !SHA256.test(a.sha256)) throw new Error(`${where}: ${arch} sha256 must be 64 hex characters`);
      out[arch] = { sha256: a.sha256, url: a.url };
    }
    return { arm64: out.arm64, into: out.into, strip: out.strip, x64: out.x64 };
  });
}

export function checkHosts(hosts) {
  if (hosts === undefined) return [];
  if (!Array.isArray(hosts)) throw new Error('Hosts must be a list');
  return hosts.map((h) => {
    if (!isPlainHostName(h)) throw new Error(`Host not allowed: ${String(h)} (it must be a plain host name)`);
    if (isCodeHost(h)) {
      throw new Error(`Host ${h} is a code host: the finished change can be read there, so it is never let through`);
    }
    return normalizeHost(h);
  });
}

const PLAIN_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function checkProduct(product) {
  if (product === undefined) return null;
  if (product === null || typeof product !== 'object' || Array.isArray(product)) throw new Error('Product must be an object');
  const bad = (field, why) => { throw new Error(`Product ${field} ${why}, got ${field === 'key' ? 'that' : String(product[field])}`); };
  if (typeof product.key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(product.key)) bad('key', 'must be the name of an environment variable');
  const pat = product.keyPattern;
  if (typeof pat !== 'string' || !pat.startsWith('^') || !pat.endsWith('$')) bad('keyPattern', 'must start with ^ and end with $');
  try { new RegExp(pat); } catch { bad('keyPattern', 'must be a valid pattern'); }
  if (typeof product.url !== 'string' || !/^https:\/\/[^\s/]+\/(?:\S*\/)?$/.test(product.url)) bad('url', 'must be an https:// folder address ending in /');
  for (const arch of ['x64', 'arm64']) {
    const f = product[arch];
    if (typeof f !== 'string' || !PLAIN_FILE.test(f) || f.includes('..')) bad(arch, 'must be a plain file name');
  }
  if (typeof product.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(product.version)) bad('version', 'must be x.y.z');
  if (typeof product.into !== 'string' || !DOWNLOAD_FOLDER.test(product.into) || product.into.split('/').some((p) => p === '.' || p === '..')) {
    bad('into', 'must be a folder under /opt');
  }
  return { arm64: product.arm64, into: product.into, key: product.key, keyPattern: product.keyPattern, url: product.url, version: product.version, x64: product.x64 };
}

export function toolTag(dockerfileText, packages = [], downloads = []) {
  const list = checkPackages(packages);
  const dl = checkDownloads(downloads);
  if (list.length === 0 && dl.length === 0) return baseTag(dockerfileText);
  let extra = '';
  if (list.length > 0) extra += `\n--packages--\n${list.join('\n')}`;
  if (dl.length > 0) extra += `\n--downloads--\n${JSON.stringify(dl)}`;
  return `fullshift-tool-${hash(`${dockerfileText}${extra}`)}`;
}

export async function imagesForRun(connectorFile, { docker, root, onBuild, signal } = {}) {
  const mod = await import(pathToFileURL(connectorFile).href);
  const packages = checkPackages((mod.default ?? mod).packages);
  const downloads = checkDownloads((mod.default ?? mod).downloads);
  checkHosts((mod.default ?? mod).hosts);
  checkProduct((mod.default ?? mod).product);
  const toolFile =join(root, 'docker', 'tool.Dockerfile');
  const text = readFileSync(toolFile, 'utf8');
  const base = baseTag(text);
  const tool = toolTag(text, packages, downloads);
  const wanted = [{ tag: base, file: toolFile }];
  if (tool !== base) {
    const buildArgs = { PACKAGES: packages.join(' ') };
    if (downloads.length > 0) buildArgs.DOWNLOADS = JSON.stringify(downloads);
    wanted.push({ tag: tool, file: toolFile, buildArgs });
  }
  wanted.push({ tag: GATE_IMAGE, file: join(root, 'docker', 'gate.Dockerfile') });
  const stopped = () => {
    if (signal?.aborted) throw new Error('The image build was stopped');
  };
  for (const { tag, file, buildArgs } of wanted) {
    stopped();
    if (await docker.hasImage({ tag })) continue;
    stopped();
    if (onBuild) onBuild(tag);
    await docker.buildImage({ file, tag, context: root, ...(buildArgs ? { buildArgs } : {}), ...(signal ? { signal } : {}) });
    stopped();
  }
  return { tool, base, gate: GATE_IMAGE };
}
