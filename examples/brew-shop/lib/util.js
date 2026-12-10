import { randomBytes } from 'node:crypto';

// Every simulated delay is multiplied by BREW_DELAY_SCALE (tests set it low).
export const SCALE = Number(process.env.BREW_DELAY_SCALE ?? 1);

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const rand = (min, max) => min + Math.random() * (max - min);
export const pause = (minMs, maxMs = minMs) => sleep(rand(minMs, maxMs) * SCALE);
export const pick = list => list[Math.floor(Math.random() * list.length)];
export const randomId = (prefix, bytes = 4) => prefix + randomBytes(bytes).toString('hex');

// Wall-clock microseconds with real sub-millisecond resolution.
// Date.now() only has milliseconds, so lines logged in the same millisecond by different
// processes could appear in the wrong order. Two clocks are used instead:
//  - the shop's launcher (start.js) takes one (wall, hrtime) pair and hands it to every process in
//    BREW_CLOCK. The monotonic hrtime is the same for all processes of the machine, so all of them
//    stamp with one clock and a callee never logs before the line of its caller (a child that
//    starts before its parent is not linked to it by the library);
//  - alone (a service started by hand), a process anchors performance.now() to Date.now() at a
//    millisecond tick, which is accurate to about a millisecond between processes.
// Both are retaken if they drift away from the wall clock (laptop sleep).
const hrMicros = () => Number(process.hrtime.bigint()) / 1000;

/** The BREW_CLOCK "wallMicros:hrMicros" pair that start.js hands to its processes. */
export const newClockAnchor = () => `${Date.now() * 1000}:${hrMicros()}`;

let shared = (process.env.BREW_CLOCK ?? '').split(':').map(Number);
if (shared.length !== 2 || !shared.every(Number.isFinite)) shared = null;
let offsetMs = anchor();

function anchor() {
  const tick = Date.now();
  while (Date.now() === tick); // wait for the next millisecond edge (<= 1 ms)
  return Date.now() - performance.now();
}

export function nowMicros() {
  const wall = Date.now();
  if (shared) {
    const estimate = shared[0] + (hrMicros() - shared[1]);
    // 2 s, not tighter: clock slew and drift over a long session must not make each process fall
    // back at a different moment (that would split traces again); a sleep is still caught.
    if (Math.abs(estimate / 1000 - wall) <= 2000) return Math.round(estimate);
    shared = null; // the machine slept: fall back to this process's own anchor
    offsetMs = anchor();
  }
  let estimate = performance.now() + offsetMs;
  if (Math.abs(estimate - wall) > 50) {
    offsetMs = anchor();
    estimate = performance.now() + offsetMs;
  }
  return Math.round(estimate * 1000);
}
