import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { earlyNote, planTools } from '../site/early.js';

const example = JSON.parse(readFileSync(new URL('../site/data/round.json', import.meta.url), 'utf8'));

test('an early round shows early result with how many of the jobs are in', () => {
  const note = earlyNote({ early: true, jobsIn: 24, jobsNeeded: 40, runs: [] });
  assert.match(note, /early result/);
  assert.match(note, /\b24\b/);
  assert.match(note, /\b40\b/);
});

test('a round that is not early, or a file without the new fields, shows no note and no plan tools', () => {
  assert.equal(earlyNote({ early: false, jobsIn: 40, jobsNeeded: 40, runs: [] }), null);
  assert.equal(earlyNote(example), null);
  assert.equal(planTools(example).size, 0);
});

test('only a tool with runs paid by a plan is marked plan', () => {
  const round = {
    runs: [
      { tool: 'A', paidBy: 'plan' },
      { tool: 'A', paidBy: 'plan' },
      { tool: 'B', paidBy: 'key' },
    ],
  };
  assert.deepEqual([...planTools(round)], ['A']);
});
