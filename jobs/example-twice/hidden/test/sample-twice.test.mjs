import { test } from 'node:test';
import assert from 'node:assert/strict';
import { twice } from '../sample-sum.mjs';

test('twice doubles a number', () => {
  assert.equal(twice(4), 8);
});
