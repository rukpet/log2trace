/**
 * Pull request description validator enforcing the structure and proportionality
 * rules in `.github/PULL_REQUEST_TEMPLATE.md`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {readonly string[]} */
export const TEMPLATE_SECTIONS = Object.freeze([
  'What',
  'Why',
  'Reproduction',
  'How',
  'Alternatives Considered',
  'Performance Impact',
  'Testing',
]);

/**
 * Replaces fenced code block lines with empty strings so code examples do not
 * trigger heading extraction.
 *
 * @param {string} text
 * @returns {string}
 */
function stripFencedCodeBlocks(text) {
  const lines = text.split('\n');
  /** @type {string[]} */
  const out = [];
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push('');
      continue;
    }
    out.push(inFence ? '' : line);
  }

  return out.join('\n');
}

/**
 * Extracts top-level H2 (`## `) headings.
 *
 * @param {string} text
 * @returns {string[]}
 */
function extractHeadings(text) {
  /** @type {string[]} */
  const headings = [];

  for (const line of text.split('\n')) {
    const match = line.match(/^##\s+(.+?)\s*$/);
    if (match) {
      headings.push(match[1]);
    }
  }

  return headings;
}

/**
 * Validates a pull request description's structure against `.github/PULL_REQUEST_TEMPLATE.md`.
 *
 * @param {string} body
 * @param {{ diffLines?: number }} [options]
 * @returns {string[]}
 */
export function validatePrDescription(body, options) {
  /** @type {string[]} */
  const errors = [];

  const normalizedBody = (body ?? '').replace(/\r\n/g, '\n');
  const stripped = stripFencedCodeBlocks(normalizedBody);
  const bodyWithoutComments = stripped.replace(/<!--[\s\S]*?-->/g, '').trim();

  if (!bodyWithoutComments) {
    errors.push('PR description must not be empty.');
    return errors;
  }

  const nonEmptyLines = bodyWithoutComments
    .split('\n')
    .filter((line) => line.trim() !== '').length;

  const headings = extractHeadings(stripped);
  if (headings.length === 0 && nonEmptyLines > 4) {
    errors.push(
      `Headingless PR descriptions must be a concise 1–2 sentence summary (<= 4 non-empty lines, got ${nonEmptyLines}). Use sections from .github/PULL_REQUEST_TEMPLATE.md for longer descriptions.`,
    );
  }

  if (
    options?.diffLines !== undefined &&
    Number.isFinite(options.diffLines) &&
    options.diffLines >= 0 &&
    nonEmptyLines > 3 &&
    nonEmptyLines > options.diffLines
  ) {
    errors.push(
      `PR description (${nonEmptyLines} non-empty lines) is longer than the diff (${options.diffLines} changed lines). Follow the Proportionality principle in .github/PULL_REQUEST_TEMPLATE.md.`,
    );
  }

  if (headings.length > 0) {
    /** @type {Set<string>} */
    const seen = new Set();
    let hasTemplateSection = false;

    for (const heading of headings) {
      if (TEMPLATE_SECTIONS.includes(heading)) {
        hasTemplateSection = true;
      }

      if (seen.has(heading)) {
        errors.push(`Duplicate section "## ${heading}".`);
      } else {
        seen.add(heading);
      }
    }

    if (!hasTemplateSection) {
      errors.push(
        `No sections from .github/PULL_REQUEST_TEMPLATE.md found (${TEMPLATE_SECTIONS.join(', ')}). Use the template structure or a concise 1–2 sentence summary without headings.`,
      );
    }
  }

  return errors;
}

/**
 * Runs the CLI entrypoint.
 */
function main() {
  const prBodyFile = process.argv[2];
  /** @type {string} */
  let body;

  if (prBodyFile !== undefined) {
    body = fs.readFileSync(prBodyFile, 'utf8');
  } else if (process.env.PR_BODY !== undefined) {
    body = process.env.PR_BODY;
  } else {
    console.error('Usage: node build/check-pr-description.js [pr-body-file] (or set PR_BODY env var)');
    process.exit(1);
  }

  /** @type {{ diffLines?: number } | undefined} */
  let options;
  if (
    process.env.PR_ADDITIONS !== undefined &&
    process.env.PR_ADDITIONS !== '' &&
    process.env.PR_DELETIONS !== undefined &&
    process.env.PR_DELETIONS !== ''
  ) {
    const additions = Number(process.env.PR_ADDITIONS);
    const deletions = Number(process.env.PR_DELETIONS);
    if (Number.isFinite(additions) && Number.isFinite(deletions) && additions >= 0 && deletions >= 0) {
      options = { diffLines: additions + deletions };
    }
  }

  const errors = validatePrDescription(body, options);
  if (errors.length > 0) {
    console.error('\n❌ Pull request description rejected.');
    console.error('Follow the rules in .github/PULL_REQUEST_TEMPLATE.md:\n');
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    console.error('');
    process.exit(1);
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
