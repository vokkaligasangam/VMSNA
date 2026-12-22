/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS on purpose: the test patches the compiled modules' exports. */
/*
  Membership money-path safety tests.

  Runs the real compiled functions against in-memory Firestore, Auth, Stripe
  and email fakes. No network, no emulator, no Stripe keys.

  What it pins down:
    - a stored Stripe customer ID is used only if Stripe says it belongs to
      the caller, so a planted ID cannot open someone else's billing portal;
    - deleting an account cancels the member's subscriptions first, and
      deletes nothing if Stripe cannot be reached;
    - a lapsed member stays lapsed (no nightly grace/expired flip, one email);
    - Life and grandfathered memberships are not overwritten by an old
      subscription still named on the record;
    - every way into grace gets an end date, so grace always expires.

  Run:  npm --prefix functions test
*/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
process.env.STRIPE_SECRET_KEY = 'sk_test_unused';

const DAY = 86_400_000;

// ------------------------------------------------------------ fake Firestore

let store;
const ts = (ms) => ({ toMillis: () => ms, _ts: ms });
const FieldValue = {
  serverTimestamp: () => ts(Date.now()),
  increment: (n) => ({ _inc: n }),
};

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
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  };
}

const fakeDb = {
  collection: (col) => ({
    doc: (id = `auto_${Math.random().toString(36).slice(2)}`) => docRef(col, id),
    ...query(col),
  }),
  batch: () => {
    const ops = [];
    return {
      delete: (ref) => ops.push(ref),
      commit: async () => {
        for (const ref of ops) await ref.delete();
      },
    };
  },
};

const admin = require('firebase-admin');
const firestoreFn = () => fakeDb;
firestoreFn.FieldValue = FieldValue;
firestoreFn.Timestamp = { fromMillis: ts };
Object.defineProperty(admin, 'firestore', { value: firestoreFn, configurable: true, writable: true });

let deletedUsers;
Object.defineProperty(admin, 'auth', {
  value: () => ({ deleteUser: async (uid) => deletedUsers.push(uid) }),
  configurable: true,
  writable: true,
});

// ------------------------------------------------------------ fake mail, fake Stripe

let sent;
const mailer = require('../lib/lib/mailer.js');
mailer.send = async (msg) => {
  sent.push(msg);
  return true;
};

let customers; // id -> customer
let subscriptions; // id -> subscription
let cancelled;
let portalSessions;
let checkoutSessions; // sessions created by the code under test
let stripeCheckouts; // sessions Stripe already holds, for list/expire
let stripeDown;

const fakeStripe = {
  webhooks: { constructEvent: (raw) => JSON.parse(raw.toString()) },
  customers: {
    retrieve: async (id) => {
      if (!customers.has(id)) throw Object.assign(new Error(`No such customer: '${id}'`), { code: 'resource_missing' });
      return customers.get(id);
    },
    create: async () => {
      throw new Error('tests never expect a new customer');
    },
  },
  subscriptions: {
    retrieve: async (id) => subscriptions.get(id),
    list: async ({ customer }) => ({ data: [...subscriptions.values()].filter((s) => s.customer === customer) }),
    cancel: async (id) => {
      if (stripeDown) throw new Error('Stripe unreachable');
      cancelled.push(id);
      subscriptions.get(id).status = 'canceled';
    },
  },
  billingPortal: {
    sessions: {
      create: async ({ customer }) => {
        portalSessions.push(customer);
        return { url: `https://billing.stripe.test/${customer}` };
      },
    },
  },
  checkout: {
    sessions: {
      create: async (params) => {
        checkoutSessions.push(params);
        return { url: 'https://checkout.stripe.test/cs_1' };
      },
      list: async ({ customer }) => ({ data: stripeCheckouts.filter((s) => s.customer === customer) }),
      expire: async (id) => {
        stripeCheckouts.find((s) => s.id === id).status = 'expired';
      },
    },
  },
};

const config = require('../lib/stripe/config.js');
config.stripe = () => fakeStripe;
process.env.STRIPE_PRICE_FAMILY_USD = 'price_family_usd';
process.env.STRIPE_PRICE_LIFE_USD = 'price_life_usd';

const { createPortalSession, createCheckoutSession } = require('../lib/stripe/sessions.js');
const { deleteMyAccount } = require('../lib/account.js');
const { reconcileSubscriptions } = require('../lib/stripe/reconcile.js');
// The rebuilt membership system (membership/payments.ts) sees every event
// first. These events are not its own; this suite covers the legacy handlers
// behind it, and functions/test/emulator covers the router itself.
require('../lib/membership/payments.js').routeMembershipStripeEvent = async () => false;

const { stripeWebhook } = require('../lib/stripe/webhook.js');

const caller = (uid) => ({ auth: { uid, token: { email: `${uid}@example.com`, email_verified: true } }, data: {} });

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

const reconcile = () => reconcileSubscriptions.run({ scheduleTime: new Date().toISOString() });

let seq = 0;
async function deliver(type, object) {
  const event = { id: `evt_${++seq}`, type, created: Math.floor(Date.now() / 1000) + seq, data: { object } };
  const req = { method: 'POST', headers: { 'stripe-signature': 't=1,v1=x' }, rawBody: Buffer.from(JSON.stringify(event)) };
  const res = { code: 0, status(c) { this.code = c; return this; }, send() { return this; } };
  await (typeof stripeWebhook.run === 'function' ? stripeWebhook.run : stripeWebhook)(req, res);
  assert.equal(res.code, 200, `${type} was not acknowledged`);
}

const app = (id) => store.get(`membershipApplications/${id}`);

beforeEach(() => {
  store = new Map();
  sent = [];
  deletedUsers = [];
  cancelled = [];
  portalSessions = [];
  checkoutSessions = [];
  stripeCheckouts = [];
  stripeDown = false;
  customers = new Map([
    ['cus_victim', { id: 'cus_victim', metadata: { uid: 'u_victim' } }],
    ['cus_mallory', { id: 'cus_mallory', metadata: { uid: 'u_mallory' } }],
  ]);
  subscriptions = new Map();
});

// ------------------------------------------------------------ 1. planted customer IDs

test('a planted customer ID does not open someone else\'s billing portal', async () => {
  store.set('membershipApplications/m', { userId: 'u_mallory', status: 'pending', stripeCustomerId: 'cus_victim' });
  await rejectsWith(createPortalSession.run(caller('u_mallory')), 'permission-denied');

  store.set('membershipApplications/m', { userId: 'u_mallory', status: 'pending', stripeCustomerId: 'cus_made_up' });
  await rejectsWith(createPortalSession.run(caller('u_mallory')), 'permission-denied');

  assert.deepEqual(portalSessions, [], 'no portal session may be created');
});

test('a member still opens their own billing portal', async () => {
  store.set('membershipApplications/m', { userId: 'u_mallory', status: 'approved', stripeCustomerId: 'cus_mallory' });
  const result = await createPortalSession.run(caller('u_mallory'));
  assert.equal(result.url, 'https://billing.stripe.test/cus_mallory');
});

test('checkout refuses a planted customer instead of charging through it', async () => {
  store.set('membershipApplications/m', { userId: 'u_mallory', status: 'approved', stripeCustomerId: 'cus_victim' });
  await rejectsWith(
    createCheckoutSession.run({ ...caller('u_mallory'), data: { tier: 'family', currency: 'usd' } }),
    'permission-denied',
  );
  assert.deepEqual(checkoutSessions, []);
});

test('checkout reuses a member\'s own customer', async () => {
  store.set('membershipApplications/m', { userId: 'u_mallory', status: 'approved', stripeCustomerId: 'cus_mallory' });
  await createCheckoutSession.run({ ...caller('u_mallory'), data: { tier: 'family', currency: 'usd' } });
  assert.equal(checkoutSessions[0].customer, 'cus_mallory');
});

// ------------------------------------------------------------ 2. account deletion

test('deleting an account cancels the member\'s live subscriptions first', async () => {
  store.set('membershipApplications/v', { userId: 'u_victim', status: 'approved', stripeCustomerId: 'cus_victim' });
  subscriptions.set('sub_live', { id: 'sub_live', customer: 'cus_victim', status: 'active' });
  subscriptions.set('sub_failing', { id: 'sub_failing', customer: 'cus_victim', status: 'past_due' });
  subscriptions.set('sub_old', { id: 'sub_old', customer: 'cus_victim', status: 'canceled' });

  const result = await deleteMyAccount.run(caller('u_victim'));

  assert.deepEqual(cancelled.sort(), ['sub_failing', 'sub_live']);
  assert.deepEqual(result, { deleted: true, applications: 1 });
  assert.equal(app('v'), undefined);
  assert.deepEqual(deletedUsers, ['u_victim']);
});

test('if Stripe cannot cancel, nothing is deleted and the member can retry', async () => {
  store.set('membershipApplications/v', { userId: 'u_victim', status: 'approved', stripeCustomerId: 'cus_victim' });
  subscriptions.set('sub_live', { id: 'sub_live', customer: 'cus_victim', status: 'active' });
  stripeDown = true;

  await rejectsWith(deleteMyAccount.run(caller('u_victim')), 'internal');

  assert.ok(app('v'), 'the application must survive');
  assert.deepEqual(deletedUsers, [], 'the login must survive');
});

test('deleting an account never cancels a subscription that is not the member\'s', async () => {
  store.set('membershipApplications/m', { userId: 'u_mallory', status: 'pending', stripeCustomerId: 'cus_victim' });
  subscriptions.set('sub_victim', { id: 'sub_victim', customer: 'cus_victim', status: 'active' });

  await deleteMyAccount.run(caller('u_mallory'));

  assert.deepEqual(cancelled, []);
  assert.deepEqual(deletedUsers, ['u_mallory']);
});

test('deleting an account with no billing record never calls Stripe', async () => {
  store.set('membershipApplications/p', { userId: 'u_plain', status: 'approved' });
  customers = new Map(); // any Stripe call would now fail
  await deleteMyAccount.run(caller('u_plain'));
  assert.deepEqual(deletedUsers, ['u_plain']);
});

// ------------------------------------------------------------ 3. lapsed members stay lapsed

test('a lapsed member stays lapsed across nightly runs, with one email', async () => {
  store.set('membershipApplications/l', {
    userId: 'u_lapsed', email: 'lapsed@example.com', status: 'approved', stripeSubscriptionId: 'sub_gone',
    membership: { state: 'grace', graceEndsAt: ts(Date.now() - DAY) },
  });
  subscriptions.set('sub_gone', { id: 'sub_gone', customer: 'cus_x', status: 'canceled', items: { data: [] } });

  const states = [];
  for (let night = 0; night < 4; night++) {
    await reconcile();
    states.push(app('l').membership.state);
  }

  assert.deepEqual(states, ['expired', 'expired', 'expired', 'expired']);
  assert.equal(sent.filter((m) => /lapsed/.test(m.subject)).length, 1);
});

test('Life membership is not overwritten by an old subscription on the record', async () => {
  store.set('membershipApplications/life', {
    userId: 'u_life', email: 'life@example.com', status: 'approved', stripeSubscriptionId: 'sub_old_annual',
    membership: { state: 'complimentary', compReason: 'Life membership', currentPeriodEnd: null },
  });
  subscriptions.set('sub_old_annual', { id: 'sub_old_annual', customer: 'cus_x', status: 'canceled', items: { data: [] } });

  await reconcile();
  await reconcile();

  assert.equal(app('life').membership.state, 'complimentary');
  assert.deepEqual(sent, []);
});

test('drift is still repaired: Stripe active, Firestore past_due', async () => {
  const periodEnd = Math.floor((Date.now() + 200 * DAY) / 1000);
  store.set('membershipApplications/d', {
    userId: 'u_drift', status: 'approved', stripeSubscriptionId: 'sub_ok',
    membership: { state: 'past_due' },
  });
  subscriptions.set('sub_ok', { id: 'sub_ok', status: 'active', items: { data: [{ current_period_end: periodEnd }] } });

  await reconcile();

  const m = app('d').membership;
  assert.equal(m.state, 'active');
  assert.equal(m.currentPeriodEnd.toMillis(), periodEnd * 1000);
  assert.equal(m.graceEndsAt, undefined, 'only grace gets an end date');
});

// ------------------------------------------------------------ 4. grace always ends

test('a missed cancellation webhook gives grace an end date, and it then expires', async () => {
  store.set('membershipApplications/g', {
    userId: 'u_missed', email: 'missed@example.com', status: 'approved', stripeSubscriptionId: 'sub_cancelled',
    membership: { state: 'active' },
  });
  subscriptions.set('sub_cancelled', { id: 'sub_cancelled', status: 'canceled', items: { data: [] } });

  await reconcile();

  const m = app('g').membership;
  assert.equal(m.state, 'grace');
  const ends = m.graceEndsAt.toMillis();
  assert.ok(Math.abs(ends - (Date.now() + 30 * DAY)) < 60_000, 'grace ends 30 days out');

  // Thirty-one days later the same record expires.
  m.graceEndsAt = ts(Date.now() - 1);
  await reconcile();
  assert.equal(app('g').membership.state, 'expired');
});

test('grace already stored without an end date is given one', async () => {
  store.set('membershipApplications/old', {
    userId: 'u_old', status: 'approved', membership: { state: 'grace' },
  });

  await reconcile();

  const m = app('old').membership;
  assert.equal(m.state, 'grace');
  assert.ok(m.graceEndsAt.toMillis() > Date.now() + 29 * DAY);
});

test('subscription.updated reporting canceled starts grace with an end date, once', async () => {
  store.set('membershipApplications/w', {
    userId: 'u_web', status: 'approved', stripeCustomerId: 'cus_web',
    membership: { state: 'active', lastEventAt: ts(0) },
  });
  const sub = { id: 'sub_web', customer: 'cus_web', status: 'canceled', metadata: { uid: 'u_web', tier: 'family' }, items: { data: [] }, currency: 'usd' };

  await deliver('customer.subscription.updated', sub);
  const first = app('w').membership.graceEndsAt;
  assert.equal(app('w').membership.state, 'grace');
  assert.ok(first?.toMillis() > Date.now() + 29 * DAY, 'grace must have an end date');

  await deliver('customer.subscription.updated', sub);
  assert.equal(app('w').membership.graceEndsAt.toMillis(), first.toMillis(), 'a running grace period is not extended');
});

test('subscription.deleted still sets its own 30-day grace', async () => {
  store.set('membershipApplications/w', {
    userId: 'u_web', status: 'approved', stripeCustomerId: 'cus_web',
    membership: { state: 'active', lastEventAt: ts(0) },
  });
  await deliver('customer.subscription.deleted', { id: 'sub_web', customer: 'cus_web', status: 'canceled', metadata: { uid: 'u_web' } });
  const m = app('w').membership;
  assert.equal(m.state, 'grace');
  assert.ok(Math.abs(m.graceEndsAt.toMillis() - (Date.now() + 30 * DAY)) < 60_000);
});

// ------------------------------------------------------------ 5. Life receipts

const lifeSession = (overrides = {}) => ({
  id: 'cs_life', object: 'checkout.session', mode: 'payment', payment_status: 'paid',
  client_reference_id: 'u_life', customer: 'cus_life', payment_intent: 'pi_life',
  amount_total: 100000, currency: 'usd', metadata: { uid: 'u_life', tier: 'life' },
  customer_details: { email: 'life@example.com' }, ...overrides,
});

const freshMember = () => store.set('membershipApplications/life', {
  userId: 'u_life', email: 'life@example.com', status: 'approved', stripeCustomerId: 'cus_life',
});

test('a Life purchase is recorded and receipted exactly once', async () => {
  freshMember();

  await deliver('checkout.session.completed', lifeSession());
  // A second delivery for the same payment under a new event ID.
  await deliver('checkout.session.completed', lifeSession());

  assert.equal(app('life').membership.state, 'complimentary');
  const payment = store.get('payments/pi_life');
  assert.equal(payment.uid, 'u_life', 'the member must see it on their billing page');
  assert.equal(payment.amount, 100000);
  assert.equal(payment.status, 'paid');
  assert.equal(payment.receiptStatus, 'sent');

  assert.equal(sent.length, 1, 'exactly one receipt');
  assert.equal(sent[0].to, 'life@example.com');
  assert.match(sent[0].subject, /Life membership receipt/);
  assert.match(sent[0].html, /1,000\.00/);
  assert.match(sent[0].html, /pi_life/);
});

test('an annual checkout still sends nothing at checkout — invoice.paid receipts it', async () => {
  freshMember();
  await deliver('checkout.session.completed', lifeSession({
    mode: 'subscription', subscription: 'sub_annual', payment_intent: null, metadata: { uid: 'u_life', tier: 'family' },
  }));
  assert.equal(app('life').membership.state, 'active');
  assert.equal(store.get('payments/pi_life'), undefined);
  assert.deepEqual(sent, []);
});

test('a Life checkout that has not been paid is not recorded or receipted', async () => {
  freshMember();
  await deliver('checkout.session.completed', lifeSession({ payment_status: 'unpaid' }));
  assert.equal(store.get('payments/pi_life'), undefined);
  assert.deepEqual(sent, []);
});

// ------------------------------------------------------------ 6. no repeat purchase

const buy = (uid, tier = 'family') => createCheckoutSession.run({ ...caller(uid), data: { tier, currency: 'usd' } });
const member = (membership) => store.set('membershipApplications/m', {
  userId: 'u_mallory', status: 'approved', stripeCustomerId: 'cus_mallory', ...(membership ? { membership } : {}),
});

test('an active member is still refused with the same message', async () => {
  member({ state: 'active' });
  await assert.rejects(buy('u_mallory'), (err) =>
    err.code === 'already-exists' && err.message === 'This membership is already active.');
  assert.deepEqual(checkoutSessions, []);
});

test('a past_due member cannot start a second subscription', async () => {
  member({ state: 'past_due' });
  await rejectsWith(buy('u_mallory'), 'failed-precondition');
  assert.deepEqual(checkoutSessions, []);
});

test('a Life or grandfathered member cannot buy on top of it', async () => {
  member({ state: 'complimentary', compReason: 'Life membership' });
  await rejectsWith(buy('u_mallory'), 'already-exists');
  assert.deepEqual(checkoutSessions, []);
});

test('Stripe is believed over a lagging Firestore: a live subscription refuses', async () => {
  member({ state: 'expired' }); // webhook for the new subscription not yet processed
  subscriptions.set('sub_new', { id: 'sub_new', customer: 'cus_mallory', status: 'active' });
  await rejectsWith(buy('u_mallory'), 'already-exists');
  assert.deepEqual(checkoutSessions, []);
});

test('Stripe is believed over a lagging Firestore: a paid Life checkout refuses', async () => {
  member(null);
  stripeCheckouts.push({ id: 'cs_life', customer: 'cus_mallory', status: 'complete', payment_status: 'paid', metadata: { tier: 'life' } });
  await rejectsWith(buy('u_mallory', 'life'), 'already-exists');
  assert.deepEqual(checkoutSessions, []);
});

test('an open checkout is expired before a new one is made, so only one can be paid', async () => {
  member(null);
  stripeCheckouts.push({ id: 'cs_tab1', customer: 'cus_mallory', status: 'open', metadata: { tier: 'family' } });
  await buy('u_mallory');
  assert.equal(stripeCheckouts[0].status, 'expired');
  assert.equal(checkoutSessions.length, 1);
});

test('lapsed and grace members can still re-join', async () => {
  subscriptions.set('sub_old', { id: 'sub_old', customer: 'cus_mallory', status: 'canceled' });
  stripeCheckouts.push({ id: 'cs_old', customer: 'cus_mallory', status: 'complete', payment_status: 'paid', metadata: { tier: 'family' } });

  for (const state of ['expired', 'grace']) {
    member({ state });
    await buy('u_mallory');
  }
  assert.equal(checkoutSessions.length, 2);
});

// ------------------------------------------------------------ 7. past_due keeps access

const { readFileSync } = require('node:fs');
const access = require('../lib/lib/access.js');
const { projectMemberToDirectory } = require('../lib/directory.js');

async function withEnforcement(fn) {
  const before = process.env.ENFORCE_MEMBERSHIP_PAYMENT;
  process.env.ENFORCE_MEMBERSHIP_PAYMENT = 'true';
  try {
    await fn();
  } finally {
    if (before === undefined) delete process.env.ENFORCE_MEMBERSHIP_PAYMENT;
    else process.env.ENFORCE_MEMBERSHIP_PAYMENT = before;
  }
}

test('with payment enforced, access follows the runbook state by state', () => withEnforcement(() => {
  const expected = {
    active: true, past_due: true, grace: true, complimentary: true,
    none: false, canceled: false, expired: false, undefined: false,
  };
  for (const [state, allowed] of Object.entries(expected)) {
    const record = { status: 'approved', membership: state === 'undefined' ? undefined : { state } };
    assert.equal(access.hasMemberAccess(record), allowed, `state ${state}`);
  }
  assert.equal(access.hasMemberAccess({ status: 'pending', membership: { state: 'active' } }), false);
}));

test('a failed payment keeps the member in the directory while Stripe retries', () => withEnforcement(async () => {
  const project = (after) => projectMemberToDirectory.run({
    params: { docId: 'm' },
    data: { before: { data: () => undefined }, after: { data: () => after } },
  });
  const record = { userId: 'u_card', name: 'Card Declined', status: 'approved', privacyLevel: 'full' };

  await project({ ...record, membership: { state: 'past_due' } });
  assert.equal(store.get('memberIndex/u_card').access, true, 'directory access is kept');
  assert.ok(store.get('directory/u_card'), 'the member stays listed');

  await project({ ...record, membership: { state: 'expired' } });
  assert.equal(store.get('memberIndex/u_card').access, false, 'expired still loses access');
  assert.equal(store.get('directory/u_card'), undefined);
}));

test('the web copy of the access states matches the functions copy', () => {
  const web = readFileSync(require.resolve('../../web/src/lib/access.ts'), 'utf8');
  const list = web.match(/ACCESS_STATES[^=]*=\s*\[([^\]]*)\]/)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(list, access.ACCESS_STATES);
});
