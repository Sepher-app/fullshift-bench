// Fetches the downloads of a connector into the tool image, checking each sha256.
// Run by docker/tool.Dockerfile as the user fullshift-build, who may write only under /opt, with DOWNLOADS (JSON) in its environment.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function pickArch(arch) {
  if (arch === 'x64' || arch === 'arm64') return arch;
  throw new Error(`Architecture not supported: ${arch}`);
}

export async function fetchBytes(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Could not fetch ${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function unpackWithTar({ file, into, strip }) {
  mkdirSync(into, { recursive: true });
  const r = spawnSync('tar', ['-xzf', file, '-C', into, `--strip-components=${strip}`], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`tar failed for ${file} (${r.status ?? r.error?.message})`);
}

export async function installDownloads(downloads, { arch = process.arch, fetch: get = fetchBytes, unpack = unpackWithTar } = {}) {
  const which = pickArch(arch);
  for (const d of downloads) {
    const { url, sha256 } = d[which];
    const bytes = await get(url);
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== sha256.toLowerCase()) {
      throw new Error(`Wrong sha256 for ${url}: wanted ${sha256}, got ${got}`);
    }
    const dir = mkdtempSync(join(tmpdir(), 'fetch-'));
    const file = join(dir, 'archive.tar.gz');
    try {
      writeFileSync(file, bytes);
      await unpack({ file, into: d.into, strip: d.strip });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await installDownloads(JSON.parse(process.env.DOWNLOADS ?? '[]'));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
