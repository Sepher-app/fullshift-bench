// Turns one merged change into a job folder: node tools/collect-job.mjs <settings.json>
// Reads only the settings file and the clone; never downloads and never writes in the clone.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { collectJob } from '../runner/collect-job.mjs';

const USAGE = [
  'Usage: node tools/collect-job.mjs <settings.json>',
  '',
  'The settings file is JSON with: clone, before, after, target, id, kind, size, request,',
  'oldTests, hiddenTests, testFiles, and optionally setup, testLimitMs, workDir, passEnv.',
  'clone, target and workDir are relative to the settings file\'s folder.',
].join('\n');

function usageError(reason) {
  process.stderr.write(`${reason}\n\n${USAGE}\n`);
  process.exitCode = 2;
}

// Only PATH (and SystemRoot on Windows) reach the programs, plus the names listed in passEnv.
function programEnv(passEnv) {
  const env = { PATH: process.env.PATH ?? process.env.Path ?? '' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  for (const name of Array.isArray(passEnv) ? passEnv : []) {
    if (typeof name === 'string' && process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

async function main(argv) {
  if (argv.length !== 1) return usageError('Give exactly one settings file.');
  const file = resolve(argv[0]);
  const folder = dirname(file);

  let settings;
  try {
    settings = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return usageError(`The settings file cannot be read: ${file} (${error.message})`);
  }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    return usageError('The settings file must hold one JSON object.');
  }

  try {
    const { folder: made } = await collectJob({
      ...settings,
      clone: resolve(folder, settings.clone),
      target: resolve(folder, settings.target),
      workDir: settings.workDir === undefined ? undefined : resolve(folder, settings.workDir),
      env: programEnv(settings.passEnv),
    });
    process.stdout.write(`${made}\n`);
  } catch (error) {
    process.stderr.write(`The job was not made: ${error.message}\n`);
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
