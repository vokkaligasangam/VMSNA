/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS, like the other suites. */
/*
  Beta feedback → GitHub issue formatting.

  What it pins down:
    - the issue never contains the reviewer's name or email (the repository
      may be public);
    - a comment cannot @-mention people or close other issues;
    - titles are short and carry the type and page;
    - the device summary is readable.

  Run:  npm --prefix functions test
*/
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { issueBody, issueTitle, defang, deviceOf } = require('../lib/betaFeedback.js');

const note = {
  type: 'Bug',
  comment: 'Menu covers the title on my phone. cc @someone — fixes #12',
  page: '/events/',
  viewport: '390x844',
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  rating: 2,
  name: 'Priya Reviewer',
  email: 'priya@example.com',
};

test('the issue body never contains the reviewer name or email', () => {
  const body = issueBody(note, 'abc123');
  assert.ok(!body.includes('Priya'), 'name leaked');
  assert.ok(!body.includes('priya@example.com'), 'email leaked');
  assert.match(body, /Reviewer wants a reply \| Yes/);
});

test('the title never contains the reviewer name or email', () => {
  const title = issueTitle(note);
  assert.ok(!title.includes('Priya') && !title.includes('@example.com'));
  assert.match(title, /^\[Bug\] \/events\/ — /);
});

test('mentions and closing keywords are neutralised', () => {
  const out = defang('cc @someone — fixes #12, closes #3');
  assert.ok(!/@someone/.test(out), 'mention survived');
  assert.ok(!/fixes #12/.test(out) && !/closes #3/.test(out), 'closing keyword survived');
});

test('long comments give a short title', () => {
  const title = issueTitle({ ...note, comment: 'x'.repeat(300) });
  assert.ok(title.length < 100, `title is ${title.length} chars`);
});

test('device summary is readable', () => {
  assert.equal(deviceOf(note.userAgent, note.viewport), 'Safari on iOS, 390x844');
  assert.equal(
    deviceOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0', ''),
    'Edge on Windows',
  );
});
