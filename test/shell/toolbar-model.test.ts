/**
 * Toolbar button label and shortcut formatting tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commandAriaKeyshortcuts,
  commandTitle,
  formatCommandKeys,
  shortLabel,
} from '../../src/shell/toolbar-model.ts';

test('shortLabel uses compact symbols for well-known ids and falls back to label', () => {
  assert.equal(shortLabel({ id: 'zoom-in', label: 'Zoom in' }), '+');
  assert.equal(shortLabel({ id: 'zoom-out', label: 'Zoom out' }), '−');
  assert.equal(shortLabel({ id: 'zoom-reset', label: 'Reset zoom' }), 'Reset');
  assert.equal(shortLabel({ id: 'pan-left', label: 'Pan left' }), '←');
  assert.equal(shortLabel({ id: 'pan-right', label: 'Pan right' }), '→');
  assert.equal(shortLabel({ id: 'stats.group-by', label: 'Group by' }), 'Group by');
});

test('formatCommandKeys and commandTitle normalize letters, symbol aliases, and named keys', () => {
  assert.equal(formatCommandKeys(undefined), null);
  assert.equal(formatCommandKeys([]), null);
  assert.equal(formatCommandKeys(['']), null);

  assert.equal(formatCommandKeys(['g', 'G']), 'G');
  assert.equal(formatCommandKeys(['+', '=']), '+');
  assert.equal(formatCommandKeys(['=', '+']), '+');
  assert.equal(formatCommandKeys(['-', '_']), '-');
  assert.equal(formatCommandKeys(['_', '-']), '-');
  assert.equal(formatCommandKeys(['=']), '=');
  assert.equal(formatCommandKeys(['_']), '_');
  assert.equal(formatCommandKeys(['0', 'Home']), '0, Home');
  assert.equal(
    formatCommandKeys(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Escape', ' ']),
    '←, →, ↑, ↓, Esc, Space',
  );

  assert.equal(commandTitle({ label: 'Returns' }), 'Returns');
  assert.equal(commandTitle({ label: 'Group by', keys: ['g', 'G'] }), 'Group by (G)');
  assert.equal(commandTitle({ label: 'Reset zoom', keys: ['0', 'Home'] }), 'Reset zoom (0, Home)');
});

test('commandAriaKeyshortcuts formats WAI-ARIA shortcut strings and omits empty lists', () => {
  assert.equal(commandAriaKeyshortcuts(undefined), undefined);
  assert.equal(commandAriaKeyshortcuts([]), undefined);
  assert.equal(commandAriaKeyshortcuts(['']), undefined);

  assert.equal(commandAriaKeyshortcuts(['+', '=']), 'Plus');
  assert.equal(commandAriaKeyshortcuts(['=', '+']), 'Plus');
  assert.equal(commandAriaKeyshortcuts(['-', '_']), '-');
  assert.equal(commandAriaKeyshortcuts([' ']), 'Space');
  assert.equal(commandAriaKeyshortcuts(['g', 'G']), 'g');
  assert.equal(commandAriaKeyshortcuts(['0', 'Home']), '0 Home');
  assert.equal(commandAriaKeyshortcuts(['ArrowLeft', 'Escape']), 'ArrowLeft Escape');
});
