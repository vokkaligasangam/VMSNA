import * as nodemailer from "nodemailer";
import * as logger from "firebase-functions/logger";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { STSClient, AssumeRoleWithWebIdentityCommand } from "@aws-sdk/client-sts";

/**
 * Transactional email.
 *
 * Currently sends through a consumer Gmail account, which is why the signup
 * flow has always had to tell people to check their spam folder: mail from
 * vokkaligasangam@gmail.com has no DKIM alignment with vmsna.org, so it is
 * treated as unauthenticated on the receiving side.
 *
 * The fix is a domain sender with SPF, DKIM and DMARC on vmsna.org. That is
 * DNS work, not code — see docs/RUNBOOK-email.md. This module exists so the
 * switch is one file rather than nine call sites.
 */

export const ADMIN_INBOX = process.env.ADMIN_INBOX || "vokkaligasangam@gmail.com";
export const FROM = process.env.MAIL_FROM || "VMSNA <vokkaligasangam@gmail.com>";
export const SITE_ORIGIN = process.env.SITE_ORIGIN || "https://vmsna.org";

let cached: nodemailer.Transporter | null = null;

export function transporter(): nodemailer.Transporter {
  if (cached) return cached;
  cached = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.GMAIL_USER || "vokkaligasangam@gmail.com",
      pass: process.env.GMAIL_APP_PASSWORD || "",
    },
  });
  return cached;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Shared wrapper so every message looks like it came from the same
 * organisation. Plain, warm, and readable in a text-only client.
 */
export function layout(title: string, bodyHtml: string, cta?: { href: string; label: string }): string {
  return `
  <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:600px;margin:0 auto;color:#1f1710">
    <h1 style="font-size:20px;color:#1f1710;margin:0 0 16px">${escapeHtml(title)}</h1>
    ${bodyHtml}
    ${
      cta
        ? `<p style="margin:24px 0"><a href="${cta.href}" style="display:inline-block;background:#b4532a;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none">${escapeHtml(cta.label)}</a></p>`
        : ""
    }
    <hr style="border:0;border-top:1px solid #e3d9c8;margin:28px 0">
    <p style="color:#6b5d4e;font-size:13px;margin:0">
      Vokkaliga Mahajana Sangam North America<br>
      <a href="${SITE_ORIGIN}" style="color:#b4532a">vmsna.org</a>
    </p>
  </div>`;
}

/** Rows of label/value for a details block. */
export function detailTable(rows: [string, unknown][]): string {
  return `<table style="border-collapse:collapse;margin:16px 0;width:100%">${rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 12px 6px 0;color:#6b5d4e;font-size:14px;vertical-align:top;white-space:nowrap">${escapeHtml(
          label,
        )}</td><td style="padding:6px 0;font-size:14px">${escapeHtml(value || "—")}</td></tr>`,
    )
    .join("")}</table>`;
}

export async function send(options: {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
}): Promise<boolean> {
  try {
    await transporter().sendMail({ from: FROM, ...options });
    return true;
  } catch (error) {
    // Never rethrow into a Firestore trigger: a failed notification must not
    // roll back or retry the write that caused it.
    logger.error(`Email to ${options.to} failed: ${options.subject}`, error);
    return false;
  }
}

/*
 * Amazon SES, from vmsna.org (SPF, DKIM and DMARC aligned).
 *
 * No AWS key is stored anywhere. A function that runs as the vmsna-mailer
 * service account (`serviceAccount: SES_SERVICE_ACCOUNT`) asks the metadata
 * server for a Google ID token, and AWS STS exchanges it for short-lived
 * credentials on the role vmsna-firebase-ses-sender, which trusts only that
 * service account and may only send as an @vmsna.org address. A function
 * running as any other account gets AccessDenied from STS, and sendSes
 * returns false.
 *
 * While the AWS account is in the SES sandbox, mail is delivered only to
 * addresses verified in SES; anything else is rejected and logged.
 */
export const SES_SERVICE_ACCOUNT = "vmsna-mailer@";
export const SES_FROM = process.env.SES_FROM || "VMSNA Admin <support@vmsna.org>";
const SES_REGION = process.env.SES_REGION || "us-west-2";
const SES_ROLE_ARN =
  process.env.SES_ROLE_ARN || "arn:aws:iam::787634431544:role/vmsna-firebase-ses-sender";
// Must match accounts.google.com:oaud in the role's trust policy.
const SES_AUDIENCE = process.env.SES_AUDIENCE || "vmsna-firebase-ses-sender";
const SES_CONFIGURATION_SET = process.env.SES_CONFIGURATION_SET || "vmsna-membership";
const METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
};

let sesCredentials: AwsCredentials | null = null;
let assuming: Promise<AwsCredentials> | null = null;
let sesClient: SESv2Client | null = null;

async function googleIdToken(): Promise<string> {
  const response = await fetch(`${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(SES_AUDIENCE)}`, {
    headers: { "Metadata-Flavor": "Google" },
  });
  if (!response.ok) throw new Error(`Metadata server refused an ID token: HTTP ${response.status}`);
  return (await response.text()).trim();
}

async function assumeSesRole(): Promise<AwsCredentials> {
  const sts = new STSClient({ region: SES_REGION });
  const result = await sts.send(
    new AssumeRoleWithWebIdentityCommand({
      RoleArn: SES_ROLE_ARN,
      RoleSessionName: `vmsna-${process.env.K_SERVICE || "functions"}`.replace(/[^\w+=,.@-]/g, "-").slice(0, 64),
      WebIdentityToken: await googleIdToken(),
      DurationSeconds: 3600,
    }),
  );
  const c = result.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration) {
    throw new Error("STS returned no credentials");
  }
  return {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretAccessKey,
    sessionToken: c.SessionToken,
    expiration: c.Expiration,
  };
}

/** Credentials for SES, reused until five minutes before they expire. */
async function sesCredentialProvider(): Promise<AwsCredentials> {
  if (sesCredentials && sesCredentials.expiration.getTime() - Date.now() > REFRESH_MARGIN_MS) {
    return sesCredentials;
  }
  assuming ??= assumeSesRole().finally(() => {
    assuming = null;
  });
  sesCredentials = await assuming;
  return sesCredentials;
}

/** Same contract as send(): true when SES accepted the message, never throws. */
export async function sendSes(options: {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
}): Promise<boolean> {
  try {
    sesClient ??= new SESv2Client({ region: SES_REGION, credentials: sesCredentialProvider });
    const result = await sesClient.send(
      new SendEmailCommand({
        FromEmailAddress: SES_FROM,
        Destination: { ToAddresses: [options.to] },
        ReplyToAddresses: options.replyTo ? [options.replyTo] : undefined,
        ConfigurationSetName: SES_CONFIGURATION_SET,
        Content: {
          Simple: {
            Subject: { Data: options.subject, Charset: "UTF-8" },
            Body: { Html: { Data: options.html, Charset: "UTF-8" } },
          },
        },
      }),
    );
    logger.info(`SES accepted: ${options.subject}`, { messageId: result.MessageId });
    return true;
  } catch (error) {
    // Never rethrow into a Firestore trigger, as with send().
    logger.error(`SES email to ${options.to} failed: ${options.subject}`, error);
    return false;
  }
}
