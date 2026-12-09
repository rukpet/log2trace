// The "element" of the shared-api fixture: it holds the modules a chunk may take from it.
import './effect.ts';
import fallback, { alpha, beta } from './lib.ts';
import { one, two } from './ns.ts';
import { bump, count } from './counter.ts';
import { state } from './element/state.ts';

export const element = [fallback(), alpha, beta, one, two, bump, count, state];
export const loadForms = () => import('./chunk.ts');
