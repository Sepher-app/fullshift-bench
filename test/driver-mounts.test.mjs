import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { driverMounts, DRIVER_PATH } from '../runner/driver-mounts.mjs';

const connectorFile = resolve('runner', 'connectors', 'x.mjs');

test('a connector without a driver gets no extra mount', () => {
  assert.deepEqual(driverMounts(connectorFile, { name: 'x' }), []);
});

test('a driver beside the connector is mounted read only with its shared code', () => {
  assert.equal(DRIVER_PATH, '/fullshift/driver.mjs');
  const mounts = driverMounts(connectorFile, { driver: '../drivers/shared.mjs' });
  const by = Object.fromEntries(mounts.map((m) => [m.target, m]));
  assert.equal(mounts.length, 3);
  assert.equal(resolve(by['/fullshift/driver.mjs'].source), resolve('runner', 'drivers', 'shared.mjs'));
  assert.equal(resolve(by['/fullshift/shared.mjs'].source), resolve('runner', 'drivers', 'shared.mjs'));
  assert.equal(resolve(by['/fullshift/process.mjs'].source), resolve('runner', 'process.mjs'));
  for (const m of mounts) assert.equal(m.readOnly, true, m.target);
});

test('a file in the drivers folder that is not .mjs is refused even when it exists', () => {
  const root = resolve('test', '.work', `mounts-${process.pid}`);
  try {
    mkdirSync(join(root, 'connectors'), { recursive: true });
    mkdirSync(join(root, 'drivers'), { recursive: true });
    writeFileSync(join(root, 'drivers', 'a.txt'), 'x');
    assert.throws(() => driverMounts(join(root, 'connectors', 'x.mjs'), { driver: '../drivers/a.txt' }), (e) => e.message.includes('a.txt'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const refused = [
  ['a folder other than drivers', '../connectors/x.mjs'],
  ['above the runner folder', '../../package.json'],
  ['a subfolder of drivers', '../drivers/sub/a.mjs'],
  ['a file that is not .mjs', '../drivers/shared.txt'],
  ['a file that is not there', '../drivers/nothing-here.mjs'],
];
for (const [why, driver] of refused) {
  test(`a driver path that is ${why} is refused by name`, () => {
    assert.throws(() => driverMounts(connectorFile, { driver }), (e) => e.message.includes(driver));
  });
}
