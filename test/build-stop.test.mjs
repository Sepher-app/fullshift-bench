// Ctrl+C while the box is built: docker ends at once, no next image, no second try, the guide ends with 130.
// Only made-up functions: no child program, no Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { imagesForRun } from '../runner/images.mjs';
import { buildImage } from '../runner/docker.mjs';
import { guide } from '../runner/guide.mjs';

async function scratch(prefix) {
  const base = join(process.cwd(), '.board-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

test('a stop during the first image build rejects and builds no next image', async () => {
  const controller = new AbortController();
  const built = [];
  const docker = {
    hasImage: async () => false,
    buildImage: async (o) => {
      built.push(o);
      controller.abort();
      throw new Error('Docker build was stopped');
    },
  };
  const connector = join(process.cwd(), 'runner', 'connectors', 'claude-code.mjs');
  await assert.rejects(imagesForRun(connector, { docker, root: process.cwd(), signal: controller.signal }));
  assert.equal(built.length, 1);
  assert.equal(built[0].signal, controller.signal);
});

test('an image build with a stop already given ends at once, with no second try and no wait', { timeout: 8000 }, async () => {
  const empty = await scratch('empty-path-');
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  await assert.rejects(
    buildImage({
      file: 'x.Dockerfile', tag: 'x', context: '.', retryMs: 60000,
      env: { PATH: empty, Path: empty }, signal: controller.signal,
    }),
    /stopped/i,
  );
  assert.ok(Date.now() - started < 1000, 'no wait before a second try');
});

test('Ctrl+C while the box is built ends with 130, says the first time takes minutes once and says it is stopping', async () => {
  const outDir = await scratch('build-stop-');
  const said = [];
  const queue = ['', '', '', '', '', 'yes'];
  let interrupt;
  const options = {
    ask: async () => (queue.length ? queue.shift() : ''),
    askHidden: async () => '',
    say: (t) => { said.push(String(t)); },
    docker: { state: async () => ({ installed: true, running: true, version: '28.1.0' }) },
    runOnce: (o) => new Promise((_, reject) => {
      o.onBuild?.('one');
      o.onBuild?.('two');
      o.signal.addEventListener('abort', () => reject(new Error('Docker build was stopped')));
      setTimeout(() => interrupt(), 20);
    }),
    openPage: async () => true,
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-' + 't'.repeat(30) },
    now: () => 0,
    nodeVersion: '22.3.0',
    outDir,
    interrupts: (handler) => { interrupt = handler; },
  };
  const code = await guide(options);
  assert.equal(code, 130);
  const out = said.join('\n');
  assert.equal((out.match(/first time takes some minutes/gi) ?? []).length, 1);
  assert.match(out, /stopping/i);
});
