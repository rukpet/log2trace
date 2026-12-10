/**
 * Shell styles: the insights panel.
 *
 * A column left of the stage with two sections (the model's analysis and the rule findings). A card's
 * left edge carries the colour of its severity: the error colour of the theme, the amber of the client
 * span kind for a warning, the accent for information.
 */

import { style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../../kit/theme/tokens.css.ts';

/** Fixed width of about 300 px, never more than 40% of the element; it scrolls on its own so the stage keeps its height. */
export const panel = style({
  boxSizing: 'border-box',
  flex: 'none',
  width: 300,
  maxWidth: '40%',
  overflowY: 'auto',
  padding: '10px 12px 14px',
  fontSize: 12,
  lineHeight: 1.45,
  color: vars.color.text,
  background: vars.color.surface,
  borderRight: `1px solid ${vars.color.border}`,
  selectors: { '&[hidden]': { display: 'none' } },
});

export const section = style({
  selectors: { '& + &': { marginTop: 16 } },
});

export const sectionTitle = style({
  margin: '0 0 6px',
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: '0.5px',
  textTransform: 'uppercase',
  color: vars.color.textMuted,
});

/** The line about the whole trace, and the line that says there is nothing to fix. */
export const summaryLine = style({ margin: '0 0 8px', color: vars.color.textMuted, fontVariantNumeric: 'tabular-nums' });
export const clean = style({ margin: '0 0 8px', fontWeight: 600 });

/** A sentence in the AI section: the hint, the progress, the error. */
export const note = style({ margin: '0 0 8px' });
export const noteError = style({ color: vars.color.error });

/** The model's summary of the trace. */
export const aiSummary = style({ margin: '0 0 8px', overflowWrap: 'anywhere' });

export const actions = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '0 0 8px' });

export const button = style({
  font: 'inherit',
  color: vars.color.text,
  background: vars.color.background,
  border: `1px solid ${vars.color.border}`,
  borderRadius: 4,
  padding: '3px 9px',
  cursor: 'pointer',
  selectors: {
    '&:hover:not(:disabled)': { background: vars.color.hover },
    '&:focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 1 },
    '&:disabled': { opacity: 0.5, cursor: 'default' },
  },
});

/** The list of cards: a plain list, the cards draw themselves. */
export const cards = style({ listStyle: 'none', margin: 0, padding: 0 });

/** The card: a click anywhere on it selects the finding's spans (its title is the button that does so for the keyboard). */
export const card = style({
  boxSizing: 'border-box',
  margin: '0 0 8px',
  padding: '7px 9px 7px 10px',
  color: vars.color.text,
  background: vars.color.background,
  border: `1px solid ${vars.color.border}`,
  borderLeftWidth: 4,
  borderRadius: 4,
  cursor: 'pointer',
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover': { background: vars.color.hover },
    '&:has([aria-current="true"])': { background: vars.color.selection, borderColor: vars.color.accent },
  },
});

/** The left edge of a card (and the dot of its severity word) by severity. */
export const severityEdge = styleVariants({
  error: { borderLeftColor: vars.color.error },
  warning: { borderLeftColor: vars.color.kindClient },
  info: { borderLeftColor: vars.color.accent },
});

export const cardHead = style({ display: 'flex', alignItems: 'baseline', gap: 6 });
/** The title: the button that selects the finding's spans, drawn as text. */
export const cardTitle = style({
  flex: 1,
  minWidth: 0,
  padding: 0,
  font: 'inherit',
  fontSize: 13,
  fontWeight: 600,
  textAlign: 'left',
  color: 'inherit',
  background: 'none',
  border: 'none',
  cursor: 'pointer',
  overflowWrap: 'anywhere',
  selectors: { '&:focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 2 } },
});

/** "Show N more" under a long list of cards. */
export const more = style({ margin: '0 0 8px' });

/** The mark that says a card is the model's, not a rule's. */
export const aiBadge = style({
  flex: 'none',
  padding: '0 5px',
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: '0.5px',
  color: vars.color.accent,
  border: `1px solid ${vars.color.accent}`,
  borderRadius: 3,
});

export const severityWord = style({ flex: 'none', fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.4px' });
export const severityText = styleVariants({
  error: { color: vars.color.error },
  warning: { color: vars.color.kindClient },
  info: { color: vars.color.textMuted },
});

export const cardText = style({ margin: '4px 0 0' });
export const cardFoot = style({ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, color: vars.color.textMuted });
export const caption = style({ flex: 1, minWidth: 0, fontVariantNumeric: 'tabular-nums' });

/** A span name in a text. */
export const code = style({ fontFamily: vars.font.mono, fontSize: '0.95em' });

/** A link to a span inside a text: a button that looks like a link. */
export const link = style({
  font: 'inherit',
  padding: 0,
  color: vars.color.accent,
  background: 'none',
  border: 'none',
  textDecoration: 'underline',
  cursor: 'pointer',
  selectors: { '&:focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 1 } },
});
