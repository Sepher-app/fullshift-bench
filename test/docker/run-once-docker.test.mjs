// The tests with the real Docker. `npm test` never reaches them; `npm run test:docker` does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProgram } from '../../runner/process.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_LINE = 'Docker tests skipped: no Docker on this computer.';

function runDocker(args) {
  return new Promise((resolve, reject) => {
    const child = startProgram('docker', args, { cwd: root, env: process.env });
    child.on('error', reject);
    child.stdout.resume();
    child.stderr.resume();
    child.on('close', (code) => resolve(code));
  });
}

async function dockerAvailable() {
  try {
    const { isAvailable } = await import('../../runner/docker.mjs');
    return await isAvailable();
  } catch {
    return false;
  }
}

const available = await dockerAvailable();

if (!available) {
  test('Docker tests need Docker', () => {
    if (process.env.FULLSHIFT_DOCKER_REQUIRED === '1') {
      assert.fail('Docker is required here (FULLSHIFT_DOCKER_REQUIRED=1) but is not available on this computer.');
    }
    console.log(SKIP_LINE);
  });
} else {
  test('the two images build from docker/', { timeout: 600000 }, async () => {
    for (const name of ['tool', 'gate']) {
      const code = await runDocker(['build', '-f', join('docker', name + '.Dockerfile'), '-t', 'fullshift-' + name + ':test', '.']);
      assert.equal(code, 0, 'docker build failed for ' + name);
    }
  });
}
