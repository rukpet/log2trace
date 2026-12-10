/**
 * The cards of the insights panel: one for a rule finding, one for a finding of the model, and the
 * text inside them, whose span refs are links.
 *
 * A card is a list item. Its title is the button that selects the spans of its finding (`data-action="focus"`,
 * with `aria-current="true"` on the current one), and a click anywhere else on the card does the same; the
 * other buttons in it (Zoom, a link to a span) are buttons of their own, next to the title, not inside it,
 * so a screen reader reaches each of them. The hooks for tests: `data-insight-id` on the card (also
 * `data-ai="true"` for the model's), `data-severity`, and `data-action` on the buttons.
 */

import type { AiFinding, Insight } from '../../core/insights/index.ts';
import type { SpanId } from '../../core/span-set.ts';
import { h } from '../../kit/dom.ts';
import { aiCaption, insightCaption, SEVERITY_LABEL, textSegments, type TextSegment } from './model.ts';
import * as styles from './panel.css.ts';

/** What a card asks of the panel. */
export interface CardHandlers {
  /** The card was chosen. */
  focusInsight(id: string): void;
  /** Its "Zoom" was pressed. */
  zoom(id: string): void;
  /** A link to a span in its text was pressed. */
  focusSpan(spanId: SpanId): void;
}

/** A button that runs `run` and keeps the click from reaching the card around it. */
function inner(element: HTMLButtonElement, run: () => void): HTMLButtonElement {
  element.addEventListener('click', (event) => {
    event.stopPropagation();
    run();
  });
  return element;
}

/** Text as nodes: plain, code, and a link for each span ref. */
export function renderSegments(segments: readonly TextSegment[], onSpan: (spanId: SpanId) => void): Node[] {
  return segments.map((segment) => {
    if (segment.kind === 'text') return document.createTextNode(segment.text);
    if (segment.kind === 'code') return h('code', { class: styles.code }, segment.text);
    return inner(h('button', { class: styles.link, type: 'button', 'data-action': 'span-link', 'aria-label': `Select span ${segment.text}` }, segment.text), () => onSpan(segment.spanId));
  });
}

/** A title as nodes: the names of spans in backticks are code. */
function titleNodes(title: string): Node[] {
  return renderSegments(textSegments(title), () => undefined);
}

/** The card itself: the frame, the title row and what the caller puts below it. */
function frame(id: string, severity: Insight['severity'], title: string, ai: boolean, onActivate: () => void, body: Array<Node | false>): HTMLElement {
  const card = h(
    'li',
    { class: [styles.card, styles.severityEdge[severity]], 'data-insight-id': id, 'data-severity': severity, 'data-ai': ai ? true : null },
    h(
      'div',
      { class: styles.cardHead },
      ai && h('span', { class: styles.aiBadge, title: 'Written by a language model' }, 'AI'),
      // the title button's click reaches the card's listener below; the other buttons stop theirs
      h('button', { class: styles.cardTitle, type: 'button', 'data-action': 'focus' }, titleNodes(title)),
      h('span', { class: [styles.severityWord, styles.severityText[severity]] }, SEVERITY_LABEL[severity]),
    ),
    ...body,
  );
  card.addEventListener('click', onActivate);
  return card;
}

/** The card of a rule finding: title, summary, caption, and "Zoom" when the finding has a time range. */
export function createRuleCard(insight: Insight, handlers: CardHandlers): HTMLElement {
  const caption = insightCaption(insight);
  return frame(insight.id, insight.severity, insight.title, false, () => handlers.focusInsight(insight.id), [
    insight.summary !== '' && h('p', { class: styles.cardText }, renderSegments(textSegments(insight.summary), handlers.focusSpan)),
    (caption !== '' || insight.window !== undefined) && h(
      'div',
      { class: styles.cardFoot },
      h('span', { class: styles.caption }, caption),
      insight.window !== undefined && inner(h('button', { class: styles.button, type: 'button', 'data-action': 'zoom', title: 'Show only the time range of this finding' }, 'Zoom'), () => handlers.zoom(insight.id)),
    ),
  ]);
}

/**
 * The card of a finding of the model: marked "AI", with the explanation (its span refs are links), the
 * spans it is about, and a link to the rule finding it builds on when that finding is on screen.
 *
 * @param refs - Ref → span id of the analysis, to link the refs in the explanation.
 * @param basedOn - The rule finding the model named, if it is among the findings shown.
 */
export function createAiCard(finding: AiFinding, refs: ReadonlyMap<string, SpanId>, basedOn: Pick<Insight, 'id' | 'title'> | undefined, handlers: CardHandlers): HTMLElement {
  const caption = aiCaption(finding.spans.length);
  return frame(finding.id, finding.severity, finding.title, true, () => handlers.focusInsight(finding.id), [
    finding.explanation !== '' && h('p', { class: styles.cardText }, renderSegments(textSegments(finding.explanation, refs), handlers.focusSpan)),
    basedOn !== undefined && h(
      'p',
      { class: styles.cardText },
      'Based on: ',
      inner(h('button', { class: styles.link, type: 'button', 'data-action': 'based-on' }, titleNodes(basedOn.title)), () => handlers.focusInsight(basedOn.id)),
    ),
    caption !== '' && h('div', { class: styles.cardFoot }, h('span', { class: styles.caption }, caption)),
  ]);
}
