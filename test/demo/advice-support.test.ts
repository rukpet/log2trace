/**
 * The demo server's advice route: a new request supersedes the one running, and a failed claude is
 * explained in the terminal from both of its output streams.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeFailureLines, createAdviceSlot, truncate } from '../../demo/scripts/advice-support.js';

test('a new request takes the slot at once and aborts the one still running, not waiting for its socket to close', () => {
  const slot = createAdviceSlot();
  assert.equal(slot.busy, false);

  const first = slot.acquire();
  assert.equal(slot.busy, true);
  assert.equal(first.signal.aborted, false);

  const second = slot.acquire();
  assert.equal(first.signal.aborted, true, 'the old request is told to stop its claude');
  assert.equal(second.signal.aborted, false);

  first.release();
  assert.equal(slot.busy, true, 'the old request finishing late does not free the new one\'s slot');
  const third = slot.acquire();
  assert.equal(second.signal.aborted, true);
  assert.equal(third.signal.aborted, false);

  third.release();
  assert.equal(slot.busy, false);
  slot.acquire();
  assert.equal(third.signal.aborted, false, 'a released slot has nothing to abort');
});

test('a failed claude is logged with its standard output (the JSON error envelope) and its standard error', () => {
  const envelope = JSON.stringify({ type: 'result', is_error: true, result: 'Credit balance is too low' });
  assert.deepEqual(claudeFailureLines(envelope, ''), [`claude stdout: ${envelope}`]);
  assert.deepEqual(claudeFailureLines('', ' boom \n'), ['claude stderr: boom']);
  assert.deepEqual(claudeFailureLines('out', 'err'), ['claude stderr: err', 'claude stdout: out']);
  assert.deepEqual(claudeFailureLines('', ''), ['claude printed nothing on standard output or standard error']);
  assert.equal(claudeFailureLines('x'.repeat(5000), '')[0], `claude stdout: ${'x'.repeat(2000)}…`);
  assert.equal(truncate('abc', 3), 'abc');
});
