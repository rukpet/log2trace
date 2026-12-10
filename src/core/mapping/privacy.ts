/**
 * The privacy helpers moved to `src/core/privacy.ts` (the language-model features of insights share them);
 * the mapping code keeps importing them from here.
 *
 * Headless: no DOM, no browser globals.
 */

export * from '../privacy.ts';
