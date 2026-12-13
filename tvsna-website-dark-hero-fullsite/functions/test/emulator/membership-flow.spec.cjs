/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS, like the other suites. */
/*
  The rebuilt membership system end to end, against the Firestore and Auth
  emulators, with a fake Stripe. Drives the same compiled code the Cloud
  Functions run (lib/membership/*), and checks results by reading the
  database and the users' tokens back, not by trusting return values.

  Run:  npm --prefix functions run test:emulator
  (starts the emulators under the demo project, so nothing reaches the cloud)
*/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const PROJECT = process.env.GCLOUD_PROJECT || 'demo-vmsna';
process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= '127.0.0.1:9099';
process.env.STRIPE_DUES_PRICE_ANNUAL_USD = 'price_annual_usd';
process.env.STRIPE_DUES_PRICE_LIFE_USD = 'price_life_usd';
delete process.env.STRIPE_DUES_PRICE_ANNUAL_CAD;
delete process.env.MEMBERSHIP_ROLLOVER;

const admin = require('firebase-admin');
admin.initializeApp({ projectId: PROJECT });
const { getFirestore } = require('firebase-admin/firestore');
const db = getFirestore(admin.app(), 'membership');
const legacyDb = admin.firestore();
const auth = admin.auth();

const config = require('../../lib/membership/config.js');
const reg = require('../../lib/membership/registration.js');
const review = require('../../lib/membership/review.js');
const pay = require('../../lib/membership/payments.js');
const access = require('../../lib/membership/access.js');
const email = require('../../lib/membership/email.js');
const { ADMIN_INBOX } = require('../../lib/lib/mailer.js');
const { emailKey, MembershipError } = require('../../lib/membership/store.js');

const NOW = new Date();
const YEAR = config.membershipYear(NOW);
const STAFF = { uid: 'staff-1', email: 'committee@example.org' };
const CONSENTS = { consents: { bylaws: true, privacy: true, dues: true } };

// ------------------------------------------------------------------ helpers

async function clearEmulators() {
  const fsHost = process.env.FIRESTORE_EMULATOR_HOST;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  for (const database of ['membership', '(default)']) {
    const res = await fetch(`http://${fsHost}/emulator/v1/projects/${PROJECT}/databases/${database}/documents`, {
      method: 'DELETE',
    });
    assert.ok(res.ok, `clearing ${database}: ${res.status}`);
  }
  const res = await fetch(`http://${authHost}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
  assert.ok(res.ok, `clearing auth: ${res.status}`);
}

let seq = 0;
async function person(name, { verified = true } = {}) {
  const uid = `${name}-${++seq}`;
  const email = `${name}.${seq}@example.com`;
  await auth.createUser({ uid, email, emailVerified: verified });
  return { uid, email, emailVerified: verified };
}

const ADDRESS = { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' };

function familyDraft(partnerEmail) {
  return {
    tier: 'annual',
    primary: { name: 'Anu Gowda', phone: '555 0100', profession: 'Engineer' },
    partner: { name: 'Ravi Gowda', email: partnerEmail },
    children: [{ firstName: 'Mira', birthYear: NOW.getUTCFullYear() - 8 }],
    address: ADDRESS,
    chapter: 'south',
  };
}

function individualDraft() {
  return { tier: 'annual', primary: { name: 'Solo Member' }, address: ADDRESS, chapter: 'west' };
}

function fakeStripe({ onList, beforeCreate } = {}) {
  let n = 0;
  const customers = new Map();
  const sessions = [];
  const calls = { customerCreates: 0, customerKeys: [], expired: [] };
  // The dues prices as they are set up in Stripe, matching the env above.
  const price = (id, unit_amount) => ({ id, active: true, type: 'one_time', currency: 'usd', unit_amount });
  const prices = new Map([
    ['price_annual_usd', price('price_annual_usd', 2500)],
    ['price_life_usd', price('price_life_usd', 25000)],
  ]);
  return {
    calls,
    sessions,
    customers: {
      async create(params, opts) {
        calls.customerCreates++;
        const id = `cus_${++n}`;
        customers.set(id, { id, metadata: params.metadata, email: params.email });
        assert.ok(opts?.idempotencyKey, 'customer creation carries an idempotency key');
        calls.customerKeys.push(opts.idempotencyKey);
        return { id };
      },
      async retrieve(id) {
        const c = customers.get(id);
        if (!c) throw Object.assign(new Error('No such customer'), { code: 'resource_missing' });
        return c;
      },
      _put(id, metadata) {
        customers.set(id, { id, metadata });
      },
      /** What Stripe returns for a customer deleted in the Dashboard. */
      _delete(id) {
        customers.set(id, { id, object: 'customer', deleted: true });
      },
    },
    prices: {
      async retrieve(id) {
        const p = prices.get(id);
        if (!p) throw Object.assign(new Error('No such price'), { code: 'resource_missing' });
        return p;
      },
      _put(id, fields) {
        prices.set(id, { ...price(id, 0), ...prices.get(id), ...fields });
      },
    },
    checkout: {
      sessions: {
        async list(params) {
          onList?.();
          return { data: sessions.filter((s) => s.customer === params.customer && s.status === (params.status ?? s.status)) };
        },
        async expire(id) {
          const s = sessions.find((x) => x.id === id);
          s.status = 'expired';
          calls.expired.push(id);
          return s;
        },
        async create(params, opts) {
          assert.ok(opts?.idempotencyKey, 'checkout creation carries an idempotency key');
          await beforeCreate?.();
          const id = `cs_${++n}`;
          const s = { id, url: `https://checkout.stripe.test/${id}`, status: 'open', customer: params.customer, metadata: params.metadata, params };
          sessions.push(s);
          return s;
        },
      },
    },
  };
}

let evt = 0;
function paidEvent(session, { pi = `pi_${++evt}`, amount = 2500, currency = 'usd', type = 'checkout.session.completed', status = 'paid', metadata } = {}) {
  return {
    id: `evt_${++evt}`,
    type,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: session.id,
        object: 'checkout.session',
        mode: 'payment',
        payment_status: status,
        payment_intent: pi,
        amount_total: amount,
        currency,
        customer: session.customer,
        metadata: metadata ?? session.metadata,
      },
    },
  };
}

function disputeEvent(pi, status, type = 'charge.dispute.closed') {
  return {
    id: `evt_${++evt}`,
    type,
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: `dp_${evt}`, object: 'dispute', payment_intent: pi, status, reason: 'fraudulent', amount: 2500 } },
  };
}

function refundEvent(pi, { amount = 2500, refunded = amount, metadata = {} } = {}) {
  return {
    id: `evt_${++evt}`,
    type: 'charge.refunded',
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: `ch_${evt}`, object: 'charge', payment_intent: pi, amount, amount_refunded: refunded, refunded: refunded >= amount, metadata } },
  };
}

async function claims(uid) {
  return (await auth.getUser(uid)).customClaims ?? {};
}

async function docs(col) {
  return (await db.collection(col).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function rejects(promise, code, pattern) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof MembershipError, `expected MembershipError, got ${e?.name}: ${e?.message}`);
    assert.equal(e.code, code, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

/** A family household, submitted and approved, with a checkout open. */
async function approvedFamily(stripe) {
  const primary = await person('anu');
  const partner = await person('ravi');
  const { householdId, applicationId } = await reg.saveDraft(db, primary, familyDraft(partner.email), NOW);
  const sent = await reg.submit(db, primary, CONSENTS, NOW);
  assert.equal(sent.status, 'submitted');
  await review.decide(db, STAFF, { applicationId, decision: 'approve' });
  const { sessionId } = await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  const session = stripe.sessions.find((s) => s.id === sessionId);
  return { primary, partner, householdId, applicationId, session };
}

beforeEach(clearEmulators);

// ------------------------------------------------------------------ tests

test('apply, approve, pay: one membership, a member number, a receipt, and access in the token', async () => {
  const stripe = fakeStripe();
  const { primary, householdId, applicationId, session } = await approvedFamily(stripe);

  // The checkout carries the tier and year from the approved application, not the client.
  assert.equal(session.params.mode, 'payment');
  assert.deepEqual(session.params.line_items, [{ price: 'price_annual_usd', quantity: 1 }]);
  assert.equal(session.metadata.system, 'membership-v2');
  assert.equal(session.metadata.householdId, householdId);
  assert.equal(session.metadata.year, String(YEAR));
  assert.deepEqual(session.params.payment_intent_data.metadata, session.metadata);

  // Nothing is granted before the webhook.
  assert.equal((await claims(primary.uid)).memberUntil, undefined);

  const handled = await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_family' }));
  assert.equal(handled, true);

  const m = (await db.collection('memberships').doc(`${householdId}_${YEAR}`).get()).data();
  assert.equal(m.state, 'active');
  assert.equal(m.paymentRef, 'pi_family');
  assert.equal(m.validTo.toMillis(), config.validTo(YEAR).getTime());

  const p = (await db.collection('payments').doc('pi_family').get()).data();
  assert.equal(p.status, 'paid');
  assert.equal(p.amount, 2500);
  assert.equal(p.receiptNumber, `${YEAR}-00001`);

  const h = (await db.collection('households').doc(householdId).get()).data();
  assert.equal(h.memberNumber, 1001);
  assert.ok((await db.collection('applications').doc(applicationId).get()).get('paidAt'));

  assert.equal((await claims(primary.uid)).memberUntil, config.validTo(YEAR).getTime());
  const account = (await db.collection('accounts').doc(primary.uid).get()).data();
  assert.ok(account.claimsUpdatedAt, 'the client has a signal to refresh its token');
});

test('a redelivered payment event changes nothing', async () => {
  const stripe = fakeStripe();
  const { householdId, session } = await approvedFamily(stripe);
  const event = paidEvent(session, { pi: 'pi_once' });
  await pay.handleMembershipStripeEvent(db, auth, event);
  const again = await pay.activateFromSession(db, auth, event.data.object, event.created);
  assert.equal(again.kind, 'already');
  assert.equal((await docs('payments')).length, 1);
  assert.equal((await docs('memberships')).length, 1);
  assert.equal((await db.collection('counters').doc(`receipts-${YEAR}`).get()).get('next'), 2);
  assert.equal((await db.collection('households').doc(householdId).get()).get('memberNumber'), 1001);
});

test('a second payment for the same year is recorded as a duplicate to refund, never a second membership', async () => {
  const stripe = fakeStripe();
  const { householdId, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_first' }));
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_second' }));

  const second = (await db.collection('payments').doc('pi_second').get()).data();
  assert.equal(second.status, 'duplicate');
  assert.equal(second.needsRefund, true);
  const m = (await db.collection('memberships').doc(`${householdId}_${YEAR}`).get()).data();
  assert.equal(m.paymentRef, 'pi_first');
  const alerts = await docs('alerts');
  assert.deepEqual(alerts.map((a) => a.kind), ['payment-duplicate']);

  // Refunding the duplicate leaves the membership alone.
  await pay.handleMembershipStripeEvent(db, auth, refundEvent('pi_second'));
  assert.equal((await db.collection('memberships').doc(`${householdId}_${YEAR}`).get()).get('state'), 'active');
  assert.equal((await db.collection('payments').doc('pi_second').get()).get('needsRefund'), false);
});

test('checkout is refused once paid, and an older open checkout is closed when a new one starts', async () => {
  const stripe = fakeStripe();
  const { primary, session } = await approvedFamily(stripe);
  await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  assert.deepEqual(stripe.calls.expired, [session.id]);
  assert.equal(stripe.calls.customerCreates, 1, 'one Stripe customer per household');

  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_paid' }));
  await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'already-exists');
});

test('an approved Annual member may choose Life at payment, and back, but nothing else', async () => {
  const stripe = fakeStripe();
  const { primary, householdId, applicationId } = await approvedFamily(stripe);
  await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd', tier: 'gold' }, NOW), 'invalid-argument');

  const { sessionId } = await pay.createCheckout(db, stripe, primary, { currency: 'usd', tier: 'life' }, NOW);
  const life = stripe.sessions.find((s) => s.id === sessionId);
  assert.deepEqual(life.params.line_items, [{ price: 'price_life_usd', quantity: 1 }]);
  assert.equal(life.metadata.tier, 'life');
  const app = (await db.collection('applications').doc(applicationId).get()).data();
  assert.equal(app.tier, 'life');
  assert.equal(app.approvedTier, 'annual');

  // Back to the approved type is allowed; the Life session is closed.
  await pay.createCheckout(db, stripe, primary, { currency: 'usd', tier: 'annual' }, NOW);
  assert.ok(stripe.calls.expired.includes(life.id));
  assert.equal((await db.collection('applications').doc(applicationId).get()).get('tier'), 'annual');

  // Paying Life activates Life, not a held-for-review mismatch.
  const { sessionId: again } = await pay.createCheckout(db, stripe, primary, { currency: 'usd', tier: 'life' }, NOW);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(stripe.sessions.find((s) => s.id === again), { pi: 'pi_up', amount: 25000 }));
  assert.equal((await db.collection('memberships').doc(`${householdId}_life`).get()).get('state'), 'active');
});

test('checkout refusals: not approved, bad currency, no price, someone else\'s customer', async () => {
  const stripe = fakeStripe();
  const primary = await person('pending');
  await reg.saveDraft(db, primary, individualDraft(), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'failed-precondition', /committee/);

  const ok = await approvedFamily(stripe);
  await rejects(pay.createCheckout(db, stripe, ok.primary, { currency: 'eur' }, NOW), 'invalid-argument');
  await rejects(pay.createCheckout(db, stripe, ok.primary, { currency: 'cad' }, NOW), 'failed-precondition', /currency/);

  // A household whose stored customer was made for another household.
  stripe.customers._put('cus_other', { system: 'membership-v2', householdId: 'someone-else' });
  await db.collection('households').doc(ok.householdId).update({ stripeCustomerId: 'cus_other' });
  await rejects(pay.createCheckout(db, stripe, ok.primary, { currency: 'usd' }, NOW), 'permission-denied');
});

test('a Stripe customer deleted in the Dashboard is replaced, not a permanent refusal', async () => {
  const stripe = fakeStripe();
  const { primary, householdId } = await approvedFamily(stripe);
  const first = (await db.collection('households').doc(householdId).get()).get('stripeCustomerId');
  assert.ok(first);

  stripe.customers._delete(first);
  const { sessionId } = await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  const second = (await db.collection('households').doc(householdId).get()).get('stripeCustomerId');
  assert.notEqual(second, first);
  assert.equal(stripe.sessions.find((s) => s.id === sessionId).customer, second);
  assert.equal(stripe.calls.customerCreates, 2);
  // Not the first key: for 24 hours Stripe would answer it with the deleted customer.
  assert.notEqual(stripe.calls.customerKeys[1], stripe.calls.customerKeys[0]);

  // One that does not exist at all (the other mode, another account) is replaced the same way.
  await db.collection('households').doc(householdId).update({ stripeCustomerId: 'cus_from_test_mode' });
  await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  assert.equal(stripe.calls.customerCreates, 3);
  assert.notEqual((await db.collection('households').doc(householdId).get()).get('stripeCustomerId'), 'cus_from_test_mode');
});

test('checkout refuses a configured price that is not the tier\'s dues, before anyone can pay it', async () => {
  const stripe = fakeStripe();
  const primary = await person('misconfig');
  const { applicationId } = await reg.saveDraft(db, primary, { ...individualDraft(), tier: 'life' }, NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  await review.decide(db, STAFF, { applicationId, decision: 'approve' });

  // STRIPE_DUES_PRICE_LIFE_USD naming the Annual price, an archived one, a recurring one, a CAD one.
  const good = { active: true, type: 'one_time', currency: 'usd', unit_amount: 25000 };
  for (const wrong of [{ unit_amount: 2500 }, { active: false }, { type: 'recurring' }, { currency: 'cad' }]) {
    stripe.prices._put('price_life_usd', { ...good, ...wrong });
    await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'failed-precondition', /not available/);
  }
  // And a price this Stripe account does not have.
  process.env.STRIPE_DUES_PRICE_LIFE_USD = 'price_from_the_other_mode';
  try {
    await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'failed-precondition', /not available/);
  } finally {
    process.env.STRIPE_DUES_PRICE_LIFE_USD = 'price_life_usd';
  }
  assert.equal(stripe.sessions.length, 0, 'no checkout was opened');
  assert.equal(stripe.calls.customerCreates, 0);

  // Each refusal let go of the application, so the corrected price works at once.
  stripe.prices._put('price_life_usd', good);
  await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  assert.equal(stripe.sessions.length, 1);
});

test('a payment against an application that is not approved is recorded for review, with no membership', async () => {
  const primary = await person('early');
  const { householdId, applicationId } = await reg.saveDraft(db, primary, individualDraft(), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  const forged = { id: 'cs_forged', customer: null, metadata: { system: 'membership-v2', householdId, applicationId, year: String(YEAR), tier: 'annual', uid: primary.uid } };
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(forged, { pi: 'pi_early' }));

  const p = (await db.collection('payments').doc('pi_early').get()).data();
  assert.equal(p.needsReview, true);
  assert.equal((await docs('memberships')).length, 0);
  assert.equal((await claims(primary.uid)).memberUntil, undefined);
  assert.deepEqual((await docs('alerts')).map((a) => a.kind), ['payment-needs-review']);
});

test('a payment whose tier differs from its application is held for review', async () => {
  const stripe = fakeStripe();
  const { householdId, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_tampered', metadata: { ...session.metadata, tier: 'life' } }));
  assert.equal((await db.collection('payments').doc('pi_tampered').get()).get('needsReview'), true);
  assert.equal((await db.collection('memberships').doc(`${householdId}_life`).get()).exists, false);
});

test('a payment of any amount other than the tier\'s dues is held for review, with no membership', async () => {
  const stripe = fakeStripe();
  const { primary, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_cheap', amount: 2000 }));

  const p = (await db.collection('payments').doc('pi_cheap').get()).data();
  assert.equal(p.needsReview, true);
  assert.match(p.reviewReason, /2000 usd.*2500 usd/);
  assert.equal((await docs('memberships')).length, 0);
  assert.equal((await claims(primary.uid)).memberUntil, undefined);
  assert.deepEqual((await docs('alerts')).map((a) => a.kind), ['payment-needs-review']);
});

test('a bank debit grants nothing until it settles', async () => {
  const stripe = fakeStripe();
  const { householdId, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_ach', status: 'unpaid' }));
  assert.equal((await docs('memberships')).length, 0);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_ach', type: 'checkout.session.async_payment_succeeded' }));
  assert.equal((await db.collection('memberships').doc(`${householdId}_${YEAR}`).get()).get('state'), 'active');
});

test('the partner joins with their own sign-in and gets the household\'s access', async () => {
  const stripe = fakeStripe();
  const { partner, householdId, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_p' }));

  const status = await reg.getStatus(db, partner, NOW);
  assert.equal(status.account, null);
  assert.equal(status.partnerInvite.householdId, householdId);
  assert.equal(status.partnerInvite.primaryName, 'Anu Gowda');

  await reg.claimPartnerSeat(db, partner);
  await access.syncHouseholdAccess(db, auth, householdId);
  assert.equal((await claims(partner.uid)).memberUntil, config.validTo(YEAR).getTime());

  // A stranger cannot claim it, and the partner cannot edit the registration.
  const stranger = await person('stranger');
  await rejects(reg.claimPartnerSeat(db, stranger), 'not-found');
  await rejects(reg.saveDraft(db, partner, familyDraft(partner.email), NOW), 'permission-denied');
});

test('a named partner is offered the household only once it is approved', async () => {
  const primary = await person('early');
  const partner = await person('typo');
  const { applicationId, householdId } = await reg.saveDraft(db, primary, familyDraft(partner.email), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);

  // Sent but not approved: the email is only what the primary typed.
  assert.equal((await reg.getStatus(db, partner, NOW)).partnerInvite, null);
  await rejects(reg.claimPartnerSeat(db, partner), 'not-found');

  await review.decide(db, STAFF, { applicationId, decision: 'approve' });
  assert.equal((await reg.getStatus(db, partner, NOW)).partnerInvite.householdId, householdId);
  await reg.claimPartnerSeat(db, partner);
});

test('someone named as a partner cannot start a second household for the same family', async () => {
  const stripe = fakeStripe();
  const { partner } = await approvedFamily(stripe);
  await rejects(reg.saveDraft(db, partner, individualDraft(), NOW), 'failed-precondition', /already included you/);
});

test('a full refund of the paying payment ends access; a partial refund does not', async () => {
  const stripe = fakeStripe();
  const { primary, householdId, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_r' }));
  assert.ok((await claims(primary.uid)).memberUntil);

  await pay.handleMembershipStripeEvent(db, auth, refundEvent('pi_r', { refunded: 1000 }));
  assert.equal((await db.collection('payments').doc('pi_r').get()).get('status'), 'partially_refunded');
  assert.equal((await db.collection('memberships').doc(`${householdId}_${YEAR}`).get()).get('state'), 'active');
  assert.ok((await claims(primary.uid)).memberUntil);

  await pay.handleMembershipStripeEvent(db, auth, refundEvent('pi_r', { refunded: 2500 }));
  assert.equal((await db.collection('payments').doc('pi_r').get()).get('status'), 'refunded');
  assert.equal((await db.collection('memberships').doc(`${householdId}_${YEAR}`).get()).get('state'), 'refunded');
  assert.equal((await claims(primary.uid)).memberUntil, undefined);

  // An older refund event arriving late does not undo the newer one.
  await pay.handleMembershipStripeEvent(db, auth, refundEvent('pi_r', { refunded: 1000 }));
  assert.equal((await db.collection('payments').doc('pi_r').get()).get('status'), 'refunded');

  // Paying again after a refund is for the committee, and the member is told so.
  await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'failed-precondition', /returned/);
});

test('a dispute that is lost ends access; an open or won dispute changes nothing', async () => {
  const stripe = fakeStripe();
  const { primary, householdId, session } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_d' }));
  const membership = () => db.collection('memberships').doc(`${householdId}_${YEAR}`).get();

  assert.equal(await pay.handleMembershipStripeEvent(db, auth, disputeEvent('pi_d', 'needs_response', 'charge.dispute.created')), true);
  assert.equal((await membership()).get('state'), 'active');
  assert.ok((await claims(primary.uid)).memberUntil);

  await pay.handleMembershipStripeEvent(db, auth, disputeEvent('pi_d', 'won'));
  assert.equal((await membership()).get('state'), 'active');

  await pay.handleMembershipStripeEvent(db, auth, disputeEvent('pi_d', 'lost'));
  assert.equal((await membership()).get('state'), 'dispute_lost');
  assert.equal((await claims(primary.uid)).memberUntil, undefined);
  assert.deepEqual(
    (await docs('alerts')).map((a) => a.kind).sort(),
    ['payment-dispute-lost', 'payment-disputed', 'payment-disputed'],
  );
  await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'failed-precondition', /returned/);

  // A dispute on a payment this system never saw goes to the legacy handlers.
  assert.equal(await pay.handleMembershipStripeEvent(db, auth, disputeEvent('pi_other', 'lost')), false);
});

test('two checkouts started at once leave one open session, never two', async () => {
  // Hold every session creation until two calls have both looked for open
  // sessions (the race), or four seconds pass (only one got that far).
  let lists = 0;
  let bothLooked;
  const race = new Promise((resolve) => (bothLooked = resolve));
  const stripe = fakeStripe({
    onList: () => {
      if (++lists === 2) bothLooked();
    },
    beforeCreate: () => Promise.race([race, new Promise((resolve) => setTimeout(resolve, 4000))]),
  });
  const primary = await person('double');
  const { applicationId } = await reg.saveDraft(db, primary, individualDraft(), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  await review.decide(db, STAFF, { applicationId, decision: 'approve' });

  const results = await Promise.allSettled([
    pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW),
    pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW),
  ]);
  const refused = results.filter((r) => r.status === 'rejected');
  for (const r of refused) {
    assert.ok(r.reason instanceof MembershipError && r.reason.code === 'aborted', String(r.reason));
  }
  assert.ok(results.some((r) => r.status === 'fulfilled'));
  assert.equal(stripe.sessions.filter((s) => s.status === 'open').length, 1);

  // The hold is let go once the session exists, so a later click works.
  const app = (await db.collection('applications').doc(applicationId).get()).data();
  assert.equal(app.checkoutLockId, undefined);
  await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  assert.equal(stripe.sessions.filter((s) => s.status === 'open').length, 1);
});

test('a refund that arrives before its payment is retried, not dropped', async () => {
  await assert.rejects(
    pay.handleMembershipStripeEvent(db, auth, refundEvent('pi_unknown', { metadata: { system: 'membership-v2' } })),
    /retry/,
  );
});

test('events that belong to the old system are passed on untouched', async () => {
  const legacy = { id: 'cs_legacy', customer: 'cus_legacy', metadata: { uid: 'u1', tier: 'life' } };
  assert.equal(await pay.handleMembershipStripeEvent(db, auth, paidEvent(legacy, { pi: 'pi_legacy' })), false);
  assert.equal(await pay.handleMembershipStripeEvent(db, auth, refundEvent('pi_legacy')), false);
  const donation = { id: 'cs_gift', customer: null, metadata: { kind: 'donation' } };
  assert.equal(await pay.handleMembershipStripeEvent(db, auth, paidEvent(donation)), false);
  assert.equal(await pay.handleMembershipStripeEvent(db, auth, { id: 'evt_x', type: 'invoice.paid', created: 1, data: { object: {} } }), false);
  assert.equal((await docs('payments')).length, 0);
});

test('drafts: saved page by page, locked once sent, reopened by withdrawing', async () => {
  const primary = await person('drafty');
  const first = await reg.saveDraft(db, primary, { tier: 'annual', primary: { name: 'Drafty' } }, NOW);
  const again = await reg.saveDraft(db, primary, individualDraft(), NOW);
  assert.equal(again.householdId, first.householdId, 'a second save does not make a second household');
  assert.equal((await docs('households')).length, 1);

  await rejects(reg.submit(db, primary, { consents: { bylaws: true } }, NOW), 'invalid-argument');
  await reg.submit(db, primary, CONSENTS, NOW);
  await rejects(reg.saveDraft(db, primary, individualDraft(), NOW), 'failed-precondition', /already been sent/);
  await reg.withdraw(db, primary, NOW);
  await reg.saveDraft(db, primary, individualDraft(), NOW);
  const app = (await db.collection('applications').doc(first.applicationId).get()).data();
  assert.equal(app.status, 'draft');

  const unverified = await person('unverified', { verified: false });
  await rejects(reg.saveDraft(db, unverified, individualDraft(), NOW), 'failed-precondition', /verify/);
});

test('children rows: fewer children on a later save removes the extra records', async () => {
  const primary = await person('kids');
  const d = familyDraft('');
  d.partner = null;
  d.children = [
    { firstName: 'A', birthYear: NOW.getUTCFullYear() - 3 },
    { firstName: 'B', birthYear: NOW.getUTCFullYear() - 5 },
  ];
  const { householdId } = await reg.saveDraft(db, primary, d, NOW);
  d.children = [d.children[1]];
  await reg.saveDraft(db, primary, d, NOW);
  const people = (await db.collection('households').doc(householdId).collection('people').get()).docs.map((x) => x.id).sort();
  assert.deepEqual(people, ['child-1', 'primary']);
});

test('the committee can reject with a private reason, and cannot decide twice', async () => {
  const primary = await person('declined');
  const { applicationId } = await reg.saveDraft(db, primary, individualDraft(), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  await rejects(review.decide(db, STAFF, { applicationId, decision: 'reject' }), 'invalid-argument');
  await review.decide(db, STAFF, { applicationId, decision: 'reject', reason: 'Not eligible under §6.1' });
  await rejects(review.decide(db, STAFF, { applicationId, decision: 'approve' }), 'failed-precondition');

  const status = await reg.getStatus(db, primary, NOW);
  assert.equal(status.applications[0].status, 'rejected');
  assert.equal(status.applications[0].reason, null, 'a reason not chosen to be shared stays with the committee');
  const audit = await docs('adminAudit');
  assert.deepEqual(audit.map((a) => [a.action, a.by]), [['application.rejected', STAFF.email]]);
});

test('legacy members: invited from the old database, approved without a second review', async () => {
  const legacyMember = await person('legacy');
  await legacyDb.collection('membershipApplications').doc('old-1').set({
    status: 'approved',
    email: legacyMember.email.toUpperCase(),
    name: 'Legacy Member',
    tier: 'annual',
    street: '9 Old Rd',
    city: 'Dallas',
    state: 'TX',
    zip: '75001',
    country: 'US',
    childrenDetails: 'two kids',
    privacyLevel: 'limited',
  });
  await legacyDb.collection('membershipApplications').doc('old-2').set({ status: 'pending', email: 'nope@example.com' });

  const dry = await review.importInvites(db, legacyDb, STAFF, { dryRun: true });
  assert.equal(dry.created, 1);
  assert.equal((await docs('invites')).length, 0, 'a dry run writes nothing');
  await review.importInvites(db, legacyDb, STAFF, { dryRun: false });
  const invite = (await db.collection('invites').doc(emailKey(legacyMember.email)).get()).data();
  assert.equal(invite.prefill.address.line1, '9 Old Rd');
  assert.equal(invite.prefill.directoryVisibility, 'limited');

  const status = await reg.getStatus(db, legacyMember, NOW);
  assert.equal(status.legacyInvite.name, 'Legacy Member');

  await reg.saveDraft(db, legacyMember, individualDraft(), NOW);
  const sent = await reg.submit(db, legacyMember, CONSENTS, NOW);
  assert.deepEqual([sent.status, sent.autoApproved], ['approved', 'legacy-member']);
  assert.ok((await db.collection('invites').doc(emailKey(legacyMember.email)).get()).get('usedAt'));

  // Importing again leaves a used invite alone.
  const rerun = await review.importInvites(db, legacyDb, STAFF, { dryRun: false });
  assert.equal(rerun.alreadyUsed, 1);
  assert.ok((await db.collection('invites').doc(emailKey(legacyMember.email)).get()).get('usedAt'));
});

test('renewal: last year\'s member is approved at once; a lapsed one applies again', async () => {
  const stripe = fakeStripe();
  const member = await person('renewer');
  const { householdId } = await reg.saveDraft(db, member, individualDraft(), NOW);
  await review.grantComplimentary(db, STAFF, { householdId, tier: 'annual', year: YEAR - 1, reason: 'Founding member' }, NOW);

  // The same three statements as a new application, and the same type only.
  await rejects(reg.renew(db, member, {}, NOW), 'invalid-argument');
  await rejects(reg.renew(db, member, { ...CONSENTS, tier: 'life' }, NOW), 'failed-precondition', /registration form/);
  const renewed = await reg.renew(db, member, CONSENTS, NOW);
  assert.equal(renewed.tier, 'annual');
  const app = (await db.collection('applications').doc(renewed.applicationId).get()).data();
  assert.equal(app.status, 'approved');
  assert.deepEqual([app.consents.bylaws, app.consents.privacy, app.consents.dues], [true, true, true]);
  assert.equal(app.consents.version, reg.CONSENT_VERSION);
  await pay.createCheckout(db, stripe, member, { currency: 'usd' }, NOW);

  const lapsed = await person('lapsed');
  await reg.saveDraft(db, lapsed, individualDraft(), NOW);
  await rejects(reg.renew(db, lapsed, CONSENTS, NOW), 'failed-precondition', /new application/);
});

test('a different membership type goes to the committee, even for a renewal or a legacy invite', async () => {
  // Last year Annual; this year asks for Life through the form.
  const member = await person('upgrader');
  const { householdId } = await reg.saveDraft(db, member, individualDraft(), NOW);
  await review.grantComplimentary(db, STAFF, { householdId, tier: 'annual', year: YEAR - 1, reason: 'Founding member' }, NOW);
  const partner = await person('newpartner');
  await reg.saveDraft(db, member, { ...familyDraft(partner.email), tier: 'life' }, NOW);
  const sent = await reg.submit(db, member, CONSENTS, NOW);
  assert.deepEqual([sent.status, sent.autoApproved], ['submitted', null]);

  // A legacy Annual member who now asks for Life.
  const legacyMember = await person('legacylife');
  await legacyDb.collection('membershipApplications').doc('old-life').set({
    status: 'approved', email: legacyMember.email, name: 'Legacy Life', tier: 'annual',
  });
  await review.importInvites(db, legacyDb, STAFF, { dryRun: false });
  await reg.saveDraft(db, legacyMember, { ...individualDraft(), tier: 'life' }, NOW);
  const legacySent = await reg.submit(db, legacyMember, CONSENTS, NOW);
  assert.deepEqual([legacySent.status, legacySent.autoApproved], ['submitted', null]);
  assert.equal((await db.collection('invites').doc(emailKey(legacyMember.email)).get()).get('usedAt'), undefined, 'the invite is not spent');
});

test('an approval left unpaid when the year rolls over carries forward, once', async () => {
  const stripe = fakeStripe();
  const primary = await person('late');
  const before = new Date(Date.UTC(YEAR - 1, 5, 1)); // June of the previous membership year
  const { applicationId } = await reg.saveDraft(db, primary, individualDraft(), before);
  await reg.submit(db, primary, CONSENTS, before);
  await review.decide(db, STAFF, { applicationId, decision: 'approve' });

  const { sessionId } = await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  const session = stripe.sessions.find((s) => s.id === sessionId);
  assert.equal(session.metadata.year, String(YEAR));
  assert.equal((await db.collection('applications').doc(applicationId).get()).get('status'), 'carried_forward');
  const carried = (await db.collection('applications').doc(session.metadata.applicationId).get()).data();
  assert.equal(carried.status, 'approved');
  assert.equal(carried.carriedFrom, applicationId);
});

test('complimentary memberships open access and are audited', async () => {
  const member = await person('honorary');
  const { householdId } = await reg.saveDraft(db, member, individualDraft(), NOW);
  await review.grantComplimentary(db, STAFF, { householdId, tier: 'annual', reason: 'Honorary' }, NOW);
  await access.syncHouseholdAccess(db, auth, householdId);
  assert.equal((await claims(member.uid)).memberUntil, config.validTo(YEAR).getTime());
  await rejects(review.grantComplimentary(db, STAFF, { householdId, tier: 'annual', reason: 'Again' }, NOW), 'already-exists');
  assert.deepEqual((await docs('adminAudit')).map((a) => a.action), ['membership.complimentary']);
});

test('the access claim merges with role claims instead of replacing them', async () => {
  const adminUser = await person('admin');
  await auth.setCustomUserClaims(adminUser.uid, { admin: true, superAdmin: false });
  await access.setMemberClaim(db, auth, adminUser.uid, 1_900_000_000_000);
  assert.deepEqual(await claims(adminUser.uid), { admin: true, superAdmin: false, memberUntil: 1_900_000_000_000 });
  await access.setMemberClaim(db, auth, adminUser.uid, null);
  assert.deepEqual(await claims(adminUser.uid), { admin: true, superAdmin: false });

  // And the role sync keeps memberUntil.
  const { syncRoleClaims } = require('../../lib/roles.js');
  await auth.setCustomUserClaims(adminUser.uid, { memberUntil: 1_900_000_000_000 });
  await syncRoleClaims.run({ params: { uid: adminUser.uid }, data: { after: { data: () => ({ admin: true }) } } });
  assert.deepEqual(await claims(adminUser.uid), { memberUntil: 1_900_000_000_000, admin: true, superAdmin: false });
  await syncRoleClaims.run({ params: { uid: adminUser.uid }, data: { after: { data: () => undefined } } });
  assert.deepEqual(await claims(adminUser.uid), { memberUntil: 1_900_000_000_000 });
});

test('a life membership cannot be bought twice, and nothing renews it', async () => {
  const stripe = fakeStripe();
  const primary = await person('lifer');
  const { applicationId, householdId } = await reg.saveDraft(db, primary, { ...individualDraft(), tier: 'life' }, NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  await review.decide(db, STAFF, { applicationId, decision: 'approve' });
  const { sessionId } = await pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW);
  const session = stripe.sessions.find((s) => s.id === sessionId);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_life', amount: 25000 }));

  const life = (await db.collection('memberships').doc(`${householdId}_life`).get()).data();
  assert.equal(life.validTo.toMillis(), config.LIFE_VALID_TO.getTime());
  assert.equal((await claims(primary.uid)).memberUntil, config.LIFE_VALID_TO.getTime());
  await rejects(pay.createCheckout(db, stripe, primary, { currency: 'usd' }, NOW), 'already-exists');
  await rejects(reg.renew(db, primary, CONSENTS, NOW), 'failed-precondition', /Life/);
});

// ------------------------------------------------------------------ email

/** Stands in for SES: records what would have gone out. */
function fakeSend({ accept = true } = {}) {
  const sent = [];
  const send = async (message) => {
    sent.push(message);
    return accept;
  };
  return { sent, send };
}

async function outbox() {
  return (await docs(email.OUTBOX)).sort((a, b) => a.id.localeCompare(b.id));
}

test('an approval queues one "approved, please pay" email, sent once to the applicant', async () => {
  const stripe = fakeStripe();
  const { primary, applicationId } = await approvedFamily(stripe);

  const queued = await outbox();
  assert.deepEqual(queued.map((d) => [d.id, d.template, d.status]), [
    [`C1_${applicationId}_1`, 'C1', 'pending'],
    [`T2_${applicationId}_1`, 'T2', 'pending'],
    [`T3_${applicationId}`, 'T3', 'pending'],
  ]);
  assert.ok(queued.every((d) => d.to === undefined), 'no address is stored until it is sent');

  const mail = fakeSend();
  assert.equal(await email.deliverEmail(db, `T3_${applicationId}`, mail.send), 'sent');
  assert.equal(mail.sent.length, 1);
  const [m] = mail.sent;
  assert.equal(m.to, primary.email);
  assert.equal(m.replyTo, ADMIN_INBOX);
  assert.equal(m.subject, `Your VMSNA membership for ${YEAR} is approved`);
  assert.match(m.html, /Dear Anu Gowda,/);
  assert.match(m.html, /Annual membership for \d{4}/);
  assert.match(m.html, /\$25/);
  assert.match(m.html, new RegExp(`31 December ${YEAR}`));
  assert.match(m.html, /\/account\//);

  const doc = (await db.collection(email.OUTBOX).doc(`T3_${applicationId}`).get()).data();
  assert.deepEqual([doc.status, doc.to, doc.attempts], ['sent', primary.email, 1]);
  assert.ok(doc.sentAt);

  // A repeated trigger delivery sends nothing.
  assert.equal(await email.deliverEmail(db, `T3_${applicationId}`, mail.send), 'skipped');
  assert.equal(mail.sent.length, 1);
});

test('a paid membership queues a receipt and, the first time, a welcome; a redelivery queues nothing more', async () => {
  const stripe = fakeStripe();
  const { primary, partner, householdId, applicationId, session } = await approvedFamily(stripe);
  const event = paidEvent(session, { pi: 'pi_mail' });
  await pay.handleMembershipStripeEvent(db, auth, event);
  await pay.handleMembershipStripeEvent(db, auth, event);

  assert.deepEqual((await outbox()).map((d) => d.id), [
    `C1_${applicationId}_1`, `T2_${applicationId}_1`, `T3_${applicationId}`, 'T5_pi_mail', `T6_${householdId}`,
  ]);

  const mail = fakeSend();
  assert.equal(await email.deliverEmail(db, 'T5_pi_mail', mail.send), 'sent');
  const receipt = mail.sent[0];
  assert.equal(receipt.to, primary.email, 'the receipt goes to whoever paid');
  assert.equal(receipt.subject, `Your VMSNA receipt ${YEAR}-00001`);
  for (const text of [`${YEAR}-00001`, '$25 USD', `Annual membership for ${YEAR}`, `31 December ${YEAR}`, 'pi_mail', 'Anu Gowda', 'not refundable']) {
    assert.ok(receipt.html.includes(text), text);
  }

  assert.equal(await email.deliverEmail(db, `T6_${householdId}`, mail.send), 'sent');
  const welcome = mail.sent[1];
  assert.equal(welcome.to, primary.email);
  assert.equal(welcome.subject, 'Welcome to VMSNA, member 1001');
  assert.match(welcome.html, /1001/);
  assert.ok(welcome.html.includes(partner.email), 'a partner who has not joined is told how to');
});

test('a duplicate payment, or one held for review, sends no receipt', async () => {
  const stripe = fakeStripe();
  const { session, applicationId, householdId } = await approvedFamily(stripe);
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_wrong', amount: 2000 }));
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_right' }));
  await pay.handleMembershipStripeEvent(db, auth, paidEvent(session, { pi: 'pi_again' }));
  assert.deepEqual((await outbox()).map((d) => d.id), [
    `C1_${applicationId}_1`, `T2_${applicationId}_1`, `T3_${applicationId}`, 'T5_pi_right', `T6_${householdId}`,
  ]);
});

test('an email the mail service refuses is marked failed and not sent again by itself', async () => {
  const stripe = fakeStripe();
  const { applicationId } = await approvedFamily(stripe);
  const refused = fakeSend({ accept: false });
  assert.equal(await email.deliverEmail(db, `T3_${applicationId}`, refused.send), 'failed');
  const doc = (await db.collection(email.OUTBOX).doc(`T3_${applicationId}`).get()).data();
  assert.equal(doc.status, 'failed');
  assert.ok(doc.error);
  assert.equal(await email.deliverEmail(db, `T3_${applicationId}`, refused.send), 'skipped');
  assert.equal(refused.sent.length, 1);
});

test('renewals and Life approvals are worded for what they are', async () => {
  const renewer = await person('renewmail');
  const { householdId } = await reg.saveDraft(db, renewer, individualDraft(), NOW);
  await review.grantComplimentary(db, STAFF, { householdId, tier: 'annual', year: YEAR - 1, reason: 'Founding member' }, NOW);
  const renewed = await reg.renew(db, renewer, CONSENTS, NOW);
  assert.deepEqual((await outbox()).map((d) => d.id), [`T3_${renewed.applicationId}`], 'a renewal needs no "received" or committee email');
  const mail = fakeSend();
  assert.equal(await email.deliverEmail(db, `T3_${renewed.applicationId}`, mail.send), 'sent');
  assert.match(mail.sent[0].html, /Thank you for renewing/);
  assert.match(mail.sent[0].html, /\$25/);

  const lifer = await person('lifemail');
  const { applicationId } = await reg.saveDraft(db, lifer, { ...individualDraft(), tier: 'life' }, NOW);
  await reg.submit(db, lifer, CONSENTS, NOW);
  await review.decide(db, STAFF, { applicationId, decision: 'approve' });
  assert.equal(await email.deliverEmail(db, `T3_${applicationId}`, mail.send), 'sent');
  assert.equal(mail.sent[1].subject, 'Your VMSNA Life membership is approved');
  assert.match(mail.sent[1].html, /\$250/);
  assert.doesNotMatch(mail.sent[1].html, /31 December/);
});

test('a rejection sends "not approved", with the committee\'s reason only when it chose to share it', async () => {
  const mail = fakeSend();
  const kept = await person('declined');
  const first = await reg.saveDraft(db, kept, individualDraft(), NOW);
  await reg.submit(db, kept, CONSENTS, NOW);
  await review.decide(db, STAFF, { applicationId: first.applicationId, decision: 'reject', reason: 'Internal: not eligible' });
  const ids = (await outbox()).map((d) => d.id);
  assert.ok(ids.includes(`T4_${first.applicationId}`));
  assert.ok(!ids.includes(`T3_${first.applicationId}`), 'no approval email');
  assert.equal(await email.deliverEmail(db, `T4_${first.applicationId}`, mail.send), 'sent');
  const [privately] = mail.sent;
  assert.equal(privately.to, kept.email);
  assert.equal(privately.subject, 'Your VMSNA membership application');
  assert.ok(privately.html.includes('not able to approve'));
  assert.ok(!privately.html.includes('Internal'), 'a reason not shared stays with the committee');
  assert.ok(!privately.html.includes('The committee’s note'));

  const told = await person('toldwhy');
  const second = await reg.saveDraft(db, told, individualDraft(), NOW);
  await reg.submit(db, told, CONSENTS, NOW);
  await review.decide(db, STAFF, {
    applicationId: second.applicationId, decision: 'reject', shareReason: true, reason: 'Please apply as a <b>family</b>.\nThank you.',
  });
  assert.equal(await email.deliverEmail(db, `T4_${second.applicationId}`, mail.send), 'sent');
  const shared = mail.sent[1].html;
  assert.ok(shared.includes('The committee’s note'));
  assert.ok(shared.includes('Please apply as a &lt;b&gt;family&lt;/b&gt;.<br>Thank you.'), 'the reason is escaped, line breaks kept');
});

test('sending an application tells the applicant and the committee inbox', async () => {
  const primary = await person('anu');
  const partner = await person('ravi');
  const { applicationId } = await reg.saveDraft(db, primary, familyDraft(partner.email), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  assert.deepEqual((await outbox()).map((d) => d.id), [`C1_${applicationId}_1`, `T2_${applicationId}_1`]);

  const mail = fakeSend();
  assert.equal(await email.deliverEmail(db, `T2_${applicationId}_1`, mail.send), 'sent');
  const [ack] = mail.sent;
  assert.equal(ack.to, primary.email);
  assert.equal(ack.subject, 'We have your VMSNA membership application');
  for (const text of ['Dear Anu Gowda,', `Annual membership for ${YEAR}`, 'nothing to pay yet', '/account/']) {
    assert.ok(ack.html.includes(text), text);
  }

  assert.equal(await email.deliverEmail(db, `C1_${applicationId}_1`, mail.send), 'sent');
  const [, notice] = mail.sent;
  assert.equal(notice.to, ADMIN_INBOX);
  assert.equal(notice.subject, 'New membership application: Anu Gowda');
  for (const text of [primary.email, '555 0100', 'Austin, TX, US', 'Engineer', `Annual membership for ${YEAR}`, 'Ravi Gowda', '/admin/applications/']) {
    assert.ok(notice.html.includes(text), text);
  }
  assert.ok(!notice.html.includes('sent again'));
});

test('withdrawn and sent again: new emails each time, the earlier ones kept, and a limit', async () => {
  const primary = await person('again');
  const { applicationId } = await reg.saveDraft(db, primary, individualDraft(), NOW);
  await reg.submit(db, primary, CONSENTS, NOW);
  const mail = fakeSend();
  assert.equal(await email.deliverEmail(db, `C1_${applicationId}_1`, mail.send), 'sent');

  // Withdrawn before its email went out: the "received" email is not sent.
  await reg.withdraw(db, primary, NOW);
  assert.equal(await email.deliverEmail(db, `T2_${applicationId}_1`, mail.send), 'failed');
  assert.match((await db.collection(email.OUTBOX).doc(`T2_${applicationId}_1`).get()).get('error'), /withdrawn/);

  await reg.submit(db, primary, CONSENTS, NOW);
  const byId = Object.fromEntries((await outbox()).map((d) => [d.id, d.status]));
  assert.equal(byId[`C1_${applicationId}_1`], 'sent', 'the first sending\'s record is not overwritten');
  assert.equal(byId[`C1_${applicationId}_2`], 'pending');
  assert.equal(byId[`T2_${applicationId}_2`], 'pending');
  assert.equal(await email.deliverEmail(db, `C1_${applicationId}_2`, mail.send), 'sent');
  assert.ok(mail.sent[1].html.includes('Withdrawn and sent again (sending 2)'));

  for (let i = 3; i <= 6; i++) {
    await reg.withdraw(db, primary, NOW);
    await reg.submit(db, primary, CONSENTS, NOW);
  }
  const app = (await db.collection('applications').doc(applicationId).get()).data();
  assert.equal(app.status, 'submitted', 'the sixth sending still goes through');
  assert.equal(app.submissions, 6);
  assert.equal((await outbox()).length, 10, 'five sendings, two emails each, and none for the sixth');
});

test('an application approved at once sends the approval, not "received" or a committee notice', async () => {
  const primary = await person('backagain');
  const { householdId, applicationId } = await reg.saveDraft(db, primary, individualDraft(), NOW);
  await review.grantComplimentary(db, STAFF, { householdId, tier: 'annual', year: YEAR - 1, reason: 'Founding member' }, NOW);
  const sent = await reg.submit(db, primary, CONSENTS, NOW);
  assert.equal(sent.status, 'approved');
  assert.deepEqual((await outbox()).map((d) => d.id), [`T3_${applicationId}`]);
});

// ------------------------------------------------------------ sign-in emails

const authEmails = require('../../lib/membership/authEmails.js');

function fakeLinks() {
  const calls = [];
  return {
    calls,
    async generateEmailVerificationLink(e, s) { calls.push(['verify', e, s.url]); return `https://link/verify?${e}`; },
    async generatePasswordResetLink(e, s) {
      calls.push(['reset', e, s.url]);
      if (e.startsWith('nobody')) throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' });
      return `https://link/reset?${e}`;
    },
  };
}

test('verification email goes out through our mailer, signed VMSNA Admin, and is rate limited', async () => {
  const links = fakeLinks();
  const sent = [];
  const mail = async (m) => { sent.push(m); return true; };
  const who = { uid: 'u1', email: 'new@yahoo.com', emailVerified: false };

  await authEmails.sendVerificationEmail(db, links, mail, who, 'https://vmsna--beta-a85outgv.web.app', NOW);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'new@yahoo.com');
  assert.match(sent[0].html, /VMSNA Admin/);
  assert.match(sent[0].html, /https:\/\/link\/verify/);
  assert.equal(links.calls[0][2], 'https://vmsna--beta-a85outgv.web.app/join/');

  // A second ask within a minute is refused; after a minute it goes.
  await rejects(authEmails.sendVerificationEmail(db, links, mail, who, null, NOW), 'resource-exhausted');
  await authEmails.sendVerificationEmail(db, links, mail, who, null, new Date(NOW.getTime() + 61_000));
  assert.equal(sent.length, 2);

  await rejects(authEmails.sendVerificationEmail(db, links, mail, { ...who, emailVerified: true }, null, NOW), 'already-exists');
});

test('the return link only ever points at this site', () => {
  assert.equal(authEmails.continueUrl('https://evil.example', '/join/'), 'https://vmsna.org/join/');
  assert.equal(authEmails.continueUrl('http://localhost:4321', '/join/'), 'http://localhost:4321/join/');
});

test('password reset answers the same for an unknown address, and sends nothing', async () => {
  const links = fakeLinks();
  const sent = [];
  const mail = async (m) => { sent.push(m); return true; };
  assert.deepEqual(await authEmails.sendPasswordReset(db, links, mail, { email: 'nobody@x.com' }, null, NOW), { sent: true });
  assert.equal(sent.length, 0);
  await authEmails.sendPasswordReset(db, links, mail, { email: 'Member@X.com' }, null, NOW);
  assert.equal(sent[0].to, 'member@x.com');
  await rejects(authEmails.sendPasswordReset(db, links, mail, { email: 'not-an-email' }, null, NOW), 'invalid-argument');
});

test('a written sign-in email is queued, sent once, and its link is not kept', async () => {
  await email.queueRenderedEmail(db, { to: 'x@yahoo.com', subject: 'Verify', html: '<a href="https://link/secret">go</a>' });
  const queued = (await db.collection(email.OUTBOX).where('template', '==', 'A1').get()).docs[0];
  const sent = [];
  assert.equal(await email.deliverEmail(db, queued.id, async (m) => { sent.push(m); return true; }), 'sent');
  assert.equal(sent[0].to, 'x@yahoo.com');
  assert.match(sent[0].html, /link\/secret/);
  const after = (await queued.ref.get()).data();
  assert.equal(after.status, 'sent');
  assert.equal(after.html, undefined, 'the sign-in link is removed once sent');
});
