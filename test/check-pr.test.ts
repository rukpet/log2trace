import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePullRequest } from '../build/check-pr.js';

test('accepts concise headingless PR summary and full valid template sections', () => {
  const shortRes = validatePullRequest({
    title: 'Fix race in trace store subscription',
    body: 'Avoid delivering stale change notifications when a subscriber unsubscribes mid-flush.',
  });
  assert.deepEqual(shortRes, { errors: [], warnings: [] });

  const fullBody = [
    '<!-- Optional template instructions should be stripped cleanly -->',
    '## What',
    'Add automated validation for pull request titles and descriptions.',
    '',
    '## Why',
    'Catch formatting mistakes and manual check logs automatically in CI.',
    '',
    '## How',
    'Inspect the event payload using `build/check-pr.js`.',
    '',
    '```markdown',
    '## Summary',
    '- `npm run test`: passed',
    '```',
    '',
    '## Performance Impact',
    'Adds ~50 ms to PR metadata validation with zero runtime bundle effect? No, keeps runtime bundle unchanged and finishes in <50 ms.',
    '',
    '## Testing',
    'Unit tests cover valid PR metadata, disallowed sections, and CLI exit codes.',
  ].join('\n');

  const fullRes = validatePullRequest({
    title: 'Add CI verification gate for pull requests',
    body: fullBody,
  });
  assert.deepEqual(fullRes, { errors: [], warnings: [] });
});

test('warns on 51-72 char titles while failing only above 72 chars', () => {
  const title58 = 'Add coverage tooling and expand unit and E2E test coverage';
  assert.equal(title58.length, 58);
  const warnRes = validatePullRequest({
    title: title58,
    body: 'Expand test coverage.',
  });
  assert.deepEqual(warnRes.errors, []);
  assert.equal(warnRes.warnings.length, 1);

  const title75 = 'Add a very long pull request title that exceeds seventy two characters now!';
  const errRes = validatePullRequest({
    title: title75.slice(0, 74),
    body: 'Expand test coverage.',
  });
  assert.ok(errRes.errors.some((e) => e.includes('72 characters')));
});

test('rejects invalid PR titles (empty, prefix, lowercase, period, non-imperative)', () => {
  assert.ok(validatePullRequest({ title: '', body: 'Valid body.' }).errors.some((e) => e.includes('empty')));
  assert.ok(validatePullRequest({ title: 'feat: Add gate', body: 'Valid body.' }).errors.some((e) => e.includes('Conventional Commits')));
  assert.ok(validatePullRequest({ title: 'add gate', body: 'Valid body.' }).errors.some((e) => e.includes('capitalized')));
  assert.ok(validatePullRequest({ title: 'Add gate.', body: 'Valid body.' }).errors.some((e) => e.includes('period')));
  for (const bad of ['Adds gate', 'Added gate', 'Fixing gate']) {
    assert.ok(
      validatePullRequest({ title: bad, body: 'Valid body.' }).errors.some((e) => e.includes('imperative')),
      bad,
    );
  }
});

test('rejects empty body, unknown sections, duplicates, empty sections, and anti-patterns', () => {
  assert.ok(
    validatePullRequest({
      title: 'Add PR gate',
      body: '<!-- only template comments -->\n   ',
    }).errors.some((e) => e.includes('must not be empty')),
  );

  const badSections = validatePullRequest({
    title: 'Add PR gate',
    body: [
      '## Summary',
      'Disallowed heading.',
      '',
      '## What',
      'First what.',
      '',
      '## What',
      'Duplicate what.',
      '',
      '## Why',
      '',
      '## Verification',
      '- `npm run test`: passed',
      '',
      '## Testing',
      '- `test/check-pr.test.ts`: added unit tests',
      '- `e2e/shell.spec.ts` — checked chrome',
      '',
      '## Performance Impact',
      'Zero impact on existing views.',
    ].join('\n'),
  });

  assert.ok(badSections.errors.some((e) => e.includes('## Summary')));
  assert.ok(badSections.errors.some((e) => e.includes('## Verification')));
  assert.ok(badSections.errors.some((e) => e.includes('Duplicate section "## What"')));
  assert.ok(badSections.errors.some((e) => e.includes('Empty section "## Why"')));
  assert.ok(badSections.errors.some((e) => e.includes('manual logs of automated checks')));
  assert.ok(badSections.errors.some((e) => e.includes('test file path manifests')));
  assert.ok(badSections.errors.some((e) => e.includes('filler performance claims')));

  const checkboxLog = validatePullRequest({
    title: 'Add PR gate',
    body: '## What\nAdd gate.\n- [x] npm run check',
  });
  assert.ok(checkboxLog.errors.some((e) => e.includes('manual logs of automated checks')));

  const nonePerf = validatePullRequest({
    title: 'Add PR gate',
    body: '## Performance Impact\nN/A',
  });
  assert.ok(nonePerf.errors.some((e) => e.includes('Delete ## Performance Impact')));
});

test('CLI supports --event payloads and returns exit code 0 / 1 accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2t-check-pr-'));
  try {
    const validEvent = path.join(tmpDir, 'valid.json');
    const invalidEvent = path.join(tmpDir, 'invalid.json');
    fs.writeFileSync(
      validEvent,
      JSON.stringify({ pull_request: { title: 'Add PR gate', body: '## What\nAdd check workflow.' } }),
    );
    fs.writeFileSync(
      invalidEvent,
      JSON.stringify({ pull_request: { title: 'feat: bad', body: '## Summary\nInvalid section.' } }),
    );

    const pass = spawnSync(process.execPath, ['build/check-pr.js', '--event', validEvent], {
      encoding: 'utf8',
    });
    assert.equal(pass.status, 0, pass.stderr);

    const fail = spawnSync(process.execPath, ['build/check-pr.js', '--event', invalidEvent], {
      encoding: 'utf8',
    });
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /PR validation failed/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
