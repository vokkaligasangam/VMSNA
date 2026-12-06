/**
 * Membership email (plan phase 4): the outbox and the messages members get.
 *
 * A state change that owes someone an email writes an emailOutbox document
 * inside its own transaction, so the email exists if and only if the change
 * committed: an approval that rolled back sends nothing, and a webhook
 * redelivery that changes nothing writes nothing. The document ID is the
 * thing the email is about (T5_<paymentId>), which makes the claim visible.
 *
 * membershipSendEmail (api.ts) sends each document once, through Amazon SES
 * from support@vmsna.org. It claims the document before sending, so a
 * repeated trigger delivery cannot send twice; a send that fails is marked
 * "failed" with the reason and is not retried by itself (in the SES sandbox
 * an unverified address fails the same way every time).
 *
 * Messages are built when they are sent, from the records as they are then,
 * and only from what the database holds: nothing here comes from a client.
 *
 * Built so far: T3 approved, T5 receipt, T6 welcome. Still parked in
 * store.ts: T2 application received, T4 not approved, C1 committee notice.
 */
import * as logger from "firebase-functions/logger";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { ADMIN_INBOX, detailTable, escapeHtml, layout } from "../lib/mailer.js";
import { TIERS, duesAmount, isCurrency, isTier, siteOrigin, type Tier } from "./config.js";

type Db = FirebaseFirestore.Firestore;
type Tx = FirebaseFirestore.Transaction;

export const OUTBOX = "emailOutbox";

export type Template = "T3" | "T5" | "T6";

export interface OutboxRequest {
  template: Template;
  householdId: string;
  applicationId?: string;
  paymentId?: string;
  membershipId?: string;
  /** Who paid, for a receipt. */
  uid?: string;
}

export type SendFn = (message: { to: string; subject: string; html: string; replyTo?: string }) => Promise<boolean>;

function outboxId(r: OutboxRequest): string {
  switch (r.template) {
    case "T3":
      return `T3_${r.applicationId}`;
    case "T5":
      return `T5_${r.paymentId}`;
    case "T6":
      return `T6_${r.householdId}`;
  }
}

/**
 * Queue an email as part of the caller's transaction. set, not create: the
 * IDs are unique to their event, and if that were ever broken, a queued email
 * that is not sent again is better than a payment that cannot be recorded.
 */
export function queueEmail(db: Db, tx: Tx, request: OutboxRequest): void {
  const clean = Object.fromEntries(Object.entries(request).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  tx.set(db.collection(OUTBOX).doc(outboxId(request)), {
    ...clean,
    status: "pending",
    attempts: 0,
    createdAt: FieldValue.serverTimestamp(),
  });
}

// ---------------------------------------------------------------------------
// Composing
// ---------------------------------------------------------------------------

const ZONE = "America/Los_Angeles";

export function formatMoney(minor: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
  }).format(minor / 100);
}

/** "6 December 2026", in the membership calendar's time zone. */
export function formatDate(value: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, day: "numeric", month: "long", year: "numeric" }).formatToParts(value);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("year")}`;
}

function dateOf(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  return null;
}

function paragraph(html: string): string {
  return `<p style="font-size:15px;line-height:1.55;margin:0 0 14px">${html}</p>`;
}

function membershipLabel(tier: Tier, year: number): string {
  return TIERS[tier].lifetime ? "Life membership" : `${TIERS[tier].label} membership for ${year}`;
}

function validThrough(tier: Tier, year: number): string {
  return TIERS[tier].lifetime ? "For life" : `31 December ${year}`;
}

interface Composed {
  to: string;
  subject: string;
  html: string;
}

class Unsendable extends Error {}

async function household(db: Db, householdId: string) {
  const [h, primary] = await Promise.all([
    db.collection("households").doc(householdId).get(),
    db.collection("households").doc(householdId).collection("people").doc("primary").get(),
  ]);
  if (!h.exists) throw new Unsendable(`Household ${householdId} does not exist`);
  const name = typeof primary.get("name") === "string" && primary.get("name").trim() ? String(primary.get("name")).trim() : null;
  return {
    primaryEmail: typeof h.get("primaryEmail") === "string" ? String(h.get("primaryEmail")) : null,
    partnerEmail: typeof h.get("partnerEmail") === "string" && h.get("partnerEmail") ? String(h.get("partnerEmail")) : null,
    partnerJoined: Boolean(h.get("partnerUid")),
    memberNumber: h.get("memberNumber") ?? null,
    greeting: name ? `Dear ${escapeHtml(name)},` : "Hello,",
    name,
  };
}

async function approved(db: Db, r: FirebaseFirestore.DocumentData): Promise<Composed> {
  const [app, h] = await Promise.all([db.collection("applications").doc(String(r.applicationId)).get(), household(db, r.householdId)]);
  const tier = app.get("tier");
  const year = Number(app.get("year"));
  if (!app.exists || !isTier(tier) || !Number.isInteger(year)) throw new Unsendable(`Application ${r.applicationId} is not a complete application`);
  if (app.get("status") !== "approved") throw new Unsendable(`Application ${r.applicationId} is ${app.get("status")}, not approved`);
  if (!h.primaryEmail) throw new Unsendable(`Household ${r.householdId} has no email address`);

  const life = TIERS[tier].lifetime;
  const due = duesAmount(tier, "usd");
  const amount = due === undefined ? "" : ` of ${formatMoney(due, "usd")}`;
  const kind = app.get("kind");
  const opening =
    kind === "renewal"
      ? `Thank you for renewing. Your ${escapeHtml(TIERS[tier].label)} membership for ${year} is approved.`
      : kind === "legacy"
        ? `Welcome back. Your ${escapeHtml(TIERS[tier].label)} membership${life ? "" : ` for ${year}`} is approved, with no need for a second review.`
        : `The membership committee has approved your application for ${escapeHtml(life ? "Life membership" : `${TIERS[tier].label} membership for ${year}`)}.`;
  const term = life
    ? `Pay the one-time dues${amount} to start your Life membership.`
    : `Pay your dues${amount} to start your membership. It runs through 31 December ${year}.`;

  return {
    to: h.primaryEmail,
    subject: life ? "Your VMSNA Life membership is approved" : `Your VMSNA membership for ${year} is approved`,
    html: layout(
      "Your membership is approved",
      paragraph(h.greeting) +
        paragraph(opening) +
        paragraph(`${term} Sign in with this email address and pay from your account page.`) +
        paragraph("Dues are not refundable once paid."),
      { href: `${siteOrigin()}/account/`, label: "Pay your dues" },
    ),
  };
}

async function receipt(db: Db, r: FirebaseFirestore.DocumentData): Promise<Composed> {
  const [payment, h, payer] = await Promise.all([
    db.collection("payments").doc(String(r.paymentId)).get(),
    household(db, r.householdId),
    r.uid ? db.collection("accounts").doc(String(r.uid)).get() : Promise.resolve(null),
  ]);
  if (!payment.exists || payment.get("status") !== "paid" || !payment.get("receiptNumber")) {
    throw new Unsendable(`Payment ${r.paymentId} is not a recorded membership payment`);
  }
  const tier = payment.get("tier");
  const year = Number(payment.get("year"));
  const amount = Number(payment.get("amount"));
  const currency = String(payment.get("currency") ?? "");
  if (!isTier(tier) || !Number.isInteger(year) || !Number.isInteger(amount) || !isCurrency(currency)) {
    throw new Unsendable(`Payment ${r.paymentId} is incomplete`);
  }
  const to = (payer?.exists && typeof payer.get("email") === "string" ? String(payer.get("email")) : null) ?? h.primaryEmail;
  if (!to) throw new Unsendable(`Household ${r.householdId} has no email address`);

  const number = String(payment.get("receiptNumber"));
  const paidAt = dateOf(payment.get("paidAt"));
  const org = process.env.ORG_LEGAL_NAME || "Vokkaliga Mahajana Sangam North America";
  return {
    to,
    subject: `Your VMSNA receipt ${number}`,
    html: layout(
      `Receipt ${number}`,
      paragraph(h.greeting) +
        paragraph(`Thank you. We have received your dues for ${escapeHtml(membershipLabel(tier, year))}.`) +
        detailTable([
          ["Receipt number", number],
          ["Date paid", paidAt ? formatDate(paidAt) : ""],
          ["Received from", h.name ?? to],
          ["For", membershipLabel(tier, year)],
          ["Valid through", validThrough(tier, year)],
          ["Amount", `${formatMoney(amount, currency)} ${currency.toUpperCase()}`],
          ["Payment reference", String(r.paymentId)],
        ]) +
        paragraph(`Received by ${escapeHtml(org)}. Membership dues are not refundable. Please keep this email as your receipt.`),
      { href: `${siteOrigin()}/account/`, label: "View your membership" },
    ),
  };
}

async function welcome(db: Db, r: FirebaseFirestore.DocumentData): Promise<Composed> {
  const [membership, h] = await Promise.all([
    db.collection("memberships").doc(String(r.membershipId)).get(),
    household(db, r.householdId),
  ]);
  const tier = membership.get("tier");
  const year = Number(membership.get("year"));
  if (!membership.exists || !isTier(tier) || !Number.isInteger(year)) throw new Unsendable(`Membership ${r.membershipId} does not exist`);
  if (!h.primaryEmail) throw new Unsendable(`Household ${r.householdId} has no email address`);
  if (!h.memberNumber) throw new Unsendable(`Household ${r.householdId} has no member number`);

  const partner =
    TIERS[tier].adults === 2 && h.partnerEmail && !h.partnerJoined
      ? paragraph(
          `Your membership covers your spouse or partner too. Ask them to sign up at ` +
            `<a href="${siteOrigin()}/join/" style="color:#b4532a">${escapeHtml(siteOrigin().replace(/^https?:\/\//, ""))}/join</a> ` +
            `with ${escapeHtml(h.partnerEmail)}, and they will be offered your household.`,
        )
      : "";
  return {
    to: h.primaryEmail,
    subject: `Welcome to VMSNA, member ${h.memberNumber}`,
    html: layout(
      "Welcome to VMSNA",
      paragraph(h.greeting) +
        paragraph("Welcome to Vokkaliga Mahajana Sangam North America. We are glad to have you with us.") +
        detailTable([
          ["Member number", String(h.memberNumber)],
          ["Membership", membershipLabel(tier, year)],
          ["Valid through", validThrough(tier, year)],
        ]) +
        partner +
        paragraph("Sign in to the website with this email address to see your membership and the members’ pages."),
      { href: `${siteOrigin()}/account/`, label: "Go to your account" },
    ),
  };
}

export async function composeEmail(db: Db, request: FirebaseFirestore.DocumentData): Promise<Composed> {
  switch (request.template as Template) {
    case "T3":
      return approved(db, request);
    case "T5":
      return receipt(db, request);
    case "T6":
      return welcome(db, request);
    default:
      throw new Unsendable(`Unknown template ${String(request.template)}`);
  }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/**
 * Send one outbox document, once. Returns what became of it. Never throws for
 * a message that cannot be sent; it is marked and logged instead, so the
 * trigger does not retry it.
 */
export async function deliverEmail(db: Db, id: string, send: SendFn): Promise<"sent" | "failed" | "skipped"> {
  const ref = db.collection(OUTBOX).doc(id);
  const claimed = await db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists || doc.get("status") !== "pending") return null;
    tx.update(ref, { status: "sending", attempts: FieldValue.increment(1), claimedAt: FieldValue.serverTimestamp() });
    return doc.data() ?? null;
  });
  if (!claimed) return "skipped";

  let message: Composed;
  try {
    message = await composeEmail(db, claimed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error(`Email ${id} not sent: ${reason}`);
    await ref.update({ status: "failed", error: reason.slice(0, 500), failedAt: FieldValue.serverTimestamp() });
    return "failed";
  }

  // vmsna.org has no mailbox, so a member's reply goes to the committee inbox.
  const ok = await send({ ...message, replyTo: ADMIN_INBOX });
  await ref.update({
    status: ok ? "sent" : "failed",
    to: message.to,
    subject: message.subject,
    ...(ok ? { sentAt: FieldValue.serverTimestamp() } : { error: "The mail service did not accept it (see the function log)", failedAt: FieldValue.serverTimestamp() }),
  });
  if (ok) logger.info(`Email ${id} sent`);
  return ok ? "sent" : "failed";
}
