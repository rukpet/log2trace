/**
 * Pull request title and description validator adhering to
 * CONTRIBUTING.md and .github/PULL_REQUEST_TEMPLATE.md.
 *
 * Rules enforced:
 * - Titles follow Chris Beams' imperative style (no prefixes, capitalized, <= 50 chars guideline / 72 hard limit, no trailing period, imperative verb)
 * - Descriptions follow .github/PULL_REQUEST_TEMPLATE.md (only allowed H2 sections, non-empty sections, no anti-patterns)
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ALLOWED_SECTIONS = new Set([
  'What',
  'Why',
  'Reproduction',
  'How',
  'Alternatives Considered',
  'Performance Impact',
  'Testing',
]);

const CONVENTIONAL_PREFIX_RE =
  /^(feat|fix|chore|docs|style|refactor|perf|test|build|ci|revert)(\([^)]+\))?:\s*/i;

const NON_IMPERATIVE_RE =
  /^(added|adding|adds|fixed|fixing|fixes|updated|updating|updates|changed|changing|changes|removed|removing|removes|created|creating|creates|deleted|deleting|deletes|refactored|refactoring|refactors)\b/i;

const CHECK_COMMAND_RE =
  /\bnpm\s+(?:test|run\s+(?:test(?::(?:unit|e2e))?|check|lint|build))\b/i;

const CHECK_RESULT_RE =
  /(?:\b(?:pass(?:ed)?|fail(?:ed)?|exit(?:ed)?(?:\s+with)?\s+(?:code\s+)?\d+|\d+\s+errors?|all\s+green)\b|[✓✔✅])/i;

const CHECKBOX_CHECK_RE =
  /^\s*[-*]\s+\[[xX ]\]\s+.*\bnpm\s+(?:test|run\s+(?:test(?::(?:unit|e2e))?|check|lint|build))\b/i;

const TEST_MANIFEST_LINE_RE =
  /^\s*[-*]\s+`?(?:test|e2e)\/\S+\.(?:test|spec)\.[tj]sx?`?(?=$|\s|[:,—–-])/i;

const PERF_FILLER_LINE_RE =
  /\b(?:zero|no)\s+(?:measurable\s+|noticeable\s+|observable\s+|performance\s+)?(?:impact|overhead|regression|change)\b/i;

const PERF_EMPTY_CLAIM_RE = /^(?:none|n\/a|na|tbd|-)\.?$/i;

/**
 * Strip fenced code blocks (``` or ~~~) line-by-line so markdown snippets inside code examples
 * are ignored by section and anti-pattern scans.
 *
 * @param {string} text
 * @returns {string}
 */
function stripFencedCodeBlocks(text) {
  const out = [];
  /** @type {string | null} */
  let activeFence = null;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (match) {
      const fence = match[1] ?? '';
      const char = fence[0] ?? '';
      if (activeFence === null) {
        activeFence = char;
        continue;
      }
      if (char === activeFence && fence.length >= 3) {
        activeFence = null;
        continue;
      }
    }
    if (activeFence === null) {
      out.push(line);
    }
  }
  return out.join('\n');
}

/**
 * Validate a pull request title and description body against repository rules.
 *
 * @param {{ title?: string | null, body?: string | null }} input
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validatePullRequest(input) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  const title = (input.title ?? '').trim();
  if (title.length === 0) {
    errors.push('PR title must not be empty.');
  } else {
    if (CONVENTIONAL_PREFIX_RE.test(title)) {
      errors.push(
        'PR title must not use Conventional Commits prefixes ("feat:", "fix:", etc.). Use a plain, capitalized imperative statement.',
      );
    }
    if (title.length > 72) {
      errors.push(
        `PR title exceeds hard limit of 72 characters (${title.length} chars). Aim for <= 50 characters.`,
      );
    } else if (title.length > 50) {
      warnings.push(
        `PR title is ${title.length} chars (guideline is <= 50 characters).`,
      );
    }
    const firstLetter = title.match(/[a-zA-Z]/);
    if (firstLetter && firstLetter[0] !== firstLetter[0].toUpperCase()) {
      errors.push(`PR title must be capitalized ("${title}").`);
    }
    if (title.endsWith('.')) {
      errors.push('PR title must not end with a trailing period.');
    }
    const nonImperative = title.match(NON_IMPERATIVE_RE);
    if (nonImperative) {
      errors.push(
        `PR title must use imperative mood (avoid "${nonImperative[0]}").`,
      );
    }
  }

  const rawBody = input.body ?? '';
  const withoutComments = rawBody.replace(/<!--[\s\S]*?-->/g, '');
  if (withoutComments.trim().length === 0) {
    errors.push(
      'PR description must not be empty (describe what changed and why).',
    );
    return { errors, warnings };
  }

  const scannable = stripFencedCodeBlocks(withoutComments);
  const lines = scannable.split(/\r?\n/);

  /** @type {Array<{ heading: string, lines: string[] }>} */
  const sections = [];
  /** @type {string[]} */
  const seenSections = [];

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      const heading = h2[1] ?? '';
      sections.push({ heading, lines: [] });
      if (!ALLOWED_SECTIONS.has(heading)) {
        errors.push(
          `Unknown section "## ${heading}". Allowed template sections: ${[...ALLOWED_SECTIONS].map((s) => `## ${s}`).join(', ')}.`,
        );
      } else if (seenSections.includes(heading)) {
        errors.push(`Duplicate section "## ${heading}".`);
      } else {
        seenSections.push(heading);
      }
      continue;
    }

    const current = sections[sections.length - 1];
    if (current) {
      current.lines.push(line);
    }
  }

  for (const section of sections) {
    const content = section.lines.join('\n').trim();
    if (content.length === 0) {
      errors.push(
        `Empty section "## ${section.heading}". Delete unused sections instead of leaving them blank.`,
      );
    }

    if (section.heading === 'Testing') {
      for (const sLine of section.lines) {
        if (TEST_MANIFEST_LINE_RE.test(sLine)) {
          errors.push(
            'Do not list test file path manifests under ## Testing; summarize test coverage instead.',
          );
          break;
        }
      }
    }

    if (section.heading === 'Performance Impact') {
      if (PERF_EMPTY_CLAIM_RE.test(content)) {
        errors.push(
          'Delete ## Performance Impact when performance is unaffected instead of writing filler text.',
        );
      } else {
        for (const sLine of section.lines) {
          if (PERF_FILLER_LINE_RE.test(sLine)) {
            errors.push(
              'Do not write filler performance claims ("Zero impact", "Zero overhead", etc.) under ## Performance Impact; delete the section if unaffected.',
            );
            break;
          }
        }
      }
    }
  }

  for (const line of lines) {
    if (
      CHECKBOX_CHECK_RE.test(line) ||
      (CHECK_COMMAND_RE.test(line) && CHECK_RESULT_RE.test(line))
    ) {
      errors.push(
        `Do not include manual logs of automated checks ("${line.trim()}").`,
      );
      break;
    }
  }

  return { errors, warnings };
}

/**
 * Parse CLI arguments for local or GitHub Actions execution.
 *
 * @param {string[]} argv
 * @returns {{ eventPath: string | null, title: string | null, body: string | null, bodyFile: string | null }}
 */
function parseCliArgs(argv) {
  /** @type {{ eventPath: string | null, title: string | null, body: string | null, bodyFile: string | null }} */
  const opts = { eventPath: null, title: null, body: null, bodyFile: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--event' && i + 1 < argv.length) {
      opts.eventPath = argv[++i] ?? null;
    } else if (arg === '--title' && i + 1 < argv.length) {
      opts.title = argv[++i] ?? null;
    } else if (arg === '--body' && i + 1 < argv.length) {
      opts.body = argv[++i] ?? null;
    } else if (arg === '--body-file' && i + 1 < argv.length) {
      opts.bodyFile = argv[++i] ?? null;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg ?? ''}`);
    }
  }
  return opts;
}

/**
 * CLI entrypoint.
 */
function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(
      'Usage: node build/check-pr.js [--event <github-event.json> | --title <title> (--body <text> | --body-file <path>)]',
    );
    process.exit(1);
  }

  let title = opts.title ?? '';
  let body = opts.body ?? '';

  if (opts.eventPath !== null) {
    const raw = fs.readFileSync(opts.eventPath, 'utf8');
    /** @type {{ pull_request?: { title?: string, body?: string | null } }} */
    const payload = JSON.parse(raw);
    if (!payload.pull_request) {
      console.error('Event payload does not contain pull_request metadata.');
      process.exit(1);
    }
    title = payload.pull_request.title ?? '';
    body = payload.pull_request.body ?? '';
  } else {
    if (opts.bodyFile !== null) {
      body = fs.readFileSync(opts.bodyFile, 'utf8');
    }
    if (opts.title === null && opts.body === null && opts.bodyFile === null) {
      console.error(
        'Usage: node build/check-pr.js [--event <github-event.json> | --title <title> (--body <text> | --body-file <path>)]',
      );
      process.exit(1);
    }
  }

  const result = validatePullRequest({ title, body });
  for (const warning of result.warnings) {
    console.warn(`[pr-check warning] ${warning}`);
  }
  if (result.errors.length > 0) {
    console.error(
      '\nPR validation failed. Follow CONTRIBUTING.md and .github/PULL_REQUEST_TEMPLATE.md:\n',
    );
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    console.error('');
    process.exit(1);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main();
}
