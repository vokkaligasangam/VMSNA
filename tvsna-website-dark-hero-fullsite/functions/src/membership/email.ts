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
 * The catalogue: T2 application received, T3 approved, T4 not approved,
 * T5 receipt, T6 welcome, and C1 new application, which goes to the
 * committee inbox rather than to a member.
 */
import * as logger from "firebase-functions/logger";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { ADMIN_INBOX, detailTable, escapeHtml, layout } from "../lib/mailer.js";
import { TIERS, duesAmount, isCurrency, isTier, siteOrigin, type Tier } from "./config.js";

type Db = FirebaseFirestore.Firestore;
type Tx = FirebaseFirestore.Transaction;

export const OUTBOX = "emailOutbox";

export type Template = "T2" | "T3" | "T4" | "T5" | "T6" | "C1" | "A1";

export interface OutboxRequest {
  template: Template;
  householdId: string;
  applicationId?: string;
  paymentId?: string;
  membershipId?: string;
  /** Who paid, for a receipt. */
  uid?: string;
  /**
   * Which sending of the application this is (1, 2, ...). An application
   * withdrawn and sent again keeps its ID, so T2 and C1 need this to be
   * unique to the sending.
   */
  submission?: number;
}

export type SendFn = (message: { to: string; subject: string; html: string; replyTo?: string }) => Promise<boolean>;

function outboxId(r: OutboxRequest): string {
  switch (r.template) {
    case "T2":
    case "C1":
      return `${r.template}_${r.applicationId}_${r.submission}`;
    case "T3":
      return `T3_${r.applicationId}`;
    case "T4":
      return `T4_${r.applicationId}`;
    case "T5":
      return `T5_${r.paymentId}`;
    case "T6":
      return `T6_${r.householdId}`;
    case "A1":
      throw new Error("A1 emails are queued with queueRenderedEmail");
  }
}

/**
 * Queue an email that is already written: the sign-in emails (A1), whose
 * links Firebase Auth makes in a function that may use Auth, while sending
 * stays with the one account the mail service trusts. The body holds a
 * sign-in link, so it is removed once the email has gone.
 */
export async function queueRenderedEmail(db: Db, message: { to: string; subject: string; html: string }): Promise<void> {
  await db.collection(OUTBOX).add({
    template: "A1",
    to: message.to,
    subject: message.subject,
    html: message.html,
    status: "pending",
    attempts: 0,
    createdAt: FieldValue.serverTimestamp(),
  });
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

async function application(db: Db, applicationId: unknown, status: string) {
  const app = await db.collection("applications").doc(String(applicationId)).get();
  const tier = app.get("tier");
  const year = Number(app.get("year"));
  if (!app.exists || !isTier(tier) || !Number.isInteger(year)) throw new Unsendable(`Application ${applicationId} is not a complete application`);
  // Checked when sending: an application withdrawn or decided in the seconds
  // after it was sent no longer needs its "received" email.
  if (app.get("status") !== status) throw new Unsendable(`Application ${applicationId} is ${app.get("status")}, not ${status}`);
  return { app, tier, year };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function received(db: Db, r: FirebaseFirestore.DocumentData): Promise<Composed> {
  const [{ app, tier, year }, h] = await Promise.all([application(db, r.applicationId, "submitted"), household(db, r.householdId)]);
  if (!h.primaryEmail) throw new Unsendable(`Household ${r.householdId} has no email address`);
  const sentAt = dateOf(app.get("submittedAt"));
  return {
    to: h.primaryEmail,
    subject: "We have your VMSNA membership application",
    html: layout(
      "We have your application",
      paragraph(h.greeting) +
        paragraph(
          `Thank you for applying for ${escapeHtml(membershipLabel(tier, year))}. The membership committee reviews ` +
            "every application, and we will email you at this address when yours has been decided.",
        ) +
        detailTable([
          ["Membership", membershipLabel(tier, year)],
          ["Sent", sentAt ? formatDate(sentAt) : ""],
        ]) +
        paragraph("There is nothing to pay yet. If your application is approved, we will email you how to pay your dues.") +
        paragraph("You can see where your application stands, or withdraw it, on your account page."),
      { href: `${siteOrigin()}/account/`, label: "View your application" },
    ),
  };
}

async function notApproved(db: Db, r: FirebaseFirestore.DocumentData): Promise<Composed> {
  const [{ app, tier, year }, h] = await Promise.all([application(db, r.applicationId, "rejected"), household(db, r.householdId)]);
  if (!h.primaryEmail) throw new Unsendable(`Household ${r.householdId} has no email address`);
  // The reason reaches the applicant only if the committee chose to share it.
  const reason = app.get("shareReason") === true ? text(app.get("reason")) : "";
  const note = reason
    ? paragraph("The committee’s note:") +
      `<blockquote style="margin:0 0 14px;padding:8px 14px;border-left:3px solid #d8c9b8;color:#3d3024;font-size:15px;line-height:1.55">${escapeHtml(reason).replace(/\r?\n/g, "<br>")}</blockquote>`
    : "";
  return {
    to: h.primaryEmail,
    subject: "Your VMSNA membership application",
    html: layout(
      "About your application",
      paragraph(h.greeting) +
        paragraph(
          `Thank you for applying for ${escapeHtml(membershipLabel(tier, year))}. The membership committee has ` +
            "reviewed your application and is not able to approve it.",
        ) +
        note +
        paragraph("If you have a question about this, reply to this email and the committee will get back to you."),
    ),
  };
}

/** C1: to the committee inbox, with enough to recognise the applicant. */
async function committeeNotice(db: Db, r: FirebaseFirestore.DocumentData): Promise<Composed> {
  const [{ app, tier, year }, h] = await Promise.all([application(db, r.applicationId, "submitted"), household(db, r.householdId)]);
  const snapshot = (app.get("snapshot") ?? {}) as Record<string, unknown>;
  const primary = (snapshot.primary ?? {}) as Record<string, unknown>;
  const partner = (snapshot.partner ?? null) as Record<string, unknown> | null;
  const address = (snapshot.address ?? {}) as Record<string, unknown>;
  const children = Array.isArray(snapshot.children) ? snapshot.children.length : 0;
  const name = text(primary.name).replace(/\s+/g, " ") || h.name || "An applicant";

  const rows: [string, unknown][] = [
    ["Name", name],
    ["Email", text(primary.email) || h.primaryEmail || ""],
    ["Phone", text(primary.phone)],
    ["Location", [address.city, address.region, address.country].map(text).filter(Boolean).join(", ")],
    ["Profession", text(primary.profession)],
    ["Membership", membershipLabel(tier, year)],
  ];
  if (partner && text(partner.name)) rows.push(["Spouse or partner", text(partner.name)]);
  if (children) rows.push(["Children", String(children)]);
  if (Number(r.submission) > 1) rows.push(["Note", `Withdrawn and sent again (sending ${Number(r.submission)})`]);

  return {
    to: ADMIN_INBOX,
    subject: `New membership application: ${name}`,
    html: layout(
      "New membership application",
      paragraph("A membership application is waiting for the committee’s decision.") +
        detailTable(rows) +
        paragraph("The applicant has been told it was received. Nothing is due from them until it is approved."),
      { href: `${siteOrigin()}/admin/applications/`, label: "Review applications" },
    ),
  };
}

export async function composeEmail(db: Db, request: FirebaseFirestore.DocumentData): Promise<Composed> {
  switch (request.template as Template) {
    case "T2":
      return received(db, request);
    case "T4":
      return notApproved(db, request);
    case "C1":
      return committeeNotice(db, request);
    case "T3":
      return approved(db, request);
    case "T5":
      return receipt(db, request);
    case "T6":
      return welcome(db, request);
    case "A1":
      return { to: String(request.to), subject: String(request.subject), html: String(request.html) };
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
    ...(claimed.template === "A1" ? { html: FieldValue.delete() } : {}),
    ...(ok ? { sentAt: FieldValue.serverTimestamp() } : { error: "The mail service did not accept it (see the function log)", failedAt: FieldValue.serverTimestamp() }),
  });
  if (ok) logger.info(`Email ${id} sent`);
  return ok ? "sent" : "failed";
}
