/**
 * The membership database, and the small helpers every writer shares.
 *
 * One accessor per database (plan: "Two databases in one codebase"), so no
 * code reaches the legacy (default) database by accident: anything here goes
 * through membershipDb().
 */
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { MEMBERSHIP_DB } from "./config.js";

type Db = FirebaseFirestore.Firestore;
type Tx = FirebaseFirestore.Transaction;

let cached: Db | null = null;

export function membershipDb(): Db {
  cached ??= getFirestore(admin.app(), MEMBERSHIP_DB);
  return cached;
}

/** Errors a caller can act on. The callable layer turns them into HttpsError. */
export type ErrorCode =
  | "invalid-argument"
  | "failed-precondition"
  | "not-found"
  | "permission-denied"
  | "already-exists"
  | "aborted"
  | "unauthenticated";

export class MembershipError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MembershipError";
  }
}

export interface Caller {
  uid: string;
  email: string;
  emailVerified: boolean;
}

export interface Staff {
  uid: string;
  email: string;
}

export function requireVerified(caller: Caller): void {
  if (!caller.emailVerified || !caller.email) {
    throw new MembershipError("failed-precondition", "Please verify your email address first.");
  }
}

/** Invites are keyed by a hash of the email, so the ID itself discloses no address. */
export function emailKey(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

export const now = (): FieldValue => FieldValue.serverTimestamp();

export function stamp(date: Date): Timestamp {
  return Timestamp.fromDate(date);
}

/**
 * One event per state change, written in the same transaction as the change,
 * so the statistics (plan phase 5) count what happened rather than page views.
 * Never edited.
 */
export function logActivity(
  db: Db,
  tx: Tx,
  event: { type: string; householdId?: string | null; actor?: string | null; data?: Record<string, unknown> },
): void {
  tx.create(db.collection("activity").doc(), {
    type: event.type,
    householdId: event.householdId ?? null,
    actor: event.actor ?? null,
    data: event.data ?? {},
    at: FieldValue.serverTimestamp(),
  });
}

/** Something a person must look at: an unmatched or duplicate payment. Admin-readable. */
export function raiseAlert(db: Db, tx: Tx, kind: string, data: Record<string, unknown>): void {
  tx.create(db.collection("alerts").doc(), {
    kind,
    ...data,
    resolved: false,
    at: FieldValue.serverTimestamp(),
  });
}

/**
 * PARKED: email (plan phase 4).
 *
 * Each call marks where a message from the plan's catalogue belongs (T2
 * application received, T3 approved, T4 not approved, T5 receipt, T6
 * welcome, C1 new application for the committee). Phase 4 replaces this with
 * a write to emailOutbox inside the same transaction as the state change.
 * Until then nothing is sent, and the log line says so. Addresses are not
 * logged.
 */
export function parkedEmail(template: string, context: { householdId?: string | null; applicationId?: string }): void {
  logger.info(`[email parked, phase 4] ${template} not sent`, context);
}
