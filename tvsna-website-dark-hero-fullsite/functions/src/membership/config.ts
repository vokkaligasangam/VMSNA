/**
 * Membership, rebuilt (the "v2" system): the model every other file shares.
 *
 * Everything here is pure, so functions/test/membership-model.test.cjs can
 * pin it down without an emulator.
 *
 * Decisions this encodes (Membership Registration Plan, 5 Dec 2026):
 *   - Its own Firestore database, "membership". Cloud Functions are the only
 *     writer; the browser reads its own records and nothing else.
 *   - Dues are paid once per membership year and are valid to 31 December
 *     (bylaws §6.6, §6.7). Life is paid once and never ends.
 *   - The committee approves before anyone pays (dues are non-refundable,
 *     §6.4), except legacy members the committee already approved and members
 *     renewing in good standing.
 */

export const MEMBERSHIP_DB = "membership";

/** Stamped on every Stripe object this system creates, so the shared webhook can route it. */
export const SYSTEM_TAG = "membership-v2";

export type Tier = "student" | "individual" | "family" | "life";
export type Currency = "usd" | "cad";

export interface TierRule {
  label: string;
  /** Adults the membership covers. A second adult signs in with their own account. */
  adults: 1 | 2;
  /** Whether children may be listed (youth programmes, scholarships). */
  children: boolean;
  /** Life is bought once and never expires. */
  lifetime: boolean;
}

export const TIERS: Record<Tier, TierRule> = {
  student: { label: "Student", adults: 1, children: false, lifetime: false },
  individual: { label: "Individual", adults: 1, children: false, lifetime: false },
  family: { label: "Family", adults: 2, children: true, lifetime: false },
  life: { label: "Life", adults: 2, children: true, lifetime: true },
};

export const CURRENCIES: Currency[] = ["usd", "cad"];

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(TIERS, value);
}

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && (CURRENCIES as string[]).includes(value);
}

/** Chapters a household may choose, matching web/src/content/chapters. Empty means "not sure". */
export const CHAPTERS = ["canada", "east-northeast", "india", "midwest", "south", "southeast", "west"] as const;

export const COUNTRIES = ["US", "CA", "IN"] as const;

/**
 * The membership calendar runs in Pacific time: the latest time zone most
 * members live in, so nobody loses the last evening of 31 December.
 */
const ZONE = "America/Los_Angeles";

function pacificDate(now: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

/**
 * From this day each year, new registrations and renewals are for the next
 * membership year. 1 November gives renewal reminders (15 Nov, 1 Dec, 20 Dec)
 * room to work, and means nobody pays a full year's dues for a membership
 * that ends weeks later.
 *
 * COMMITTEE DECISION: the plan recommends that anyone registering before
 * 1 January is a member for the coming year, and asks the board to confirm
 * that selling next year's dues early is not an "extension" under §6.7.
 * Override with MEMBERSHIP_ROLLOVER=MM-DD.
 */
export function rollover(): { month: number; day: number } {
  const raw = process.env.MEMBERSHIP_ROLLOVER;
  const match = raw ? /^(\d{2})-(\d{2})$/.exec(raw) : null;
  if (match) {
    const month = Number(match[1]);
    const day = Number(match[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { month, day };
  }
  return { month: 11, day: 1 };
}

/** The membership year a registration or renewal made now is for. */
export function membershipYear(now: Date): number {
  const { year, month, day } = pacificDate(now);
  const r = rollover();
  return month > r.month || (month === r.month && day >= r.day) ? year + 1 : year;
}

/**
 * When a yearly membership ends: the first instant of 1 January after its
 * year, Pacific standard time (08:00 UTC), so it is valid through all of
 * 31 December everywhere in North America.
 */
export function validTo(year: number): Date {
  return new Date(Date.UTC(year + 1, 0, 1, 8, 0, 0));
}

/** Life never ends. Firestore's maximum timestamp is the end of year 9999. */
export const LIFE_VALID_TO = new Date(Date.UTC(9999, 11, 31, 0, 0, 0));

export function applicationId(householdId: string, year: number): string {
  return `${householdId}_${year}`;
}

/**
 * One membership record per household and year, or one for life. The ID is
 * what makes a second payment for the same year impossible to record as a
 * second membership, rather than something merely checked for.
 */
export function membershipId(householdId: string, tier: Tier, year: number): string {
  return TIERS[tier].lifetime ? `${householdId}_life` : `${householdId}_${year}`;
}

/** States that open member access, if the membership has not reached its end date. */
export const ACCESS_STATES = ["active", "complimentary"] as const;

export interface MembershipLike {
  state?: unknown;
  validTo?: { toMillis(): number } | Date | number | null;
}

function millis(value: MembershipLike["validTo"]): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof (value as { toMillis?: unknown }).toMillis === "function") {
    return (value as { toMillis(): number }).toMillis();
  }
  return null;
}

/**
 * The end of a household's access, or null if it has none now. This is what
 * goes into each adult's sign-in token as the memberUntil claim; rules compare
 * it with request.time, so access ends on 31 December with no job running.
 */
export function memberUntil(memberships: MembershipLike[], now: Date): number | null {
  let best: number | null = null;
  for (const m of memberships) {
    if (!(ACCESS_STATES as readonly unknown[]).includes(m.state)) continue;
    const end = millis(m.validTo);
    if (end === null || end <= now.getTime()) continue;
    if (best === null || end > best) best = end;
  }
  return best;
}

/**
 * The Stripe price for a tier's dues. One-time prices, not the recurring ones
 * the legacy subscription checkout uses (STRIPE_PRICE_*), so the two systems
 * cannot pick up each other's prices. The client sends only a currency; the
 * tier comes from the approved application.
 *
 *   STRIPE_DUES_PRICE_FAMILY_USD=price_...
 */
export function duesPriceId(tier: Tier, currency: Currency): string | undefined {
  return process.env[`STRIPE_DUES_PRICE_${tier.toUpperCase()}_${currency.toUpperCase()}`] || undefined;
}

/**
 * What each tier's dues cost, in the currency's smallest unit. This is the
 * check on the price IDs above: checkout refuses a configured price whose
 * amount differs, and the webhook holds for review a payment of any other
 * amount. Without it, a Life price ID set to the Student price would sell
 * Life membership for $20.
 *
 * Must match the join page (web/src/config/membership.ts; a test compares
 * them) and the Stripe prices. A currency left out here cannot be paid in,
 * whatever price ID is configured for it: CAD waits for the committee to set
 * its amounts.
 */
export const DUES_MINOR_UNITS: Record<Tier, Partial<Record<Currency, number>>> = {
  student: { usd: 2_000 },
  individual: { usd: 4_000 },
  family: { usd: 7_500 },
  life: { usd: 100_000 },
};

export function duesAmount(tier: Tier, currency: Currency): number | undefined {
  return DUES_MINOR_UNITS[tier]?.[currency];
}

export function siteOrigin(): string {
  return process.env.SITE_ORIGIN || "https://vmsna.org";
}
