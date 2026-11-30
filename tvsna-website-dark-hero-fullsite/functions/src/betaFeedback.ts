/**
 * Beta-site feedback.
 *
 * The Feedback tab on preview builds (web/src/components/beta/BetaFeedback.astro)
 * writes to betaFeedback/{id}. For each new note this:
 *   1. emails the team (ADMIN_INBOX), with Reply-To set to the reviewer if they
 *      left an email;
 *   2. opens a GitHub issue labelled `beta-feedback` and `type: <Type>`, so it
 *      lands on the GitHub Projects board (set the board's auto-add workflow to
 *      `label:beta-feedback`);
 *   3. records the issue number and URL on the document.
 *
 * Every Monday morning a digest email lists the week's notes and how many
 * issues are still open, for the weekly triage.
 *
 * PRIVACY: the reviewer's name and email NEVER go to GitHub. Issues go to a
 * private repository by default, but carry only the type, rating, page, device
 * and comment in any case.
 *
 * Setup (docs/RUNBOOK-beta-feedback.md):
 *   firebase functions:secrets:set GITHUB_FEEDBACK_TOKEN
 *     (fine-grained token, vmsna-beta-feedback only, Issues: read and write)
 *   Grant the functions' service account Secret Manager Secret Accessor on
 *   that secret (console → Secret Manager → GITHUB_FEEDBACK_TOKEN → Permissions).
 *   It is read at run time; see githubToken() below.
 *   GITHUB_FEEDBACK_REPO=owner/name in functions/.env (default below)
 *   BETA_ORIGIN=https://<beta channel host> in functions/.env (default below)
 */
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import { ADMIN_INBOX, detailTable, escapeHtml, layout, send } from "./lib/mailer.js";

/*
  The GitHub token is read from Secret Manager at run time, NOT declared with
  defineSecret(). A declared secret makes every `firebase deploy` re-apply the
  functions' read access to it, which needs secretmanager.secrets.setIamPolicy
  on the deploying account. Reading it at run time needs only that the
  functions' service account has Secret Manager Secret Accessor on this one
  secret (granted once in the console), so any project editor can deploy.
*/
const TOKEN_SECRET = process.env.GITHUB_FEEDBACK_TOKEN_SECRET || "GITHUB_FEEDBACK_TOKEN";
let cachedToken: string | null = null;

/** The latest version of the GitHub token secret, via the metadata server. */
export async function githubToken(): Promise<string> {
  if (cachedToken) return cachedToken;
  const project = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (!project) throw new Error("No project id in the environment");

  const meta = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } },
  );
  if (!meta.ok) throw new Error(`Metadata token request failed: ${meta.status}`);
  const { access_token: accessToken } = (await meta.json()) as { access_token: string };

  const res = await fetch(
    `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${TOKEN_SECRET}/versions/latest:access`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!res.ok) throw new Error(`Secret ${TOKEN_SECRET} could not be read: ${res.status} ${await res.text()}`);
  const { payload } = (await res.json()) as { payload: { data: string } };
  cachedToken = Buffer.from(payload.data, "base64").toString("utf8").trim();
  return cachedToken;
}

const REPO = process.env.GITHUB_FEEDBACK_REPO || "raghuraja060876/vmsna-beta-feedback";
const BETA_ORIGIN = process.env.BETA_ORIGIN || "https://vmsna--beta-a85outgv.web.app";
const LABEL = "beta-feedback";
const TYPES = ["Bug", "Confusing", "Wording", "Idea", "Praise"];

interface Feedback {
  type?: string;
  comment?: string;
  page?: string;
  viewport?: string;
  userAgent?: string;
  rating?: number;
  name?: string;
  email?: string;
}

/** Stops a comment from pinging GitHub users or teams, or closing other issues. */
export function defang(text: string): string {
  return text
    .replace(/@(?=[A-Za-z0-9-])/g, "@​")
    .replace(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#/gi, "$1 #​");
}

/** A short, readable device summary from a user-agent string. */
export function deviceOf(ua = "", viewport = ""): string {
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "Unknown OS";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Unknown browser";
  return `${browser} on ${os}${viewport ? `, ${viewport}` : ""}`;
}

/** The issue title: "[Bug] /events/ — The menu covers the title…" */
export function issueTitle(f: Feedback): string {
  const first = (f.comment ?? "").replace(/\s+/g, " ").trim();
  const short = first.length > 70 ? `${first.slice(0, 67).trimEnd()}…` : first;
  return `[${f.type}] ${f.page || "/"} — ${defang(short)}`;
}

/** The issue body. Deliberately excludes the reviewer's name and email. */
export function issueBody(f: Feedback, docId: string): string {
  const stars = f.rating ? `${"★".repeat(f.rating)}${"☆".repeat(5 - f.rating)} (${f.rating}/5)` : "—";
  const quoted = defang(f.comment ?? "")
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  return [
    quoted,
    "",
    "| | |",
    "|---|---|",
    `| Type | ${f.type} |`,
    `| Page | [${f.page}](${BETA_ORIGIN}${f.page ?? "/"}) |`,
    `| Rating | ${stars} |`,
    `| Device | ${deviceOf(f.userAgent, f.viewport)} |`,
    `| Reviewer wants a reply | ${f.email ? "Yes — reply from the team email" : "No"} |`,
    "",
    `<sub>From the beta Feedback tab · Firestore betaFeedback/${docId} · the reviewer's name and email are kept private.</sub>`,
  ].join("\n");
}

async function github(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${await githubToken()}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "vmsna-beta-feedback",
      ...(init.headers ?? {}),
    },
  });
}

export const notifyBetaFeedback = onDocumentCreated(
  {
    document: "betaFeedback/{id}",
    region: "us-central1",
    secrets: ["GMAIL_APP_PASSWORD"],
  },
  async (event) => {
    const data = event.data?.data() as Feedback | undefined;
    if (!data || !TYPES.includes(String(data.type))) return;
    const id = event.params.id;

    // 1. GitHub issue first, so the email can link to it.
    let issueNumber: number | null = null;
    let issueUrl: string | null = null;
    try {
      const res = await github(`/repos/${REPO}/issues`, {
        method: "POST",
        body: JSON.stringify({
          title: issueTitle(data),
          body: issueBody(data, id),
          labels: [LABEL, `type: ${data.type}`],
        }),
      });
      if (res.ok) {
        const issue = (await res.json()) as { number: number; html_url: string };
        issueNumber = issue.number;
        issueUrl = issue.html_url;
      } else {
        logger.error(`GitHub issue for betaFeedback/${id} failed: ${res.status} ${await res.text()}`);
      }
    } catch (error) {
      logger.error(`GitHub issue for betaFeedback/${id} failed`, error);
    }

    // 2. Email the team. The email may carry the reviewer's details; GitHub never does.
    const rows: [string, unknown][] = [
      ["Type", data.type],
      ["Page", `${BETA_ORIGIN}${data.page ?? "/"}`],
      ["Rating", data.rating ? `${data.rating} of 5` : ""],
      ["Device", deviceOf(data.userAgent, data.viewport)],
      ["Name", data.name],
      ["Email", data.email],
    ];
    const emailed = await send({
      to: ADMIN_INBOX,
      replyTo: data.email || undefined,
      subject: `[Beta ${data.type}] ${data.page || "/"} — VMSNA`,
      html: layout(
        `Beta feedback: ${data.type}`,
        `<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #b4532a;background:#faf5ec;font-size:15px;line-height:1.6;white-space:pre-wrap">${escapeHtml(
          data.comment,
        )}</blockquote>
         ${detailTable(rows)}
         <p style="font-size:13px;color:#6b5d4e">${
           data.email
             ? "The reviewer would like a reply — reply to this email to reach them."
             : "The reviewer did not leave an email."
         }</p>`,
        issueUrl ? { href: issueUrl, label: `Open issue #${issueNumber}` } : undefined,
      ),
    });

    await event.data?.ref.set(
      {
        issueNumber,
        issueUrl,
        adminNotified: emailed,
        notifiedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    logger.info(`Beta feedback ${id} (${data.type}): issue ${issueNumber ?? "not created"}, email ${emailed}`);
  },
);

/** Monday digest for the weekly triage. */
export const betaFeedbackDigest = onSchedule(
  {
    schedule: "every monday 08:00",
    timeZone: "America/New_York",
    region: "us-central1",
    secrets: ["GMAIL_APP_PASSWORD"],
  },
  async () => {
    const since = admin.firestore.Timestamp.fromMillis(Date.now() - 7 * 86_400_000);
    const snap = await admin
      .firestore()
      .collection("betaFeedback")
      .where("submittedAt", ">=", since)
      .orderBy("submittedAt", "desc")
      .get();

    let open: number | null = null;
    try {
      const q = encodeURIComponent(`repo:${REPO} is:issue is:open label:${LABEL}`);
      const res = await github(`/search/issues?q=${q}&per_page=1`);
      if (res.ok) open = ((await res.json()) as { total_count: number }).total_count;
    } catch (error) {
      logger.warn("Could not count open beta-feedback issues", error);
    }

    if (snap.empty && !open) {
      logger.info("Beta digest: nothing new and nothing open; no email sent.");
      return;
    }

    const byType = new Map<string, number>();
    snap.docs.forEach((d) => byType.set(d.get("type"), (byType.get(d.get("type")) ?? 0) + 1));

    const items = snap.docs
      .slice(0, 30)
      .map((d) => {
        const f = d.data() as Feedback & { issueUrl?: string; issueNumber?: number };
        const link = f.issueUrl ? ` — <a href="${f.issueUrl}" style="color:#b4532a">#${f.issueNumber}</a>` : "";
        return `<li style="margin-bottom:8px"><strong>${escapeHtml(f.type)}</strong> on ${escapeHtml(
          f.page,
        )}: ${escapeHtml((f.comment ?? "").slice(0, 140))}${link}</li>`;
      })
      .join("");

    const summary = [...byType].map(([t, n]) => `${n} ${t}`).join(", ") || "none";
    await send({
      to: ADMIN_INBOX,
      subject: `Beta feedback this week: ${snap.size} new${open !== null ? `, ${open} open` : ""} — VMSNA`,
      html: layout(
        "Beta feedback: weekly triage",
        `<p style="font-size:15px;line-height:1.6">${snap.size} new this week (${escapeHtml(summary)}).${
          open !== null ? ` ${open} issue${open === 1 ? " is" : "s are"} still open on the board.` : ""
        }</p>
         ${items ? `<ul style="padding-left:18px;font-size:14px;line-height:1.5">${items}</ul>` : ""}
         <p style="font-size:13px;color:#6b5d4e">Move each card on the board: Planned, In progress, Fixed on beta, or Won't fix.</p>`,
        {
          href: `https://github.com/${REPO}/issues?q=is%3Aissue+is%3Aopen+label%3A${LABEL}`,
          label: "Open the beta feedback issues",
        },
      ),
    });
  },
);
