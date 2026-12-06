/**
 * Member numbers and receipt numbers.
 *
 * Both come from a counter document read and written inside the caller's
 * transaction, so two payments landing at once cannot take the same number.
 * Firestore transactions must do every read before any write: each helper
 * reads now and returns a commit() for the caller to run with its writes.
 */
import { FieldValue } from "firebase-admin/firestore";

type Db = FirebaseFirestore.Firestore;
type Tx = FirebaseFirestore.Transaction;

/** Member numbers start here, so a new number cannot be mistaken for a count of members. */
export const FIRST_MEMBER_NUMBER = 1001;

export interface Reserved<T> {
  value: T;
  commit(): void;
}

export async function reserveMemberNumber(db: Db, tx: Tx): Promise<Reserved<number>> {
  const ref = db.collection("counters").doc("memberNumber");
  const snap = await tx.get(ref);
  const value = snap.exists ? Number(snap.get("next")) : FIRST_MEMBER_NUMBER;
  return {
    value,
    commit: () => tx.set(ref, { next: value + 1, updatedAt: FieldValue.serverTimestamp() }),
  };
}

/** Receipts are numbered per membership year: 2027-00001, 2027-00002, ... */
export async function reserveReceiptNumber(db: Db, tx: Tx, year: number): Promise<Reserved<string>> {
  const ref = db.collection("counters").doc(`receipts-${year}`);
  const snap = await tx.get(ref);
  const n = snap.exists ? Number(snap.get("next")) : 1;
  return {
    value: `${year}-${String(n).padStart(5, "0")}`,
    commit: () => tx.set(ref, { next: n + 1, updatedAt: FieldValue.serverTimestamp() }),
  };
}
