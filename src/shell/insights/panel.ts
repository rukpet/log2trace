/**
 * The insights panel: the column left of the stage that lists what is notable about the loaded trace.
 *
 * Two sections, top to bottom. "AI analysis" is a button that asks a model (or a line that says how to
 * set one), then the model's summary and cards. "Findings" is the line about the trace and the rule
 * findings as cards, most serious first, which need no model.
 *
 * The panel draws the state it is given and tells its owner what the user chose (`InsightsPanelEvents`);
 * it knows nothing of the store or the views. Hooks for tests: `part="insights-panel"` on the panel,
 * `data-section="ai"|"findings"` on the sections (`data-phase` on the first), `data-action` on the
 * buttons (`analyze`, `cancel`, `retry`, `rerun`, `more`, and in the cards `focus`, `zoom`, `based-on`,
 * `span-link`), and on the cards what `cards.ts` says. The title button of the current finding's card has
 * `aria-current="true"`.
 *
 * A trace can have hundreds of findings (a generated 50K-span trace has over 300): the first
 * {@link FIRST_CARDS} are drawn, and "Show N more" adds more. The two sections are drawn again only when
 * what they show changed, and one live region, which lasts as long as the panel, says how the analysis goes.
 */

import type { Insight } from '../../core/insights/index.ts';
import * as a11yStyles from '../../kit/a11y.css.ts';
import { h } from '../../kit/dom.ts';
import { createAiCard, createRuleCard, renderSegments, type CardHandlers } from './cards.ts';
import { aiSection, isClean, NO_PROBLEMS, orderBySeverity, textSegments, traceSummaryLine, type InsightsPanelEvents, type InsightsPanelState } from './model.ts';
import * as styles from './panel.css.ts';

/** The panel, as the element holds it. */
export interface InsightsPanel {
  /** The element to put in the page; hide it with `hidden`. */
  readonly element: HTMLElement;
  /** Draw a new state; when only the current finding changed, only the mark moves. */
  update(state: InsightsPanelState): void;
  /** Put the keyboard focus in the panel: on the current card, else the first control. `false` when there is nothing to focus. */
  focus(): boolean;
  /** Remove the panel from the page. */
  dispose(): void;
}

/** Where the keyboard focus was in the panel before it was drawn again. */
interface FocusPlace {
  /** The focused element itself. */
  readonly active: Element;
  /** The id of the card it is in, if any. */
  readonly id: string | null;
  /** Its `data-action`. */
  readonly action: string | null;
  /** Whether it is one of the analysis buttons (Analyze, Cancel, Re-run). */
  readonly control: boolean;
  /** The `data-section` of the section it is in, and its position among the controls of its kind there. */
  readonly section: string | null;
  readonly nth: number;
}

/** Rule cards drawn at first; "Show N more" adds {@link MORE_CARDS} at a time. */
export const FIRST_CARDS = 20;
const MORE_CARDS = 50;

/** The card of a finding by its id, in a list of cards. */
function cardWithId(cards: Iterable<Element>, id: string | null): Element | undefined {
  if (id === null) return undefined;
  for (const card of cards) if (card.getAttribute('data-insight-id') === id) return card;
  return undefined;
}

/**
 * A panel for these handlers. It has no state until the first {@link InsightsPanel.update}.
 *
 * @param events - What the panel tells its owner.
 */
export function buildInsightsPanel(events: InsightsPanelEvents): InsightsPanel {
  const element = h('div', { class: styles.panel, part: 'insights-panel', role: 'region', 'aria-label': 'Insights' });
  const handlers: CardHandlers = {
    focusInsight: (id) => events.onFocusInsight(id),
    zoom: (id) => events.onZoom(id),
    focusSpan: (spanId) => events.onFocusSpan(spanId),
  };
  let drawn: InsightsPanelState | null = null;
  /** How many rule cards are drawn; back to {@link FIRST_CARDS} for other findings. */
  let shownCards = FIRST_CARDS;
  // one live region for the whole life of the panel: one that appears with its text is often not read out
  const live = h('div', { class: a11yStyles.visuallyHidden, role: 'status', 'aria-live': 'polite' });
  let aiElement: HTMLElement = h('section');
  let findingsElement: HTMLElement = h('section');

  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    events.onEscape();
  });

  const button = (action: string, label: string, run: () => void): HTMLButtonElement => {
    const control = h('button', { class: styles.button, type: 'button', 'data-action': action }, label);
    control.addEventListener('click', run);
    return control;
  };

  const aiSectionElement = (state: InsightsPanelState): HTMLElement => {
    const model = aiSection(state.ai);
    const analyze = (): void => events.onAnalyze();
    const body: Array<HTMLElement | false> = [];
    switch (model.phase) {
      case 'none':
        body.push(h('p', { class: styles.note }, renderSegments(textSegments(model.text ?? ''), events.onFocusSpan)));
        break;
      case 'idle':
        body.push(h('div', { class: styles.actions, 'data-controls': true }, button('analyze', 'AI analysis', analyze)));
        break;
      case 'running':
        body.push(h('div', { class: styles.actions, 'data-controls': true }, h('span', null, model.text), button('cancel', 'Cancel', () => events.onCancel())));
        break;
      case 'failed':
        body.push(h('p', { class: [styles.note, styles.noteError], role: 'alert', 'data-ai-error': true }, model.text));
        body.push(h('div', { class: styles.actions, 'data-controls': true }, button('retry', 'Retry', analyze)));
        break;
      case 'done': {
        const analysis = model.analysis;
        if (analysis === null) break;
        const rules = new Map(state.insights.map((insight): [string, Insight] => [insight.id, insight]));
        if (analysis.summary !== '') body.push(h('p', { class: styles.aiSummary, 'data-ai-summary': true }, renderSegments(textSegments(analysis.summary, analysis.refs), events.onFocusSpan)));
        body.push(h('ul', { class: styles.cards }, orderBySeverity(analysis.findings).map((finding) =>
          createAiCard(finding, analysis.refs, finding.basedOn === undefined ? undefined : rules.get(finding.basedOn), handlers))));
        body.push(h('div', { class: styles.actions, 'data-controls': true }, button('rerun', 'Re-run', analyze)));
        break;
      }
    }
    return h('section', { class: styles.section, 'data-section': 'ai', 'data-phase': model.phase, 'aria-label': 'AI analysis' }, h('h3', { class: styles.sectionTitle }, 'AI analysis'), body);
  };

  const findingsSection = (state: InsightsPanelState): HTMLElement => {
    const rest = state.insights.length - shownCards;
    const more = rest > 0 && button('more', `Show ${Math.min(rest, MORE_CARDS)} more of ${rest}`, () => {
      shownCards += MORE_CARDS;
      redrawFindings(drawn ?? state);
      // the new cards start where the button was: the keyboard goes on from the first of them
      const next = findingsElement.querySelectorAll('[data-action="focus"]')[shownCards - MORE_CARDS];
      if (next instanceof HTMLElement) next.focus({ preventScroll: true });
    });
    return h(
      'section',
      { class: styles.section, 'data-section': 'findings', 'aria-label': 'Findings' },
      h('h3', { class: styles.sectionTitle }, 'Findings'),
      h('p', { class: styles.summaryLine, 'data-summary': true }, traceSummaryLine(state.index)),
      state.index.size > 0 && isClean(state.insights) && h('p', { class: styles.clean, 'data-clean': true }, NO_PROBLEMS),
      h('ul', { class: styles.cards }, state.insights.slice(0, shownCards).map((insight) => createRuleCard(insight, handlers))),
      more !== false && h('div', { class: [styles.actions, styles.more], 'data-controls': true }, more),
    );
  };

  const redrawFindings = (state: InsightsPanelState): void => {
    const next = findingsSection(state);
    findingsElement.replaceWith(next);
    findingsElement = next;
    markCurrent(state.current);
  };

  /** What the live region says about the analysis: only when its phase changes. */
  const announce = (before: InsightsPanelState | null, state: InsightsPanelState): void => {
    if (before !== null && before.ai.phase === state.ai.phase && before.ai.analysis === state.ai.analysis) return;
    const { phase, analysis } = state.ai;
    const text = phase === 'running' ? 'Analysing the trace…'
      : phase === 'done' ? `AI analysis done: ${analysis?.findings.length ?? 0} findings`
        : phase === 'failed' ? `AI analysis failed: ${analysis?.error ?? ''}`
          : '';
    if (before !== null || text !== '') live.textContent = text;
  };

  /** Mark the title of the current finding's card, and only that one. */
  const markCurrent = (current: string | null): void => {
    const cards = [...element.querySelectorAll('[data-insight-id]')];
    const marked = cardWithId(cards, current);
    for (const card of cards) {
      const title = card.querySelector('[data-action="focus"]');
      if (card === marked) title?.setAttribute('aria-current', 'true');
      else title?.removeAttribute('aria-current');
    }
  };

  /** The button that stands for a card: its title. */
  const titleOf = (card: Element | undefined): Element | null | undefined => card?.querySelector('[data-action="focus"]');

  /** Where the focus is, so that it can be put back on the same control after the panel is drawn again. */
  const focusPlace = (): FocusPlace | null => {
    const root = element.getRootNode() as Partial<DocumentOrShadowRoot>;
    const active = root.activeElement;
    if (active === null || active === undefined || !element.contains(active)) return null;
    const card = active.closest('[data-insight-id]');
    const action = active.getAttribute('data-action');
    const section = active.closest('section[data-section]');
    const nth = section === null || action === null ? -1 : [...section.querySelectorAll(`[data-action="${action}"]`)].indexOf(active);
    return {
      active, id: card?.getAttribute('data-insight-id') ?? null, action, control: active.closest('[data-controls]') !== null,
      section: section?.getAttribute('data-section') ?? null, nth,
    };
  };

  const restoreFocus = (place: FocusPlace): void => {
    // the control is still there (its section was not drawn again): the focus never left it
    if (place.active.isConnected && element.contains(place.active)) return;
    const cards = [...element.querySelectorAll('[data-insight-id]')];
    const card = cardWithId(cards, place.id);
    const target = card !== undefined ? card.querySelector(`[data-action="${place.action ?? 'focus'}"]`) ?? titleOf(card)
      : place.control ? element.querySelector('[data-controls] button')
        : sameControl(place);
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  };

  /** The control of the same kind at the same place in its section, e.g. the second link to a span of the summary. */
  const sameControl = (place: FocusPlace): Element | null => {
    if (place.section === null || place.action === null) return null;
    const matches = element.querySelectorAll(`section[data-section="${place.section}"] [data-action="${place.action}"]`);
    return matches[place.nth] ?? matches[0] ?? null;
  };

  return {
    element,
    update(state) {
      const before = drawn;
      drawn = state;
      const findingsChanged = before === null || before.index !== state.index || before.insights !== state.insights;
      // the AI cards link to rule cards by title, so they follow the findings too
      const aiChanged = findingsChanged || before.ai.phase !== state.ai.phase || before.ai.analysis !== state.ai.analysis;
      announce(before, state);
      if (!aiChanged) {
        markCurrent(state.current);
        return;
      }
      const place = focusPlace();
      if (before === null) element.replaceChildren(live, aiElement, findingsElement);
      const nextAi = aiSectionElement(state);
      aiElement.replaceWith(nextAi);
      aiElement = nextAi;
      if (findingsChanged) {
        if (before !== null && before.insights !== state.insights) shownCards = FIRST_CARDS;
        redrawFindings(state);
      }
      markCurrent(state.current);
      if (place !== null) restoreFocus(place);
    },
    focus() {
      const cards = [...element.querySelectorAll('[data-insight-id]')];
      const target = titleOf(cardWithId(cards, drawn?.current ?? null)) ?? element.querySelector('[data-controls] button') ?? titleOf(cards[0]);
      if (!(target instanceof HTMLElement)) return false;
      target.focus({ preventScroll: true });
      return true;
    },
    dispose() {
      element.remove();
      drawn = null;
    },
  };
}
