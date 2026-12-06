/**
 * Access is a date in the sign-in token.
 *
 * A member is anyone in a household whose membership is active or
 * complimentary and has not reached its end date. That end date is written
 * into each adult's custom claims as memberUntil (milliseconds). Rules in
 * both databases compare it with request.time, so access ends on 31 December
 * with no job running, and the legacy directory and mentorship rules can use
 * it too, since rules cannot read across databases.
 *
 * Custom claims are one object per user, shared with the admin role claims
 * (roles.ts). Both writers therefore merge into what is there rather than
 * replacing it; replacing would let a role change wipe a member's access, or
 * a payment wipe an administrator's role.
 */
import * as logger from "firebase-functions/logger";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { memberUntil } from "./config.js";

type Db = FirebaseFirestore.Firestore;

/** The slice of firebase-admin's Auth this needs, so tests can pass the emulator's. */
export interface AuthLike {
  getUser(uid: string): Promise<{ customClaims?: Record<string, unknown> }>;
  setCustomUserClaims(uid: string, claims: object | null): Promise<void>;
}

export async function setMemberClaim(db: Db, auth: AuthLike, uid: string, until: number | null): Promise<void> {
  // Read, merge, write, and read back until it holds. Auth has no
  // compare-and-set on claims, so a role change written between our read and
  // our write (roles.ts) would otherwise undo this one without a trace.
  const want = until === null ? undefined : until;
  for (let attempt = 0; ; attempt++) {
    let current: Record<string, unknown>;
    try {
      current = (await auth.getUser(uid)).customClaims ?? {};
    } catch (error) {
      if ((error as { code?: string })?.code === "auth/user-not-found") {
        logger.warn(`Account ${uid} no longer exists; no access claim set`);
        return;
      }
      throw error;
    }
    if (current.memberUntil === want) break;
    if (attempt === 3) throw new Error(`The access claim for ${uid} did not hold after ${attempt} writes`);

    const next: Record<string, unknown> = { ...current };
    if (want === undefined) delete next.memberUntil;
    else next.memberUntil = want;
    await auth.setCustomUserClaims(uid, next);
  }
  // The client watches this to know when to refresh its token; otherwise a
  // new claim takes up to an hour to reach a session that is already open.
  await db
    .collection("accounts")
    .doc(uid)
    .set(
      {
        memberUntil: until === null ? null : Timestamp.fromMillis(until),
        claimsUpdatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
}

/** Recompute a household's access and write it to every adult who has signed in. */
export async function syncHouseholdAccess(
  db: Db,
  auth: AuthLike,
  householdId: string,
  now: Date = new Date(),
): Promise<number | null> {
  const household = await db.collection("households").doc(householdId).get();
  if (!household.exists) return null;

  const memberships = await db.collection("memberships").where("householdId", "==", householdId).get();
  const until = memberUntil(
    memberships.docs.map((d) => d.data()),
    now,
  );

  const uids = [household.get("primaryUid"), household.get("partnerUid")].filter(
    (uid): uid is string => typeof uid === "string" && uid.length > 0,
  );
  for (const uid of uids) await setMemberClaim(db, auth, uid, until);

  logger.info(`Access synced for household ${householdId}`, { adults: uids.length, until });
  return until;
}
