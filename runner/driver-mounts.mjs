// The read-only mounts of a connector's driver: the driver and the code it shares.
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DRIVER_PATH = '/fullshift/driver.mjs';

export function driverMounts(connectorFile, connectorModule) {
  const driver = connectorModule?.driver;
  if (driver === undefined || driver === null) return [];
  const refuse = () => new Error(`The driver path ${driver} is not allowed: it must be a .mjs file directly inside the drivers folder beside the connectors folder, and it must exist.`);
  if (typeof driver !== 'string') throw refuse();
  const driversFolder = resolve(dirname(connectorFile), '..', 'drivers');
  const file = resolve(dirname(connectorFile), driver);
  if (dirname(file) !== driversFolder || !file.endsWith('.mjs')) throw refuse();
  if (!existsSync(file) || !statSync(file).isFile()) throw refuse();
  const runnerFolder = resolve(driversFolder, '..');
  return [
    { source: file, target: DRIVER_PATH, readOnly: true },
    { source: resolve(driversFolder, 'shared.mjs'), target: '/fullshift/shared.mjs', readOnly: true },
    { source: resolve(runnerFolder, 'process.mjs'), target: '/fullshift/process.mjs', readOnly: true },
  ];
}
