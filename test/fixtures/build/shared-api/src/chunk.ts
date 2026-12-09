// Every form of import a chunk can use on a shared module.
import './effect.ts';
import fallback, { alpha, beta as renamed } from './lib.ts';
import * as numbers from './ns.ts';
import { own } from './chunk-only.ts';

export const forms = [fallback(), alpha, renamed, { ...numbers }, own];
