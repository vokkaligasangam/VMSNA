/*
  The rebuilt membership system, from the browser's side.

  Every change of state is a call to a membership* Cloud Function; the browser
  never writes to the membership database. These wrappers keep the shapes in
  one place, so the join, account and admin pages agree on them.
*/

async function call<T>(name: string, payload: unknown = {}): Promise<T> {
  const [{ functions, auth }, { httpsCallable }] = await Promise.all([
    import('./firebase'),
    import('firebase/functions'),
  ]);
  try {
    return (await httpsCallable(functions(), name)(payload)).data as T;
  } catch (error) {
    // Opening the verification link verifies the account, but the sign-in
    // token this tab holds still says "not verified" until it is refreshed,
    // and the server goes by the token. Refresh it once and try again.
    const user = auth().currentUser;
    const stale =
      (error as { code?: string })?.code === 'functions/failed-precondition' &&
      /verify your email/i.test((error as Error)?.message ?? '');
    if (!stale || !user) throw error;
    await user.reload();
    if (!user.emailVerified) throw error;
    await user.getIdToken(true);
    return (await httpsCallable(functions(), name)(payload)).data as T;
  }
}

/** Sign-in emails, sent by VMSNA from vmsna.org rather than by Firebase. */
export const sendVerification = () => call<{ sent: true }>('membershipSendVerification');
export const sendPasswordReset = (email: string) => call<{ sent: true }>('membershipSendPasswordReset', { email });

export type TierId = 'annual' | 'life';
export type AppStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'withdrawn' | 'carried_forward';

export interface Person {
  name: string;
  email: string;
  phone: string;
  profession: string;
  profileUrl: string;
  nativePlace: string;
}

export interface Child {
  firstName: string;
  birthYear: number | string;
}

export interface Draft {
  tier: TierId | null;
  primary: Person;
  partner: Person | null;
  children: Child[];
  address: { line1: string; line2: string; city: string; region: string; postalCode: string; country: string };
  chapter: string;
  directoryVisibility: 'full' | 'limited';
}

export interface ApplicationSummary {
  id: string;
  year: number;
  tier: TierId | null;
  status: AppStatus;
  kind: string | null;
  submittedAt: number | null;
  decidedAt: number | null;
  reason: string | null;
  paidAt: number | null;
}

export interface MembershipSummary {
  id: string;
  year: number;
  tier: TierId;
  state: 'active' | 'complimentary' | 'refunded' | 'dispute_lost';
  validTo: number | null;
}

export interface PaymentSummary {
  id: string;
  year: number;
  tier: TierId;
  amount: number;
  currency: string;
  status: string;
  receiptNumber: string | null;
  paidAt: number | null;
}

export interface LegacyInvite {
  name: string;
  legacyTier: string | null;
  prefill: (Partial<Omit<Draft, 'primary' | 'partner'>> & {
    primary?: Partial<Person>;
    partner?: Partial<Person> | null;
    childrenNote?: string;
  }) | null;
}

export interface Status {
  year: number;
  account: { role: 'primary' | 'partner'; householdId: string } | null;
  legacyInvite: LegacyInvite | null;
  partnerInvite: { householdId: string; primaryName: string } | null;
  household?: { memberNumber: number | null; partnerJoined: boolean; partnerEmail: string };
  draft?: Draft;
  applications?: ApplicationSummary[];
  memberships?: MembershipSummary[];
  payments?: PaymentSummary[];
  memberUntil?: number | null;
  canRenew?: boolean;
}

export const getStatus = () => call<Status>('membershipGetStatus');
export const saveDraft = (draft: Draft) =>
  call<{ householdId: string; applicationId: string; year: number }>('membershipSaveDraft', draft);
export interface Consents {
  bylaws: boolean;
  privacy: boolean;
  dues: boolean;
}

export const submitApplication = (consents: Consents) =>
  call<{ applicationId: string; status: 'submitted' | 'approved'; autoApproved: string | null }>('membershipSubmit', { consents });
export const withdrawApplication = () => call<{ applicationId: string }>('membershipWithdraw');
/** Renew with last year's membership type; the server refuses any other. */
export const renew = (consents: Consents) =>
  call<{ applicationId: string; tier: TierId; year: number }>('membershipRenew', { consents });
export const claimPartnerSeat = () => call<{ householdId: string }>('membershipClaimPartnerSeat');
export const startCheckout = (currency: 'usd' | 'cad', tier?: TierId) =>
  call<{ url: string; sessionId: string }>('membershipCheckout', tier ? { currency, tier } : { currency });

// --- committee ---

export interface AdminApplication extends ApplicationSummary {
  householdId: string;
  autoApproved: string | null;
  decidedBy: string | null;
  snapshot: Draft | null;
  primaryEmail: string | null;
  partnerEmail: string | null;
  memberNumber: number | null;
}

export const listApplications = (status: string, year?: number) =>
  call<{ applications: AdminApplication[] }>('membershipListApplications', { status, year });
export const decide = (applicationId: string, decision: 'approve' | 'reject', reason = '', shareReason = false) =>
  call<{ applicationId: string; status: string }>('membershipDecide', { applicationId, decision, reason, shareReason });
export const grantComplimentary = (householdId: string, tier: TierId, reason: string, year?: number) =>
  call<{ membershipId: string; memberNumber: number }>('membershipGrantComplimentary', { householdId, tier, reason, year });
export const importInvites = (dryRun: boolean) =>
  call<Record<string, number | boolean>>('membershipImportInvites', { dryRun });

/** A callable error, in words a member can act on. The server's messages are written for them. */
export function readableError(error: unknown): string {
  const e = error as { code?: string; message?: string };
  if (e?.code === 'functions/unauthenticated') return 'Your session expired. Please sign in again.';
  if (e?.code === 'functions/internal' || e?.code === 'functions/unavailable') {
    return 'Something went wrong on our side. Please try again in a minute, or contact us.';
  }
  return e?.message || 'Something went wrong. Please try again.';
}

export const STATUS_LABEL: Record<AppStatus, string> = {
  draft: 'Not sent yet',
  submitted: 'With the committee',
  approved: 'Approved',
  rejected: 'Not approved',
  withdrawn: 'Withdrawn',
  carried_forward: 'Carried to the next year',
};

export function money(amount: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(amount / 100);
}

export function day(ms: number | null | undefined): string {
  return ms ? new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
}

/** A year-end date is stored as 08:00 UTC on 1 January; show the 31 December it means. */
export function validThrough(validTo: number | null | undefined): string {
  if (!validTo) return '—';
  if (new Date(validTo).getUTCFullYear() >= 9999) return 'for life';
  return `through ${new Date(validTo - 9 * 3_600_000).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`;
}
