import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

/*
  Content lives in git, not Firestore: it changes a few times a year, it wants
  version history and review, and prerendering it costs nothing at runtime.
  The Zod schemas below turn a volunteer's typo into a failed build instead of
  an "undefined" rendered to the public — which is how the old About page came
  to ship four entries reading "Name Placeholder".
*/

const events = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/events' }),
  schema: z.object({
    title: z.string(),
    start: z.coerce.date(),
    end: z.coerce.date().optional(),
    /** Free text: "Dallas, Texas" or "Virtual". */
    location: z.string(),
    chapter: z.string().default('National'),
    summary: z.string().max(280),
    registrationUrl: z.string().url().optional(),
    /** Id of a recap album created at /admin/media/ (the ?id= in its link). */
    albumId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    /** Set once the event has happened and a recap exists. */
    recap: z.boolean().default(false),
    featured: z.boolean().default(false),
    draft: z.boolean().default(false),
  }),
});

const chapters = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/chapters' }),
  schema: z.object({
    name: z.string(),
    order: z.number().int(),
    country: z.enum(['US', 'CA', 'IN', 'Multiple']),
    regions: z.array(z.string()),
    blurb: z.string().max(220),
    contactRole: z.string().optional(),
  }),
});

/**
 * Office bearers.
 *
 * Only name, role, tier and order are required. Everything else is optional
 * and the layout is built to look deliberate without it, because the roster
 * arrives as names and roles first and the rest follows person by person.
 * Nothing here should ever be filled in with a plausible guess: these are
 * real people, and an invented home town or profession on a public page is
 * worse than a blank one.
 */
const officers = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/officers' }),
  schema: z.object({
    tier: z.enum(['executive', 'office-bearer', 'committee-chair', 'chapter-lead', 'advisor']),
    role: z.string(),
    order: z.number().int(),
    name: z.string(),
    /** Honorific shown before the name: Dr, Prof. Kept separate so it does not
        end up in the monogram or the sort order. */
    honorific: z.string().optional(),
    nameTamil: z.string().optional(),

    term: z.string().regex(/^\d{4}-\d{4}$/).optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    country: z.enum(['US', 'CA', 'IN']).optional(),
    nativePlace: z.string().optional(),
    profession: z.string().optional(),
    /** Routed alias such as president@vmsna.org — never a personal address. */
    contactRole: z.string().email().optional(),
    linkedin: z.string().url().optional(),
    committees: z.array(z.string()).default([]),
    focus: z.array(z.string()).max(3).default([]),
    bioShort: z.string().max(280).optional(),
    quote: z.string().max(200).optional(),
    /** Square headshot under /public, e.g. /images/leadership/<slug>.jpg. Falls back to the monogram. */
    photo: z.string().optional(),
    current: z.boolean().default(true),
  }),
});

/**
 * Member resources — documents, guides and links.
 *
 * Only metadata lives here. A card's title and summary are prerendered into
 * the page, so they are readable by anyone viewing source even when the card
 * is marked members-only: visibility hides the card, not the text in it and
 * not the target. Anything genuinely confidential belongs behind a url
 * pointing at access-controlled storage, never in this frontmatter.
 */
const resources = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/resources' }),
  schema: z.object({
    title: z.string(),
    category: z.enum([
      'Scholarships',
      'Youth and language',
      'Starting out in North America',
      'Governance',
      'Chapter toolkit',
    ]),
    summary: z.string().max(280),
    url: z.string().optional(),
    /** Public cards appear to everyone; members cards only to signed-in members. */
    visibility: z.enum(['public', 'members']).default('members'),
    updated: z.coerce.date(),
    order: z.number().int().default(100),
    draft: z.boolean().default(false),
  }),
});

/**
 * Photo albums. Public — galleries are not gated.
 *
 * There is deliberately no members-only option. Images are optimised at build
 * time and served as ordinary static files, so a gate would hide the link
 * while leaving the file fetchable by URL. Offering a privacy control that
 * does not actually protect anything is worse than not offering it. Genuinely
 * restricted photographs need Firebase Storage with security rules, which is
 * a separate piece of work.
 */
const albums = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/albums' }),
  schema: ({ image }) =>
    z.object({
      title: z.string(),
      date: z.coerce.date(),
      location: z.string(),
      chapter: z.string().default('National'),
      summary: z.string().max(280),
      cover: image().optional(),
      photos: z
        .array(z.object({ src: image(), caption: z.string().max(160).optional() }))
        .default([]),
      draft: z.boolean().default(false),
    }),
});

export const collections = { events, chapters, officers, resources, albums };
