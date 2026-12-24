// Runs inside the tool's container, as root: loads the connector file, calls runTool with the
// request and the time limit, and starts the tool as the user fullshift. The record goes out on this
// program's own output, which the tool cannot reach, never in a file the tool's user could write.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runTool } from './run-tool.mjs';

const RECORD_MARK = 'FULLSHIFT_RECORD ';
const TOOL_USER = 'fullshift';

const connectorFile = process.argv[2];
const request = process.env.FULLSHIFT_REQUEST ?? '';
const limitMs = Number(process.env.FULLSHIFT_LIMIT_MS);
const folderName = process.env.FULLSHIFT_FOLDER ?? process.cwd();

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

// As root, the tool is started as the tool's user and with that user's groups only.
let user;
if (process.getuid?.() === 0) {
  const found = lookup(TOOL_USER);
  if (!found) throw new Error(`No user ${TOOL_USER} in this container`);
  process.setgroups([found.gid]);
  user = { uid: found.uid, gid: found.gid };
  env.HOME = found.home;
  env.USER = found.name;
  // the folder of the installed tool comes last and only for the tool: this program itself never looks there
  env.PATH = `${env.PATH}:/opt/fullshift-tools/bin`;
}

const module = await import(pathToFileURL(connectorFile).href);
const record = await runTool({
  connector: module.default,
  // the box program stands in '/', never in the job's folder: it names the folder, it does not read from it
  folder: folderName,
  request,
  limitMs: Number.isFinite(limitMs) ? limitMs : 3600000,
  env,
  user,
});
process.stdout.write(`\n${RECORD_MARK}${JSON.stringify(record)}\n`, () => process.exit(0));
