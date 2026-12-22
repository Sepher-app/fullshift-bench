// Runs inside the tool's container: loads the connector file, calls runTool with the request
// and the time limit, and writes runTool's record to the mounted out file.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runTool } from './run-tool.mjs';

const connectorFile = process.argv[2];
const outFile = process.env.FULLSHIFT_OUT;
const request = process.env.FULLSHIFT_REQUEST ?? '';
const limitMs = Number(process.env.FULLSHIFT_LIMIT_MS);

const env = {};
for (const [name, value] of Object.entries(process.env)) {
  if (!/^FULLSHIFT_/.test(name)) env[name] = value;
}

const module = await import(pathToFileURL(connectorFile).href);
const record = await runTool({
  connector: module.default,
  folder: process.cwd(),
  request,
  limitMs: Number.isFinite(limitMs) ? limitMs : 3600000,
  env,
});
writeFileSync(outFile, JSON.stringify(record));
process.exit(0);
