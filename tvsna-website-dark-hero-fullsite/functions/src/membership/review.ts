/**
 * The committee's side: the review queue, decisions, complimentary
 * memberships, and the one-off import of members the committee approved in
 * the old system.
 *
 * Every staff action writes adminAudit in the same transaction as the change,
 * naming who did it.
 */
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { LIFE_VALID_TO, TIERS, isTier, membershipId, membershipYear, validTo, ACCESS_STATES, type Tier } from "./config.js";
import { reserveMemberNumber } from "./numbers.js";
import { MembershipError, emailKey, logActivity, parkedEmail, type Staff } from "./store.js";
import { queueEmail } from "./email.js";

type Db = FirebaseFirestore.Firestore;

const LIST_STATES = ["draft", "submitted", "approved", "rejected", "withdrawn"] as const;

function millis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

export async function listApplications(
  db: Db,
  input: { status?: unknown; year?: unknown },
): Promise<{ applications: Record<string, unknown>[] }> {
  const status = String(input?.status ?? "submitted");
  if (!(LIST_STATES as readonly string[]).includes(status)) {
    throw new MembershipError("invalid-argument", "Unknown application status.");
  }
  let query: FirebaseFirestore.Query = db.collection("applications").where("status", "==", status);
  // A draft has no submittedAt, and ordering by a field leaves out documents without it.
  if (status !== "draft") query = query.orderBy("submittedAt", "asc");
  const snap = await query.limit(200).get();

  const year = input?.year === undefined || input?.year === null || input?.year === "" ? null : Number(input.year);
  const docs = year === null ? snap.docs : snap.docs.filter((d) => d.get("year") === year);

  const households = docs.length
    ? await db.getAll(...docs.map((d) => db.collection("households").doc(String(d.get("householdId")))))
    : [];
  const byId = new Map(households.map((h) => [h.id, h.data() ?? {}]));

  return {
    applications: docs.map((d) => {
      const h = byId.get(String(d.get("householdId"))) ?? {};
      return {
        id: d.id,
        householdId: d.get("householdId"),
        year: d.get("year"),
        tier: d.get("tier") ?? null,
        status: d.get("status"),
        kind: d.get("kind") ?? null,
        autoApproved: d.get("autoApproved") ?? null,
        submittedAt: millis(d.get("submittedAt")),
        decidedAt: millis(d.get("decidedAt")),
        decidedBy: d.get("decidedBy") ?? null,
        reason: d.get("reason") ?? null,
        paidAt: millis(d.get("paidAt")),
        snapshot: d.get("snapshot") ?? null,
        primaryEmail: h.primaryEmail ?? null,
        partnerEmail: h.partnerEmail ?? null,
        memberNumber: h.memberNumber ?? null,
      };
    }),
  };
}

export async function decide(
  db: Db,
  staff: Staff,
  input: { applicationId?: unknown; decision?: unknown; reason?: unknown; shareReason?: unknown },
): Promise<{ applicationId: string; status: "approved" | "rejected" }> {
  const appId = String(input?.applicationId ?? "");
  const decision = input?.decision;
  const reason = typeof input?.reason === "string" ? input.reason.trim().slice(0, 1000) : "";
  if (!appId) throw new MembershipError("invalid-argument", "Which application?");
  if (decision !== "approve" && decision !== "reject") {
    throw new MembershipError("invalid-argument", "The decision must be approve or reject.");
  }
  if (decision === "reject" && !reason) {
    throw new MembershipError("invalid-argument", "Please record a reason. It is kept for the committee, and shown to the applicant only if you choose to share it.");
  }
  const status = decision === "approve" ? "approved" : "rejected";

  const result = await db.runTransaction(async (tx) => {
    const ref = db.collection("applications").doc(appId);
    const app = await tx.get(ref);
    if (!app.exists) throw new MembershipError("not-found", "That application does not exist.");
    if (app.get("status") !== "submitted") {
      throw new MembershipError(
        "failed-precondition",
        `This application is ${app.get("status")}, so it cannot be decided now. Someone may have decided it already: refresh the list.`,
      );
    }
    const stamp = FieldValue.serverTimestamp();
    tx.update(ref, {
      status,
      decidedAt: stamp,
      decidedBy: staff.email,
      decidedByUid: staff.uid,
      reason: reason || null,
      shareReason: decision === "reject" && input?.shareReason === true,
      updatedAt: stamp,
    });
    tx.create(db.collection("adminAudit").doc(), {
      action: `application.${status}`,
      applicationId: appId,
      householdId: app.get("householdId"),
      by: staff.email,
      byUid: staff.uid,
      reason: reason || null,
      at: stamp,
    });
    logActivity(db, tx, {
      type: `application.${status}`,
      householdId: app.get("householdId"),
      actor: staff.uid,
      data: { year: app.get("year"), tier: app.get("tier") },
    });
    if (status === "approved") {
      queueEmail(db, tx, { template: "T3", householdId: String(app.get("householdId")), applicationId: appId });
    }
    return { householdId: String(app.get("householdId")) };
  });

  if (status === "rejected") {
    parkedEmail("T4 not approved", { householdId: result.householdId, applicationId: appId });
  }
  return { applicationId: appId, status };
}

/**
 * A membership with no payment: honorary members, committee decisions. Opens
 * access exactly as a paid one does (the access trigger sees it).
 */
export async function grantComplimentary(
  db: Db,
  staff: Staff,
  input: { householdId?: unknown; tier?: unknown; year?: unknown; reason?: unknown },
  now: Date,
): Promise<{ membershipId: string; memberNumber: number }> {
  const householdId = String(input?.householdId ?? "");
  const reason = typeof input?.reason === "string" ? input.reason.trim().slice(0, 500) : "";
  if (!householdId) throw new MembershipError("invalid-argument", "Which household?");
  if (!isTier(input?.tier)) throw new MembershipError("invalid-argument", "Choose a membership type.");
  if (!reason) throw new MembershipError("invalid-argument", "Please record why this membership is complimentary.");
  const tier: Tier = input.tier;
  const year = input?.year === undefined || input?.year === null ? membershipYear(now) : Number(input.year);
  if (!Number.isInteger(year) || year < 2020 || year > 2100) throw new MembershipError("invalid-argument", "That year is not valid.");

  const id = membershipId(householdId, tier, year);
  return db.runTransaction(async (tx) => {
    const householdRef = db.collection("households").doc(householdId);
    const lifeId = `${householdId}_life`;
    const refs = [householdRef, db.collection("memberships").doc(id)];
    if (id !== lifeId) refs.push(db.collection("memberships").doc(lifeId));
    const [household, ...memberships] = await tx.getAll(...refs);
    if (!household.exists) throw new MembershipError("not-found", "That household does not exist.");
    for (const m of memberships) {
      if (m.exists && (ACCESS_STATES as readonly string[]).includes(m.get("state"))) {
        throw new MembershipError("already-exists", `This household is already a member (${m.id}).`);
      }
    }
    const number = household.get("memberNumber") ? null : await reserveMemberNumber(db, tx);
    const memberNumber = number ? number.value : Number(household.get("memberNumber"));

    const stamp = FieldValue.serverTimestamp();
    tx.set(db.collection("memberships").doc(id), {
      householdId,
      year,
      tier,
      state: "complimentary",
      validFrom: Timestamp.fromDate(now),
      validTo: Timestamp.fromDate(TIERS[tier].lifetime ? LIFE_VALID_TO : validTo(year)),
      paymentRef: null,
      reason,
      grantedBy: staff.email,
      createdAt: stamp,
    });
    if (number) {
      number.commit();
      tx.update(householdRef, { memberNumber, updatedAt: stamp });
    }
    tx.create(db.collection("adminAudit").doc(), {
      action: "membership.complimentary",
      membershipId: id,
      householdId,
      by: staff.email,
      byUid: staff.uid,
      reason,
      at: stamp,
    });
    logActivity(db, tx, { type: "membership.complimentary", householdId, actor: staff.uid, data: { year, tier } });
    return { membershipId: id, memberNumber };
  });
}

/**
 * Invite every member the committee approved in the old system to re-register
 * from a pre-filled form, with no second committee review (plan decision 2).
 * Reads the legacy database and writes only to this one. Safe to run again:
 * an invite already used is left alone. dryRun reports without writing.
 */
export async function importInvites(
  db: Db,
  legacyDb: Db,
  staff: Staff,
  input: { dryRun?: unknown },
): Promise<Record<string, number | boolean>> {
  const dryRun = input?.dryRun !== false;
  const legacy = await legacyDb.collection("membershipApplications").where("status", "==", "approved").get();

  const byKey = new Map<string, Record<string, unknown>>();
  let noEmail = 0;
  let duplicates = 0;
  for (const doc of legacy.docs) {
    const d = doc.data();
    const email = String(d.email ?? "").trim().toLowerCase();
    if (!email) {
      noEmail++;
      continue;
    }
    const key = emailKey(email);
    if (byKey.has(key)) duplicates++;
    byKey.set(key, {
      email,
      name: String(d.name ?? ""),
      legacyTier: typeof d.tier === "string" ? d.tier : null,
      legacyApplicationId: doc.id,
      legacyUid: typeof d.userId === "string" ? d.userId : null,
      legacyApproved: true,
      prefill: {
        tier: isTier(d.tier) ? d.tier : null,
        primary: {
          name: String(d.name ?? ""),
          phone: String(d.phone ?? ""),
          profession: String(d.profession ?? ""),
          profileUrl: String(d.profileUrl ?? ""),
          nativePlace: String(d.nativePlaceSelf ?? ""),
        },
        partner: d.spouseName || d.spouseEmail
          ? {
              name: String(d.spouseName ?? ""),
              email: String(d.spouseEmail ?? "").trim().toLowerCase(),
              phone: String(d.spousePhone ?? ""),
              profession: String(d.spouseProfession ?? ""),
              profileUrl: String(d.spouseProfileUrl ?? ""),
              nativePlace: String(d.nativePlaceSpouse ?? ""),
            }
          : null,
        // The old form took children as free text. It is shown back to the
        // member to re-enter as names and birth years, never parsed.
        childrenNote: String(d.childrenDetails ?? ""),
        address: {
          line1: String(d.street ?? ""),
          line2: "",
          city: String(d.city ?? ""),
          region: String(d.state ?? ""),
          postalCode: String(d.zip ?? ""),
          country: ["US", "CA", "IN"].includes(String(d.country)) ? String(d.country) : "",
        },
        directoryVisibility: d.privacyLevel === "limited" ? "limited" : "full",
      },
    });
  }

  const keys = [...byKey.keys()];
  const existing = new Map<string, FirebaseFirestore.DocumentSnapshot>();
  for (let i = 0; i < keys.length; i += 300) {
    const refs = keys.slice(i, i + 300).map((k) => db.collection("invites").doc(k));
    for (const snap of await db.getAll(...refs)) existing.set(snap.id, snap);
  }

  let created = 0;
  let updated = 0;
  let alreadyUsed = 0;
  const writes: [string, Record<string, unknown>][] = [];
  for (const [key, invite] of byKey) {
    const snap = existing.get(key);
    if (snap?.exists && snap.get("usedAt")) {
      alreadyUsed++;
      continue;
    }
    if (snap?.exists) updated++;
    else created++;
    writes.push([key, invite]);
  }

  if (!dryRun) {
    for (let i = 0; i < writes.length; i += 400) {
      const batch = db.batch();
      for (const [key, invite] of writes.slice(i, i + 400)) {
        batch.set(db.collection("invites").doc(key), {
          ...invite,
          importedAt: FieldValue.serverTimestamp(),
          importedBy: staff.email,
        });
      }
      await batch.commit();
    }
    await db.collection("adminAudit").add({
      action: "invites.import",
      by: staff.email,
      byUid: staff.uid,
      created,
      updated,
      at: FieldValue.serverTimestamp(),
    });
  }

  return {
    dryRun,
    legacyApproved: legacy.size,
    withoutEmail: noEmail,
    duplicateEmails: duplicates,
    created,
    updated,
    alreadyUsed,
  };
}
