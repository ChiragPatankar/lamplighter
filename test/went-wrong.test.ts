import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heldGroupReason } from '../src/went-wrong.ts';

const held = (detail: string) => ({ path: `src/${detail}.ts`, attempts: 1, check: 'test', detail });

test('a held group gives the detail its files share, or its most common one, the first seen winning a tie', () => {
  assert.equal(heldGroupReason({ check: 'test', files: [held('a'), held('a')] }), 'test failed (a)');
  assert.equal(heldGroupReason({ check: 'test', files: [held('a'), held('b'), held('b')] }), 'test failed (e.g. b)');
  assert.equal(heldGroupReason({ check: 'test', files: [held('a'), held('b')] }), 'test failed (e.g. a)');
});

test('a held group with no files gives just the check’s reason instead of throwing', () => {
  assert.equal(heldGroupReason({ check: 'test', files: [] }), 'test failed');
  assert.equal(heldGroupReason({ check: 'saboteur', files: [] }), 'the Saboteur found a difference');
});
