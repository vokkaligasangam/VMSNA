/**
 * Sign-in emails (verify your address, reset your password), sent through
 * Amazon SES from vmsna.org instead of Firebase's built-in mailer.
 *
 * Firebase sends from noreply@<project>.firebaseapp.com. That domain is not
 * vmsna.org, so Yahoo drops the mail outright and Outlook marks the sender
 * "Unverified" (beta test D-2, D-5). The links themselves still come from
 * Firebase Auth (generateEmailVerificationLink / generatePasswordResetLink),
 * so the action page and its security are unchanged; only the delivery moves.
 */
import { createHash } from "node:crypto";
import * as logger from "firebase-functions/logger";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { SITE_ORIGIN, escapeHtml, layout } from "../lib/mailer.js";
import { MembershipError } from "./store.js";

type Db = FirebaseFirestore.Firestore;

export type MailFn = (message: { to: string; subject: string; html: string }) => Promise<boolean>;

export interface AuthLinks {
  generateEmailVerificationLink(email: string, settings?: { url: string }): Promise<string>;
  generatePasswordResetLink(email: string, settings?: { url: string }): Promise<string>;
}

/** At most one email a minute, and five an hour, per address and kind. */
const MIN_GAP_MS = 60_000;
const PER_HOUR = 5;

/**
 * The page the member returns to after opening the link. Only this site's
 * own origins are allowed, so the email can never send someone elsewhere.
 */
export function continueUrl(origin: unknown, path: string): string {
  const o = typeof origin === "string" ? origin : "";
  const allowed =
    o === new URL(SITE_ORIGIN).origin ||
    /^https:\/\/vmsna(--[a-z0-9-]+)?\.web\.app$/.test(o) ||
    /^https:\/\/vmsna-e9bd0(--[a-z0-9-]+)?\.(web\.app|firebaseapp\.com)$/.test(o) ||
    /^http:\/\/localhost:\d+$/.test(o);
  return `${allowed ? o : new URL(SITE_ORIGIN).origin}${path}`;
}

async function claimSendSlot(db: Db, kind: string, email: string, now: Date): Promise<void> {
  const id = `${kind}_${createHash("sha256").update(email).digest("hex").slice(0, 32)}`;
  const ref = db.collection("authEmailLimits").doc(id);
  await db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const recent = ((doc.get("sentAt") as Timestamp[] | undefined) ?? [])
      .map((t) => t.toMillis())
      .filter((ms) => now.getTime() - ms < 3_600_000);
    const last = recent.length ? Math.max(...recent) : 0;
    if (now.getTime() - last < MIN_GAP_MS || recent.length >= PER_HOUR) {
      throw new MembershipError(
        "resource-exhausted",
        "We have just sent you an email. Please wait a few minutes before asking for another, and check your spam folder.",
      );
    }
    tx.set(ref, {
      sentAt: [...recent, now.getTime()].map((ms) => Timestamp.fromMillis(ms)),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

const SIGN_OFF = `<p style="margin:24px 0 0">Thank you,<br>VMSNA Admin</p>`;

export async function sendVerificationEmail(
  db: Db,
  links: AuthLinks,
  mail: MailFn,
  caller: { uid: string; email: string; emailVerified: boolean },
  origin: unknown,
  now: Date,
): Promise<{ sent: true }> {
  if (!caller.email) throw new MembershipError("failed-precondition", "This sign-in has no email address.");
  if (caller.emailVerified) throw new MembershipError("already-exists", "Your email address is already verified.");
  await claimSendSlot(db, "verify", caller.email, now);

  const link = await links.generateEmailVerificationLink(caller.email, { url: continueUrl(origin, "/join/") });
  const ok = await mail({
    to: caller.email,
    subject: "Verify your email for VMSNA",
    html: layout(
      "Verify your email address",
      `<p>Please confirm that <strong>${escapeHtml(caller.email)}</strong> is your email address, so you can continue your VMSNA membership application.</p>
       <p>If you did not ask for this, you can ignore this email.</p>${SIGN_OFF}`,
      { href: link, label: "Verify my email" },
    ),
  });
  if (!ok) throw new MembershipError("unavailable", "We could not send the email just now. Please try again in a few minutes.");
  logger.info(`Verification email sent for ${caller.uid}`);
  return { sent: true };
}

/**
 * Password reset. Answers the same whether or not the address has an
 * account, so it cannot be used to find out who is a member.
 */
export async function sendPasswordReset(
  db: Db,
  links: AuthLinks,
  mail: MailFn,
  input: { email?: unknown },
  origin: unknown,
  now: Date,
): Promise<{ sent: true }> {
  const email = String(input?.email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    throw new MembershipError("invalid-argument", "Please enter a valid email address.");
  }
  await claimSendSlot(db, "reset", email, now);

  let link: string;
  try {
    link = await links.generatePasswordResetLink(email, { url: continueUrl(origin, "/login/") });
  } catch (error) {
    // No account for that address (Firebase reports it several ways,
    // including "Unable to create the email action link"). Say the same as
    // for a real account and send nothing.
    logger.info(`No password reset link made: ${(error as { code?: string })?.code ?? "unknown"}`);
    return { sent: true };
  }
  const ok = await mail({
    to: email,
    subject: "Reset your VMSNA password",
    html: layout(
      "Reset your password",
      `<p>Someone asked to reset the password for the VMSNA sign-in <strong>${escapeHtml(email)}</strong>. Use the button below to choose a new one.</p>
       <p>If it was not you, ignore this email: your password stays the same.</p>${SIGN_OFF}`,
      { href: link, label: "Choose a new password" },
    ),
  });
  if (!ok) throw new MembershipError("unavailable", "We could not send the email just now. Please try again in a few minutes.");
  return { sent: true };
}
