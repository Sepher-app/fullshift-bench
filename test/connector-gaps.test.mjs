import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTool } from '../runner/run-tool.mjs';
import pi from '../runner/connectors/pi.mjs';
import claudeCode from '../runner/connectors/claude-code.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(here, '.work', `gaps-${process.pid}`);
const bin = path.join(work, 'bin');
const isWin = process.platform === 'win32';
const piScript = path.join(here, 'stand-ins', 'pi.mjs');
const refuser = path.join(work, 'refuser.mjs');
const envShower = path.join(work, 'env-shower.mjs');

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) {
    fs.writeFileSync(path.join(bin, 'pi.cmd'), `@echo off\r\n"${process.execPath}" "${piScript}" %*\r\n`);
  } else {
    const file = path.join(bin, 'pi');
    fs.writeFileSync(file, `#!/usr/bin/env node\nawait import(${JSON.stringify(piScript)});\n`);
    fs.chmodSync(file, 0o755);
  }
  // Pi that refuses the prompt and then stays alive without ever settling.
  fs.writeFileSync(
    refuser,
    `process.stdin.once('data', () => {
  process.stdout.write(JSON.stringify({ type: 'response', command: 'prompt', success: false, error: 'Agent is busy' }) + '\\n');
});
process.stdin.on('end', () => process.exit(0));
`,
  );
  // Claude Code stand-in that writes the one setting it is asked about.
  fs.writeFileSync(
    envShower,
    `import fs from 'node:fs';
process.stdin.once('data', () => {
  fs.writeFileSync('seen.txt', String(process.env.DISABLE_AUTOUPDATER));
  console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
});
`,
  );
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

let n = 0;
const folder = () => {
  const dir = path.join(work, `job${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const baseEnv = () => {
  const env = { PATH: [bin, path.dirname(process.execPath)].join(path.delimiter) };
  if (isWin) env.SystemRoot = process.env.SystemRoot;
  return env;
};
// The real connector, with the program swapped for a stand-in script.
const through = (connector, script) => ({
  ...connector,
  start: (o) => ({ ...connector.start(o), program: process.execPath, args: [script] }),
  version: undefined,
});

test('a prompt Pi refuses ends in seconds as crashed, with its error in the end of the output', async () => {
  const t0 = Date.now();
  const r = await runTool({ connector: through(pi, refuser), folder: folder(), request: 'x', limitMs: 60000, env: baseEnv() });
  assert.ok(Date.now() - t0 < 20000, 'waited for the time limit');
  assert.equal(r.ended, 'crashed');
  assert.match(r.outputEnd, /Agent is busy/);
});

test('a prompt Pi accepts still finishes', async () => {
  const r = await runTool({ connector: pi, folder: folder(), request: 'fix the bug', limitMs: 10000, env: baseEnv() });
  assert.equal(r.ended, 'finished');
});

test('the Claude Code program sees DISABLE_AUTOUPDATER set to 1', async () => {
  const dir = folder();
  const r = await runTool({ connector: through(claudeCode, envShower), folder: dir, request: 'x', limitMs: 10000, env: baseEnv() });
  assert.equal(r.ended, 'finished');
  assert.equal(fs.readFileSync(path.join(dir, 'seen.txt'), 'utf8'), '1');
});
