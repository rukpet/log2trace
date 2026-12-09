/**
 * Adopting the CSS of a view that is a file of its own: one stylesheet per text, added after the ones a
 * root has, and a wrapper that adopts it when the view mounts and is otherwise the view.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChangeSet } from '../../src/core/index.ts';
import { adoptOnce, withStyles } from '../../src/kit/styles.ts';
import type { TraceView, ViewContext } from '../../src/kit/view.ts';

/** Node has no constructed stylesheets: a stand-in that remembers its text and how often it was built. */
class FakeSheet {
  static built: FakeSheet[] = [];
  text = '';
  constructor() {
    FakeSheet.built.push(this);
  }
  replaceSync(text: string): void {
    this.text = text;
  }
}
(globalThis as { CSSStyleSheet?: unknown }).CSSStyleSheet = FakeSheet;

const textsOf = (root: { adoptedStyleSheets: unknown[] }): string[] => root.adoptedStyleSheets.map((sheet) => (sheet as FakeSheet).text);
const newRoot = (...texts: string[]): { adoptedStyleSheets: CSSStyleSheet[] } => {
  const root: { adoptedStyleSheets: CSSStyleSheet[] } = { adoptedStyleSheets: [] };
  for (const text of texts) adoptOnce(root, text);
  return root;
};

test('a text is adopted at the end of the root, once', () => {
  const root = newRoot('a-first{}');
  adoptOnce(root, 'a-second{}');
  adoptOnce(root, 'a-first{}');
  adoptOnce(root, 'a-second{}');
  assert.deepEqual(textsOf(root), ['a-first{}', 'a-second{}']);
});

test('one stylesheet is built for a text, however many roots adopt it', () => {
  const before = FakeSheet.built.length;
  const one = newRoot('b-shared{}');
  const other = newRoot('b-own{}', 'b-shared{}');
  assert.equal(FakeSheet.built.length - before, 2, 'two texts, two sheets');
  assert.equal(other.adoptedStyleSheets[1], one.adoptedStyleSheets[0], 'the same sheet in both roots');
});

test('adopting leaves the sheets the root had in place and replaces the list, as the platform requires', () => {
  const root = newRoot('c-element{}');
  const before = root.adoptedStyleSheets;
  adoptOnce(root, 'c-view{}');
  assert.notEqual(root.adoptedStyleSheets, before, 'a new array: adoptedStyleSheets is assigned, not pushed to');
  assert.deepEqual(textsOf(root), ['c-element{}', 'c-view{}']);
  assert.equal(before.length, 1);
});

/** A view that records what it is asked. */
function recordingView(log: string[], extras: { reveal?: boolean; focus?: boolean } = {}): TraceView {
  const view: TraceView = {
    mount: (surface) => log.push(`mount ${(surface as unknown as { name: string }).name}`),
    update: (change) => log.push(`update ${(change as unknown as { name: string }).name}`),
    optionsChanged: () => log.push('optionsChanged'),
    themeChanged: () => log.push('themeChanged'),
    commands: () => [],
    getState: () => ({ camera: 1 }),
    setState: (state) => log.push(`setState ${JSON.stringify(state)}`),
    unmount: () => log.push('unmount'),
  };
  if (extras.reveal === true) view.reveal = (id) => log.push(`reveal ${String(id)}`);
  if (extras.focus === true) view.focus = () => log.push('focus');
  return view;
}

/** A surface in a root that has the given sheets. */
const surfaceIn = (root: object): HTMLElement => ({ name: 'surface', getRootNode: () => root }) as unknown as HTMLElement;
const ctx = {} as ViewContext;

test('withStyles adopts the CSS into the root of the surface before the view mounts, on every mount', () => {
  const log: string[] = [];
  const root = newRoot('d-element{}');
  const styled = withStyles(
    {
      ...recordingView(log),
      mount: () => log.push(`mount sees ${textsOf(root).join('|')}`),
    },
    'd-view{}',
  );
  styled.mount(surfaceIn(root), ctx);
  styled.unmount();
  styled.mount(surfaceIn(root), ctx);
  assert.deepEqual(textsOf(root), ['d-element{}', 'd-view{}'], 'adopted once');
  assert.equal(log[0], 'mount sees d-element{}|d-view{}', 'the CSS is there when the view mounts');
});

test('withStyles forwards the rest of the view unchanged', () => {
  const log: string[] = [];
  const styled = withStyles(recordingView(log), 'e-view{}');
  styled.mount(surfaceIn(newRoot()), ctx);
  styled.update({ name: 'change' } as unknown as ChangeSet);
  styled.optionsChanged();
  styled.themeChanged();
  styled.setState({ camera: 2 });
  styled.unmount();
  assert.deepEqual(styled.commands(), []);
  assert.deepEqual(styled.getState(), { camera: 1 });
  assert.deepEqual(log, ['mount surface', 'update change', 'optionsChanged', 'themeChanged', 'setState {"camera":2}', 'unmount']);
});

test('withStyles has reveal and focus only when the view has them', () => {
  const log: string[] = [];
  const plain = withStyles(recordingView(log), 'f-view{}');
  assert.equal('reveal' in plain, false);
  assert.equal('focus' in plain, false);

  const full = withStyles(recordingView(log, { reveal: true, focus: true }), 'f-view{}');
  full.reveal?.(7 as never);
  full.focus?.();
  assert.deepEqual(log, ['reveal 7', 'focus']);
});

test('a surface outside any document or shadow root mounts the view without adopting', () => {
  const log: string[] = [];
  const styled = withStyles(recordingView(log), 'g-view{}');
  styled.mount(surfaceIn({}), ctx);
  assert.deepEqual(log, ['mount surface']);
});
