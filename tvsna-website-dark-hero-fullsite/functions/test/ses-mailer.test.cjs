/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS, like the other suites. */
/*
  SES mail path (lib/mailer.ts sendSes).

  What it pins down:
    - mail goes out from support@vmsna.org through the vmsna-membership
      configuration set, with the reply-to the caller asked for;
    - credentials come from a Google ID token for the audience the AWS role
      trusts, exchanged for the vmsna-firebase-ses-sender role, and are reused
      rather than fetched for every message;
    - a failure anywhere returns false instead of throwing into the trigger,
      and the next message tries again.

  No network: the metadata server, STS and SES are stubbed. The SES stub asks
  the real client for its credentials, so the whole credential chain runs.

  Run:  npm --prefix functions test
*/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { SESv2Client } = require('@aws-sdk/client-sesv2');
const { STSClient } = require('@aws-sdk/client-sts');

const calls = { fetch: [], sts: [], ses: [] };
let stsFails = false;
let sesFails = false;

globalThis.fetch = async (url, init) => {
  calls.fetch.push({ url: String(url), headers: init?.headers });
  return { ok: true, status: 200, text: async () => 'google-id-token\n' };
};

STSClient.prototype.send = async function (command) {
  calls.sts.push(command.input);
  if (stsFails) throw Object.assign(new Error('Not authorized to perform sts:AssumeRoleWithWebIdentity'), { name: 'AccessDenied' });
  return {
    Credentials: {
      AccessKeyId: 'ASIATEST',
      SecretAccessKey: 'secret',
      SessionToken: 'session',
      Expiration: new Date(Date.now() + 60 * 60 * 1000),
    },
  };
};

SESv2Client.prototype.send = async function (command) {
  const credentials = await this.config.credentials();
  calls.ses.push({ input: command.input, accessKeyId: credentials.accessKeyId });
  if (sesFails) throw Object.assign(new Error('Email address is not verified.'), { name: 'MessageRejected' });
  return { MessageId: `msg-${calls.ses.length}` };
};

const { sendSes, SES_FROM, SES_SERVICE_ACCOUNT } = require('../lib/lib/mailer.js');

beforeEach(() => {
  stsFails = false;
  sesFails = false;
});

test('sends from support@vmsna.org through the configuration set', async () => {
  const ok = await sendSes({
    to: 'admin@example.com',
    replyTo: 'family@example.com',
    subject: 'Medical assistance request — VMSNA',
    html: '<p>hello</p>',
  });
  assert.equal(ok, true);
  assert.equal(SES_FROM, 'VMSNA Admin <support@vmsna.org>');
  assert.equal(SES_SERVICE_ACCOUNT, 'vmsna-mailer@');

  const { input, accessKeyId } = calls.ses.at(-1);
  assert.equal(input.FromEmailAddress, 'VMSNA Admin <support@vmsna.org>');
  assert.deepEqual(input.Destination, { ToAddresses: ['admin@example.com'] });
  assert.deepEqual(input.ReplyToAddresses, ['family@example.com']);
  assert.equal(input.ConfigurationSetName, 'vmsna-membership');
  assert.equal(input.Content.Simple.Subject.Data, 'Medical assistance request — VMSNA');
  assert.equal(input.Content.Simple.Subject.Charset, 'UTF-8');
  assert.equal(input.Content.Simple.Body.Html.Data, '<p>hello</p>');
  assert.equal(accessKeyId, 'ASIATEST', 'SES did not use the STS credentials');
});

test('credentials come from the vmsna-mailer ID token and the SES role', () => {
  const token = calls.fetch[0];
  assert.match(token.url, /^http:\/\/metadata\.google\.internal\/computeMetadata\/v1\/instance\/service-accounts\/default\/identity\?/);
  assert.equal(new URL(token.url).searchParams.get('audience'), 'vmsna-firebase-ses-sender');
  assert.equal(token.headers['Metadata-Flavor'], 'Google');

  const assume = calls.sts[0];
  assert.equal(assume.RoleArn, 'arn:aws:iam::787634431544:role/vmsna-firebase-ses-sender');
  assert.equal(assume.WebIdentityToken, 'google-id-token');
  assert.match(assume.RoleSessionName, /^[\w+=,.@-]{2,64}$/);
});

test('credentials are reused, not fetched per message', async () => {
  const before = calls.sts.length;
  assert.equal(await sendSes({ to: 'a@example.com', subject: 's', html: 'h' }), true);
  assert.equal(await sendSes({ to: 'b@example.com', subject: 's', html: 'h' }), true);
  assert.equal(calls.sts.length, before, 'STS was called again while credentials were fresh');
});

test('no reply-to is sent when none is given', async () => {
  await sendSes({ to: 'a@example.com', subject: 's', html: 'h' });
  assert.equal(calls.ses.at(-1).input.ReplyToAddresses, undefined);
});

test('an SES rejection returns false and does not throw', async () => {
  sesFails = true;
  assert.equal(await sendSes({ to: 'unverified@example.com', subject: 's', html: 'h' }), false);
});

test('an STS refusal returns false, and the next message tries again', async () => {
  // A fresh copy of the module, so no credentials are cached yet.
  delete require.cache[require.resolve('../lib/lib/mailer.js')];
  const fresh = require('../lib/lib/mailer.js');
  const before = calls.sts.length;

  stsFails = true;
  assert.equal(await fresh.sendSes({ to: 'a@example.com', subject: 's', html: 'h' }), false);
  stsFails = false;
  assert.equal(await fresh.sendSes({ to: 'a@example.com', subject: 's', html: 'h' }), true);
  assert.equal(calls.sts.length, before + 2);
});
