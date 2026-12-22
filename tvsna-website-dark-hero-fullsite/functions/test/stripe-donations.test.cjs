/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS on purpose: the test patches the compiled modules' exports. */
/*
  Webhook tests for the donation money path.

  Runs the real compiled webhook (lib/stripe/webhook.js) against hand-built
  Stripe events, with Firestore, Stripe signature checking and email replaced
  by in-memory fakes. No network, no emulator, no Stripe keys.

  What it pins down:
    - a monthly donation — created, paid, cancelled — never touches a
      member's membership record (the bug this suite was written for);
    - membership events still update membership;
    - a donor gets exactly one receipt per payment, even on redelivery;
    - the first month of a monthly gift is receipted once, not twice;
    - delayed (bank debit) gifts are receipted only when they settle;
    - refunds mark the donation.

  Run:  npm --prefix functions test
*/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
process.env.STRIPE_SECRET_KEY = 'sk_test_unused';

// ------------------------------------------------------------ fake Firestore

let store;
const ts = (ms) => ({ toMillis: () => ms, _ts: ms });
const FieldValue = {
  serverTimestamp: () => ts(Date.now()),
  increment: (n) => ({ _inc: n }),
  delete: () => ({ _del: true }),
};

// structuredClone cannot copy the fake timestamps (they carry functions).
function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = value;
}

function docRef(col, id) {
  const key = `${col}/${id}`;
  const ref = {
    id,
    path: key,
    async get() {
      const data = store.get(key);
      return { exists: data !== undefined, id, ref, data: () => data };
    },
    async create(data) {
      if (store.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
      store.set(key, { ...data });
    },
    async set(data, opts) {
      const prev = opts?.merge ? store.get(key) ?? {} : {};
      store.set(key, { ...prev, ...data });
    },
    async update(patch) {
      if (!store.has(key)) throw new Error(`NOT_FOUND ${key}`);
      const next = clone(store.get(key));
      for (const [k, v] of Object.entries(patch)) setPath(next, k, v);
      store.set(key, next);
    },
    async delete() {
      store.delete(key);
    },
  };
  return ref;
}

function query(col, filters = [], lim = Infinity) {
  return {
    where: (field, op, value) => {
      assert.equal(op, '==', 'fake supports == only');
      return query(col, [...filters, [field, value]], lim);
    },
    limit: (n) => query(col, filters, n),
    async get() {
      const docs = [...store.entries()]
        .filter(([k]) => k.startsWith(`${col}/`) && !k.slice(col.length + 1).includes('/'))
        .filter(([, d]) => filters.every(([f, v]) => (d[f] ?? null) === v))
        .slice(0, lim)
        .map(([k, d]) => {
          const id = k.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => d };
        });
      return { empty: docs.length === 0, docs };
    },
  };
}

const fakeDb = {
  collection: (col) => ({
    doc: (id = `auto_${Math.random().toString(36).slice(2)}`) => docRef(col, id),
    ...query(col),
  }),
};

const admin = require('firebase-admin');
const firestoreFn = () => fakeDb;
firestoreFn.FieldValue = FieldValue;
firestoreFn.Timestamp = { fromMillis: ts };
Object.defineProperty(admin, 'firestore', { value: firestoreFn, configurable: true, writable: true });

// ------------------------------------------------------------ fake mail, fake Stripe

let sent;
const mailer = require('../lib/lib/mailer.js');
mailer.send = async (msg) => {
  sent.push(msg);
  return true;
};

const config = require('../lib/stripe/config.js');
config.stripe = () => ({
  webhooks: { constructEvent: (raw) => JSON.parse(raw.toString()) },
});

// The rebuilt membership system (membership/payments.ts) sees every event
// first. These events are not its own; this suite covers the legacy handlers
// behind it, and functions/test/emulator covers the router itself.
require('../lib/membership/payments.js').routeMembershipStripeEvent = async () => false;

const { stripeWebhook } = require('../lib/stripe/webhook.js');

let seq = 0;
async function deliver(type, object, created = 1_800_000_000 + ++seq) {
  const event = { id: `evt_${type}_${seq}_${Math.random().toString(36).slice(2, 6)}`, type, created, data: { object } };
  return deliverEvent(event);
}

async function deliverEvent(event) {
  const req = { method: 'POST', headers: { 'stripe-signature': 't=1,v1=x' }, rawBody: Buffer.from(JSON.stringify(event)) };
  const res = {
    code: 0,
    body: '',
    status(c) {
      this.code = c;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  // v2 onRequest handlers expose the user function as .run in some versions.
  const fn = typeof stripeWebhook.run === 'function' ? stripeWebhook.run : stripeWebhook;
  await fn(req, res);
  return { res, event };
}

const MEMBER_UID = 'u_member';

beforeEach(() => {
  store = new Map();
  sent = [];
  store.set('membershipApplications/app1', {
    userId: MEMBER_UID,
    email: 'member@example.com',
    status: 'approved',
    membership: { state: 'active', tier: 'family', lastEventAt: ts(0) },
  });
});

const membership = () => store.get('membershipApplications/app1').membership;
const donationTag = { kind: 'donation', uid: MEMBER_UID };

// ------------------------------------------------------------ tests

test('a member\'s monthly donation never changes their membership', async () => {
  const before = clone(membership());
  const stripeCustomerBefore = store.get('membershipApplications/app1').stripeCustomerId;

  const sub = { id: 'sub_don', object: 'subscription', customer: 'cus_donor', status: 'active', metadata: donationTag, items: { data: [] }, currency: 'usd' };
  await deliver('checkout.session.completed', {
    id: 'cs_don_monthly', object: 'checkout.session', mode: 'subscription', metadata: donationTag,
    subscription: 'sub_don', customer: 'cus_donor', amount_total: 2500, currency: 'usd', payment_status: 'paid',
    customer_details: { email: 'member@example.com', name: 'Asha Gowda' }, created: 1_800_000_000,
  });
  await deliver('customer.subscription.created', sub);
  await deliver('invoice.paid', {
    id: 'in_don_1', object: 'invoice', customer: 'cus_donor', amount_paid: 2500, currency: 'usd',
    customer_email: 'member@example.com', customer_name: 'Asha Gowda', status_transitions: { paid_at: 1_800_000_100 },
    parent: { subscription_details: { subscription: 'sub_don', metadata: donationTag } }, lines: { data: [] },
  });
  await deliver('invoice.payment_failed', {
    id: 'in_don_2', object: 'invoice', customer: 'cus_donor',
    parent: { subscription_details: { subscription: 'sub_don', metadata: donationTag } },
  });
  await deliver('customer.subscription.deleted', { ...sub, status: 'canceled' });

  assert.deepEqual(membership(), before, 'membership state must be untouched');
  assert.equal(store.get('membershipApplications/app1').stripeCustomerId, stripeCustomerBefore, 'donation customer must not be linked to the member');
  assert.equal(store.get('donations/cs_don_monthly').status, 'cancelled', 'pledge follows the subscription');
  assert.equal(store.get('donations/in_don_1').status, 'paid');

  const receipts = sent.filter((m) => /donation receipt/i.test(m.subject));
  assert.equal(receipts.length, 1, 'first month receipted exactly once');
  assert.ok(!sent.some((m) => /membership/i.test(m.subject)), 'no membership email for a donation');
  assert.match(receipts[0].html, /Monthly gift/);
  assert.match(receipts[0].html, /\$25\.00/);
});

test('membership events still update membership', async () => {
  await deliver('customer.subscription.updated', {
    id: 'sub_mem', object: 'subscription', customer: 'cus_mem', status: 'past_due',
    metadata: { uid: MEMBER_UID, tier: 'family' }, items: { data: [] }, currency: 'usd',
  });
  assert.equal(membership().state, 'past_due');
});

test('a one-time gift is recorded and receipted once, even on redelivery', async () => {
  const session = {
    id: 'cs_once', object: 'checkout.session', mode: 'payment', metadata: { kind: 'donation', uid: 'anonymous' },
    payment_intent: 'pi_once', amount_total: 10000, currency: 'usd', payment_status: 'paid',
    customer_details: { email: 'donor@example.com', name: 'Ravi Kumar' }, created: 1_800_000_000,
  };
  const first = await deliver('checkout.session.completed', session);
  assert.equal(first.res.code, 200);
  // Same event redelivered: the ledger drops it.
  const again = await deliverEvent(first.event);
  assert.equal(again.res.body, 'duplicate');
  // A different event for the same payment (belt and braces): no second receipt.
  await deliver('checkout.session.completed', session);

  const d = store.get('donations/cs_once');
  assert.equal(d.status, 'paid');
  assert.equal(d.uid, null);
  assert.equal(d.receiptStatus, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'donor@example.com');
  assert.match(sent[0].subject, /\$100\.00/);
  assert.match(sent[0].html, /No goods or services were provided/);
  assert.match(sent[0].html, /pi_once/);
  assert.equal(membership().state, 'active');
});

test('a delayed bank-debit gift is receipted only when it settles', async () => {
  const session = {
    id: 'cs_ach', object: 'checkout.session', mode: 'payment', metadata: { kind: 'donation', uid: 'anonymous' },
    payment_intent: 'pi_ach', amount_total: 5000, currency: 'usd', payment_status: 'unpaid',
    customer_details: { email: 'ach@example.com', name: 'Meena' }, created: 1_800_000_000,
  };
  await deliver('checkout.session.completed', session);
  assert.equal(store.get('donations/cs_ach').status, 'pending');
  assert.equal(sent.length, 0, 'nothing until the money arrives');

  await deliver('checkout.session.async_payment_succeeded', { ...session, payment_status: 'paid' });
  assert.equal(store.get('donations/cs_ach').status, 'paid');
  assert.equal(sent.length, 1);
});

test('a failed bank debit is marked failed and not receipted', async () => {
  const session = {
    id: 'cs_ach2', object: 'checkout.session', mode: 'payment', metadata: { kind: 'donation', uid: 'anonymous' },
    payment_intent: 'pi_ach2', amount_total: 5000, currency: 'usd', payment_status: 'unpaid',
    customer_details: { email: 'ach@example.com' }, created: 1_800_000_000,
  };
  await deliver('checkout.session.completed', session);
  await deliver('checkout.session.async_payment_failed', session);
  assert.equal(store.get('donations/cs_ach2').status, 'failed');
  assert.equal(sent.length, 0);
});

test('a refund marks the donation', async () => {
  await deliver('checkout.session.completed', {
    id: 'cs_ref', object: 'checkout.session', mode: 'payment', metadata: { kind: 'donation', uid: 'anonymous' },
    payment_intent: 'pi_ref', amount_total: 4000, currency: 'cad', payment_status: 'paid',
    customer_details: { email: 'r@example.com' }, created: 1_800_000_000,
  });
  await deliver('charge.refunded', { id: 'ch_ref', object: 'charge', payment_intent: 'pi_ref', amount: 4000, amount_refunded: 4000, currency: 'cad' });
  assert.equal(store.get('donations/cs_ref').status, 'refunded');
  assert.match(sent[0].subject, /CA\$40\.00/);
});

test('the receipt states tax status only when an EIN is configured', () => {
  const { receiptEmail } = require('../lib/stripe/donations.js');
  const input = { reference: 'pi_x', name: 'A <b>B</b>', amount: 1500, currency: 'usd', paidAt: 1_800_000_000, recurring: false };

  delete process.env.ORG_EIN;
  let r = receiptEmail(input);
  assert.doesNotMatch(r.html, /501\(c\)\(3\)/);
  assert.doesNotMatch(r.html, /EIN/);
  assert.doesNotMatch(r.html, /<b>B<\/b>/, 'donor name is escaped');

  process.env.ORG_EIN = '12-3456789';
  r = receiptEmail(input);
  assert.match(r.html, /12-3456789/);
  assert.match(r.html, /501\(c\)\(3\)/);
  delete process.env.ORG_EIN;
});
