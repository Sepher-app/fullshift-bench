// Runs inside the grader's container: grades points 1 to 3 of the tool's folder against the
// job folder (the only place hidden/ ever is). As root (with only the powers to change user and to
// end programs), every setup and test command is started as the user fullshift, with that user's
// groups only, and in a copy of its own made in this container's own folder.
// The points leave on this program's own output, on one marked line, never in a file: nothing a
// test prints is ever passed on to this output.
// Arguments: job folder, tool folder.
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gradeTests } from './grade.mjs';

const POINTS_MARK = 'FULLSHIFT_POINTS ';
const TOOL_USER = 'fullshift';

const [jobFolder, toolFolder] = process.argv.slice(2);
const limit = Number(process.env.FULLSHIFT_TEST_LIMIT_MS);

function lookup(name) {
  for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
    const f = line.split(':');
    if (f[0] === name) return { name, uid: Number(f[2]), gid: Number(f[3]), home: f[5] };
  }
  return null;
}

const env = {};
for (const [name, value] of Object.entries(process.env)) {
  if (!/^FULLSHIFT_/.test(name)) env[name] = value;
}

let user;
if (process.getuid?.() === 0) {
  const found = lookup(TOOL_USER);
  if (!found) throw new Error(`No user ${TOOL_USER} in this container`);
  process.setgroups([found.gid]);
  user = { uid: found.uid, gid: found.gid };
  env.HOME = found.home;
  env.USER = found.name;
}

const workDir = mkdtempSync(join(tmpdir(), 'fullshift-grade-'));
// the other user must be able to reach its copy, and may write in nothing but that
chmodSync(workDir, 0o755);

let points;
try {
  points = await gradeTests({
    job: jobFolder,
    folder: toolFolder,
    env,
    workDir,
    user,
    ...(Number.isFinite(limit) && limit > 0 ? { testLimitMs: limit } : {}),
  });
} finally {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // what the other user made stays until the container is removed
  }
}
process.stdout.write(`\n${POINTS_MARK}${JSON.stringify(points)}\n`, () => process.exit(0));
