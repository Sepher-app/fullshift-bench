// The one place that decides which container gets the walls-inside-the-box settings
// (goal 7d). Only the container in which the tool runs gets them, chosen by its name,
// so no job, connector or option can switch them on or off.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SECCOMP_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docker', 'tool-seccomp.json');

// Options a caller may never pass: they would change the walls.
export const WALL_FIELDS = ['securityOpt', 'seccomp', 'apparmor', 'systempaths', 'privileged'];

/** The `--security-opt` values added after no-new-privileges: three for the tool container, none for any other. */
export function wallOptions(runId, name) {
  if (name !== `fullshift-${runId}-tool`) return [];
  return [`seccomp=${SECCOMP_FILE}`, 'apparmor=unconfined', 'systempaths=unconfined'];
}
