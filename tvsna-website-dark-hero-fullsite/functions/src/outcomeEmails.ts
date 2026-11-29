/**
 * The email an applicant receives when the committee decides their
 * application — approved or not approved. Both go out; nobody is left
 * waiting on a decision they never hear about.
 *
 * Every value from the application is escaped. The previous approval email
 * interpolated the applicant's name straight into HTML and linked to the
 * retired dashboard.html.
 */
import { SITE_ORIGIN, escapeHtml, layout, send } from "./lib/mailer.js";
import { paymentEnforced } from "./lib/access.js";
import { TIERS, type Tier } from "./stripe/config.js";

export interface ApplicationLike {
  name?: string;
  email?: string;
  tier?: string;
  rejectionReason?: string;
  shareRejectionReason?: boolean;
}

const p = (html: string) => `<p style="font-size:15px;line-height:1.6;margin:0 0 14px">${html}</p>`;

function firstName(name: string | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0];
  return first ? escapeHtml(first) : "there";
}

function tierLabel(tier: string | undefined): string | null {
  return tier && tier in TIERS ? TIERS[tier as Tier].label : null;
}

export function approvalEmail(app: ApplicationLike): { subject: string; html: string } {
  const tier = tierLabel(app.tier);
  const enforced = paymentEnforced();
  const activate = `${SITE_ORIGIN}/membership/activate/${tier ? `?tier=${encodeURIComponent(app.tier!)}` : ""}`;

  const body = [
    p(`Dear ${firstName(app.name)},`),
    p("Welcome to Vokkaliga Mahajana Sangam North America. The committee has <strong>approved</strong> your membership application, and we are delighted to have your family with us."),
    enforced
      ? p(
          `One step remains: activate your membership${tier ? ` — you applied for <strong>${escapeHtml(tier)}</strong>` : ""}. ` +
            "You can confirm or change your choice on the next page, and payment is handled securely by Stripe. " +
            "The member directory and member pages open as soon as payment is complete.",
        )
      : p(
          "You can sign in now to use the member directory and the member pages. " +
            `When you are ready, you can also activate your membership${tier ? ` (you applied for <strong>${escapeHtml(tier)}</strong>)` : ""} from your account page.`,
        ),
    p("You will need to sign in with the email address and password you applied with."),
  ].join("");

  return {
    subject: "Welcome to VMSNA — your membership is approved",
    html: layout(
      "Your membership is approved",
      body,
      enforced
        ? { href: activate, label: "Activate your membership" }
        : { href: `${SITE_ORIGIN}/account/`, label: "Go to your account" },
    ),
  };
}

export function rejectionEmail(app: ApplicationLike): { subject: string; html: string } {
  const reason =
    app.shareRejectionReason && app.rejectionReason && app.rejectionReason !== "Not specified"
      ? app.rejectionReason.trim()
      : "";

  const body = [
    p(`Dear ${firstName(app.name)},`),
    p("Thank you for applying to join Vokkaliga Mahajana Sangam North America. After reviewing your application, the committee is not able to approve it at this time."),
    reason
      ? `<blockquote style="margin:0 0 14px;padding:10px 14px;border-left:3px solid #e3d9c8;color:#4a3f35;font-size:15px;line-height:1.6">${escapeHtml(reason)}</blockquote>`
      : "",
    p("If you think we have this wrong, or would like to talk it through, simply reply to this email or write to us — we read every message."),
    p("You have not been charged anything."),
  ].join("");

  return {
    subject: "Your VMSNA membership application",
    html: layout("About your membership application", body, {
      href: `${SITE_ORIGIN}/contact/?subject=${encodeURIComponent("My membership application")}`,
      label: "Contact the committee",
    }),
  };
}

/** Sends the outcome email for a status change. Never throws. */
export async function sendOutcome(app: ApplicationLike, status: "approved" | "rejected"): Promise<boolean> {
  if (!app.email) return false;
  const message = status === "approved" ? approvalEmail(app) : rejectionEmail(app);
  return send({ to: app.email, ...message, replyTo: "info@vmsna.org" });
}
