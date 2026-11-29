/**
 * Donations: recording them, and the donor's receipt.
 *
 * Every donation Checkout Session, subscription and payment intent carries
 * metadata.kind = "donation" (see sessions.ts). The webhook uses that tag to
 * keep donations entirely separate from membership: before this module, a
 * signed-in member who set up a monthly gift had their *membership* marked
 * active by it, received "your membership is active" receipts each month,
 * and was put into membership grace — and later lost access — when they
 * stopped the gift.
 *
 * Receipts
 * --------
 * One receipt per successful payment:
 *   - one-time gift   → when Checkout completes with payment_status "paid",
 *                       or on checkout.session.async_payment_succeeded for
 *                       delayed methods (e.g. US bank debit);
 *   - monthly gift    → on every invoice.paid, including the first.
 * The Checkout completion of a monthly gift sends nothing, so the first
 * month is not receipted twice.
 *
 * A receipt is claimed in donationReceipts/{paymentRef} with create(), which
 * fails if it already exists. Stripe's at-least-once delivery therefore never
 * produces a second email even if the event ledger were bypassed.
 *
 * What the receipt says is what a US donor needs for a contribution
 * acknowledgment: the organisation's legal name, the amount and date, and
 * that no goods or services were provided in exchange. The EIN and the
 * deductibility sentence appear only when ORG_EIN is configured, so the
 * receipt never asserts a tax status nobody has confirmed.
 */
import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import type Stripe from "stripe";
import { escapeHtml, layout, send, detailTable } from "../lib/mailer.js";

/** Bylaws §1.1. Override with ORG_LEGAL_NAME if the registered name differs. */
export const ORG_LEGAL_NAME = (): string =>
  process.env.ORG_LEGAL_NAME || "Vokkaliga Mahajana Sangam North America Incorporated";

const ORG_EIN = (): string | null => (process.env.ORG_EIN || "").trim() || null;

// ------------------------------------------------------------ classification

type WithMetadata = { metadata?: Stripe.Metadata | null } | null | undefined;

export function isDonation(obj: WithMetadata): boolean {
  return obj?.metadata?.kind === "donation";
}

/** An invoice belongs to a donation if its subscription was a donation. */
export function isDonationInvoice(invoice: Stripe.Invoice): boolean {
  return invoice.parent?.subscription_details?.metadata?.kind === "donation";
}

// ------------------------------------------------------------ formatting

export function formatAmount(minor: number | null | undefined, currency: string | null | undefined): string {
  const code = (currency || "usd").toUpperCase();
  const value = (minor ?? 0) / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(value);
  } catch {
    return `${value.toFixed(2)} ${code}`;
  }
}

export function formatDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString("en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "America/New_York",
  });
}

export interface ReceiptInput {
  /** Stable identifier shown on the receipt: payment intent or invoice id. */
  reference: string;
  name: string | null;
  amount: number;
  currency: string;
  /** Unix seconds. */
  paidAt: number;
  recurring: boolean;
}

export function receiptEmail(r: ReceiptInput): { subject: string; html: string } {
  const ein = ORG_EIN();
  const amount = formatAmount(r.amount, r.currency);
  const greeting = r.name?.trim() ? `Dear ${escapeHtml(r.name.trim().split(/\s+/)[0])},` : "Dear friend,";
  const p = (html: string) => `<p style="font-size:15px;line-height:1.6;margin:0 0 14px">${html}</p>`;

  const rows: [string, unknown][] = [
    ["Receipt number", r.reference],
    ["Date", formatDate(r.paidAt)],
    ["Donor", r.name || "—"],
    ["Amount", amount],
    ["Type", r.recurring ? "Monthly gift" : "One-time gift"],
    ["Received by", ORG_LEGAL_NAME()],
  ];
  if (ein) rows.push(["EIN", ein]);

  const body = [
    p(greeting),
    p(
      `Thank you for your ${r.recurring ? "monthly gift" : "gift"} of <strong>${escapeHtml(amount)}</strong> to ` +
        "VMSNA. It funds scholarships, the chapters' youth and language programmes, and support for families in our community.",
    ),
    detailTable(rows),
    p("<strong>No goods or services were provided in exchange for this contribution.</strong>"),
    ein
      ? p(
          `${escapeHtml(ORG_LEGAL_NAME())} is a tax-exempt organisation under section 501(c)(3) of the US Internal Revenue Code. ` +
            "Contributions are tax-deductible for US taxpayers to the extent allowed by law. Please keep this email as your receipt.",
        )
      : p("Please keep this email as your receipt."),
    r.recurring
      ? p("You will receive a receipt like this for every monthly payment. To change or stop your monthly gift, simply reply to this email.")
      : "",
  ].join("");

  return {
    subject: `Your donation receipt — ${amount}`,
    html: layout("Thank you for your donation", body),
  };
}

// ------------------------------------------------------------ persistence

const db = () => admin.firestore();

/** Claim the right to send the receipt for this payment. True once only. */
async function claimReceipt(reference: string): Promise<boolean> {
  try {
    await db()
      .collection("donationReceipts")
      .doc(reference)
      .create({ claimedAt: admin.firestore.FieldValue.serverTimestamp() });
    return true;
  } catch {
    logger.info(`Receipt for ${reference} already sent — skipping`);
    return false;
  }
}

async function sendReceipt(to: string | null, input: ReceiptInput, donationRef: FirebaseFirestore.DocumentReference) {
  if (!to) {
    logger.warn(`Donation ${input.reference} has no email address; no receipt sent`);
    await donationRef.set({ receiptStatus: "no-email" }, { merge: true });
    return;
  }
  if (!(await claimReceipt(input.reference))) return;
  const ok = await send({ to, ...receiptEmail(input), replyTo: "info@vmsna.org" });
  await donationRef.set(
    {
      receiptStatus: ok ? "sent" : "failed",
      receiptSentAt: ok ? admin.firestore.FieldValue.serverTimestamp() : null,
    },
    { merge: true },
  );
  if (!ok) logger.error(`Receipt email for donation ${input.reference} FAILED — resend by hand`);
}

/** checkout.session.completed / async_payment_succeeded / async_payment_failed. */
export async function handleDonationSession(
  session: Stripe.Checkout.Session,
  eventType: string,
  eventCreated: number,
): Promise<void> {
  const recurring = session.mode === "subscription";
  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : null;
  const status =
    eventType === "checkout.session.async_payment_failed"
      ? "failed"
      : session.payment_status === "paid" || eventType === "checkout.session.async_payment_succeeded"
        ? "paid"
        : "pending";

  const ref = db().collection("donations").doc(session.id);
  await ref.set(
    {
      uid: session.metadata?.uid === "anonymous" ? null : (session.metadata?.uid ?? null),
      amount: session.amount_total,
      currency: session.currency,
      recurring,
      email: session.customer_details?.email ?? null,
      name: session.customer_details?.name ?? null,
      paymentIntentId,
      subscriptionId: typeof session.subscription === "string" ? session.subscription : null,
      // A monthly gift's payments are recorded per invoice; this record is
      // the pledge, and its status follows the subscription.
      status: recurring ? "active" : status,
      created: admin.firestore.Timestamp.fromMillis((session.created ?? eventCreated) * 1000),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  logger.info(`Donation ${session.id} recorded (${recurring ? "monthly" : status})`);

  // Monthly gifts are receipted per invoice.
  if (recurring || status !== "paid") return;

  await sendReceipt(
    session.customer_details?.email ?? null,
    {
      reference: paymentIntentId ?? session.id,
      name: session.customer_details?.name ?? null,
      amount: session.amount_total ?? 0,
      currency: session.currency ?? "usd",
      paidAt: eventCreated,
      recurring: false,
    },
    ref,
  );
}

/** invoice.paid for a monthly gift: one payment record and one receipt. */
export async function handleDonationInvoice(invoice: Stripe.Invoice, eventCreated: number): Promise<void> {
  const reference = invoice.id ?? `inv_${eventCreated}`;
  const subscriptionId = (() => {
    const s = invoice.parent?.subscription_details?.subscription;
    return typeof s === "string" ? s : (s?.id ?? null);
  })();
  const paidAt = invoice.status_transitions?.paid_at ?? eventCreated;

  const ref = db().collection("donations").doc(reference);
  await ref.set(
    {
      uid:
        invoice.parent?.subscription_details?.metadata?.uid === "anonymous"
          ? null
          : (invoice.parent?.subscription_details?.metadata?.uid ?? null),
      amount: invoice.amount_paid,
      currency: invoice.currency,
      recurring: true,
      email: invoice.customer_email ?? null,
      name: invoice.customer_name ?? null,
      subscriptionId,
      invoiceId: invoice.id ?? null,
      hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
      status: "paid",
      created: admin.firestore.Timestamp.fromMillis(paidAt * 1000),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  await sendReceipt(
    invoice.customer_email ?? null,
    {
      reference,
      name: invoice.customer_name ?? null,
      amount: invoice.amount_paid,
      currency: invoice.currency,
      paidAt,
      recurring: true,
    },
    ref,
  );
}

/** A monthly gift's subscription changed: keep its pledge record current. */
export async function handleDonationSubscription(sub: Stripe.Subscription): Promise<void> {
  const pledges = await db().collection("donations").where("subscriptionId", "==", sub.id).limit(5).get();
  const status = sub.status === "canceled" ? "cancelled" : sub.status;
  await Promise.all(
    pledges.docs
      .filter((d) => d.data().invoiceId == null) // the pledge, not the monthly payments
      .map((d) => d.ref.set({ status, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true })),
  );
  logger.info(`Donation subscription ${sub.id} is ${status}`);
}

/**
 * A refund on a donation. Marks the matching record; never sends anything,
 * because a refund is usually a correction the treasurer already discussed.
 */
export async function markDonationRefund(charge: Stripe.Charge): Promise<boolean> {
  const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
  if (!pi) return false;
  const matches = await db().collection("donations").where("paymentIntentId", "==", pi).limit(1).get();
  if (matches.empty) return false;
  await matches.docs[0].ref.set(
    {
      status: charge.amount_refunded >= charge.amount ? "refunded" : "partially-refunded",
      amountRefunded: charge.amount_refunded,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  logger.warn(`Donation refund recorded for ${pi}: ${formatAmount(charge.amount_refunded, charge.currency)}`);
  return true;
}
