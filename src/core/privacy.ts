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
function sensitiveValue(value: string): boolean {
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
