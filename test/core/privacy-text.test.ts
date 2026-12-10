/**
 * maskSensitiveText: what is masked in running text (messages, span names, finding texts sent to a model),
 * and what stays readable.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskSensitiveText } from '../../src/core/privacy.ts';

test('privacy: URLs and query strings are masked', () => {
  assert.equal(
    maskSensitiveText('upstream https://partner.example.com/v1/users/jsmith?access_token=AbC123xyz failed'),
    'upstream <url> failed',
  );
  assert.equal(maskSensitiveText('GET /search?q=alice%40corp.com&page=2'), 'GET /search?<query>');
  assert.equal(maskSensitiveText('Is the service down?'), 'Is the service down?');
});

test('privacy: a URL, a query or a secret inside quotes or brackets leaves the closing mark', () => {
  assert.equal(maskSensitiveText('`GET /checkout?email=alice@corp.com` failed'), '`GET /checkout?<query>` failed');
  assert.equal(maskSensitiveText('called `https://api.example.com/u/jsmith` twice'), 'called `<url>` twice');
  assert.equal(maskSensitiveText('(see https://status.example.com/incidents/42).'), '(see <url>).');
  assert.equal(maskSensitiveText('[GET /a?id=7] and {token=abc}'), '[GET /a?<query>] and {token=<secret>}');
  assert.equal(maskSensitiveText('`token=abc` was sent'), '`token=<secret>` was sent');
  assert.equal(maskSensitiveText('GET /items?filter[name]=alice'), 'GET /items?<query>', 'brackets in a key are still part of the query');
});

test('privacy: secret pairs are masked, also with a prefix', () => {
  assert.equal(maskSensitiveText('refresh_token: qwe123; client_secret=zzz9'), 'refresh_token: <secret>; client_secret=<secret>');
  assert.equal(maskSensitiveText('mypassword=hunter2 jwt=abc.def.ghi'), 'mypassword=<secret> jwt=<secret>');
  assert.equal(maskSensitiveText('Authorization: Bearer abc'), 'Authorization: <secret>');
  assert.equal(maskSensitiveText('sent Bearer abc'), 'sent <token>');
});

test('privacy: phone numbers, SSNs, IPv6 and AWS keys are masked', () => {
  assert.equal(maskSensitiveText('call 555-123-4567 or +1 (555) 123-4567'), 'call <number> or <number>');
  assert.equal(maskSensitiveText('ssn 123-45-6789'), 'ssn <number>');
  assert.equal(maskSensitiveText('from 2001:db8::ff00:42:8329 now'), 'from <ip> now');
  assert.equal(maskSensitiveText('key AKIAIOSFODNN7EXAMPLE used'), 'key <token> used');
});

test('privacy: times, durations, counts and error codes stay as they are', () => {
  for (const text of [
    'timed out after 1.56 s at 10:30:00',
    'lock wait 2,840 ms on inventory_slots',
    '13 of 19 spans failed with status 503',
    'error code: 1234',
    'std::vector out of range',
  ]) assert.equal(maskSensitiveText(text), text);
});
