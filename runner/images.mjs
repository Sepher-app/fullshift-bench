// One image per connector: the base image of docker/tool.Dockerfile with the connector's
// packages installed, named by a hash of the Dockerfile and the packages. Built once.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

export function toolTag(dockerfileText, packages = []) {
  const list = checkPackages(packages);
  if (list.length === 0) return baseTag(dockerfileText);
  return `fullshift-tool-${hash(`${dockerfileText}\n--packages--\n${list.join('\n')}`)}`;
}

export async function imagesForRun(connectorFile, { docker, root, onBuild } = {}) {
  const mod = await import(pathToFileURL(connectorFile).href);
  const packages = checkPackages((mod.default ?? mod).packages);
  const toolFile = join(root, 'docker', 'tool.Dockerfile');
  const text = readFileSync(toolFile, 'utf8');
  const base = baseTag(text);
  const tool = toolTag(text, packages);
  const wanted = [{ tag: base, file: toolFile }];
  if (tool !== base) wanted.push({ tag: tool, file: toolFile, buildArgs: { PACKAGES: packages.join(' ') } });
  wanted.push({ tag: GATE_IMAGE, file: join(root, 'docker', 'gate.Dockerfile') });
  for (const { tag, file, buildArgs } of wanted) {
    if (await docker.hasImage({ tag })) continue;
    if (onBuild) onBuild(tag);
    await docker.buildImage({ file, tag, context: root, ...(buildArgs ? { buildArgs } : {}) });
  }
  return { tool, base, gate: GATE_IMAGE };
}
