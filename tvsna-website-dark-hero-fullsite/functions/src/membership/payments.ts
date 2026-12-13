/**
 * Dues: Stripe Checkout in one-time payment mode, and the webhook events that
 * turn a payment into a membership.
 *
 * The rules this file keeps:
 *
 *  - Nothing is sold before the committee approves (or a legacy invite or a
 *    renewal approves automatically). The client sends only a currency; the
 *    tier and year come from the approved application.
 *  - A membership is written only by the webhook, from a payment Stripe says
 *    is paid. The success page never grants anything.
 *  - One membership per household and year (or one for life). Its document ID
 *    is that key, so a second payment for the same year cannot become a second
 *    membership. It is recorded as a duplicate for a person to refund; nothing
 *    is refunded automatically.
 *  - Every payment the webhook sees is recorded, even one it cannot match, so
 *    no money arrives without a record. Anything odd raises an alert.
 *  - Delivery is at least once and in any order. payments/{paymentIntentId}
 *    is claimed inside the transaction, so a repeat changes nothing.
 */
import { randomUUID } from "node:crypto";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type Stripe from "stripe";
import {
  ACCESS_STATES,
  CURRENCIES,
  LIFE_VALID_TO,
  SYSTEM_TAG,
  TIERS,
  applicationId,
  duesAmount,
  duesPriceId,
  isCurrency,
  isTier,
  membershipId,
  membershipYear,
  siteOrigin,
  validTo,
  type Currency,
  type Tier,
} from "./config.js";
import { syncHouseholdAccess, type AuthLike } from "./access.js";
import { reserveMemberNumber, reserveReceiptNumber } from "./numbers.js";
import { queueEmail } from "./email.js";
import {
  MembershipError,
  logActivity,
  membershipDb,
  raiseAlert,
  requireVerified,
  type Caller,
} from "./store.js";

type Db = FirebaseFirestore.Firestore;
type Tx = FirebaseFirestore.Transaction;

/** The slice of the Stripe client this file uses, so tests can pass a fake. */
export interface StripeLike {
  customers: {
    create(params: Stripe.CustomerCreateParams, options?: Stripe.RequestOptions): Promise<{ id: string }>;
    retrieve(id: string): Promise<Stripe.Customer | Stripe.DeletedCustomer>;
  };
  prices: {
    retrieve(id: string): Promise<Pick<Stripe.Price, "id" | "active" | "currency" | "type" | "unit_amount">>;
  };
  checkout: {
    sessions: {
      list(params: Stripe.Checkout.SessionListParams): Promise<{ data: Stripe.Checkout.Session[] }>;
      expire(id: string): Promise<unknown>;
      create(
        params: Stripe.Checkout.SessionCreateParams,
        options?: Stripe.RequestOptions,
      ): Promise<{ id: string; url: string | null }>;
    };
  };
}

function isAccess(state: unknown): boolean {
  return (ACCESS_STATES as readonly unknown[]).includes(state);
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

interface Payable {
  householdId: string;
  applicationId: string;
  tier: Tier;
  year: number;
  stripeCustomerId: string | null;
  /** This call's hold on the application while it opens a checkout. */
  lockId: string;
}

/**
 * How long one call holds the application while it opens a checkout. Two
 * calls at once (a double click, two tabs) would otherwise each find no open
 * session and each create one, and both could be paid.
 */
const CHECKOUT_LOCK_MS = 60_000;

/**
 * Find what this household may pay for now, inside a transaction. An approval
 * from the previous membership year that was never paid carries forward to
 * the new one, so nobody pays in November for a membership that ends weeks
 * later, and nobody has to be approved twice.
 */
async function payable(db: Db, caller: Caller, now: Date, wanted: Tier | null = null): Promise<Payable> {
  const year = membershipYear(now);
  return db.runTransaction(async (tx) => {
    const account = await tx.get(db.collection("accounts").doc(caller.uid));
    if (!account.exists) throw new MembershipError("failed-precondition", "Please register before paying.");
    const householdId = String(account.get("householdId"));

    const appRef = db.collection("applications").doc(applicationId(householdId, year));
    const prevRef = db.collection("applications").doc(applicationId(householdId, year - 1));
    const householdRef = db.collection("households").doc(householdId);
    const [app, prev, household] = await tx.getAll(appRef, prevRef, householdRef);

    let tier: Tier | null = null;
    let carry = false;
    if (app.exists && app.get("status") === "approved") {
      if (app.get("paidAt")) {
        const paidFor = app.get("membershipId");
        const bought = typeof paidFor === "string" ? await tx.get(db.collection("memberships").doc(paidFor)) : null;
        if (bought?.exists && !isAccess(bought.get("state"))) {
          // Refunded, or taken back through a card dispute: paying again is a
          // committee decision, not a button.
          throw new MembershipError(
            "failed-precondition",
            `Your ${year} payment was returned, so that membership is not active. Please contact us.`,
          );
        }
        throw new MembershipError("already-exists", `Your ${year} membership is already paid.`);
      }
      tier = app.get("tier");
    } else if (
      (!app.exists || ["draft", "withdrawn"].includes(app.get("status"))) &&
      prev.exists &&
      prev.get("status") === "approved" &&
      !prev.get("paidAt")
    ) {
      tier = prev.get("tier");
      carry = true;
    } else {
      const status = app.exists ? app.get("status") : null;
      throw new MembershipError(
        "failed-precondition",
        status === "submitted"
          ? "Your application is with the membership committee. We will let you know when it is approved, and you can pay then."
          : status === "rejected"
            ? "Your application was not approved, so there is nothing to pay."
            : "There is no approved application to pay for. Please register first.",
      );
    }
    if (!isTier(tier)) throw new MembershipError("failed-precondition", "Your application has no membership type. Please contact us.");

    // At payment a member may move up to Life, or back to the type the
    // committee approved, but never to any other type. The application's
    // tier changes in this same transaction, so the webhook's check that the
    // paid tier matches the application still holds.
    const approvedTier: Tier = (app.exists && isTier(app.get("approvedTier")) ? app.get("approvedTier") : tier) as Tier;
    let switched = false;
    if (wanted && wanted !== tier) {
      if (wanted !== "life" && wanted !== approvedTier) {
        throw new MembershipError(
          "failed-precondition",
          `Your application was approved for ${TIERS[approvedTier].label} membership. Please contact us to change it.`,
        );
      }
      tier = wanted;
      switched = true;
    }

    const ids = [membershipId(householdId, tier, year), `${householdId}_life`];
    const existing = await tx.getAll(...[...new Set(ids)].map((id) => db.collection("memberships").doc(id)));
    if (existing.some((m) => m.exists && isAccess(m.get("state")))) {
      throw new MembershipError(
        "already-exists",
        TIERS[tier].lifetime || existing.some((m) => m.id.endsWith("_life") && m.exists && isAccess(m.get("state")))
          ? "You already have Life membership. There is nothing to pay."
          : `You are already a member for ${year}.`,
      );
    }

    const lockedUntil = app.exists ? app.get("checkoutLockUntil") : null;
    if (lockedUntil instanceof Timestamp && lockedUntil.toMillis() > Date.now()) {
      throw new MembershipError("aborted", "Your payment page is already opening. Please wait a moment, then try again.");
    }
    const lockId = randomUUID();
    const lock = { checkoutLockUntil: Timestamp.fromMillis(Date.now() + CHECKOUT_LOCK_MS), checkoutLockId: lockId };

    const tierChange = switched ? { tier, approvedTier, updatedAt: FieldValue.serverTimestamp() } : {};
    if (switched) {
      logActivity(db, tx, { type: "application.tier_changed", householdId, actor: caller.uid, data: { year, to: tier, approvedTier } });
    }
    if (!carry) {
      tx.update(appRef, { ...lock, ...tierChange });
    } else {
      const stamp = FieldValue.serverTimestamp();
      const record = {
        ...lock,
        householdId,
        year,
        tier,
        status: "approved",
        kind: prev.get("kind") ?? "new",
        snapshot: prev.get("snapshot") ?? null,
        consents: prev.get("consents") ?? null,
        submittedAt: prev.get("submittedAt") ?? stamp,
        submittedBy: prev.get("submittedBy") ?? caller.uid,
        decidedAt: prev.get("decidedAt") ?? stamp,
        decidedBy: prev.get("decidedBy") ?? null,
        carriedFrom: prev.id,
        updatedAt: stamp,
        ...(switched ? { approvedTier } : {}),
      };
      if (app.exists) tx.update(appRef, record);
      else tx.create(appRef, { ...record, createdAt: stamp });
      tx.update(prevRef, { status: "carried_forward", carriedTo: appRef.id, updatedAt: stamp });
      logActivity(db, tx, { type: "application.carried_forward", householdId, actor: caller.uid, data: { from: year - 1, to: year } });
    }

    return {
      householdId,
      applicationId: appRef.id,
      tier,
      year,
      stripeCustomerId: household.get("stripeCustomerId") ?? null,
      lockId,
    };
  });
}

/** Let go of the application, if this call still holds it. */
async function releaseCheckoutLock(db: Db, applicationId: string, lockId: string): Promise<void> {
  await db.runTransaction(async (tx) => {
    const ref = db.collection("applications").doc(applicationId);
    const app = await tx.get(ref);
    if (app.get("checkoutLockId") === lockId) {
      tx.update(ref, { checkoutLockUntil: FieldValue.delete(), checkoutLockId: FieldValue.delete() });
    }
  });
}

/**
 * The household's Stripe customer, created once. A stored customer that was
 * made for someone else is refused rather than used: it would put another
 * household's payment history in front of this member. One that no longer
 * exists (deleted in the Dashboard, or from the other mode or account) is
 * replaced, since nothing of anyone's can be shown through it.
 */
async function customerFor(db: Db, stripe: StripeLike, p: Payable, email: string): Promise<string> {
  let replaces: string | null = null;
  if (p.stripeCustomerId) {
    let customer: Stripe.Customer | Stripe.DeletedCustomer | null = null;
    try {
      customer = await stripe.customers.retrieve(p.stripeCustomerId);
    } catch (error) {
      if ((error as { code?: string })?.code !== "resource_missing") throw error;
    }
    if (!customer || (customer as Stripe.DeletedCustomer).deleted) {
      logger.warn(`Household ${p.householdId} names Stripe customer ${p.stripeCustomerId}, which no longer exists: replacing it`);
      replaces = p.stripeCustomerId;
    } else {
      const mine =
        (customer as Stripe.Customer).metadata?.householdId === p.householdId &&
        (customer as Stripe.Customer).metadata?.system === SYSTEM_TAG;
      if (!mine) {
        logger.warn(`Household ${p.householdId} names Stripe customer ${p.stripeCustomerId}, which is not theirs: refused`);
        throw new MembershipError("permission-denied", "The billing record on this household does not match. Please contact us.");
      }
      return p.stripeCustomerId;
    }
  }

  // A replacement needs its own key: for 24 hours Stripe answers a reused key
  // with the customer it first created, which is the one that is gone.
  const customer = await stripe.customers.create(
    { email, metadata: { system: SYSTEM_TAG, householdId: p.householdId } },
    { idempotencyKey: replaces ? `membership-household:${p.householdId}:replaces:${replaces}` : `membership-household:${p.householdId}` },
  );
  await db.collection("households").doc(p.householdId).update({ stripeCustomerId: customer.id });
  return customer.id;
}

export async function createCheckout(
  db: Db,
  stripe: StripeLike,
  caller: Caller,
  input: { currency?: unknown; tier?: unknown },
  now: Date,
): Promise<{ url: string; sessionId: string }> {
  requireVerified(caller);
  const wanted = input?.tier === undefined || input?.tier === null || input?.tier === "" ? null : String(input.tier);
  if (wanted !== null && !isTier(wanted)) {
    throw new MembershipError("invalid-argument", "Please choose Annual or Life membership.");
  }
  const currency = String(input?.currency ?? "usd").toLowerCase();
  if (!isCurrency(currency)) {
    throw new MembershipError("invalid-argument", `Dues can be paid in ${CURRENCIES.map((c) => c.toUpperCase()).join(" or ")}.`);
  }

  const p = await payable(db, caller, now, wanted);
  try {
    return await openCheckout(db, stripe, caller, p, currency as Currency);
  } catch (error) {
    await releaseCheckoutLock(db, p.applicationId, p.lockId).catch((e) =>
      logger.warn(`Could not release the checkout hold on ${p.applicationId}; it lapses by itself`, e),
    );
    throw error;
  }
}

/**
 * The configured Stripe price for a tier's dues, checked against what the
 * dues cost before anyone is sent to pay it. A price ID pasted into the wrong
 * setting, archived, recurring or in another currency is refused here, so the
 * member is never charged the wrong amount; the webhook's amount check is the
 * second line.
 */
async function checkedDuesPrice(stripe: StripeLike, tier: Tier, currency: Currency): Promise<string> {
  const setting = `STRIPE_DUES_PRICE_${tier.toUpperCase()}_${currency.toUpperCase()}`;
  const id = duesPriceId(tier, currency);
  const expected = duesAmount(tier, currency);
  if (!id || expected === undefined) {
    logger.error(id ? `${setting} is set, but no ${tier} dues amount is defined for ${currency}` : `No Stripe price configured: ${setting}`);
    throw new MembershipError("failed-precondition", "Payment is not available in that currency yet. Please try the other one, or contact us.");
  }
  let price: Awaited<ReturnType<StripeLike["prices"]["retrieve"]>>;
  try {
    price = await stripe.prices.retrieve(id);
  } catch (error) {
    if ((error as { code?: string })?.code !== "resource_missing") throw error;
    // Usually a price from the other mode (test or live) or another account.
    logger.error(`${setting} names ${id}, which this Stripe account does not have: checkout refused`);
    throw new MembershipError("failed-precondition", "Payment is not available right now. Please contact us.");
  }
  if (!price.active || price.type !== "one_time" || price.currency !== currency || price.unit_amount !== expected) {
    logger.error(
      `${setting} names ${id} (${price.active ? "active" : "archived"}, ${price.type}, ${price.unit_amount} ${price.currency}), ` +
        `but ${tier} dues are a one-time ${expected} ${currency}: checkout refused`,
    );
    throw new MembershipError("failed-precondition", "Payment is not available right now. Please contact us.");
  }
  return id;
}

async function openCheckout(
  db: Db,
  stripe: StripeLike,
  caller: Caller,
  p: Payable,
  currency: Currency,
): Promise<{ url: string; sessionId: string }> {
  const price = await checkedDuesPrice(stripe, p.tier, currency);
  const customer = await customerFor(db, stripe, p, caller.email);

  // One open checkout per household. An older tab's session is closed, so it
  // cannot be paid as well as this one.
  const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
  for (const s of open.data) {
    if (s.metadata?.system === SYSTEM_TAG) await stripe.checkout.sessions.expire(s.id);
  }

  const metadata = {
    system: SYSTEM_TAG,
    householdId: p.householdId,
    applicationId: p.applicationId,
    year: String(p.year),
    tier: p.tier,
    uid: caller.uid,
  };
  const label = TIERS[p.tier].lifetime ? "VMSNA Life membership" : `VMSNA ${TIERS[p.tier].label} membership ${p.year}`;
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      customer,
      line_items: [{ price, quantity: 1 }],
      client_reference_id: caller.uid,
      metadata,
      payment_intent_data: { metadata, description: label },
      success_url: `${siteOrigin()}/account/?paid=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteOrigin()}/account/?cancelled=1`,
    },
    // A network retry of this same call returns the same session.
    { idempotencyKey: `membership-checkout:${p.lockId}` },
  );
  if (!session.url) throw new Error(`Stripe returned checkout session ${session.id} without a URL`);

  await db.runTransaction(async (tx) => {
    const appRef = db.collection("applications").doc(p.applicationId);
    const app = await tx.get(appRef);
    tx.update(appRef, {
      checkoutSessionId: session.id,
      checkoutCurrency: currency,
      checkoutCreatedAt: FieldValue.serverTimestamp(),
      ...(app.get("checkoutLockId") === p.lockId
        ? { checkoutLockUntil: FieldValue.delete(), checkoutLockId: FieldValue.delete() }
        : {}),
    });
    logActivity(db, tx, {
      type: "checkout.started",
      householdId: p.householdId,
      actor: caller.uid,
      data: { year: p.year, tier: p.tier, currency },
    });
  });
  logger.info(`Dues checkout ${session.id} for household ${p.householdId} (${p.tier} ${p.year}, ${currency})`);
  return { url: session.url, sessionId: session.id };
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export function isMembershipObject(obj: { metadata?: Stripe.Metadata | null } | null | undefined): boolean {
  return obj?.metadata?.system === SYSTEM_TAG;
}

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

type Outcome =
  | { kind: "already"; householdId: string | null }
  | { kind: "activated"; householdId: string; membershipId: string; firstMembership: boolean }
  | { kind: "review"; householdId: string | null; reason: string }
  | { kind: "duplicate"; householdId: string; reason: string };

/**
 * Turn a paid checkout into a membership. Idempotent: the payment record is
 * the claim, and a second delivery finds it and changes nothing.
 */
export async function activateFromSession(
  db: Db,
  auth: AuthLike,
  session: Stripe.Checkout.Session,
  eventCreated: number,
): Promise<Outcome> {
  const md = session.metadata ?? {};
  const paymentId = idOf(session.payment_intent) ?? session.id;
  const householdId = md.householdId || null;
  const appId = md.applicationId || null;
  const year = Number(md.year);
  const tier = md.tier;
  const paidAt = Timestamp.fromMillis(eventCreated * 1000);

  const outcome = await db.runTransaction<Outcome>(async (tx: Tx) => {
    const paymentRef = db.collection("payments").doc(paymentId);
    const payment = await tx.get(paymentRef);
    if (payment.exists) return { kind: "already", householdId: payment.get("householdId") ?? null };

    const base = {
      householdId,
      applicationId: appId,
      year: Number.isInteger(year) ? year : null,
      tier: isTier(tier) ? tier : null,
      amount: session.amount_total ?? null,
      currency: session.currency ?? null,
      checkoutSessionId: session.id,
      customerId: idOf(session.customer as string | Stripe.Customer | null),
      paidByUid: md.uid || null,
      paidAt,
      recordedAt: FieldValue.serverTimestamp(),
    };

    const review = (reason: string, alertKind = "payment-needs-review"): Outcome => {
      tx.create(paymentRef, { ...base, status: "paid", needsReview: true, reviewReason: reason });
      raiseAlert(db, tx, alertKind, { paymentId, householdId, applicationId: appId, reason, amount: base.amount, currency: base.currency });
      logActivity(db, tx, { type: "payment.needs_review", householdId, actor: "stripe", data: { paymentId, reason } });
      return { kind: "review", householdId, reason };
    };

    if (!householdId || !appId || !isTier(tier) || !Number.isInteger(year)) {
      return review("The payment does not carry a complete membership reference.", "payment-unmatched");
    }
    if (!base.currency || !isCurrency(base.currency) || !base.amount || base.amount <= 0) {
      return review(`Unexpected amount or currency (${base.amount} ${base.currency}).`);
    }

    const appRef = db.collection("applications").doc(appId);
    const householdRef = db.collection("households").doc(householdId);
    const mId = membershipId(householdId, tier, year);
    const lifeId = `${householdId}_life`;
    const refs = [appRef, householdRef, db.collection("memberships").doc(mId)];
    if (mId !== lifeId) refs.push(db.collection("memberships").doc(lifeId));
    const [app, household, membership, life] = await tx.getAll(...refs);

    if (!app.exists || !household.exists) return review("No matching application or household.", "payment-unmatched");
    if (app.get("householdId") !== householdId || app.get("year") !== year || app.get("tier") !== tier) {
      return review("The payment does not match its application (household, year or membership type differ).");
    }
    if (app.get("status") !== "approved") {
      return review(`The application is ${app.get("status")}, not approved.`);
    }
    const due = duesAmount(tier, base.currency);
    if (base.amount !== due) {
      return review(
        due === undefined
          ? `No ${tier} dues amount is defined for ${base.currency}; paid ${base.amount}.`
          : `Paid ${base.amount} ${base.currency}, but ${tier} dues are ${due} ${base.currency}.`,
      );
    }
    const held = [membership, life].find((m) => m?.exists && isAccess(m.get("state")));
    if (held) {
      const reason = `Household already holds membership ${held.id}. Refund this payment in Stripe.`;
      tx.create(paymentRef, { ...base, status: "duplicate", needsRefund: true, reviewReason: reason });
      raiseAlert(db, tx, "payment-duplicate", { paymentId, householdId, applicationId: appId, reason, amount: base.amount, currency: base.currency });
      logActivity(db, tx, { type: "payment.duplicate", householdId, actor: "stripe", data: { paymentId } });
      return { kind: "duplicate", householdId, reason };
    }

    const firstMembership = !household.get("memberNumber");
    const number = firstMembership ? await reserveMemberNumber(db, tx) : null;
    const receipt = await reserveReceiptNumber(db, tx, year);

    // --- writes ---
    tx.create(paymentRef, { ...base, status: "paid", membershipId: mId, receiptNumber: receipt.value });
    receipt.commit();
    tx.set(db.collection("memberships").doc(mId), {
      householdId,
      year,
      tier,
      state: "active",
      validFrom: paidAt,
      validTo: Timestamp.fromDate(TIERS[tier].lifetime ? LIFE_VALID_TO : validTo(year)),
      paymentRef: paymentId,
      applicationId: appId,
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.update(appRef, { paidAt, paymentId, membershipId: mId, updatedAt: FieldValue.serverTimestamp() });
    if (number) {
      number.commit();
      tx.update(householdRef, { memberNumber: number.value, updatedAt: FieldValue.serverTimestamp() });
    }
    // In this transaction, so a receipt exists exactly when the payment does.
    queueEmail(db, tx, { template: "T5", householdId, applicationId: appId, paymentId, membershipId: mId, uid: md.uid || undefined });
    if (firstMembership) queueEmail(db, tx, { template: "T6", householdId, membershipId: mId });
    logActivity(db, tx, {
      type: "membership.paid",
      householdId,
      actor: md.uid || "stripe",
      data: { year, tier, amount: base.amount, currency: base.currency, paymentId },
    });
    return { kind: "activated", householdId, membershipId: mId, firstMembership };
  });

  if (outcome.kind === "activated") {
    logger.info(`Membership ${outcome.membershipId} activated by payment ${paymentId}; receipt${outcome.firstMembership ? " and welcome" : ""} queued`);
  } else if (outcome.kind === "already") {
    logger.info(`Payment ${paymentId} already recorded; nothing to do`);
  } else {
    logger.warn(`Payment ${paymentId} recorded for review: ${outcome.reason}`);
  }
  // Re-run on every delivery, the repeat included, so a failure here is
  // repaired by Stripe's retry. Also done by the membershipSyncAccess trigger.
  if (outcome.householdId) await syncHouseholdAccess(db, auth, outcome.householdId);
  return outcome;
}

/**
 * A refund recorded in Stripe. The payment record follows it. A full refund
 * of the payment that bought a membership ends that membership (dues are
 * non-refundable, so a full refund is a committee decision to undo it). A
 * partial refund, or a refund of a duplicate, changes no membership.
 */
export async function applyRefund(db: Db, auth: AuthLike, charge: Stripe.Charge, eventCreated: number): Promise<void> {
  const paymentId = idOf(charge.payment_intent as string | Stripe.PaymentIntent | null);
  if (!paymentId) throw new Error(`Refunded charge ${charge.id} has no payment intent`);
  const full = charge.refunded === true;

  const householdId = await db.runTransaction(async (tx) => {
    const paymentRef = db.collection("payments").doc(paymentId);
    const payment = await tx.get(paymentRef);
    if (!payment.exists) {
      // Stripe does not promise order. Fail so the event is retried once the
      // payment itself has been recorded.
      throw new Error(`Refund for payment ${paymentId} arrived before the payment was recorded; retry`);
    }
    const already = Number(payment.get("amountRefunded") ?? 0);
    if (charge.amount_refunded < already) return payment.get("householdId") as string; // an older event

    const mId = payment.get("membershipId") as string | undefined;
    const membership = mId ? await tx.get(db.collection("memberships").doc(mId)) : null;

    const status = payment.get("status") === "duplicate" ? "duplicate" : full ? "refunded" : "partially_refunded";
    tx.update(paymentRef, {
      status,
      amountRefunded: charge.amount_refunded,
      refundedAt: Timestamp.fromMillis(eventCreated * 1000),
      needsRefund: payment.get("status") === "duplicate" ? !full : FieldValue.delete(),
    });
    if (full && membership?.exists && membership.get("paymentRef") === paymentId && membership.get("state") === "active") {
      tx.update(membership.ref, { state: "refunded", refundedAt: FieldValue.serverTimestamp() });
      logActivity(db, tx, { type: "membership.refunded", householdId: payment.get("householdId"), actor: "stripe", data: { paymentId } });
    } else {
      logActivity(db, tx, {
        type: full ? "payment.refunded" : "payment.partially_refunded",
        householdId: payment.get("householdId"),
        actor: "stripe",
        data: { paymentId, amountRefunded: charge.amount_refunded },
      });
    }
    return payment.get("householdId") as string;
  });

  logger.info(`Refund on payment ${paymentId} recorded (${full ? "full" : "partial"})`);
  if (householdId) await syncHouseholdAccess(db, auth, householdId);
}

/**
 * A card dispute. While it is open nothing changes, and a person decides
 * whether to contest it. A dispute that closes as lost means the bank took
 * the dues back, so it ends the membership that payment bought, as a full
 * refund does.
 */
async function recordDispute(db: Db, auth: AuthLike, dispute: Stripe.Dispute): Promise<boolean> {
  const paymentId = idOf(dispute.payment_intent as string | Stripe.PaymentIntent | null);
  if (!paymentId) return false;
  const lost = dispute.status === "lost";

  const householdId = await db.runTransaction(async (tx) => {
    const ref = db.collection("payments").doc(paymentId);
    const payment = await tx.get(ref);
    if (!payment.exists) return undefined;
    const hid = (payment.get("householdId") as string | null) ?? null;
    const mId = payment.get("membershipId");
    const membership = lost && typeof mId === "string" ? await tx.get(db.collection("memberships").doc(mId)) : null;

    tx.update(ref, { disputed: true, disputeId: dispute.id, disputeStatus: dispute.status, disputeReason: dispute.reason });
    raiseAlert(db, tx, lost ? "payment-dispute-lost" : "payment-disputed", {
      paymentId,
      householdId: hid,
      disputeId: dispute.id,
      disputeStatus: dispute.status,
      amount: dispute.amount,
    });
    if (membership?.exists && membership.get("paymentRef") === paymentId && isAccess(membership.get("state"))) {
      tx.update(membership.ref, { state: "dispute_lost", endedAt: FieldValue.serverTimestamp() });
      logActivity(db, tx, { type: "membership.dispute_lost", householdId: hid, actor: "stripe", data: { paymentId, disputeId: dispute.id } });
    }
    return hid;
  });
  if (householdId === undefined) return false;

  logger.warn(`Dispute ${dispute.id} on membership payment ${paymentId} is ${dispute.status}`);
  if (lost && householdId) await syncHouseholdAccess(db, auth, householdId);
  return true;
}

/**
 * Called first by the shared Stripe webhook (stripe/webhook.ts). Returns true
 * when the event belonged to this system and was handled here; false sends it
 * on to the legacy handlers. Throwing makes the webhook answer 500, and
 * Stripe retries.
 */
export async function handleMembershipStripeEvent(db: Db, auth: AuthLike, event: Stripe.Event): Promise<boolean> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (!isMembershipObject(session)) return false;
      if (session.payment_status !== "paid") {
        // A delayed method (bank debit) completes unpaid and settles later
        // with async_payment_succeeded. Nothing is granted until then.
        logger.info(`Dues checkout ${session.id} completed with payment_status "${session.payment_status}"; waiting`);
        return true;
      }
      await activateFromSession(db, auth, session, event.created);
      return true;
    }

    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (!isMembershipObject(session)) return false;
      await db.runTransaction(async (tx) => {
        logActivity(db, tx, {
          type: "payment.failed",
          householdId: session.metadata?.householdId ?? null,
          actor: "stripe",
          data: { checkoutSessionId: session.id },
        });
      });
      logger.warn(`Dues payment failed for checkout ${session.id}`);
      return true;
    }

    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      return isMembershipObject(session);
    }

    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const paymentId = idOf(charge.payment_intent as string | Stripe.PaymentIntent | null);
      const known = paymentId ? (await db.collection("payments").doc(paymentId).get()).exists : false;
      if (!known && !isMembershipObject(charge)) return false;
      await applyRefund(db, auth, charge, event.created);
      return true;
    }

    case "charge.dispute.created":
    case "charge.dispute.closed":
      return recordDispute(db, auth, event.data.object as Stripe.Dispute);

    default:
      return false;
  }
}

/** The entry point stripe/webhook.ts calls, with the deployed database and Auth. */
export function routeMembershipStripeEvent(event: Stripe.Event): Promise<boolean> {
  return handleMembershipStripeEvent(membershipDb(), admin.auth(), event);
}
