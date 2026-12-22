/**
 * Validation for what the registration form sends.
 *
 * The server never trusts the shape of a request: every field is typed,
 * trimmed and length-limited here, and anything not listed is dropped. A
 * draft may be incomplete (it is saved after each page of the form), so
 * normalizeDraft() only refuses what is malformed; missingForSubmit() is the
 * separate check that a draft is complete enough to send to the committee.
 *
 * Children are recorded as a first name and a birth year and nothing else
 * (plan: "Children's personal data"). They are never shown in any directory.
 */
import { CHAPTERS, COUNTRIES, TIERS, isTier, type Tier } from "./config.js";

export class InputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = "InputError";
  }
}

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
  birthYear: number;
}

export interface Address {
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: (typeof COUNTRIES)[number] | "";
}

export type Visibility = "full" | "limited";

export interface Draft {
  tier: Tier | null;
  primary: Person;
  partner: Person | null;
  children: Child[];
  address: Address;
  /** A chapter id, or "" for "not sure" (the committee assigns one). */
  chapter: string;
  directoryVisibility: Visibility;
}

const MAX_CHILDREN = 12;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new InputError(field, `${field} must be an object.`);
  return value as Record<string, unknown>;
}

/** A trimmed string with control characters removed, or "" when absent. */
function text(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new InputError(field, `${field} must be text.`);
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length > max) throw new InputError(field, `${field} must be ${max} characters or fewer.`);
  return clean;
}

function email(value: unknown, field: string): string {
  const v = text(value, field, 200).toLowerCase();
  if (v && !EMAIL.test(v)) throw new InputError(field, "That email address does not look right.");
  return v;
}

function links(value: unknown, field: string): string {
  const v = text(value, field, 300);
  if (!v) return "";
  for (const part of v.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!/^https?:\/\/[^\s]+$/i.test(part)) {
      throw new InputError(field, "Links must start with https:// (separate several with commas).");
    }
  }
  return v;
}

function person(value: unknown, field: string, withEmail: boolean): Person {
  const p = record(value, field);
  return {
    name: text(p.name, `${field}.name`, 120),
    email: withEmail ? email(p.email, `${field}.email`) : "",
    phone: text(p.phone, `${field}.phone`, 40),
    profession: text(p.profession, `${field}.profession`, 160),
    profileUrl: links(p.profileUrl, `${field}.profileUrl`),
    nativePlace: text(p.nativePlace, `${field}.nativePlace`, 120),
  };
}

function isEmptyPerson(p: Person): boolean {
  return !p.name && !p.email && !p.phone && !p.profession && !p.profileUrl && !p.nativePlace;
}

function children(value: unknown, now: Date): Child[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new InputError("children", "children must be a list.");
  if (value.length > MAX_CHILDREN) throw new InputError("children", `At most ${MAX_CHILDREN} children may be listed.`);
  const thisYear = now.getUTCFullYear();
  const out: Child[] = [];
  value.forEach((raw, i) => {
    const c = record(raw, `children[${i}]`);
    const firstName = text(c.firstName, `children[${i}].firstName`, 60);
    const year = c.birthYear === undefined || c.birthYear === null || c.birthYear === "" ? NaN : Number(c.birthYear);
    if (!firstName && Number.isNaN(year)) return; // an empty row the form left behind
    if (!Number.isInteger(year) || year < thisYear - 30 || year > thisYear) {
      throw new InputError(`children[${i}].birthYear`, `Birth year must be between ${thisYear - 30} and ${thisYear}.`);
    }
    out.push({ firstName, birthYear: year });
  });
  return out;
}

function address(value: unknown): Address {
  const a = record(value, "address");
  const country = text(a.country, "address.country", 2).toUpperCase();
  if (country && !(COUNTRIES as readonly string[]).includes(country)) {
    throw new InputError("address.country", "Country must be the United States, Canada or India.");
  }
  return {
    line1: text(a.line1, "address.line1", 160),
    line2: text(a.line2, "address.line2", 160),
    city: text(a.city, "address.city", 80),
    region: text(a.region, "address.region", 60),
    postalCode: text(a.postalCode, "address.postalCode", 20),
    country: country as Address["country"],
  };
}

/** Clean a draft as the form sent it. Throws InputError only for malformed input. */
export function normalizeDraft(input: unknown, now: Date): Draft {
  const d = record(input, "registration");

  let tier: Tier | null = null;
  if (d.tier !== undefined && d.tier !== null && d.tier !== "") {
    if (!isTier(d.tier)) throw new InputError("tier", "Please choose one of the memberships shown.");
    tier = d.tier;
  }

  const chapter = text(d.chapter, "chapter", 40);
  if (chapter && !(CHAPTERS as readonly string[]).includes(chapter)) {
    throw new InputError("chapter", "Please choose one of the chapters shown, or \"Not sure\".");
  }

  const visibility = d.directoryVisibility === undefined ? "full" : d.directoryVisibility;
  if (visibility !== "full" && visibility !== "limited") {
    throw new InputError("directoryVisibility", "Directory visibility must be full or limited.");
  }

  const partner = person(d.partner, "partner", true);

  return {
    tier,
    // The primary adult's email is the verified sign-in address, never a form field.
    primary: person(d.primary, "primary", false),
    partner: isEmptyPerson(partner) ? null : partner,
    children: children(d.children, now),
    address: address(d.address),
    chapter,
    directoryVisibility: visibility,
  };
}

/**
 * What still stops this draft from being submitted, in words the applicant
 * can act on. Empty means it may be submitted.
 */
export function missingForSubmit(draft: Draft, primaryEmail: string): string[] {
  const missing: string[] = [];
  if (!draft.tier) missing.push("Choose a membership.");
  if (!draft.primary.name) missing.push("Enter your full name.");
  if (!draft.address.line1) missing.push("Enter your street address.");
  if (!draft.address.city) missing.push("Enter your city.");
  if (!draft.address.region) missing.push("Enter your state or province.");
  if (!draft.address.postalCode) missing.push("Enter your postal code.");
  if (!draft.address.country) missing.push("Choose your country.");

  if (draft.tier) {
    const rule = TIERS[draft.tier];
    if (draft.partner && rule.adults < 2) {
      missing.push(`${rule.label} membership covers one adult. Choose Annual or Life to include a spouse or partner, or remove them.`);
    }
    if (draft.children.length > 0 && !rule.children) {
      missing.push(`${rule.label} membership does not include children. Choose Annual or Life to include them, or remove them.`);
    }
  }
  if (draft.partner) {
    if (!draft.partner.name) missing.push("Enter your spouse or partner's name, or remove them.");
    if (draft.partner.email && draft.partner.email.toLowerCase() === primaryEmail.toLowerCase()) {
      missing.push("Your spouse or partner needs their own email address, different from yours.");
    }
  }
  draft.children.forEach((c, i) => {
    if (!c.firstName) missing.push(`Enter a first name for child ${i + 1}.`);
  });
  return missing;
}
