import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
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
