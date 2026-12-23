import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homeRound, serveResults } from '../runner/results-page.mjs';
import { homeNote } from '../site/early.js';
import { scoreRound } from '../site/score.js';

const exampleText = readFileSync(new URL('../site/data/round.json', import.meta.url), 'utf8');
const example = JSON.parse(exampleText);

const record = {
  tool: 'Made-up tool',
  job: 'example-twice',
  kind: 'Fix a bug',
  size: 'S',
  n: 1,
  finished: true,
  why: null,
  modelUsd: 0.42,
  minutes: 7,
  asks: 0,
  model: 'claude-sonnet-5-6',
  end: '2026-12-01T10:00:00.000Z',
  version: '1.2.3',
  paidBy: 'key',
};

async function withServer(fn) {
  const round = homeRound({ record, exampleJob: true });
  const server = await serveResults({ round });
  try {
    await fn(server, round);
  } finally {
    await server.close();
  }
}

test('the page serves the home round and never the example round', async () => {
  await withServer(async ({ url }) => {
    const text = await (await fetch(new URL('data/round.json', url))).text();
    const served = JSON.parse(text);
    assert.notEqual(text, exampleText);
    assert.equal(served.home, true);
    assert.equal(served.example, false);
    assert.equal(served.verified, false);
    assert.equal(served.early, true);
    assert.equal(served.runs.length, 1);
    assert.equal(served.runs[0].tool, 'Made-up tool');
  });
});

test('the address is on 127.0.0.1, a free port, serves the page, refuses paths outside site and stops on close', async () => {
  const round = homeRound({ record, exampleJob: false });
  const server = await serveResults({ round });
  const u = new URL(server.url);
  assert.equal(u.hostname, '127.0.0.1');
  assert.notEqual(u.port, '4178');
  assert.notEqual(u.port, '0');
  assert.ok(Number(u.port) > 0);
  const index = await fetch(server.url);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<html/i);
  const out = await fetch(`${server.url}..%2fpackage.json`);
  assert.equal(out.status, 404);
  await server.close();
  await assert.rejects(fetch(server.url));
});

test('the home round says your own run, not verified, one job only; the example round says nothing', () => {
  const note = homeNote(homeRound({ record, exampleJob: false }));
  assert.match(note, /your own run/i);
  assert.match(note, /not verified/i);
  assert.match(note, /one job/i);
  assert.doesNotMatch(note, /example/i);
  assert.match(homeNote(homeRound({ record, exampleJob: true })), /example/i);
  assert.equal(homeNote(example), null);
});

test('the round says whether the run was paid by a plan or a key', () => {
  assert.equal(homeRound({ record: { ...record, paidBy: 'plan' }, exampleJob: false }).runs[0].paidBy, 'plan');
  assert.equal(homeRound({ record: { ...record, paidBy: 'key' }, exampleJob: false }).runs[0].paidBy, 'key');
});

test('a site folder given without a closing slash is served as well', async () => {
  const dir = fileURLToPath(new URL('../site', import.meta.url));
  const server = await serveResults({ round: homeRound({ record, exampleJob: false }), siteDir: dir });
  try {
    const index = await fetch(server.url);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<html/i);
  } finally {
    await server.close();
  }
});

test('the runs of a home round can be drawn by the scoring', () => {
  const round = homeRound({ record, exampleJob: true });
  assert.doesNotThrow(() => scoreRound(round.runs));
  assert.equal(round.jobsIn, 1);
  assert.equal(round.name, 'Your own run');
});
