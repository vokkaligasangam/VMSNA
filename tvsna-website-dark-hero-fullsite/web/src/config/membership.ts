/*
  Membership tiers — the one place the public pages read them from.

  PLACEHOLDER PRICING — to be confirmed by the committee before launch. Dues
  are set annually by the Executive Committee (bylaws §6.4). Changing a number
  here changes the Membership, Join and Activate pages; the Stripe price IDs
  these map to live server-side (functions/src/stripe/config.ts) and are never
  sent by the client, so the two must be updated together.

  Wording follows the bylaws where they are explicit: §6.3 for who each
  category is for, §8.1 for voting (every member 18 or older, so it is listed
  on every tier rather than as a perk of one), §6.4 for non-refundable dues.

  Open items awaiting a board decision are in docs/BYLAWS-ALIGNMENT.md — in
  particular C1 (family assistance) and C2 (scholarships as a tier benefit).
  They are shown as they were before this change, not newly promised.
*/

export type TierId = 'student' | 'individual' | 'family' | 'life';

export interface Tier {
  id: TierId;
  name: string;
  price: number;
  cadence: 'year' | 'once';
  /** One line under the name. */
  blurb: string;
  /** Who it is for, in the bylaws' terms. */
  who: string;
  /** How long it lasts, plainly. */
  term: string;
  /** Short checklist on the card. */
  includes: string[];
  popular?: boolean;
}

export const tiers: Tier[] = [
  {
    id: 'student',
    name: 'Student',
    price: 20,
    cadence: 'year',
    blurb: 'Start your place in the network early.',
    who: 'Full-time students aged 18 or older.',
    term: 'Renews every year. Cancel any time.',
    includes: ['Member directory', 'Mentorship network', 'Member event rates', 'Vote at the General Body Meeting'],
  },
  {
    id: 'individual',
    name: 'Individual',
    price: 40,
    cadence: 'year',
    blurb: 'Full membership for one adult.',
    who: 'One adult member.',
    term: 'Renews every year. Cancel any time.',
    includes: ['Member directory', 'Mentorship network', 'Member event rates', 'Vote at the General Body Meeting'],
  },
  {
    id: 'family',
    name: 'Family',
    price: 75,
    cadence: 'year',
    blurb: 'One membership for your whole household.',
    who: 'Spouses or partners and their children in the same household.',
    term: 'Renews every year. Cancel any time.',
    includes: [
      'Everything in Individual',
      'Both spouses or partners in the directory',
      'Youth programmes and classes',
      'Scholarship eligibility',
    ],
    popular: true,
  },
  {
    id: 'life',
    name: 'Life',
    price: 1000,
    cadence: 'once',
    blurb: 'Pay once. Belong for life.',
    who: 'A household, permanently.',
    term: 'One-time payment. Never renews.',
    includes: [
      'Everything in Family, permanently',
      'Recognised as a founding supporter',
      'The only option payable from India',
    ],
  },
];

export const tierById = (id: string | null | undefined): Tier | undefined => tiers.find((t) => t.id === id);

export const priceLabel = (t: Tier) =>
  `$${t.price.toLocaleString('en-US')} ${t.cadence === 'year' ? 'per year' : 'one time'}`;

/**
 * Side-by-side comparison. `true` = included; a string = included, with a
 * qualifier; absent = not included.
 */
export interface CompareRow {
  label: string;
  hint?: string;
  tiers: Partial<Record<TierId, true | string>>;
}

const ALL = { student: true, individual: true, family: true, life: true } as const;

export const compare: { group: string; rows: CompareRow[] }[] = [
  {
    group: 'Belonging',
    rows: [
      { label: 'Member directory', hint: 'Search families by profession, chapter and native place', tiers: ALL },
      { label: 'Mentorship network', tiers: ALL },
      { label: 'Member rates at events and the convention', tiers: ALL },
      { label: 'Vote at the General Body Meeting', hint: 'Every member aged 18 or older', tiers: ALL },
    ],
  },
  {
    group: 'Family',
    rows: [
      { label: 'Adults covered', tiers: { student: '1', individual: '1', family: '2', life: '2' } },
      { label: 'Children in the household', tiers: { family: true, life: true } },
      { label: 'Youth programmes and classes', tiers: { family: true, life: true } },
      { label: 'Scholarship eligibility', tiers: { family: true, life: true } },
    ],
  },
  {
    group: 'Term',
    rows: [
      { label: 'Renewal', tiers: { student: 'Yearly', individual: 'Yearly', family: 'Yearly', life: 'Never' } },
      { label: 'Recognised as a founding supporter', tiers: { life: true } },
      { label: 'Payable from India', hint: 'Recurring card mandates from India are unreliable', tiers: { life: true } },
    ],
  },
];

export const benefits = [
  {
    icon: 'directory',
    title: 'The member directory',
    body: 'Search member families by profession, chapter and native place. You control exactly how much of your own profile other members can see.',
  },
  {
    icon: 'mentor',
    title: 'Mentorship and introductions',
    body: 'Students and new arrivals are matched with members working in the field they are heading into.',
  },
  {
    icon: 'care',
    title: 'Family assistance',
    body: 'Education, medical and employment support for member families, handled confidentially by the relevant committee.',
  },
  {
    icon: 'event',
    title: 'Events and the convention',
    body: 'Member rates at chapter gatherings and the national convention, and early notice of registration.',
  },
  {
    icon: 'youth',
    title: 'Scholarships and youth programmes',
    body: 'Language classes, arts, and scholarships for the children of member families.',
  },
  {
    icon: 'vote',
    title: 'A vote in how it runs',
    body: 'Every member aged 18 or older votes at the General Body Meeting, and members may stand for office.',
  },
] as const;
