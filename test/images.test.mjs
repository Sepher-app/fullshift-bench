import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Loaded inside each test so a missing module fails each test, not the whole file.
const images = () => import('../runner/images.mjs');
const dockerModule = () => import('../runner/docker.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `images-${process.pid}`);
const isWin = process.platform === 'win32';
const script = path.join(here, 'stand-ins', 'docker-images.mjs');
const repoRoot = path.join(here, '..');
const KEY = 'sk-ant-secret-value-12345';

after(() => fs.rmSync(work, { recursive: true, force: true }));

let n = 0;
// A fresh folder: a `docker` program on its PATH, a log, a state file, and a root with the Dockerfiles.
function setup() {
  const dir = path.join(work, `case${n++}`);
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'root');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, 'docker'), { recursive: true });
  for (const f of ['tool.Dockerfile', 'gate.Dockerfile']) fs.copyFileSync(path.join(repoRoot, 'docker', f), path.join(root, 'docker', f));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ images: [] }));
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'docker.cmd'), `@echo off\r\nset "FAKE_DOCKER_DIR=${dir}"\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const file = path.join(bin, 'docker');
    fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.env.FAKE_DOCKER_DIR = ${JSON.stringify(dir)};\nawait import(${JSON.stringify(script)});\n`);
    fs.chmodSync(file, 0o755);
  }
  const env = { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), ANTHROPIC_API_KEY: KEY };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  const file = (f) => path.join(dir, f);
  return {
    dir, root, env,
    log: () => (fs.existsSync(file('log.jsonl')) ? fs.readFileSync(file('log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    builds: function () { return this.log().filter((c) => c.argv[0] === 'build'); },
    connector(packages) {
      const f = path.join(dir, `connector-${n++}.mjs`);
      const body = packages === undefined ? '' : `packages: ${JSON.stringify(packages)},`;
      fs.writeFileSync(f, `export default { name: 'x', ${body} start() { return { program: 'x', args: [] }; }, read() { return null; }, answer(t) { return t; } };\n`);
      return f;
    },
  };
}

// the real docker.mjs, with the stand-in's environment
async function dockerFor(d) {
  const real = await dockerModule();
  return {
    hasImage: ({ tag }) => real.hasImage({ tag, env: d.env }),
    buildImage: (o) => real.buildImage({ ...o, env: d.env }),
    isAvailable: () => real.isAvailable({ env: d.env }),
  };
}

const run = async (d, packages, onBuild) => {
  const { imagesForRun } = await images();
  return imagesForRun(d.connector(packages), { docker: await dockerFor(d), root: d.root, onBuild });
};

test('the same packages in any order give the same tool image tag', async () => {
  const { toolTag } = await images();
  const text = fs.readFileSync(path.join(repoRoot, 'docker', 'tool.Dockerfile'), 'utf8');
  assert.equal(toolTag(text, ['b@1.0.0', 'a@2.0.0']), toolTag(text, ['a@2.0.0', 'b@1.0.0']));
  assert.match(toolTag(text, ['a@2.0.0']), /^fullshift-tool-[0-9a-f]{12}$/);
});

test('another version or a changed Dockerfile gives another tag', async () => {
  const { toolTag } = await images();
  const text = 'FROM node\n';
  const tags = new Set([
    toolTag(text, ['a@1.0.0']),
    toolTag(text, ['a@1.0.1']),
    toolTag(text + '# changed\n', ['a@1.0.0']),
  ]);
  assert.equal(tags.size, 3);
});

test('a connector with no packages gets the base image, the same as the hash of the Dockerfile alone', async () => {
  const { baseTag } = await images();
  const d = setup();
  const got = await run(d, undefined);
  const text = fs.readFileSync(path.join(d.root, 'docker', 'tool.Dockerfile'), 'utf8');
  assert.equal(got.base, baseTag(text));
  assert.equal(got.tool, got.base);
  assert.equal(got.gate, 'fullshift-gate:latest');
});

test('a second call builds nothing', async () => {
  const d = setup();
  const first = await run(d, ['a@1.2.3']);
  const built = d.builds().length;
  assert.ok(built >= 2, 'base, tool and gate were built');
  const second = await run(d, ['a@1.2.3']);
  assert.deepEqual(second, first);
  assert.equal(d.builds().length, built);
});

test('the build gets PACKAGES with the exact list in its environment and never on the command line', async () => {
  const d = setup();
  const got = await run(d, ['@scope/b@1.0.0-beta.1', 'a@2.0.0']);
  const build = d.builds().find((c) => c.argv.includes(got.tool));
  assert.ok(build, 'the tool image was built');
  assert.ok(build.argv.includes('--build-arg') && build.argv.includes('PACKAGES'));
  assert.deepEqual(build.packages.split(/\s+/).sort(), ['@scope/b@1.0.0-beta.1', 'a@2.0.0']);
  for (const c of d.log()) assert.ok(!c.argv.join(' ').includes('a@2.0.0'), 'a package on a command line');
});

test('buildImage passes a build argument by name and its value only in the environment', async () => {
  const d = setup();
  const { buildImage } = await dockerModule();
  await buildImage({ file: 'f', tag: 't', context: '.', buildArgs: { PACKAGES: 'a@1.0.0' }, env: d.env });
  const [b] = d.builds();
  assert.ok(b.argv.join(' ').includes('--build-arg PACKAGES'));
  assert.ok(!b.argv.join(' ').includes('a@1.0.0'));
  assert.equal(b.packages, 'a@1.0.0');
});

test('each bad package spec is refused with the package named', async () => {
  const bad = ['a@^1.0.0', 'a@~1.0.0', 'a@>=1.0.0', 'a@*', 'a@1.x', 'a@1.0.0 || 2.0.0', 'a@latest', 'a', 'a@1.0', 'https://example.com/a.tgz', 'git+https://example.com/a.git', 'a@1.0.0 b@1.0.0'];
  for (const spec of bad) {
    const d = setup();
    await assert.rejects(run(d, [spec]), (e) => e.message.includes(spec), `accepted: ${spec}`);
    assert.equal(d.builds().length, 0, `built for: ${spec}`);
  }
});
