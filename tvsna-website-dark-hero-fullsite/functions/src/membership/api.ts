/**
 * The membership system's Cloud Functions: thin wrappers that identify the
 * caller and hand over to registration.ts, review.ts and payments.ts.
 *
 * All in us-central1 beside the existing functions. Errors a member can act
 * on keep their message; anything else is logged and reported as a generic
 * failure, so no internal detail reaches the browser.
 */
import { onCall, HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { onDocumentCreated, onDocumentWritten } from "firebase-functions/v2/firestore";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import { ADMIN_EMAILS } from "../lib/admin.js";
import { STRIPE_SECRET_KEY, stripe } from "../stripe/config.js";
import { MEMBERSHIP_DB } from "./config.js";
import { InputError } from "./schema.js";
import { MembershipError, membershipDb, type Caller, type Staff } from "./store.js";
import { syncHouseholdAccess } from "./access.js";
import { claimPartnerSeat, getStatus, renew, saveDraft, submit, withdraw } from "./registration.js";
import { decide, grantComplimentary, importInvites, listApplications } from "./review.js";
import { createCheckout, type StripeLike } from "./payments.js";
import { OUTBOX, deliverEmail, queueRenderedEmail } from "./email.js";
import { SES_SERVICE_ACCOUNT, sendSes } from "../lib/mailer.js";
import { sendPasswordReset, sendVerificationEmail } from "./authEmails.js";

const OPTS = { region: "us-central1" } as const;

function caller(request: CallableRequest): Caller {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
  return {
    uid: request.auth.uid,
    email: String(request.auth.token.email ?? "").toLowerCase(),
    emailVerified: request.auth.token.email_verified === true,
  };
}

/**
 * Staff: the admin claim, or (during the dual-accept window roles.ts
 * describes) the legacy email list, with a verified email either way.
 */
function staff(request: CallableRequest): Staff {
  const c = caller(request);
  const claim = request.auth?.token.admin === true;
  if (!c.emailVerified || !(claim || ADMIN_EMAILS.includes(c.email))) {
    logger.warn(`Refused a membership staff call from ${request.auth?.uid}`);
    throw new HttpsError("permission-denied", "Administrator access required.");
  }
  return { uid: c.uid, email: c.email };
}

async function run<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    if (error instanceof MembershipError) throw new HttpsError(error.code, error.message, error.details);
    if (error instanceof InputError) throw new HttpsError("invalid-argument", error.message, { field: error.field });
    logger.error(`${name} failed`, error);
    throw new HttpsError("internal", "Something went wrong on our side. Please try again, or contact us.");
  }
}

export const membershipGetStatus = onCall(OPTS, (request) =>
  run("membershipGetStatus", () => getStatus(membershipDb(), caller(request), new Date())),
);

export const membershipSaveDraft = onCall(OPTS, (request) =>
  run("membershipSaveDraft", () => saveDraft(membershipDb(), caller(request), request.data, new Date())),
);

export const membershipSubmit = onCall(OPTS, (request) =>
  run("membershipSubmit", () => submit(membershipDb(), caller(request), request.data ?? {}, new Date())),
);

export const membershipWithdraw = onCall(OPTS, (request) =>
  run("membershipWithdraw", () => withdraw(membershipDb(), caller(request), new Date())),
);

export const membershipRenew = onCall(OPTS, (request) =>
  run("membershipRenew", () => renew(membershipDb(), caller(request), request.data ?? {}, new Date())),
);

export const membershipClaimPartnerSeat = onCall(OPTS, (request) =>
  run("membershipClaimPartnerSeat", async () => {
    const result = await claimPartnerSeat(membershipDb(), caller(request));
    // The partner gets the household's access at once, not at the next payment.
    await syncHouseholdAccess(membershipDb(), admin.auth(), result.householdId);
    return result;
  }),
);

export const membershipCheckout = onCall({ ...OPTS, secrets: [STRIPE_SECRET_KEY] }, (request) =>
  run("membershipCheckout", () =>
    createCheckout(membershipDb(), stripe() as unknown as StripeLike, caller(request), request.data ?? {}, new Date()),
  ),
);

export const membershipListApplications = onCall(OPTS, (request) =>
  run("membershipListApplications", () => {
    staff(request);
    return listApplications(membershipDb(), request.data ?? {});
  }),
);

export const membershipDecide = onCall(OPTS, (request) =>
  run("membershipDecide", () => decide(membershipDb(), staff(request), request.data ?? {})),
);

export const membershipGrantComplimentary = onCall(OPTS, (request) =>
  run("membershipGrantComplimentary", () =>
    grantComplimentary(membershipDb(), staff(request), request.data ?? {}, new Date()),
  ),
);

export const membershipImportInvites = onCall({ ...OPTS, timeoutSeconds: 300 }, (request) =>
  run("membershipImportInvites", () =>
    importInvites(membershipDb(), admin.firestore(), staff(request), request.data ?? {}),
  ),
);

/**
 * Whenever a membership is written (paid, granted, refunded), recompute the
 * household's access claim. The webhook also syncs directly; this catches
 * changes made any other way, including by hand in the console.
 */
export const membershipSyncAccess = onDocumentWritten(
  { document: "memberships/{membershipId}", database: MEMBERSHIP_DB, region: "us-central1" },
  async (event) => {
    const householdId =
      (event.data?.after?.get("householdId") as string | undefined) ??
      (event.data?.before?.get("householdId") as string | undefined);
    if (!householdId) return;
    await syncHouseholdAccess(membershipDb(), admin.auth(), householdId);
  },
);

/**
 * Send each queued membership email once, through Amazon SES from
 * support@vmsna.org. Runs as the vmsna-mailer service account, the only one
 * the AWS role trusts (see sendSes in lib/mailer.ts).
 */
export const membershipSendEmail = onDocumentCreated(
  { document: `${OUTBOX}/{id}`, database: MEMBERSHIP_DB, region: "us-central1", serviceAccount: SES_SERVICE_ACCOUNT },
  async (event) => {
    await deliverEmail(membershipDb(), event.params.id, sendSes);
  },
);

/**
 * Sign-in emails (see authEmails.ts). These make the link with Firebase Auth
 * and queue the email; membershipSendEmail sends it through SES as the
 * vmsna-mailer account, which has no Auth access of its own.
 */
const queueMail = async (m: { to: string; subject: string; html: string }) => {
  await queueRenderedEmail(membershipDb(), m);
  return true;
};

export const membershipSendVerification = onCall(OPTS, (request) =>
  run("membershipSendVerification", () =>
    sendVerificationEmail(membershipDb(), admin.auth(), queueMail, caller(request), request.rawRequest?.headers?.origin, new Date()),
  ),
);

export const membershipSendPasswordReset = onCall(OPTS, (request) =>
  run("membershipSendPasswordReset", () =>
    sendPasswordReset(membershipDb(), admin.auth(), queueMail, request.data ?? {}, request.rawRequest?.headers?.origin, new Date()),
  ),
);
