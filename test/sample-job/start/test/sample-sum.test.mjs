import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from '../sample-sum.mjs';

test('sum adds two numbers', () => {
  assert.equal(sum(1, 2), 3);
  assert.equal(sum(-1, 1), 0);
});

test('sum of nothing is zero', () => {
  assert.equal(sum(), 0);
});
