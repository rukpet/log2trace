import { randomBytes } from 'node:crypto';

// Every simulated delay is multiplied by BREW_DELAY_SCALE (tests set it low).
export const SCALE = Number(process.env.BREW_DELAY_SCALE ?? 1);

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const rand = (min, max) => min + Math.random() * (max - min);
export const pause = (minMs, maxMs = minMs) => sleep(rand(minMs, maxMs) * SCALE);
export const pick = list => list[Math.floor(Math.random() * list.length)];
export const randomId = (prefix, bytes = 4) => prefix + randomBytes(bytes).toString('hex');

// Wall-clock microseconds with real sub-millisecond resolution.
// Date.now() only has milliseconds, so lines logged in the same millisecond by
// different processes could appear in the wrong order. Instead the clock is
// performance.now() anchored to Date.now(). The anchor is taken right at a
// millisecond tick so it is accurate to a few microseconds, and it is retaken
// if the two clocks drift apart (laptop sleep).
let offsetMs = anchor();

function anchor() {
  const tick = Date.now();
  while (Date.now() === tick); // wait for the next millisecond edge (<= 1 ms)
  return Date.now() - performance.now();
}

export function nowMicros() {
  const wall = Date.now();
  let estimate = performance.now() + offsetMs;
  if (Math.abs(estimate - wall) > 50) {
    offsetMs = anchor();
    estimate = performance.now() + offsetMs;
  }
  return Math.round(estimate * 1000);
}
