/**
 * Registration: the household, its people, and one application per year.
 *
 * The browser never writes to the membership database. Each step here is
 * called through a callable function (api.ts) and runs as a transaction, so
 * two tabs, a double click or a retry cannot leave half a registration.
 *
 * The flow (plan: "approve, then pay"):
 *   saveDraft   -> applications/{hid}_{year} status "draft"
 *   submit      -> "submitted", for the committee; or "approved" at once for
 *                  a legacy member the committee already approved (an invite)
 *                  or a household renewing in good standing
 *   decide      -> "approved" or "rejected" (review.ts)
 *   checkout    -> pay (payments.ts); the webhook writes the membership
 *
 * Everything takes its database and clock as arguments so the emulator tests
 * (functions/test/emulator) drive the same code the functions run.
 */
import * as logger from "firebase-functions/logger";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import {
  TIERS,
  applicationId,
  isTier,
  membershipYear,
  ACCESS_STATES,
  type Tier,
} from "./config.js";
import { missingForSubmit, normalizeDraft, type Draft, type Person, type Child } from "./schema.js";
import { queueEmail } from "./email.js";
import {
  MembershipError,
  emailKey,
  logActivity,
  requireVerified,
  type Caller,
} from "./store.js";

type Db = FirebaseFirestore.Firestore;
type Tx = FirebaseFirestore.Transaction;
type Data = FirebaseFirestore.DocumentData;

/** Bumped when the wording of a consent on the form changes, so each record says which text was agreed to. */
export const CONSENT_VERSION = "2026-12";

/** Application states that still belong to the applicant (they may edit or withdraw). */
const OPEN_STATES = ["draft", "withdrawn"];

/**
 * An application can be withdrawn and sent again. Each sending tells the
 * applicant and the committee, up to this many times a year; after that the
 * application still goes through, without the emails.
 */
const SUBMISSION_EMAILS = 5;

function blankPerson(): Person {
  return { name: "", email: "", phone: "", profession: "", profileUrl: "", nativePlace: "" };
}

/** Read a household's people back into the shape of a draft. */
async function readPeople(
  db: Db,
  householdId: string,
  tx?: Tx,
): Promise<{ primary: Person; partner: Person | null; children: Child[]; childIds: string[] }> {
  const ref = db.collection("households").doc(householdId).collection("people");
  const snap = tx ? await tx.get(ref) : await ref.get();
  let primary = blankPerson();
  let partner: Person | null = null;
  const children: { order: number; child: Child; id: string }[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    if (doc.id === "primary") primary = personFrom(d);
    else if (doc.id === "partner") partner = personFrom(d);
    else if (doc.id.startsWith("child-")) {
      children.push({
        order: Number(doc.id.slice(6)) || 0,
        child: { firstName: String(d.firstName ?? ""), birthYear: Number(d.birthYear) },
        id: doc.id,
      });
    }
  }
  children.sort((a, b) => a.order - b.order);
  return { primary, partner, children: children.map((c) => c.child), childIds: children.map((c) => c.id) };
}

function personFrom(d: Data): Person {
  return {
    name: String(d.name ?? ""),
    email: String(d.email ?? ""),
    phone: String(d.phone ?? ""),
    profession: String(d.profession ?? ""),
    profileUrl: String(d.profileUrl ?? ""),
    nativePlace: String(d.nativePlace ?? ""),
  };
}

/** The household as a draft, for submit and for the form to reload. */
export async function readDraft(db: Db, householdId: string, tier: Tier | null, tx?: Tx): Promise<Draft> {
  const ref = db.collection("households").doc(householdId);
  const household = tx ? await tx.get(ref) : await ref.get();
  const people = await readPeople(db, householdId, tx);
  const h = household.data() ?? {};
  return {
    tier,
    primary: people.primary,
    partner: people.partner,
    children: people.children,
    address: {
      line1: String(h.address?.line1 ?? ""),
      line2: String(h.address?.line2 ?? ""),
      city: String(h.address?.city ?? ""),
      region: String(h.address?.region ?? ""),
      postalCode: String(h.address?.postalCode ?? ""),
      country: (h.address?.country ?? "") as Draft["address"]["country"],
    },
    chapter: String(h.chapter ?? ""),
    directoryVisibility: h.directoryVisibility === "limited" ? "limited" : "full",
  };
}

/** The membership type this household held, paid or complimentary, for the given year (or for life). */
export async function heldTier(db: Db, householdId: string, year: number, tx?: Tx): Promise<Tier | null> {
  const refs = [
    db.collection("memberships").doc(`${householdId}_${year}`),
    db.collection("memberships").doc(`${householdId}_life`),
  ];
  const snaps = tx ? await tx.getAll(...refs) : await db.getAll(...refs);
  const held = snaps.find((s) => s.exists && (ACCESS_STATES as readonly string[]).includes(s.get("state")));
  const tier = held?.get("tier");
  return held ? (isTier(tier) ? tier : null) : null;
}

/** Whether this household held a paid or complimentary membership for the given year (or for life). */
export async function inGoodStanding(db: Db, householdId: string, year: number, tx?: Tx): Promise<boolean> {
  return (await heldTier(db, householdId, year, tx)) !== null;
}

/**
 * Save the registration form, page by page. Creates the household and the
 * caller's account record on the first save. Only the primary adult edits.
 */
export async function saveDraft(
  db: Db,
  caller: Caller,
  input: unknown,
  now: Date,
): Promise<{ householdId: string; applicationId: string; year: number }> {
  requireVerified(caller);
  const draft = normalizeDraft(input, now);
  const year = membershipYear(now);

  return db.runTransaction(async (tx) => {
    const accountRef = db.collection("accounts").doc(caller.uid);
    const account = await tx.get(accountRef);

    let householdId: string;
    let household: FirebaseFirestore.DocumentSnapshot | null = null;
    if (account.exists) {
      if (account.get("role") !== "primary") {
        throw new MembershipError(
          "permission-denied",
          "Only the adult who started this registration can change it. Ask them, or contact us.",
        );
      }
      householdId = String(account.get("householdId"));
      household = await tx.get(db.collection("households").doc(householdId));
    } else {
      // Someone who has been named as a partner should join that household,
      // not start a second one for the same family.
      const invited = await findPartnerInvite(db, caller.email, tx);
      if (invited) {
        throw new MembershipError(
          "failed-precondition",
          "Your spouse or partner has already included you in their registration. Open your account page to join their household.",
          { partnerInvite: true },
        );
      }
      householdId = db.collection("households").doc().id;
    }

    const appId = applicationId(householdId, year);
    const appRef = db.collection("applications").doc(appId);
    const app = await tx.get(appRef);
    if (app.exists && !OPEN_STATES.includes(app.get("status"))) {
      throw new MembershipError(
        "failed-precondition",
        app.get("status") === "rejected"
          ? `Your ${year} application was not approved. Please contact us if you would like to discuss it.`
          : `Your ${year} application has already been sent. It can no longer be changed here; contact us if something is wrong.`,
      );
    }

    const peopleRef = db.collection("households").doc(householdId).collection("people");
    const existing = household?.exists ? await readPeople(db, householdId, tx) : null;
    const partnerUid = household?.get("partnerUid") ?? null;
    const partnerEmail = draft.partner?.email ?? "";
    if (partnerUid && partnerEmail !== (household?.get("partnerEmail") ?? "")) {
      throw new MembershipError(
        "failed-precondition",
        "Your spouse or partner has already joined with their own sign-in, so their details cannot be changed here. Contact us to change them.",
      );
    }
    if (partnerEmail && partnerEmail === caller.email.toLowerCase()) {
      throw new MembershipError("invalid-argument", "Your spouse or partner needs their own email address, different from yours.");
    }

    // --- writes ---
    const stamp = FieldValue.serverTimestamp();
    if (!account.exists) {
      tx.create(accountRef, {
        householdId,
        role: "primary",
        email: caller.email.toLowerCase(),
        createdAt: stamp,
      });
    }
    tx.set(
      db.collection("households").doc(householdId),
      {
        primaryUid: caller.uid,
        primaryEmail: caller.email.toLowerCase(),
        partnerEmail,
        address: draft.address,
        chapter: draft.chapter,
        directoryVisibility: draft.directoryVisibility,
        updatedAt: stamp,
        ...(household?.exists ? {} : { partnerUid: null, memberNumber: null, stripeCustomerId: null, createdAt: stamp }),
      },
      { merge: true },
    );
    tx.set(peopleRef.doc("primary"), { ...draft.primary, email: caller.email.toLowerCase(), role: "primary" });
    if (draft.partner) tx.set(peopleRef.doc("partner"), { ...draft.partner, role: "partner" });
    else if (existing?.partner) tx.delete(peopleRef.doc("partner"));
    draft.children.forEach((child, i) => tx.set(peopleRef.doc(`child-${i + 1}`), { ...child, role: "child" }));
    for (const id of existing?.childIds ?? []) {
      if (Number(id.slice(6)) > draft.children.length) tx.delete(peopleRef.doc(id));
    }

    if (app.exists) {
      tx.update(appRef, { tier: draft.tier, status: "draft", updatedAt: stamp });
    } else {
      tx.create(appRef, {
        householdId,
        year,
        tier: draft.tier,
        status: "draft",
        kind: "new",
        createdAt: stamp,
        updatedAt: stamp,
      });
      logActivity(db, tx, { type: "application.started", householdId, actor: caller.uid, data: { year } });
    }
    return { householdId, applicationId: appId, year };
  });
}

/** A household that names this email as its second adult and has been approved. */
export async function findPartnerInvite(
  db: Db,
  email: string,
  tx?: Tx,
): Promise<{ householdId: string } | null> {
  const lower = email.trim().toLowerCase();
  if (!lower) return null;
  const query = db.collection("households").where("partnerEmail", "==", lower).limit(5);
  const snap = tx ? await tx.get(query) : await query.get();
  const open = snap.docs.filter((d) => !d.get("partnerUid"));
  if (open.length !== 1) return null; // none, or ambiguous: the committee sorts out the second case
  const householdId = open[0].id;
  // Only once the household is approved (by the committee, a legacy invite or
  // a renewal). Until then the email is only what the primary typed, and a
  // mistyped address must not open the household's details to a stranger.
  const apps = db.collection("applications").where("householdId", "==", householdId);
  const appSnap = tx ? await tx.get(apps) : await apps.get();
  const approved = appSnap.docs.some((d) => ["approved", "carried_forward"].includes(d.get("status")));
  return approved ? { householdId } : null;
}

export interface Consents {
  bylaws: boolean;
  privacy: boolean;
  dues: boolean;
}

function readConsents(input: unknown): Consents {
  const c = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const consents = { bylaws: c.bylaws === true, privacy: c.privacy === true, dues: c.dues === true };
  if (!consents.bylaws || !consents.privacy || !consents.dues) {
    throw new MembershipError(
      "invalid-argument",
      "Please confirm each statement at the end of the form before sending it.",
    );
  }
  return consents;
}

/**
 * Send this year's application. Approved at once, with no committee step,
 * only for a legacy member the committee approved before (an invite), or a
 * household that was a member last year.
 */
export async function submit(
  db: Db,
  caller: Caller,
  input: { consents?: unknown },
  now: Date,
): Promise<{ applicationId: string; status: "submitted" | "approved"; autoApproved: string | null }> {
  requireVerified(caller);
  const consents = readConsents(input?.consents);
  const year = membershipYear(now);

  const result = await db.runTransaction(async (tx) => {
    const account = await tx.get(db.collection("accounts").doc(caller.uid));
    if (!account.exists) throw new MembershipError("failed-precondition", "Please fill in the registration form first.");
    if (account.get("role") !== "primary") {
      throw new MembershipError("permission-denied", "Only the adult who started this registration can send it.");
    }
    const householdId = String(account.get("householdId"));
    const appId = applicationId(householdId, year);
    const appRef = db.collection("applications").doc(appId);
    const app = await tx.get(appRef);
    if (!app.exists || !OPEN_STATES.includes(app.get("status"))) {
      throw new MembershipError(
        "failed-precondition",
        app.exists ? `Your ${year} application has already been sent.` : "Please fill in the registration form first.",
      );
    }

    const tier = app.get("tier");
    const draft = await readDraft(db, householdId, isTier(tier) ? tier : null, tx);
    const missing = missingForSubmit(draft, caller.email);
    if (missing.length) {
      throw new MembershipError("failed-precondition", missing[0], { missing });
    }

    // A legacy invite or last year's membership approves only the membership
    // type the committee already approved. Another type (a second adult, or
    // Life) is a new application for the committee.
    const inviteRef = db.collection("invites").doc(emailKey(caller.email));
    const invite = await tx.get(inviteRef);
    const legacyTier = invite.exists ? invite.get("legacyTier") : null;
    const legacy =
      invite.exists &&
      invite.get("legacyApproved") === true &&
      !invite.get("usedAt") &&
      (!isTier(legacyTier) || legacyTier === tier);
    const renewing = !legacy && isTier(tier) && (await heldTier(db, householdId, year - 1, tx)) === tier;
    const autoApproved = legacy ? "legacy-member" : renewing ? "renewal" : null;
    const submission = (Number(app.get("submissions")) || 0) + 1;
    const stamp = FieldValue.serverTimestamp();

    tx.update(appRef, {
      status: autoApproved ? "approved" : "submitted",
      kind: legacy ? "legacy" : renewing ? "renewal" : "new",
      snapshot: draft,
      consents: { ...consents, version: CONSENT_VERSION, at: stamp },
      submittedAt: stamp,
      submittedBy: caller.uid,
      submissions: submission,
      updatedAt: stamp,
      ...(autoApproved
        ? { decidedAt: stamp, decidedBy: autoApproved === "legacy-member" ? "legacy-import" : "renewal", autoApproved }
        : {}),
    });
    if (legacy) tx.update(inviteRef, { usedAt: stamp, usedByHousehold: householdId });

    logActivity(db, tx, {
      type: "application.submitted",
      householdId,
      actor: caller.uid,
      data: { year, tier, autoApproved },
    });
    if (autoApproved) {
      logActivity(db, tx, { type: "application.approved", householdId, actor: "system", data: { year, tier, autoApproved } });
      queueEmail(db, tx, { template: "T3", householdId, applicationId: appId });
    } else if (submission <= SUBMISSION_EMAILS) {
      // Approved at once needs no "received": the approval email follows.
      queueEmail(db, tx, { template: "T2", householdId, applicationId: appId, submission });
      queueEmail(db, tx, { template: "C1", householdId, applicationId: appId, submission });
    }
    return { applicationId: appId, householdId, status: (autoApproved ? "approved" : "submitted") as "submitted" | "approved", autoApproved, submission };
  });

  if (!result.autoApproved && result.submission > SUBMISSION_EMAILS) {
    logger.warn(`Application ${result.applicationId} sent for the ${result.submission}th time: no received or committee email`);
  }
  return { applicationId: result.applicationId, status: result.status, autoApproved: result.autoApproved };
}

/** Take back an application before the committee decides it. */
export async function withdraw(db: Db, caller: Caller, now: Date): Promise<{ applicationId: string }> {
  const year = membershipYear(now);
  return db.runTransaction(async (tx) => {
    const account = await tx.get(db.collection("accounts").doc(caller.uid));
    if (!account.exists || account.get("role") !== "primary") {
      throw new MembershipError("failed-precondition", "There is no application of yours to withdraw.");
    }
    const householdId = String(account.get("householdId"));
    const appId = applicationId(householdId, year);
    const appRef = db.collection("applications").doc(appId);
    const app = await tx.get(appRef);
    if (!app.exists || !["draft", "submitted"].includes(app.get("status"))) {
      throw new MembershipError(
        "failed-precondition",
        app.get("status") === "approved"
          ? "Your application is already approved. If you no longer wish to join, simply do not pay; contact us if you have questions."
          : "There is no open application to withdraw.",
      );
    }
    tx.update(appRef, { status: "withdrawn", withdrawnAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    logActivity(db, tx, { type: "application.withdrawn", householdId, actor: caller.uid, data: { year } });
    return { applicationId: appId };
  });
}

/**
 * Renew for the coming membership year, with the same membership type and the
 * same three statements as a new application. A household that was a member
 * last year is approved at once and goes straight to payment; anyone whose
 * membership lapsed for a year or more, or who wants another type, applies
 * again through the committee.
 */
export async function renew(
  db: Db,
  caller: Caller,
  input: { tier?: unknown; consents?: unknown },
  now: Date,
): Promise<{ applicationId: string; tier: Tier; year: number }> {
  requireVerified(caller);
  const consents = readConsents(input?.consents);
  const year = membershipYear(now);

  return db.runTransaction(async (tx) => {
    const account = await tx.get(db.collection("accounts").doc(caller.uid));
    if (!account.exists) throw new MembershipError("failed-precondition", "You are not a member yet. Please register.");
    if (account.get("role") !== "primary") {
      throw new MembershipError("permission-denied", "Only the adult who registered the household can renew it.");
    }
    const householdId = String(account.get("householdId"));

    const life = await tx.get(db.collection("memberships").doc(`${householdId}_life`));
    if (life.exists && (ACCESS_STATES as readonly string[]).includes(life.get("state"))) {
      throw new MembershipError("failed-precondition", "You have Life membership. There is nothing to renew.");
    }
    const last = await tx.get(db.collection("memberships").doc(`${householdId}_${year - 1}`));
    if (!last.exists || !(ACCESS_STATES as readonly string[]).includes(last.get("state"))) {
      throw new MembershipError(
        "failed-precondition",
        `You were not a member in ${year - 1}, so your ${year} membership needs a new application. Please use the registration form.`,
      );
    }

    const appId = applicationId(householdId, year);
    const appRef = db.collection("applications").doc(appId);
    const app = await tx.get(appRef);
    if (app.exists && !OPEN_STATES.includes(app.get("status"))) {
      if (app.get("status") === "approved") {
        return { applicationId: appId, tier: app.get("tier") as Tier, year };
      }
      throw new MembershipError("failed-precondition", `Your ${year} application has already been sent.`);
    }

    const tier = last.get("tier") as Tier;
    if (isTier(input?.tier) && input.tier !== tier) {
      throw new MembershipError(
        "failed-precondition",
        `Renewing keeps your ${TIERS[tier]?.label ?? tier} membership. To change the type, please apply through the registration form, and the committee will review it.`,
      );
    }
    const draft = await readDraft(db, householdId, tier, tx);
    const missing = missingForSubmit(draft, caller.email);
    if (missing.length) throw new MembershipError("failed-precondition", missing[0], { missing });

    const stamp = FieldValue.serverTimestamp();
    const record = {
      householdId,
      year,
      tier,
      status: "approved",
      kind: "renewal",
      snapshot: draft,
      consents: { ...consents, version: CONSENT_VERSION, at: stamp },
      submittedAt: stamp,
      submittedBy: caller.uid,
      decidedAt: stamp,
      decidedBy: "renewal",
      autoApproved: "renewal",
      updatedAt: stamp,
    };
    if (app.exists) tx.update(appRef, record);
    else tx.create(appRef, { ...record, createdAt: stamp });
    logActivity(db, tx, { type: "application.renewed", householdId, actor: caller.uid, data: { year, tier } });
    queueEmail(db, tx, { template: "T3", householdId, applicationId: appId });
    return { applicationId: appId, tier, year };
  });
}

/**
 * The second adult of a Family or Life household joins it with their own
 * sign-in. Their verified email must be the one the primary entered.
 */
export async function claimPartnerSeat(db: Db, caller: Caller): Promise<{ householdId: string }> {
  requireVerified(caller);
  return db.runTransaction(async (tx) => {
    const accountRef = db.collection("accounts").doc(caller.uid);
    const account = await tx.get(accountRef);
    if (account.exists) {
      throw new MembershipError(
        "failed-precondition",
        "This sign-in already belongs to a household. Contact us if you need to move it.",
      );
    }
    const invite = await findPartnerInvite(db, caller.email, tx);
    if (!invite) {
      throw new MembershipError("not-found", "No household has named this email address as a spouse or partner.");
    }
    const householdRef = db.collection("households").doc(invite.householdId);
    const household = await tx.get(householdRef);
    if (household.get("partnerUid")) {
      throw new MembershipError("already-exists", "A spouse or partner has already joined this household.");
    }
    const stamp = FieldValue.serverTimestamp();
    tx.create(accountRef, {
      householdId: invite.householdId,
      role: "partner",
      email: caller.email.toLowerCase(),
      createdAt: stamp,
    });
    tx.update(householdRef, { partnerUid: caller.uid, partnerJoinedAt: stamp, updatedAt: stamp });
    logActivity(db, tx, { type: "household.partner_joined", householdId: invite.householdId, actor: caller.uid });
    return { householdId: invite.householdId };
  });
}

function millis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

/** Everything the account page and the form need, in one call. */
export async function getStatus(db: Db, caller: Caller, now: Date): Promise<Record<string, unknown>> {
  const year = membershipYear(now);
  const account = await db.collection("accounts").doc(caller.uid).get();

  const invite = caller.emailVerified ? await db.collection("invites").doc(emailKey(caller.email)).get() : null;
  const legacyInvite =
    invite?.exists && invite.get("legacyApproved") === true && !invite.get("usedAt")
      ? { name: invite.get("name") ?? "", legacyTier: invite.get("legacyTier") ?? null, prefill: invite.get("prefill") ?? null }
      : null;

  if (!account.exists) {
    const partner = caller.emailVerified ? await findPartnerInvite(db, caller.email) : null;
    let partnerInvite: Record<string, unknown> | null = null;
    if (partner) {
      const primary = await db.collection("households").doc(partner.householdId).collection("people").doc("primary").get();
      partnerInvite = { householdId: partner.householdId, primaryName: primary.get("name") ?? "" };
    }
    return { year, account: null, legacyInvite, partnerInvite };
  }

  const householdId = String(account.get("householdId"));
  const [household, apps, memberships, payments] = await Promise.all([
    db.collection("households").doc(householdId).get(),
    db.collection("applications").where("householdId", "==", householdId).get(),
    db.collection("memberships").where("householdId", "==", householdId).get(),
    db.collection("payments").where("householdId", "==", householdId).get(),
  ]);
  const current = apps.docs.find((d) => d.get("year") === year);
  const draft = await readDraft(db, householdId, (current?.get("tier") as Tier) ?? null);
  const h = household.data() ?? {};

  return {
    year,
    account: { role: account.get("role"), householdId },
    legacyInvite,
    partnerInvite: null,
    household: {
      memberNumber: h.memberNumber ?? null,
      partnerJoined: Boolean(h.partnerUid),
      partnerEmail: h.partnerEmail ?? "",
    },
    draft,
    applications: apps.docs
      .map((d) => ({
        id: d.id,
        year: d.get("year"),
        tier: d.get("tier") ?? null,
        status: d.get("status"),
        kind: d.get("kind") ?? null,
        submittedAt: millis(d.get("submittedAt")),
        decidedAt: millis(d.get("decidedAt")),
        // The committee's reason is shown only if they chose to share it.
        reason: d.get("shareReason") === true ? d.get("reason") ?? null : null,
        paidAt: millis(d.get("paidAt")),
      }))
      .sort((a, b) => Number(b.year) - Number(a.year)),
    memberships: memberships.docs
      .map((d) => ({
        id: d.id,
        year: d.get("year"),
        tier: d.get("tier"),
        state: d.get("state"),
        validTo: millis(d.get("validTo")),
      }))
      .sort((a, b) => Number(b.year) - Number(a.year)),
    payments: payments.docs
      .filter((d) => d.get("status") !== "duplicate")
      .map((d) => ({
        id: d.id,
        year: d.get("year"),
        tier: d.get("tier"),
        amount: d.get("amount"),
        currency: d.get("currency"),
        status: d.get("status"),
        receiptNumber: d.get("receiptNumber") ?? null,
        paidAt: millis(d.get("paidAt")),
      }))
      .sort((a, b) => (b.paidAt ?? 0) - (a.paidAt ?? 0)),
    memberUntil: millis(account.get("memberUntil")),
    canRenew:
      account.get("role") === "primary" &&
      !current &&
      memberships.docs.some(
        (d) => d.id === `${householdId}_${year - 1}` && (ACCESS_STATES as readonly string[]).includes(d.get("state")),
      ),
    tiers: TIERS,
  };
}
