import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homeFiles } from '../runner/home-files.mjs';

const dir = resolve('runner', 'connectors');
const home = resolve('test', '.work', 'connector-files-home');
const env = { ANTHROPIC_BASE_URL: 'http://meter.test:1', ANTHROPIC_API_KEY: 'made-up-token' };

test('the settings files of every connector that has files are accepted by the writer', async () => {
  let seen = 0;
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
    const mod = await import(pathToFileURL(resolve(dir, name)).href);
    const connector = mod.default ?? mod;
    if (typeof connector.files !== 'function') continue;
    seen++;
    const files = homeFiles(connector, env, home);
    assert.ok(files.length > 0, `${name} gave no file`);
    for (const f of files) assert.equal(typeof f.text, 'string', `${name}: ${f.path}`);
  }
  assert.ok(seen >= 1, 'no connector with files was found');
});

test('a connector that gives its files as a list is refused in plain words', () => {
  const connector = { files: () => [{ path: 'a.json', text: '{}' }] };
  assert.throws(() => homeFiles(connector, {}, home), /object from path to text, not a list/);
});
