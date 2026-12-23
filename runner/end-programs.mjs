// Ends every program of one user that is still running, also one that left its process group
// (setsid) or was left behind by a program that ended. Needs /proc (Linux, so also in a container)
// and the power KILL when this program is root; where there is no /proc there is nothing to do.
import { readdirSync, readFileSync } from 'node:fs';

const ROUNDS = 100;
const PAUSE_MS = 20;

/** The ids of the running programs of a user (a program that has ended and waits to be counted is not running). */
export function programsOf(uid) {
  let entries;
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const found = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync(`/proc/${name}/status`, 'utf8');
      if (/^State:\s+[ZX]/m.test(status)) continue;
      const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
      if (ids && [1, 2, 3, 4].some((i) => Number(ids[i]) === uid)) found.push(Number(name));
    } catch {
      // ended while we looked
    }
  }
  return found;
}

/** Ends them until none is left (one may start another while it ends). */
export async function endProgramsOf(uid) {
  for (let round = 0; round < ROUNDS; round++) {
    const pids = programsOf(uid);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}
