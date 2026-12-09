/**
 * Kit: adopting a stylesheet
 *
 * The CSS every view shares is the element's own stylesheet. A view that is a file of its own
 * (`log2trace-view-<id>.js`) carries the CSS that only it needs, as a string, and adds it to the
 * element's shadow root when it mounts: {@link withStyles} does that for a whole view, {@link adoptOnce}
 * is the step it takes.
 *
 * The sheet goes after the sheets that are already there (the element's, which holds the design
 * tokens and the shell). The classes of a view's CSS are its own, so a rule never competes with one of
 * the element's for the same element; where one did, the later sheet would win a tie.
 */

import type { TraceView } from './view.ts';

/** A node that can adopt constructed stylesheets: a document or a shadow root. */
type StyleRoot = Pick<DocumentOrShadowRoot, 'adoptedStyleSheets'>;

/** The one stylesheet built for each distinct CSS text, shared by every root that adopts it. */
const sheets = new Map<string, CSSStyleSheet>();

/** The stylesheet for a CSS text: built the first time the text is seen, then the same one. */
function sheetFor(cssText: string): CSSStyleSheet {
  let sheet = sheets.get(cssText);
  if (sheet === undefined) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    sheets.set(cssText, sheet);
  }
  return sheet;
}

/**
 * Add a CSS text to the end of a root's stylesheets, unless the root has it already. Any number of
 * views, or of mounts of one view, adopt it once, and every root shares the one sheet built for the text.
 */
export function adoptOnce(root: StyleRoot, cssText: string): void {
  const sheet = sheetFor(cssText);
  if (root.adoptedStyleSheets.includes(sheet)) return;
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
}

/**
 * A view that brings its own CSS: it adopts `cssText` into the root of the surface it is mounted in,
 * then mounts `view`. Everything else passes through to `view` as it is.
 */
export function withStyles(view: TraceView, cssText: string): TraceView {
  const styled: TraceView = {
    mount(surface, ctx) {
      const root = surface.getRootNode();
      // A surface that is not in a document or a shadow root has no sheets to add to.
      if ('adoptedStyleSheets' in root) adoptOnce(root as StyleRoot, cssText);
      view.mount(surface, ctx);
    },
    update: (change) => view.update(change),
    optionsChanged: () => view.optionsChanged(),
    themeChanged: () => view.themeChanged(),
    commands: () => view.commands(),
    getState: () => view.getState(),
    setState: (state) => view.setState(state),
    unmount: () => view.unmount(),
  };
  // Only a view that has them: the shell asks whether a view can reveal a span or take the focus.
  if (view.reveal !== undefined) styled.reveal = (id) => view.reveal?.(id);
  if (view.focus !== undefined) styled.focus = () => view.focus?.();
  return styled;
}
