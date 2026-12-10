/**
 * What may leave the browser: values are masked by shape, and real values are shared only for short
 * categorical fields whose name and values do not look personal, secret or like an identifier.
 *
 * Headless: no DOM, no browser globals.
 */

/** The facts about one log field that {@link shareableValues} reads (the mapping's `Column` fits). */
export interface ShareableColumn {
  /** Path of the field. */
  readonly path: string;
  /** The value as text per sampled record; `undefined` for none. */
  readonly keys: readonly (string | undefined)[];
  /** The distinct filled values. */
  readonly values: ReadonlySet<string>;
  /** Kind of value, number of distinct values, and the share that reads as time. */
  readonly profile: { readonly type: string; readonly distinct: number; readonly timeShare: number };
}

/** A field's real values are sent when it has at most this many distinct ones. */
const MAX_VALUES = 30;
const MAX_VALUE_LENGTH = 40;
const MAX_VALUE_WORDS = 3;
const MASK_LENGTH = 24;

/**
 * The shape of a value: letters become `a` (`A` for capitals), digits `9`, whitespace and ASCII
 * punctuation stay, anything else is `?`. Cut at 24 characters. `pay-trc-901` gives `aaa-aaa-999`.
 */
export function maskValue(value: string): string {
  let masked = '';
  let count = 0;
  for (const ch of value) {
    if (count === MASK_LENGTH) return `${masked}…`;
    count++;
    if (/\p{L}/u.test(ch)) masked += ch === ch.toLowerCase() ? 'a' : 'A';
    else if (/\p{N}/u.test(ch)) masked += '9';
    else if (/\s/u.test(ch)) masked += ' ';
    else if (ch.charCodeAt(0) > 32 && ch.charCodeAt(0) < 127) masked += ch;
    else masked += '?';
  }
  return masked;
}

const ID_LIKE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{16,}$|\d{9,}$)/i;

/** Words in a field name that say its values are personal or secret: such values are never sent. */
const SENSITIVE_NAME = new Set([
  'pass', 'password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'key', 'apikey', 'auth', 'authorization',
  'cookie', 'session', 'credential', 'credentials', 'jwt', 'bearer', 'otp', 'pin', 'email', 'mail', 'ssn', 'card',
  'pan', 'cvv', 'iban', 'account', 'phone', 'mobile', 'ip', 'address', 'user', 'username', 'login', 'customer',
  'patient', 'diagnosis', 'dob', 'birth', 'passport', 'license', 'tax',
]);

/** Values that look personal or secret whatever the field is called. */
const SENSITIVE_VALUE: readonly RegExp[] = [
  /@/, // e-mail, user@host
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/, // IPv4
  /[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,}/i, // IPv6
  /^(?:bearer|basic)\s/i,
  /^eyJ/, // JWT
  /(?:^|[^a-z0-9])(?:sk|pk|rk|tok|key|ghp|gho|xox[abp]|akia)[-_][a-z0-9]/i, // API keys and tokens
  /^[A-Za-z0-9+/=_-]{16,}$/, // long opaque token (checked for letters and digits below)
];

function tokensOfPath(path: string): string[] {
  return path.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((token) => token.toLowerCase());
}

/** A value that must not leave the browser: personal, secret, or an identifier. */
export function sensitiveValue(value: string): boolean {
  if (ID_LIKE.test(value)) return true;
  if ((value.match(/\d/g)?.length ?? 0) >= 7) return true; // card, phone, national id numbers
  return SENSITIVE_VALUE.some((pattern, i) => pattern.test(value)
    && (i !== SENSITIVE_VALUE.length - 1 || (/\d/.test(value) && /[A-Za-z]/.test(value))));
}

/** The segments of a path that are data rather than names (`alice@corp` in `byUser.alice@corp`, `secret_sk-live-…`). */
export function dataSegments(path: string): string[] {
  return path.split('.').filter((segment) => sensitiveValue(segment) || /\d{6,}/.test(segment));
}

/** A path with a data segment: the field is not described at all, and its path is not sent anywhere. */
export function dataLikePath(path: string): boolean {
  return dataSegments(path).length > 0;
}

/**
 * The real values of a field, when they may be sent: short, categorical, every value repeating in the
 * sample, none of them looking personal or secret, and the field's name not saying so either.
 * Otherwise `undefined`, and only masked examples are sent.
 */
export function shareableValues(column: ShareableColumn): string[] | undefined {
  const p = column.profile;
  if (p.type === 'array' || p.distinct === 0 || p.distinct > MAX_VALUES || p.timeShare >= 0.5) return undefined;
  if (tokensOfPath(column.path).some((token) => SENSITIVE_NAME.has(token))) return undefined;
  // Every value must repeat: a value seen once is an identifier or a person, not a category.
  const counts = new Map<string, number>();
  for (const key of column.keys) if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const value of column.values) {
    if ((counts.get(value) ?? 0) < 2) return undefined;
    if (value.length > MAX_VALUE_LENGTH || value.trim().split(/\s+/).length > MAX_VALUE_WORDS || sensitiveValue(value)) return undefined;
  }
  return [...column.values];
}

/** Whether a field name says its values are personal or secret (`user.id`, `auth_token`, `apiKey`). */
export function sensitiveName(path: string): boolean {
  return tokensOfPath(path).some((token) => SENSITIVE_NAME.has(token));
}

/**
 * Sensitive tokens inside running text, longest forms first. Each entry is a pattern and what replaces
 * it; the replacements are words in angle brackets so a reader (and a model) can tell something was removed.
 */
const TEXT_MASKS: readonly (readonly [RegExp, string])[] = [
  // a URL says where and often whom (paths with user names, query strings with tokens): none of it is needed.
  // It stops at a backtick and does not take the punctuation after it (`see https://x.io/a).` keeps `).`)
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]*[^\s"'<>`)\]}.,;:!?]/gi, '<url>'],
  // a query string in a path or span name (`GET /search?q=alice%40corp.com`), up to a backtick or a closing bracket
  [/\?[^\s"'<>#=`]+=[^\s"'<>#`)\]}]*/g, '?<query>'],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, '<token>'],
  [/\bbasic\s+[A-Za-z0-9._~+/=-]{6,}/gi, '<token>'],
  [/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2}/g, '<token>'],
  // `password=…`, also with a prefix (`access_token=`, `client_secret:`, `mypassword=`)
  [/(?<![A-Za-z0-9])([A-Za-z0-9_.-]*?(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[-_]?key|apikey|authorization|auth|cookie|session(?:[-_]?id)?|credentials?|jwt|sig|signature|otp)["']?\s*[=:]\s*["']?)[^\s"',;&`)\]}]+/gi, '$1<secret>'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '<email>'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '<token>'],
  [/\b(?:sk|pk|rk|tok|key|ghp|gho|xox[abp]|akia)[-_][A-Za-z0-9_-]{6,}/gi, '<token>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>'],
  // IPv6 with `::` or at least six groups (so `10:30:00` stays a time)
  [/(?<![\w:])(?=[0-9a-f:]*::|(?:[0-9a-f]{1,4}:){5})(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi, '<ip>'],
  // phone numbers (`555-123-4567`, `+1 (555) 123-4567`) and SSN-like groups
  [/(?<![\w.])(?:\+\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]\d{4}(?![\w.])/g, '<number>'],
  [/\b\d{3}-\d{2}-\d{4}\b/g, '<number>'],
  [/\b[0-9a-f]{16,}\b/gi, '<hex>'],
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{24,}/g, '<token>'],
  [/\b\d(?:[ -]?\d){12,18}\b/g, '<number>'],
  [/\b\d{9,}\b/g, '<number>'],
];

/**
 * A text with the sensitive tokens in it replaced by placeholders: URLs and query strings, e-mail
 * addresses, bearer and basic credentials, JWTs, `password=…` style pairs (also `access_token=…`), API
 * keys, UUIDs, IPv4 and IPv6 addresses, long hex and base64-like strings, and card, phone or SSN-like numbers. The rest of the text is unchanged, so an error message stays readable.
 */
export function maskSensitiveText(text: string): string {
  let masked = text;
  for (const [pattern, replacement] of TEXT_MASKS) masked = masked.replace(pattern, replacement);
  return masked;
}
