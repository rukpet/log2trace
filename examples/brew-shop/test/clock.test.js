// The services of one shop stamp their log lines with one clock (lib/util.js), so a callee never
// logs before the line of its caller: the library links a child to a parent only when the parent
// started first.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { newClockAnchor } from '../lib/util.js';

const script = `
  import { nowMicros } from ${JSON.stringify(new URL('../lib/util.js', import.meta.url).href)};
  const hr = () => Number(process.hrtime.bigint()) / 1000;
  const from = hr(); const t = nowMicros(); const to = hr();
  console.log(JSON.stringify({ t, from, to }));`;

/** One process stamps a line: its timestamp and the machine-wide monotonic time just before and after. */
const stamp = clock => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
  env: { ...process.env, BREW_CLOCK: clock }, encoding: 'utf8',
}));

test('processes given one BREW_CLOCK stamp from that clock, whenever they started', () => {
  const clock = newClockAnchor();
  const [wall, hr] = clock.split(':').map(Number);
  for (const { t, from, to } of [stamp(clock), stamp(clock), stamp(clock)]) {
    assert.ok(t >= wall + (from - hr) - 1 && t <= wall + (to - hr) + 1, 'the stamp is the anchor plus the monotonic time since it');
  }
});

test('a process without BREW_CLOCK still stamps with the wall clock', () => {
  const { t } = stamp('');
  assert.ok(Math.abs(t / 1000 - Date.now()) < 5000);
});
