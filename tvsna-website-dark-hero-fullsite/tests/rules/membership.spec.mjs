// Security rules for the "membership" database (firestore.membership.rules),
// and the memberUntil claim the legacy rules now accept for the directory.
//
// The rules-unit-testing helpers only address the (default) database, so the
// membership database is reached with the client SDK and the emulator's mock
// tokens, and seeded through the emulator's REST API as the owner. Each part
// uses its own project ID, so its rules cannot collide with firestore.spec.mjs
// running beside it.
//
// Run with:  npm --prefix tests/rules test   (needs Java 11+)

import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore,
  query, setDoc, updateDoc, where,
} from 'firebase/firestore';

const HOST = '127.0.0.1';
const PORT = 8080;
const PROJECT = 'vmsna-membership-rules';
const DB = 'membership';

const apps = [];
let n = 0;

/** A client for the membership database, signed in with the given token claims (or none). */
function client(token) {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'fake-api-key' }, `client-${++n}`);
  apps.push(app);
  const db = getFirestore(app, DB);
  connectFirestoreEmulator(db, HOST, PORT, token ? { mockUserToken: token } : undefined);
  return db;
}

const member = (uid, extra = {}) => client({ sub: uid, user_id: uid, email: `${uid}@example.com`, email_verified: true, ...extra });
const staff = () => member('committee', { admin: true });

function value(v) {
  if (v === null) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(x)])) } };
}

/** Write as the emulator's owner, which bypasses the rules. */
async function seed(path, data) {
  const res = await fetch(
    `http://${HOST}:${PORT}/v1/projects/${PROJECT}/databases/${DB}/documents/${path}`,
    {
      method: 'PATCH',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, value(v)])) }),
    },
  );
  if (!res.ok) throw new Error(`seed ${path}: ${res.status} ${await res.text()}`);
}

before(async () => {
  // initializeTestEnvironment loads rules into the (default) database only.
  // This endpoint loads them into the named one; a compile error fails here.
  const res = await fetch(`http://${HOST}:${PORT}/emulator/v1/projects/${PROJECT}/databases/${DB}:securityRules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rules: { files: [{ name: 'firestore.membership.rules', content: readFileSync(new URL('../../firestore.membership.rules', import.meta.url), 'utf8') }] },
    }),
  });
  const body = await res.json();
  const errors = (body.issues ?? []).filter((i) => i.severity === 'ERROR');
  if (!res.ok || errors.length) throw new Error(`loading membership rules: ${res.status} ${JSON.stringify(errors)}`);
});

after(async () => {
  await Promise.all(apps.map((a) => deleteApp(a)));
});

beforeEach(async () => {
  const res = await fetch(`http://${HOST}:${PORT}/emulator/v1/projects/${PROJECT}/databases/${DB}/documents`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`clear: ${res.status}`);
  await seed('accounts/alice', { householdId: 'h1', role: 'primary' });
  await seed('accounts/ravi', { householdId: 'h1', role: 'partner' });
  await seed('accounts/bob', { householdId: 'h2', role: 'primary' });
  await seed('households/h1', { primaryUid: 'alice', partnerUid: 'ravi' });
  await seed('households/h1/people/primary', { name: 'Alice', role: 'primary' });
  await seed('households/h2', { primaryUid: 'bob' });
  await seed('households/h2/people/primary', { name: 'Bob', role: 'primary' });
  await seed('applications/h1_2027', { householdId: 'h1', year: 2027, status: 'submitted' });
  await seed('applications/h2_2027', { householdId: 'h2', year: 2027, status: 'approved' });
  await seed('memberships/h2_2027', { householdId: 'h2', year: 2027, state: 'active' });
  await seed('payments/pi_h2', { householdId: 'h2', amount: 4000, status: 'paid' });
  await seed('activity/a1', { type: 'membership.paid', householdId: 'h2' });
  await seed('alerts/x1', { kind: 'payment-duplicate' });
  await seed('invites/k1', { email: 'legacy@example.com' });
  await seed('adminAudit/z1', { action: 'application.approved' });
  await seed('counters/memberNumber', { next: 1001 });
});

describe('membership database: a member reads their own household and nothing else', () => {
  it('rules are loaded for this database (an anonymous read is refused)', async () => {
    await assertFails(getDoc(doc(client(null), 'households/h1')));
  });

  it('own account, household and people', async () => {
    const db = member('alice');
    await assertSucceeds(getDoc(doc(db, 'accounts/alice')));
    await assertSucceeds(getDoc(doc(db, 'households/h1')));
    await assertSucceeds(getDoc(doc(db, 'households/h1/people/primary')));
  });

  it('the partner reads the same household', async () => {
    const db = member('ravi');
    await assertSucceeds(getDoc(doc(db, 'households/h1')));
    await assertSucceeds(getDocs(query(collection(db, 'applications'), where('householdId', '==', 'h1'))));
  });

  it('not another household, its people, account or records', async () => {
    const db = member('alice');
    await assertFails(getDoc(doc(db, 'accounts/bob')));
    await assertFails(getDoc(doc(db, 'households/h2')));
    await assertFails(getDoc(doc(db, 'households/h2/people/primary')));
    await assertFails(getDoc(doc(db, 'applications/h2_2027')));
    await assertFails(getDoc(doc(db, 'memberships/h2_2027')));
    await assertFails(getDoc(doc(db, 'payments/pi_h2')));
  });

  it('a query must ask for its own household', async () => {
    const db = member('bob');
    await assertSucceeds(getDocs(query(collection(db, 'payments'), where('householdId', '==', 'h2'))));
    await assertSucceeds(getDocs(query(collection(db, 'memberships'), where('householdId', '==', 'h2'))));
    await assertFails(getDocs(collection(db, 'payments')));
    await assertFails(getDocs(query(collection(db, 'applications'), where('householdId', '==', 'h1'))));
  });

  it('someone signed in with no household reads nothing', async () => {
    const db = member('stranger');
    await assertFails(getDoc(doc(db, 'households/h1')));
    await assertFails(getDocs(query(collection(db, 'applications'), where('householdId', '==', 'h1'))));
  });

  it('staff records are closed to members', async () => {
    const db = member('alice');
    for (const path of ['activity/a1', 'alerts/x1', 'invites/k1', 'adminAudit/z1', 'counters/memberNumber']) {
      await assertFails(getDoc(doc(db, path)));
    }
  });
});

describe('membership database: nobody writes from the browser', () => {
  it('a member cannot approve, pay for, or extend their own membership', async () => {
    const db = member('alice');
    await assertFails(updateDoc(doc(db, 'applications/h1_2027'), { status: 'approved' }));
    await assertFails(setDoc(doc(db, 'memberships/h1_2027'), { householdId: 'h1', state: 'active' }));
    await assertFails(setDoc(doc(db, 'payments/pi_fake'), { householdId: 'h1', status: 'paid' }));
    await assertFails(updateDoc(doc(db, 'accounts/alice'), { householdId: 'h2' }));
    await assertFails(setDoc(doc(db, 'accounts/newcomer'), { householdId: 'h2', role: 'partner' }));
    await assertFails(updateDoc(doc(db, 'households/h1'), { memberNumber: 1 }));
  });

  it('nor can an administrator, whose changes go through the audited functions', async () => {
    const db = staff();
    await assertFails(updateDoc(doc(db, 'applications/h1_2027'), { status: 'approved' }));
    await assertFails(setDoc(doc(db, 'memberships/h1_2027'), { householdId: 'h1', state: 'complimentary' }));
  });
});

describe('membership database: administrators read everything', () => {
  it('all households and records, and the staff collections except counters', async () => {
    const db = staff();
    await assertSucceeds(getDoc(doc(db, 'households/h1')));
    await assertSucceeds(getDocs(collection(db, 'applications')));
    await assertSucceeds(getDocs(collection(db, 'payments')));
    for (const path of ['activity/a1', 'alerts/x1', 'invites/k1', 'adminAudit/z1']) {
      await assertSucceeds(getDoc(doc(db, path)));
    }
    await assertFails(getDoc(doc(db, 'counters/memberNumber')));
  });

  it('an admin claim set to anything but true is not an admin', async () => {
    await assertFails(getDocs(collection(member('mallory', { admin: 'true' }), 'applications')));
  });
});

// ------------------------------------------------------------- legacy rules

describe('legacy directory: the memberUntil claim opens it until the date passes', () => {
  let legacy;

  before(async () => {
    legacy = await initializeTestEnvironment({
      projectId: 'vmsna-legacy-claim',
      firestore: { rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8'), host: HOST, port: PORT },
    });
    await legacy.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'directory/someone'), { name: 'Someone', privacyLevel: 'full' });
    });
  });

  after(async () => { await legacy?.cleanup(); });

  const as = (claims) =>
    legacy.authenticatedContext('v2member', { email: 'v2member@example.com', email_verified: true, ...claims }).firestore();

  it('a future memberUntil reads the directory', async () => {
    await assertSucceeds(getDoc(doc(as({ memberUntil: Date.now() + 86_400_000 }), 'directory/someone')));
  });

  it('a past memberUntil, a non-number, or none does not', async () => {
    await assertFails(getDoc(doc(as({ memberUntil: Date.now() - 1000 }), 'directory/someone')));
    await assertFails(getDoc(doc(as({ memberUntil: '9999999999999' }), 'directory/someone')));
    await assertFails(getDoc(doc(as({}), 'directory/someone')));
  });

  it('the claim does not open anything else in the legacy database', async () => {
    const db = as({ memberUntil: Date.now() + 86_400_000 });
    await assertFails(getDocs(collection(db, 'membershipApplications')));
    await assertFails(getDoc(doc(db, 'payments/anything')));
  });
});
