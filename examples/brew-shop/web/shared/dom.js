// Small helpers shared by both pages: DOM building (never innerHTML with log data),
// JSON calls to the shop API, money formatting and the light/dark theme switch.

/**
 * Build an element. `props`: class, text, attrs {name: value}, on {event: handler},
 * a key with a dash (aria-label) as an attribute, or any other key as a DOM property (title, disabled, ...). Children can be nodes,
 * strings or falsy values (skipped).
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'attrs') for (const [name, v] of Object.entries(value)) el.setAttribute(name, v);
    else if (key === 'on') for (const [name, handler] of Object.entries(value)) el.addEventListener(name, handler);
    else if (key.includes('-')) el.setAttribute(key, value); // aria-label, data-x
    else el[key] = value;
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child);
  }
  return el;
}

export const money = cents => `$${(cents / 100).toFixed(2)}`;

/** "1.2 s" / "340 ms" from milliseconds. */
export function duration(ms) {
  if (!Number.isFinite(ms)) return '–';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** Call the shop or collector API. Resolves to parsed JSON; rejects with {status, body} on a non-2xx answer. */
export async function api(path, init = {}) {
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok && response.status !== 402) throw Object.assign(new Error(`${path}: ${response.status}`), { status: response.status, body });
  return Object.assign(body ?? {}, response.status === 402 ? { declined: true } : {});
}

// ---------------------------------------------------------------- theme
const STORE_KEY = 'brew-theme';

/** The theme in effect: the saved choice, else the system preference. */
export function currentTheme() {
  const saved = localStorage.getItem(STORE_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * Apply the theme to <html data-theme>, wire the toggle button and call `onChange(theme)`
 * now and after every change (the console passes it on to the library element).
 */
export function initTheme(button, onChange = () => {}) {
  const apply = theme => {
    document.documentElement.dataset.theme = theme;
    button.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
    button.setAttribute('aria-pressed', String(theme === 'dark'));
    onChange(theme);
  };
  button.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    localStorage.setItem(STORE_KEY, next);
    apply(next);
  });
  apply(currentTheme());
}

/** Copy text to the clipboard and say so on the button for a moment. */
export async function copyText(text, button) {
  const label = button.dataset.label ?? (button.dataset.label = button.textContent);
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Copy failed';
  }
  setTimeout(() => { button.textContent = label; }, 1400);
}
