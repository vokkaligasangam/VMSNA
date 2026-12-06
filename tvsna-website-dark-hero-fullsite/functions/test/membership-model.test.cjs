/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS, like the other suites. */
/*
  The rebuilt membership model: membership years, end dates, the access claim,
  and validation of what the registration form sends.

  What it pins down:
    - a registration on or after 1 November is for the next year, in Pacific
      time, so the last evening of 31 October still counts as this year;
    - a yearly membership is valid through all of 31 December in Pacific time;
    - access is the latest end date of an active or complimentary membership,
      and nothing for refunded or expired ones;
    - the form's input is typed, trimmed and length-limited, and the primary
      adult's email never comes from the form;
    - a draft cannot be submitted with a partner or children its tier does not
      cover.

  Run:  npm --prefix functions test
*/
const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../lib/membership/config.js');
const { normalizeDraft, missingForSubmit, InputError } = require('../lib/membership/schema.js');

const NOW = new Date('2026-06-15T12:00:00Z');

test('membership year rolls over on 1 November, Pacific time', () => {
  delete process.env.MEMBERSHIP_ROLLOVER;
  assert.equal(config.membershipYear(new Date('2026-06-15T12:00:00Z')), 2026);
  // 31 Oct 23:30 in Los Angeles is already 1 Nov in UTC.
  assert.equal(config.membershipYear(new Date('2026-11-01T06:30:00Z')), 2026);
  assert.equal(config.membershipYear(new Date('2026-11-01T08:00:00Z')), 2027);
  assert.equal(config.membershipYear(new Date('2026-12-31T20:00:00Z')), 2027);
  assert.equal(config.membershipYear(new Date('2027-01-01T09:00:00Z')), 2027);
});

test('MEMBERSHIP_ROLLOVER moves the rollover date, and a bad value is ignored', () => {
  process.env.MEMBERSHIP_ROLLOVER = '12-15';
  assert.equal(config.membershipYear(new Date('2026-11-20T12:00:00Z')), 2026);
  assert.equal(config.membershipYear(new Date('2026-12-16T12:00:00Z')), 2027);
  process.env.MEMBERSHIP_ROLLOVER = 'soon';
  assert.equal(config.membershipYear(new Date('2026-11-20T12:00:00Z')), 2027);
  delete process.env.MEMBERSHIP_ROLLOVER;
});

test('a yearly membership is valid through 31 December, Pacific time', () => {
  const end = config.validTo(2026);
  assert.equal(end.toISOString(), '2027-01-01T08:00:00.000Z');
  // 11:59 pm on 31 Dec in Los Angeles is before the end.
  assert.ok(new Date('2027-01-01T07:59:00Z') < end);
});

test('one membership ID per household and year, one for life', () => {
  assert.equal(config.membershipId('h1', 'family', 2027), 'h1_2027');
  assert.equal(config.membershipId('h1', 'life', 2027), 'h1_life');
  assert.equal(config.applicationId('h1', 2027), 'h1_2027');
});

test('memberUntil is the latest end of an active or complimentary membership', () => {
  const t = (iso) => ({ toMillis: () => Date.parse(iso) });
  const now = new Date('2026-06-15T00:00:00Z');
  assert.equal(config.memberUntil([], now), null);
  assert.equal(
    config.memberUntil(
      [
        { state: 'active', validTo: t('2027-01-01T08:00:00Z') },
        { state: 'complimentary', validTo: t('2028-01-01T08:00:00Z') },
      ],
      now,
    ),
    Date.parse('2028-01-01T08:00:00Z'),
  );
  // Refunded, expired and unknown states open nothing.
  assert.equal(config.memberUntil([{ state: 'refunded', validTo: t('2027-01-01T08:00:00Z') }], now), null);
  assert.equal(config.memberUntil([{ state: 'active', validTo: t('2026-01-01T08:00:00Z') }], now), null);
  assert.equal(config.memberUntil([{ state: 'pending', validTo: t('2027-01-01T08:00:00Z') }], now), null);
  assert.equal(config.memberUntil([{ state: 'active', validTo: null }], now), null);
});

test('dues prices are the one-time STRIPE_DUES_PRICE_* settings, never the legacy recurring ones', () => {
  process.env.STRIPE_PRICE_FAMILY_USD = 'price_recurring';
  delete process.env.STRIPE_DUES_PRICE_FAMILY_USD;
  assert.equal(config.duesPriceId('family', 'usd'), undefined);
  process.env.STRIPE_DUES_PRICE_FAMILY_USD = 'price_once';
  assert.equal(config.duesPriceId('family', 'usd'), 'price_once');
  delete process.env.STRIPE_PRICE_FAMILY_USD;
  delete process.env.STRIPE_DUES_PRICE_FAMILY_USD;
});

test('the dues the server charges match the prices on the join page', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const page = fs.readFileSync(path.join(__dirname, '../../web/src/config/membership.ts'), 'utf8');
  const shown = {};
  for (const m of page.matchAll(/id: '(\w+)',\s*name: '[^']*',\s*price: (\d+),/g)) shown[m[1]] = Number(m[2]) * 100;
  assert.deepEqual(Object.keys(shown).sort(), Object.keys(config.TIERS).sort(), 'every tier is on the page');
  for (const tier of Object.keys(config.TIERS)) assert.equal(config.duesAmount(tier, 'usd'), shown[tier], tier);
  assert.equal(config.duesAmount('family', 'cad'), undefined, 'no CAD dues until the committee sets them');
});

test('normalizeDraft trims, drops unknown fields, and ignores a primary email from the form', () => {
  const d = normalizeDraft(
    {
      tier: 'family',
      primary: { name: '  Anu   Gowda ', email: 'someone-else@example.com', phone: '555\u0000 0100' },
      partner: { name: 'Ravi', email: 'RAVI@Example.com' },
      children: [{ firstName: 'Mira', birthYear: '2018' }, { firstName: '', birthYear: '' }],
      address: { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '78701', country: 'us' },
      chapter: 'south',
      status: 'approved',
      memberUntil: 9999999999999,
    },
    NOW,
  );
  assert.equal(d.primary.name, 'Anu Gowda');
  assert.equal(d.primary.email, '');
  assert.equal(d.primary.phone, '555 0100');
  assert.equal(d.partner.email, 'ravi@example.com');
  assert.deepEqual(d.children, [{ firstName: 'Mira', birthYear: 2018 }]);
  assert.equal(d.address.country, 'US');
  assert.equal(d.directoryVisibility, 'full');
  assert.equal('status' in d, false);
  assert.equal('memberUntil' in d, false);
});

test('normalizeDraft refuses malformed input with the field named', () => {
  const bad = [
    [{ tier: 'platinum' }, 'tier'],
    [{ chapter: 'atlantis' }, 'chapter'],
    [{ directoryVisibility: 'public' }, 'directoryVisibility'],
    [{ address: { country: 'GB' } }, 'address.country'],
    [{ partner: { name: 'R', email: 'not-an-email' } }, 'partner.email'],
    [{ primary: { profileUrl: 'javascript:alert(1)' } }, 'primary.profileUrl'],
    [{ primary: { name: 'x'.repeat(121) } }, 'primary.name'],
    [{ primary: { name: 42 } }, 'primary.name'],
    [{ children: [{ firstName: 'Old', birthYear: 1980 }] }, 'children[0].birthYear'],
    [{ children: Array.from({ length: 13 }, () => ({ firstName: 'A', birthYear: 2020 })) }, 'children'],
    [{ children: 'Mira 2018' }, 'children'],
  ];
  for (const [input, field] of bad) {
    assert.throws(
      () => normalizeDraft(input, NOW),
      (e) => e instanceof InputError && e.field === field,
      `expected ${field} to be refused`,
    );
  }
});

test('missingForSubmit lists what stops a submission, in words the applicant can act on', () => {
  const complete = normalizeDraft(
    {
      tier: 'individual',
      primary: { name: 'Anu' },
      address: { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' },
    },
    NOW,
  );
  assert.deepEqual(missingForSubmit(complete, 'anu@example.com'), []);

  const empty = normalizeDraft({}, NOW);
  assert.ok(missingForSubmit(empty, 'anu@example.com').length >= 7);

  const withPartner = { ...complete, partner: { ...complete.primary, name: 'Ravi', email: 'ravi@example.com' } };
  assert.match(missingForSubmit(withPartner, 'anu@example.com').join(' '), /covers one adult/);

  const withChild = { ...complete, children: [{ firstName: 'Mira', birthYear: 2018 }] };
  assert.match(missingForSubmit(withChild, 'anu@example.com').join(' '), /does not include children/);

  const family = { ...complete, tier: 'family', partner: { ...complete.primary, name: 'Ravi', email: 'ANU@example.com' } };
  assert.match(missingForSubmit(family, 'anu@example.com').join(' '), /own email address/);
});
