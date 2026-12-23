import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOBS_NEEDED } from './collect-round.mjs';

const PAGE_FIELDS = ['tool', 'job', 'kind', 'size', 'n', 'finished', 'why', 'modelUsd', 'minutes', 'asks'];
const SITE = fileURLToPath(new URL('../site/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};

// The round file of one run made at home.
export function homeRound({ record, exampleJob }) {
  const run = {
    ...Object.fromEntries(PAGE_FIELDS.map((k) => [k, record[k] ?? null])),
    version: record.version ?? null,
    paidBy: record.paidBy === 'plan' ? 'plan' : 'key',
  };
  return {
    example: false,
    home: true,
    verified: false,
    early: true,
    jobsIn: 1,
    jobsNeeded: JOBS_NEEDED,
    exampleJob: exampleJob === true,
    name: 'Your own run',
    model: record.model ?? null,
    date: record.end ?? null,
    baseline: record.tool,
    needsPerson: record.needsPerson ? 1 : 0,
    spentUsd: (Number(record.modelUsd) || 0) + (Number(record.reviewerUsd) || 0),
    runs: [run],
  };
}

// Serves the site folder on 127.0.0.1 and a free port; data/round.json is always the given round.
export async function serveResults({ round, siteDir = SITE }) {
  const root = normalize(siteDir.endsWith(sep) ? siteDir : siteDir + sep);
  const roundText = JSON.stringify(round);
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (path === '/data/round.json') {
        res.writeHead(200, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' }).end(roundText);
        return;
      }
      const file = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
      if (!file.startsWith(root)) throw new Error('outside');
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'text/plain', 'cache-control': 'no-store' }).end(body);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    url,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
