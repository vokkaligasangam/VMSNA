// Firestore security rules tests.
//
// These exist because every one of the holes they check was previously written,
// commented and shipped wrong — the old rules carried the comment "only admins
// can read" directly above a rule granting read access to every signed-in user.
//
// Run with:  npm --prefix tests/rules install
//            firebase emulators:exec --only firestore,storage "node --test tests/rules"
// Requires Java 11+ (the emulators are Java processes). Storage rules are
// tested separately in storage.spec.mjs.

import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection, deleteDoc, doc, getDoc, getDocs, query,
  setDoc, updateDoc, where, serverTimestamp, Timestamp,
} from 'firebase/firestore';

const PROJECT_ID = 'vmsna-rules-test';
const ADMIN = 'raghuraja@gmail.com';

let testEnv;

const asMember = (uid, email) =>
  testEnv.authenticatedContext(uid, { email, email_verified: true }).firestore();
const asAnon = () => testEnv.unauthenticatedContext().firestore();

function application(uid, overrides = {}) {
  return {
    userId: uid,
    name: 'Test Member',
    email: `${uid}@example.com`,
    status: 'pending',
    adminNotified: false,
    privacyLevel: 'full',
    ...overrides,
  };
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  });
});

after(async () => { await testEnv?.cleanup(); });

describe('membershipApplications', () => {
  it('lets an applicant create their own pending application', async () => {
    const db = asMember('alice', 'alice@example.com');
    await assertSucceeds(setDoc(doc(db, 'membershipApplications/alice'), application('alice')));
  });

  it('accepts a known membership tier and refuses an invented one', async () => {
    await assertSucceeds(setDoc(doc(asMember('tara', 'tara@example.com'), 'membershipApplications/tara'),
      application('tara', { tier: 'family' })));
    await assertFails(setDoc(doc(asMember('tom', 'tom@example.com'), 'membershipApplications/tom'),
      application('tom', { tier: 'platinum' })));
  });

  it('refuses an application that is approved at birth', async () => {
    const db = asMember('mallory', 'mallory@example.com');
    await assertFails(setDoc(
      doc(db, 'membershipApplications/mallory'),
      application('mallory', { status: 'approved' }),
    ));
  });

  // update() already refused these; create() did not, so an applicant could
  // be born holding another member's Stripe customer or a paid-up membership.
  it('refuses an application created with payment or review fields', async () => {
    const db = asMember('mallory', 'mallory@example.com');
    for (const planted of [
      { stripeCustomerId: 'cus_victim' },
      { stripeSubscriptionId: 'sub_victim' },
      { membership: { state: 'complimentary' } },
      { approvedBy: ADMIN },
      { adminNotified: true },
    ]) {
      await assertFails(setDoc(doc(db, 'membershipApplications/mallory'), application('mallory', planted)));
    }
  });

  it('accepts every field the join form sends', async () => {
    const db = asMember('jo', 'jo@example.com');
    await assertSucceeds(setDoc(doc(db, 'membershipApplications/jo'), application('jo', {
      nativePlaceSelf: 'Erode', spouseName: 'S', nativePlaceSpouse: 'Salem', spouseEmail: 's@example.com',
      childrenDetails: '', street: '1 Main St', city: 'Austin', state: 'TX', country: 'US', zip: '78701',
      phone: '', spousePhone: '', profession: '', profileUrl: '', spouseProfession: '', spouseProfileUrl: '',
      tier: 'family', submittedAt: serverTimestamp(),
    })));
  });

  it('refuses an application created on someone else behalf', async () => {
    const db = asMember('mallory', 'mallory@example.com');
    await assertFails(setDoc(doc(db, 'membershipApplications/x'), application('alice')));
  });

  // The hole that mattered most: nothing stopped a pending member writing
  // status = 'approved' and granting themselves the member directory.
  it('refuses a member promoting themselves to approved', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'membershipApplications/bob'), application('bob'));
    });
    const db = asMember('bob', 'bob@example.com');
    await assertFails(updateDoc(doc(db, 'membershipApplications/bob'), { status: 'approved' }));
  });

  it('refuses a member editing the review fields', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertFails(updateDoc(doc(db, 'membershipApplications/bob'), { adminNotified: true }));
    await assertFails(updateDoc(doc(db, 'membershipApplications/bob'), { approvedBy: ADMIN }));
  });

  it('lets a member edit their own profile fields', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertSucceeds(updateDoc(doc(db, 'membershipApplications/bob'), {
      phone: '+1 555 0100', profession: 'Teacher', privacyLevel: 'limited',
    }));
  });

  it('lets an admin change status but not profile fields', async () => {
    const db = asMember('admin1', ADMIN);
    await assertSucceeds(updateDoc(doc(db, 'membershipApplications/bob'), { status: 'approved' }));
    await assertFails(updateDoc(doc(db, 'membershipApplications/bob'), { name: 'Renamed' }));
  });

  it('refuses reading another member pending application', async () => {
    const db = asMember('alice', 'alice@example.com');
    await assertFails(getDoc(doc(db, 'membershipApplications/carol')));
  });

  it('refuses an unauthenticated read', async () => {
    await assertFails(getDoc(doc(asAnon(), 'membershipApplications/bob')));
  });

  // Guards the live member directory: if this query stops being provable,
  // every non-admin sees an empty directory.
  it('allows the approved-only directory query for a signed-in member', async () => {
    const db = asMember('alice', 'alice@example.com');
    await assertSucceeds(getDocs(query(
      collection(db, 'membershipApplications'), where('status', '==', 'approved'),
    )));
  });

  it('refuses an unfiltered listing of all applications', async () => {
    const db = asMember('alice', 'alice@example.com');
    await assertFails(getDocs(collection(db, 'membershipApplications')));
  });
});

describe('helpRequests — welfare data', () => {
  const valid = {
    name: 'Anon Applicant',
    email: 'help@example.com',
    requestType: 'Medical',
    status: 'pending',
    summary: 'Assistance request',
  };

  it('accepts a well-formed anonymous submission', async () => {
    await assertSucceeds(setDoc(doc(asAnon(), 'helpRequests/r1'), valid));
  });

  it('refuses a submission with an unknown request type', async () => {
    await assertFails(setDoc(doc(asAnon(), 'helpRequests/r2'), { ...valid, requestType: 'Spam' }));
  });

  it('refuses a submission that is not pending', async () => {
    await assertFails(setDoc(doc(asAnon(), 'helpRequests/r3'), { ...valid, status: 'approved' }));
  });

  // Previously readable by every signed-in member. These are medical and
  // employment hardship disclosures.
  it('refuses a member reading welfare requests', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertFails(getDoc(doc(db, 'helpRequests/r1')));
    await assertFails(getDocs(collection(db, 'helpRequests')));
  });

  it('lets an admin read them', async () => {
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'helpRequests/r1')));
  });

  it('refuses deletion by anyone, including an admin', async () => {
    await assertFails(deleteDoc(doc(asMember('bob', 'bob@example.com'), 'helpRequests/r1')));
    await assertFails(deleteDoc(doc(asMember('admin1', ADMIN), 'helpRequests/r1')));
  });
});

describe('betaFeedback — beta-site Feedback tab', () => {
  const valid = () => ({
    type: 'Bug',
    comment: 'The menu covers the title on my phone.',
    page: '/events/',
    viewport: '390x844',
    userAgent: 'test',
    rating: 3,
    status: 'new',
    submittedAt: serverTimestamp(),
  });

  it('accepts an anonymous note', async () => {
    await assertSucceeds(setDoc(doc(asAnon(), 'betaFeedback/f1'), valid()));
  });

  it('accepts an optional name and email', async () => {
    await assertSucceeds(
      setDoc(doc(asAnon(), 'betaFeedback/f2'), { ...valid(), name: 'Reviewer', email: 'r@example.com' }),
    );
  });

  it('refuses an unknown type, an empty comment, or a bad rating', async () => {
    await assertFails(setDoc(doc(asAnon(), 'betaFeedback/f3'), { ...valid(), type: 'Spam' }));
    await assertFails(setDoc(doc(asAnon(), 'betaFeedback/f4'), { ...valid(), comment: '' }));
    await assertFails(setDoc(doc(asAnon(), 'betaFeedback/f5'), { ...valid(), rating: 9 }));
  });

  it('refuses extra fields and a status other than new', async () => {
    await assertFails(setDoc(doc(asAnon(), 'betaFeedback/f6'), { ...valid(), issueNumber: 1 }));
    await assertFails(setDoc(doc(asAnon(), 'betaFeedback/f7'), { ...valid(), status: 'fixed' }));
  });

  it('refuses a comment over 2000 characters', async () => {
    await assertFails(setDoc(doc(asAnon(), 'betaFeedback/f8'), { ...valid(), comment: 'x'.repeat(2001) }));
  });

  it('refuses a member reading feedback, and lets an admin read it', async () => {
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'betaFeedback/f1')));
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'betaFeedback/f1')));
  });
});

describe('contactMessages', () => {
  const valid = {
    name: 'Visitor', email: 'v@example.com',
    subject: 'Hello', message: 'Question', status: 'unread',
  };

  it('accepts an anonymous message', async () => {
    await assertSucceeds(setDoc(doc(asAnon(), 'contactMessages/m1'), valid));
  });

  it('refuses a member reading messages', async () => {
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'contactMessages/m1')));
  });

  it('lets an admin read them', async () => {
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'contactMessages/m1')));
  });
});

describe('directory — the privacy-filtered projection', () => {
  before(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      // Written only by Cloud Functions in production.
      await setDoc(doc(db, 'directory/bob'), { uid: 'bob', name: 'Bob', state: 'TX', privacyLevel: 'full' });
      await setDoc(doc(db, 'directory/lakshmi'), { uid: 'lakshmi', name: 'Lakshmi', state: 'CA', privacyLevel: 'limited' });
      await setDoc(doc(db, 'memberIndex/bob'), { status: 'approved', access: true });
      await setDoc(doc(db, 'memberIndex/dana'), { status: 'pending', access: false });
    });
  });

  it('lets an approved member read and list the directory', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertSucceeds(getDoc(doc(db, 'directory/lakshmi')));
    await assertSucceeds(getDocs(collection(db, 'directory')));
  });

  it('refuses a member whose access flag is false', async () => {
    const db = asMember('dana', 'dana@example.com');
    await assertFails(getDocs(collection(db, 'directory')));
  });

  it('refuses a member with no index entry at all', async () => {
    const db = asMember('stranger', 'stranger@example.com');
    await assertFails(getDocs(collection(db, 'directory')));
  });

  it('refuses an unauthenticated read', async () => {
    await assertFails(getDocs(collection(asAnon(), 'directory')));
  });

  it('lets an admin read it', async () => {
    await assertSucceeds(getDocs(collection(asMember('admin1', ADMIN), 'directory')));
  });

  // The projection is the security boundary; a client that could write to it
  // could publish fields a member asked us to withhold.
  it('refuses every client write, including from an admin', async () => {
    await assertFails(setDoc(doc(asMember('bob', 'bob@example.com'), 'directory/bob'), { name: 'x' }));
    await assertFails(setDoc(doc(asMember('admin1', ADMIN), 'directory/bob'), { name: 'x' }));
    await assertFails(deleteDoc(doc(asMember('admin1', ADMIN), 'directory/bob')));
  });
});

describe('memberIndex — the access oracle', () => {
  it('lets a member read their own entry', async () => {
    await assertSucceeds(getDoc(doc(asMember('bob', 'bob@example.com'), 'memberIndex/bob')));
  });

  it('refuses reading someone else entry', async () => {
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'memberIndex/dana')));
  });

  // Writable memberIndex would mean self-granting directory access.
  it('refuses every client write', async () => {
    await assertFails(setDoc(doc(asMember('dana', 'dana@example.com'), 'memberIndex/dana'), { access: true }));
    await assertFails(setDoc(doc(asMember('admin1', ADMIN), 'memberIndex/dana'), { access: true }));
  });
});

describe('admin identity', () => {
  // A claim-only admin, with no entry on the legacy email list.
  const asClaimAdmin = () =>
    testEnv
      .authenticatedContext('claimadmin', {
        email: 'newadmin@example.com',
        email_verified: true,
        admin: true,
      })
      .firestore();

  const asSuper = () =>
    testEnv
      .authenticatedContext('superadmin', {
        email: 'super@example.com',
        email_verified: true,
        admin: true,
        superAdmin: true,
      })
      .firestore();

  before(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'roles/claimadmin'), {
        admin: true,
        superAdmin: false,
        email: 'newadmin@example.com',
      });
      await setDoc(doc(ctx.firestore(), 'adminAudit/a1'), { action: 'role.grant', by: 'super@example.com' });
    });
  });

  // The whole point of the migration: admin access without being on the list.
  it('accepts the claim alone, with no legacy email entry', async () => {
    await assertSucceeds(getDoc(doc(asClaimAdmin(), 'helpRequests/r1')));
  });

  it('still accepts the legacy email list during the dual-accept window', async () => {
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'helpRequests/r1')));
  });

  it('refuses an ordinary member', async () => {
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'helpRequests/r1')));
  });

  // Writable roles would mean self-granting admin.
  it('refuses every client write to roles', async () => {
    await assertFails(setDoc(doc(asMember('bob', 'bob@example.com'), 'roles/bob'), { admin: true }));
    await assertFails(setDoc(doc(asClaimAdmin(), 'roles/claimadmin'), { superAdmin: true }));
    await assertFails(setDoc(doc(asSuper(), 'roles/bob'), { admin: true }));
  });

  it('lets a member read their own role but not anyone else', async () => {
    const db = asClaimAdmin();
    await assertSucceeds(getDoc(doc(db, 'roles/claimadmin')));
    await assertFails(getDoc(doc(db, 'roles/superadmin')));
  });

  it('lets a super administrator read the whole roster', async () => {
    await assertSucceeds(getDocs(collection(asSuper(), 'roles')));
  });

  it('refuses a plain admin listing the roster', async () => {
    await assertFails(getDocs(collection(asClaimAdmin(), 'roles')));
  });

  it('keeps the audit log readable by admins and writable by nobody', async () => {
    await assertSucceeds(getDoc(doc(asClaimAdmin(), 'adminAudit/a1')));
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'adminAudit/a1')));
    await assertFails(setDoc(doc(asSuper(), 'adminAudit/a2'), { action: 'forged' }));
  });
});

describe('payments and Stripe records', () => {
  before(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'payments/in_1'), { uid: 'bob', amount: 7500, currency: 'usd', status: 'paid' });
      await setDoc(doc(db, 'payments/in_2'), { uid: 'carol', amount: 4000, currency: 'usd', status: 'paid' });
      await setDoc(doc(db, 'donations/cs_1'), { uid: null, amount: 5000, currency: 'usd' });
      await setDoc(doc(db, 'stripeEvents/evt_1'), { type: 'invoice.paid' });
      await setDoc(doc(db, 'stripeEventFailures/evt_2'), { type: 'invoice.paid', attempts: 3 });
    });
  });

  it('lets a member read their own payment but not another member’s', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertSucceeds(getDoc(doc(db, 'payments/in_1')));
    await assertFails(getDoc(doc(db, 'payments/in_2')));
  });

  // A writable payments collection would mean self-granting a membership.
  it('refuses every client write to payments', async () => {
    await assertFails(setDoc(doc(asMember('bob', 'bob@example.com'), 'payments/in_3'), { uid: 'bob', amount: 1 }));
    await assertFails(setDoc(doc(asMember('admin1', ADMIN), 'payments/in_3'), { uid: 'bob', amount: 1 }));
  });

  it('keeps donations admin-only, since they may be anonymous', async () => {
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'donations/cs_1')));
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'donations/cs_1')));
  });

  // The idempotency ledger is what stops a replayed webhook being processed
  // twice; no client has any business touching it.
  it('hides the webhook ledger from everyone, including admins', async () => {
    await assertFails(getDoc(doc(asMember('admin1', ADMIN), 'stripeEvents/evt_1')));
    await assertFails(setDoc(doc(asMember('admin1', ADMIN), 'stripeEvents/evt_3'), { type: 'forged' }));
  });

  it('lets admins see webhook failures but not write them', async () => {
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'stripeEventFailures/evt_2')));
    await assertFails(setDoc(doc(asMember('admin1', ADMIN), 'stripeEventFailures/evt_4'), { attempts: 1 }));
  });

  // Payment standing is written only by the webhook and the reconciler.
  it('refuses a member writing their own membership state', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertFails(
      updateDoc(doc(db, 'membershipApplications/bob'), { membership: { state: 'active' } }),
    );
    await assertFails(updateDoc(doc(db, 'membershipApplications/bob'), { stripeCustomerId: 'cus_forged' }));
  });

  it('refuses even an admin writing membership state directly', async () => {
    await assertFails(
      updateDoc(doc(asMember('admin1', ADMIN), 'membershipApplications/bob'), {
        membership: { state: 'active' },
      }),
    );
  });
});

describe('collections with no client access', () => {
  it('refuses reads of the unused members collection', async () => {
    await assertFails(getDoc(doc(asMember('bob', 'bob@example.com'), 'members/bob')));
  });

  it('keeps donations and their receipt ledger admin-read, function-write', async () => {
    const member = asMember('bob', 'bob@example.com');
    await assertFails(getDoc(doc(member, 'donations/d1')));
    await assertFails(setDoc(doc(member, 'donations/d1'), { amount: 100 }));
    await assertFails(getDoc(doc(member, 'donationReceipts/pi_1')));
    await assertFails(setDoc(doc(asAnon(), 'donationReceipts/pi_1'), { claimedAt: 1 }));
    await assertFails(setDoc(doc(asMember('admin1', ADMIN), 'donationReceipts/pi_1'), { claimedAt: 1 }));
    await assertSucceeds(getDoc(doc(asMember('admin1', ADMIN), 'donationReceipts/pi_1')));
  });

  it('refuses anything outside the declared collections', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertFails(getDoc(doc(db, 'somethingElse/x')));
    await assertFails(setDoc(doc(db, 'somethingElse/x'), { a: 1 }));
  });
});

describe('albums and photos — admin-managed media', () => {
  const ADMIN_UID = 'admin1';
  const asAdmin = () => asMember(ADMIN_UID, ADMIN);
  const URL_OK = 'https://firebasestorage.googleapis.com/v0/b/x/o/albums%2Fa%2Fp%2Ffull.jpg?alt=media&token=t';

  function album(overrides = {}) {
    return {
      title: 'Sankranti 2027',
      date: Timestamp.fromDate(new Date('2027-01-16T00:00:00Z')),
      location: 'Dallas, Texas',
      chapter: 'South',
      summary: 'Harvest gathering.',
      status: 'draft',
      photoCount: 0,
      createdBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedBy: ADMIN_UID,
      updatedAt: serverTimestamp(),
      ...overrides,
    };
  }

  function photo(albumId, photoId, overrides = {}) {
    return {
      path: `albums/${albumId}/${photoId}/full.jpg`,
      thumbPath: `albums/${albumId}/${photoId}/thumb.jpg`,
      url: URL_OK,
      thumbUrl: URL_OK,
      width: 2000,
      height: 1333,
      order: 1,
      uploadedBy: ADMIN_UID,
      uploadedAt: serverTimestamp(),
      ...overrides,
    };
  }

  before(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const fixed = { createdAt: Timestamp.now(), updatedAt: Timestamp.now() };
      await setDoc(doc(db, 'albums/pub'), { ...album(), ...fixed, status: 'published' });
      await setDoc(doc(db, 'albums/drf'), { ...album(), ...fixed });
      await setDoc(doc(db, 'albums/pub/photos/p1'), { ...photo('pub', 'p1'), uploadedAt: Timestamp.now() });
      await setDoc(doc(db, 'albums/drf/photos/p2'), { ...photo('drf', 'p2'), uploadedAt: Timestamp.now() });
    });
  });

  it('lets an admin create a draft album', async () => {
    await assertSucceeds(setDoc(doc(asAdmin(), 'albums/new1'), album()));
  });

  it('refuses a member creating an album', async () => {
    await assertFails(setDoc(doc(asMember('bob', 'bob@example.com'), 'albums/new2'),
      album({ createdBy: 'bob', updatedBy: 'bob' })));
  });

  it('refuses bad album fields', async () => {
    await assertFails(setDoc(doc(asAdmin(), 'albums/b1'), album({ status: 'live' })));
    await assertFails(setDoc(doc(asAdmin(), 'albums/b2'), album({ photoCount: -1 })));
    await assertFails(setDoc(doc(asAdmin(), 'albums/b3'), album({ coverUrl: 'https://evil.example/x.jpg' })));
    await assertFails(setDoc(doc(asAdmin(), 'albums/b4'), album({ extra: 1 })));
  });

  it('shows the public published albums and their photos, never drafts', async () => {
    await assertSucceeds(getDoc(doc(asAnon(), 'albums/pub')));
    await assertFails(getDoc(doc(asAnon(), 'albums/drf')));
    await assertSucceeds(getDocs(collection(asAnon(), 'albums/pub/photos')));
    await assertFails(getDocs(collection(asAnon(), 'albums/drf/photos')));
    await assertSucceeds(getDocs(query(collection(asAnon(), 'albums'), where('status', '==', 'published'))));
    await assertFails(getDocs(collection(asAnon(), 'albums')));
  });

  it('lets an admin add a photo, but only one that points into the album tree', async () => {
    await assertSucceeds(setDoc(doc(asAdmin(), 'albums/drf/photos/p3'), photo('drf', 'p3')));
    await assertFails(setDoc(doc(asAdmin(), 'albums/drf/photos/p4'),
      photo('drf', 'p4', { path: 'private/secret.jpg' })));
    await assertFails(setDoc(doc(asAdmin(), 'albums/drf/photos/p5'),
      photo('drf', 'p5', { url: 'https://evil.example/x.jpg' })));
    await assertFails(setDoc(doc(asMember('bob', 'bob@example.com'), 'albums/pub/photos/p6'),
      photo('pub', 'p6', { uploadedBy: 'bob' })));
  });

  it('lets an admin edit a caption but not swap the files', async () => {
    await assertSucceeds(updateDoc(doc(asAdmin(), 'albums/pub/photos/p1'), { caption: 'Kolam contest' }));
    await assertFails(updateDoc(doc(asAdmin(), 'albums/pub/photos/p1'), {
      path: 'albums/pub/other/full.jpg',
    }));
  });

  it('deletes only draft albums', async () => {
    await assertFails(deleteDoc(doc(asAdmin(), 'albums/pub')));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'albums/gone'), {
        ...album(), createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
      });
    });
    await assertSucceeds(deleteDoc(doc(asAdmin(), 'albums/gone')));
  });
});

describe('events — admin-managed', () => {
  const ADMIN_UID = 'admin1';
  const asAdmin = () => asMember(ADMIN_UID, ADMIN);

  function event(overrides = {}) {
    return {
      title: 'Sankranti gathering',
      start: Timestamp.fromDate(new Date('2027-01-16T00:00:00Z')),
      location: 'Dallas, Texas',
      description: "Ellu-bella, sugarcane and the children's programme.",
      chapter: 'South',
      status: 'draft',
      createdBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedBy: ADMIN_UID,
      updatedAt: serverTimestamp(),
      ...overrides,
    };
  }

  before(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const base = { ...event(), createdAt: Timestamp.now(), updatedAt: Timestamp.now() };
      await setDoc(doc(db, 'events/pub'), { ...base, status: 'published' });
      await setDoc(doc(db, 'events/can'), { ...base, status: 'cancelled' });
      await setDoc(doc(db, 'events/drf'), { ...base, status: 'draft' });
    });
  });

  it('lets an admin create a draft', async () => {
    await assertSucceeds(setDoc(doc(asAdmin(), 'events/new1'), event()));
  });

  it('refuses a non-admin creating an event', async () => {
    const db = asMember('bob', 'bob@example.com');
    await assertFails(setDoc(doc(db, 'events/new2'), event({ createdBy: 'bob', updatedBy: 'bob' })));
  });

  it('refuses an admin attributing the event to someone else', async () => {
    await assertFails(setDoc(doc(asAdmin(), 'events/new3'), event({ createdBy: 'someone' })));
  });

  it('refuses unknown fields and bad values', async () => {
    await assertFails(setDoc(doc(asAdmin(), 'events/b1'), event({ extra: true })));
    await assertFails(setDoc(doc(asAdmin(), 'events/b2'), event({ status: 'live' })));
    await assertFails(setDoc(doc(asAdmin(), 'events/b3'), event({ title: '' })));
    await assertFails(setDoc(doc(asAdmin(), 'events/b4'), event({ registrationUrl: 'javascript:alert(1)' })));
    await assertFails(setDoc(doc(asAdmin(), 'events/b5'), event({
      end: Timestamp.fromDate(new Date('2027-01-15T00:00:00Z')),
    })));
  });

  it('accepts a recap album id, but nothing that is not an id', async () => {
    await assertSucceeds(setDoc(doc(asAdmin(), 'events/al1'), event({ albumId: 'AbC123_-x' })));
    await assertFails(setDoc(doc(asAdmin(), 'events/al2'), event({ albumId: '../albums/x' })));
    await assertFails(setDoc(doc(asAdmin(), 'events/al3'), event({ albumId: 42 })));
  });

  it('lets the public read published and cancelled events, but not drafts', async () => {
    await assertSucceeds(getDoc(doc(asAnon(), 'events/pub')));
    await assertSucceeds(getDoc(doc(asAnon(), 'events/can')));
    await assertFails(getDoc(doc(asAnon(), 'events/drf')));
  });

  it('allows the public listing query only when it filters out drafts', async () => {
    await assertSucceeds(getDocs(query(collection(asAnon(), 'events'),
      where('status', 'in', ['published', 'cancelled']))));
    await assertFails(getDocs(collection(asAnon(), 'events')));
  });

  it('lets an admin publish and cancel, keeping the original author', async () => {
    const db = asAdmin();
    await assertSucceeds(updateDoc(doc(db, 'events/drf'), {
      status: 'published', updatedBy: ADMIN_UID, updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(db, 'events/drf'), {
      status: 'cancelled', updatedBy: ADMIN_UID, updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(db, 'events/drf'), {
      createdBy: 'someone', updatedBy: ADMIN_UID, updatedAt: serverTimestamp(),
    }));
  });

  it('refuses a member editing a published event', async () => {
    await assertFails(updateDoc(doc(asMember('bob', 'bob@example.com'), 'events/pub'), {
      title: 'Hijacked', updatedBy: 'bob', updatedAt: serverTimestamp(),
    }));
  });

  it('lets the public find the event linked to an album', async () => {
    await assertSucceeds(getDocs(query(collection(asAnon(), 'events'),
      where('albumId', '==', 'AbC123_-x'), where('status', 'in', ['published', 'cancelled']))));
  });

  it('lets an admin delete only drafts', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'events/drf2'), {
        ...event(), createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
      });
    });
    await assertSucceeds(deleteDoc(doc(asAdmin(), 'events/drf2')));
    await assertFails(deleteDoc(doc(asAdmin(), 'events/pub')));
  });
});
