/*
  Admin-managed events (Firestore `events`), and the shared shape the public
  pages use to merge them with the git-authored events in src/content/events.

  Dates are calendar dates. The admin form stores them as UTC midnight, which
  is exactly how Astro parses frontmatter dates, and everything here formats
  in UTC — so a Firestore event and a Markdown event on the same day render
  identically wherever the browser is.

  Firestore rules (firestore.rules, match /events) are the real boundary:
  drafts are admin-only and every field is validated there. The checks below
  exist only to give a volunteer a clear message before the write is refused.
*/

export type EventStatus = 'draft' | 'published' | 'cancelled';

/** One event as the public pages render it, from either source. */
export interface FeedEvent {
  id: string;
  href: string;
  title: string;
  start: Date;
  end?: Date;
  time?: string;
  location: string;
  chapter: string;
  summary: string;
  registrationUrl?: string;
  recap?: boolean;
  cancelled?: boolean;
  /** Recap album managed at /admin/media/. */
  albumId?: string;
  source: 'content' | 'firestore';
}

/** What the admin form edits. Dates are YYYY-MM-DD strings. */
export interface EventInput {
  title: string;
  startDate: string;
  endDate?: string;
  time?: string;
  location: string;
  chapter: string;
  description: string;
  registrationUrl?: string;
  /** Recap album id, or empty for none. */
  albumId?: string;
}

export interface AdminEvent extends EventInput {
  id: string;
  status: EventStatus;
  updatedAt?: Date;
}

export const LIMITS = { title: 140, location: 140, description: 5000, time: 80, url: 500 };

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- dates

export function dateFromInput(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function dateToInput(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * An event stays "upcoming" until the end of its last day, not midnight at the
 * start of it — otherwise a one-day event drops into the archive the morning
 * it happens.
 */
export function isPast(e: Pick<FeedEvent, 'start' | 'end'>, now = new Date()): boolean {
  return (e.end ?? e.start).getTime() + DAY_MS <= now.getTime();
}

export function formatDate(date: Date, style: 'short' | 'long' | 'full' = 'long'): string {
  const opts: Intl.DateTimeFormatOptions =
    style === 'short'
      ? { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }
      : style === 'full'
        ? { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }
        : { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' };
  return date.toLocaleDateString('en-US', opts);
}

/** "January 16, 2027", "September 5–7, 2026", or a full range across months. */
export function formatRange(e: Pick<FeedEvent, 'start' | 'end'>): string {
  if (!e.end || e.end.getTime() === e.start.getTime()) return formatDate(e.start);
  const sameMonth =
    e.start.getUTCMonth() === e.end.getUTCMonth() && e.start.getUTCFullYear() === e.end.getUTCFullYear();
  return sameMonth
    ? `${e.start.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })}–${e.end.getUTCDate()}, ${e.end.getUTCFullYear()}`
    : `${formatDate(e.start)} – ${formatDate(e.end)}`;
}

// ---------------------------------------------------------------- text

/** First paragraph of the description, cut at a word boundary. */
export function summarise(description: string, max = 280): string {
  const first = description.trim().split(/\n\s*\n/)[0].replace(/\s+/g, ' ');
  if (first.length <= max) return first;
  const cut = first.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6))}…`;
}

/** Only https links are ever rendered as hrefs. The rules enforce the same. */
export function safeUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- public read

function toDate(value: any): Date | undefined {
  if (!value) return undefined;
  const d = typeof value.toDate === 'function' ? value.toDate() : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Published and cancelled events. The status filter is not optional: the rules
 * refuse any public query that could return a draft.
 */
export async function fetchPublicEvents(): Promise<FeedEvent[]> {
  const [{ db }, { collection, getDocs, query, where }] = await Promise.all([
    import('./firebase'),
    import('firebase/firestore'),
  ]);
  const snap = await getDocs(
    query(collection(db(), 'events'), where('status', 'in', ['published', 'cancelled'])),
  );
  const out: FeedEvent[] = [];
  snap.forEach((doc) => {
    const d = doc.data();
    const start = toDate(d.start);
    if (!start || typeof d.title !== 'string') return;
    out.push({
      id: doc.id,
      href: `/events/view/?id=${encodeURIComponent(doc.id)}`,
      title: d.title,
      start,
      end: toDate(d.end),
      time: d.time || undefined,
      location: d.location ?? '',
      chapter: d.chapter ?? 'National',
      summary: summarise(d.description ?? ''),
      registrationUrl: safeUrl(d.registrationUrl),
      cancelled: d.status === 'cancelled',
      albumId: typeof d.albumId === 'string' ? d.albumId : undefined,
      source: 'firestore',
    });
  });
  return out;
}

/** Revive the JSON island the static pages embed for their Markdown events. */
export function reviveStatic(json: string): FeedEvent[] {
  return (JSON.parse(json) as any[]).map((e) => ({
    ...e,
    start: new Date(e.start),
    end: e.end ? new Date(e.end) : undefined,
    source: 'content' as const,
  }));
}

/** Upcoming soonest-first; past most-recent-first. Cancelled past events drop out. */
export function partition(events: FeedEvent[], now = new Date()) {
  const upcoming = events
    .filter((e) => !isPast(e, now))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const past = events
    .filter((e) => isPast(e, now) && !e.cancelled)
    .sort((a, b) => b.start.getTime() - a.start.getTime());
  return { upcoming, past };
}

/**
 * Create an element carrying the same Astro scope attribute as `scopeFrom`, so
 * the page's scoped styles apply to rows built in the browser exactly as they
 * do to the server-rendered ones.
 */
export function makeH(scopeFrom: Element) {
  const scopeAttrs = [...scopeFrom.attributes].filter((a) => a.name.startsWith('data-astro-cid-'));
  return function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: { class?: string; text?: string; href?: string; rel?: string } = {},
    ...children: (Node | null | undefined | false)[]
  ): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    scopeAttrs.forEach((a) => el.setAttribute(a.name, a.value));
    if (props.class) el.className = props.class;
    if (props.text !== undefined) el.textContent = props.text;
    if (props.href) el.setAttribute('href', props.href);
    if (props.rel) el.setAttribute('rel', props.rel);
    children.forEach((c) => c && el.append(c));
    return el;
  };
}

// ---------------------------------------------------------------- admin

/** Returns a list of problems; empty means the input is valid. */
export function validate(input: EventInput): string[] {
  const problems: string[] = [];
  const need = (value: string | undefined, label: string, max: number) => {
    const v = (value ?? '').trim();
    if (!v) problems.push(`${label} is required.`);
    else if (v.length > max) problems.push(`${label} must be ${max} characters or fewer.`);
  };
  need(input.title, 'Title', LIMITS.title);
  need(input.location, 'Location', LIMITS.location);
  need(input.description, 'Description', LIMITS.description);
  if (!input.chapter) problems.push('Chapter is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.startDate ?? '')) problems.push('Start date is required.');
  if (input.endDate && input.startDate && input.endDate < input.startDate) {
    problems.push('End date cannot be before the start date.');
  }
  if ((input.time ?? '').length > LIMITS.time) problems.push(`Time must be ${LIMITS.time} characters or fewer.`);
  if (input.albumId && !/^[A-Za-z0-9_-]{1,64}$/.test(input.albumId)) problems.push('Choose an album from the list.');
  if (input.registrationUrl && !safeUrl(input.registrationUrl.trim())) {
    problems.push('Registration link must be a full https:// address.');
  }
  return problems;
}

async function firestore() {
  const [{ db, auth }, fs] = await Promise.all([import('./firebase'), import('firebase/firestore')]);
  const uid = auth().currentUser?.uid;
  if (!uid) throw new Error('Your session expired. Please sign in again.');
  return { db: db(), fs, uid };
}

export async function listAllEvents(): Promise<AdminEvent[]> {
  const { db, fs } = await firestore();
  const snap = await fs.getDocs(fs.query(fs.collection(db, 'events'), fs.orderBy('start', 'desc')));
  return snap.docs.map((doc) => {
    const d = doc.data();
    const start = toDate(d.start)!;
    const end = toDate(d.end);
    return {
      id: doc.id,
      status: d.status,
      title: d.title,
      startDate: dateToInput(start),
      endDate: end ? dateToInput(end) : '',
      time: d.time ?? '',
      location: d.location,
      chapter: d.chapter,
      description: d.description,
      registrationUrl: d.registrationUrl ?? '',
      albumId: d.albumId ?? '',
      updatedAt: toDate(d.updatedAt),
    };
  });
}

/**
 * Create (id null) or update an event. Optional fields left blank are removed
 * on update, so clearing the end date in the form really clears it.
 */
export async function saveEvent(id: string | null, input: EventInput, status: EventStatus): Promise<string> {
  const problems = validate(input);
  if (problems.length) throw new Error(problems.join(' '));

  const { db, fs, uid } = await firestore();
  const optional = (v: string | undefined) => {
    const t = (v ?? '').trim();
    return t ? t : id ? fs.deleteField() : undefined;
  };
  const body: Record<string, any> = {
    title: input.title.trim(),
    start: fs.Timestamp.fromDate(dateFromInput(input.startDate)),
    end: input.endDate ? fs.Timestamp.fromDate(dateFromInput(input.endDate)) : id ? fs.deleteField() : undefined,
    time: optional(input.time),
    location: input.location.trim(),
    chapter: input.chapter,
    description: input.description.trim(),
    registrationUrl: optional(input.registrationUrl),
    albumId: optional(input.albumId),
    status,
    updatedBy: uid,
    updatedAt: fs.serverTimestamp(),
  };
  Object.keys(body).forEach((k) => body[k] === undefined && delete body[k]);

  if (id) {
    await fs.updateDoc(fs.doc(db, 'events', id), body);
    return id;
  }
  const ref = await fs.addDoc(fs.collection(db, 'events'), {
    ...body,
    createdBy: uid,
    createdAt: fs.serverTimestamp(),
  });
  return ref.id;
}

export async function setEventStatus(id: string, status: EventStatus): Promise<void> {
  const { db, fs, uid } = await firestore();
  await fs.updateDoc(fs.doc(db, 'events', id), {
    status,
    updatedBy: uid,
    updatedAt: fs.serverTimestamp(),
  });
}

/** Drafts only; the rules refuse anything that has been public. */
export async function deleteDraft(id: string): Promise<void> {
  const { db, fs } = await firestore();
  await fs.deleteDoc(fs.doc(db, 'events', id));
}

export function readableFirestoreError(error: unknown): string {
  const e = error as { code?: string; message?: string };
  if (e?.code === 'permission-denied') {
    return 'That change was refused. Check every field, and that your administrator access is active.';
  }
  if (e?.code === 'unavailable') return 'Could not reach the server. Check your connection and try again.';
  return e?.message ?? 'Something went wrong. Please try again.';
}

/**
 * Published or cancelled events that name this album as their recap. The
 * status filter is required by the rules for any public query.
 */
export async function fetchEventsForAlbum(albumId: string): Promise<FeedEvent[]> {
  const [{ db }, { collection, getDocs, query, where }] = await Promise.all([
    import('./firebase'),
    import('firebase/firestore'),
  ]);
  const snap = await getDocs(
    query(
      collection(db(), 'events'),
      where('albumId', '==', albumId),
      where('status', 'in', ['published', 'cancelled']),
    ),
  );
  return snap.docs.flatMap((doc) => {
    const d = doc.data();
    const start = toDate(d.start);
    if (!start || typeof d.title !== 'string') return [];
    return [{
      id: doc.id,
      href: `/events/view/?id=${encodeURIComponent(doc.id)}`,
      title: d.title,
      start,
      end: toDate(d.end),
      location: d.location ?? '',
      chapter: d.chapter ?? 'National',
      summary: '',
      cancelled: d.status === 'cancelled',
      albumId,
      source: 'firestore' as const,
    }];
  });
}
