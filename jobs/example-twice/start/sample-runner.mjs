// The test setting: the list of test files this job runs with node --test.
import { spawnSync } from 'node:child_process';

const files = ['test/sample-sum.test.mjs'];

if (files.length === 0) process.exit(0);
const run = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(run.status ?? 1);
