/*
  Admin-managed photo albums: Firestore `albums/{albumId}` (metadata) with a
  `photos` subcollection, and the image files in Firebase Storage under
  albums/{albumId}/{photoId}/{full,thumb}.jpg.

  Every photo is decoded and re-encoded in the browser before upload:
    - full:  at most 2000px on the long edge, JPEG q0.85
    - thumb: at most 640px, JPEG q0.8
  That keeps an 8 MB phone photo to a few hundred KB, fixes the camera's
  rotation (EXIF orientation is applied, then dropped), and strips every other
  piece of EXIF metadata — including GPS coordinates, which would otherwise
  publish where a family photo was taken.

  The rules (firestore.rules match /albums, storage.rules) are the boundary.
  Checks here only give the volunteer a clear message first.
*/

export type AlbumStatus = 'draft' | 'published';

export interface AlbumInput {
  title: string;
  date: string; // YYYY-MM-DD
  location: string;
  chapter: string;
  summary: string;
}

export interface Album extends AlbumInput {
  id: string;
  status: AlbumStatus;
  photoCount: number;
  coverUrl?: string;
}

export interface Photo {
  id: string;
  albumId: string;
  path: string;
  thumbPath: string;
  url: string;
  thumbUrl: string;
  width: number;
  height: number;
  order: number;
  caption?: string;
}

/** One album as the public Media page lists it, from either source. */
export interface FeedAlbum {
  id: string;
  href: string;
  title: string;
  date: Date;
  location: string;
  chapter: string;
  summary: string;
  photoCount: number;
  coverUrl?: string;
  source: 'content' | 'firestore';
}

export const LIMITS = { title: 140, location: 140, summary: 280, caption: 160 };
export const MAX_INPUT_BYTES = 40 * 1024 * 1024;
const FULL_EDGE = 2000;
const THUMB_EDGE = 640;

// ---------------------------------------------------------------- shared

export function dateFromInput(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function dateToInput(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function formatMonth(date: Date): string {
  return date.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function formatDay(date: Date): string {
  return date.toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Only Firebase Storage download URLs are ever put into src attributes. */
export function isStorageUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'firebasestorage.googleapis.com';
  } catch {
    return false;
  }
}

function toDate(value: any): Date | undefined {
  if (!value) return undefined;
  const d = typeof value.toDate === 'function' ? value.toDate() : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Same trick as lib/events.ts: carry the Astro scope so page styles apply. */
export function makeH(scopeFrom: Element) {
  const scopeAttrs = [...scopeFrom.attributes].filter((a) => a.name.startsWith('data-astro-cid-'));
  return function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Record<string, string | undefined> & { class?: string; text?: string } = {},
    ...children: (Node | null | undefined | false)[]
  ): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    scopeAttrs.forEach((a) => el.setAttribute(a.name, a.value));
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v);
    }
    children.forEach((c) => c && el.append(c));
    return el;
  };
}

// ---------------------------------------------------------------- public read

async function fs() {
  const [{ db, auth, app }, firestore] = await Promise.all([
    import('./firebase'),
    import('firebase/firestore'),
  ]);
  return { db: db(), auth, app, f: firestore };
}

function albumFromDoc(id: string, d: Record<string, any>): Album | null {
  const date = toDate(d.date);
  if (!date || typeof d.title !== 'string') return null;
  return {
    id,
    title: d.title,
    date: dateToInput(date),
    location: d.location ?? '',
    chapter: d.chapter ?? 'National',
    summary: d.summary ?? '',
    status: d.status,
    photoCount: typeof d.photoCount === 'number' ? d.photoCount : 0,
    coverUrl: isStorageUrl(d.coverUrl) ? d.coverUrl : undefined,
  };
}

/** Published albums only — the rules refuse any public query without this filter. */
export async function fetchPublicAlbums(): Promise<FeedAlbum[]> {
  const { db, f } = await fs();
  const snap = await f.getDocs(f.query(f.collection(db, 'albums'), f.where('status', '==', 'published')));
  const out: FeedAlbum[] = [];
  snap.forEach((doc) => {
    const a = albumFromDoc(doc.id, doc.data());
    if (!a) return;
    out.push({
      id: a.id,
      href: `/media/view/?id=${encodeURIComponent(a.id)}`,
      title: a.title,
      date: dateFromInput(a.date),
      location: a.location,
      chapter: a.chapter,
      summary: a.summary,
      photoCount: a.photoCount,
      coverUrl: a.coverUrl,
      source: 'firestore',
    });
  });
  return out;
}

export function reviveStaticAlbums(json: string): FeedAlbum[] {
  return (JSON.parse(json) as any[]).map((a) => ({ ...a, date: new Date(a.date), source: 'content' as const }));
}

/** One album and its photos. Drafts resolve only for administrators. */
export async function fetchAlbum(id: string): Promise<{ album: Album; photos: Photo[] } | null> {
  const { db, f, auth } = await fs();
  await auth().authStateReady();
  try {
    const snap = await f.getDoc(f.doc(db, 'albums', id));
    if (!snap.exists()) return null;
    const album = albumFromDoc(snap.id, snap.data());
    if (!album) return null;
    return { album, photos: await fetchPhotos(id) };
  } catch {
    return null; // a draft refused to the public is indistinguishable from absent
  }
}

export async function fetchPhotos(albumId: string): Promise<Photo[]> {
  const { db, f } = await fs();
  const snap = await f.getDocs(f.query(f.collection(db, 'albums', albumId, 'photos'), f.orderBy('order')));
  return snap.docs
    .map((doc) => ({ id: doc.id, albumId, ...(doc.data() as any) }) as Photo)
    .filter((p) => isStorageUrl(p.url) && isStorageUrl(p.thumbUrl));
}

// ---------------------------------------------------------------- admin: albums

export function validateAlbum(input: AlbumInput): string[] {
  const problems: string[] = [];
  const need = (v: string, label: string, max: number) => {
    const t = (v ?? '').trim();
    if (!t) problems.push(`${label} is required.`);
    else if (t.length > max) problems.push(`${label} must be ${max} characters or fewer.`);
  };
  need(input.title, 'Title', LIMITS.title);
  need(input.location, 'Location', LIMITS.location);
  if ((input.summary ?? '').trim().length > LIMITS.summary) {
    problems.push(`Summary must be ${LIMITS.summary} characters or fewer.`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date ?? '')) problems.push('Date is required.');
  if (!input.chapter) problems.push('Chapter is required.');
  return problems;
}

async function adminCtx() {
  const ctx = await fs();
  const uid = ctx.auth().currentUser?.uid;
  if (!uid) throw new Error('Your session expired. Please sign in again.');
  return { ...ctx, uid };
}

export async function listAllAlbums(): Promise<Album[]> {
  const { db, f } = await adminCtx();
  const snap = await f.getDocs(f.query(f.collection(db, 'albums'), f.orderBy('date', 'desc')));
  return snap.docs.map((d) => albumFromDoc(d.id, d.data())).filter((a): a is Album => a !== null);
}

export async function saveAlbum(id: string | null, input: AlbumInput, status?: AlbumStatus): Promise<string> {
  const problems = validateAlbum(input);
  if (problems.length) throw new Error(problems.join(' '));
  const { db, f, uid } = await adminCtx();
  const body: Record<string, any> = {
    title: input.title.trim(),
    date: f.Timestamp.fromDate(dateFromInput(input.date)),
    location: input.location.trim(),
    chapter: input.chapter,
    summary: input.summary.trim(),
    updatedBy: uid,
    updatedAt: f.serverTimestamp(),
  };
  if (status) body.status = status;
  if (id) {
    await f.updateDoc(f.doc(db, 'albums', id), body);
    return id;
  }
  const ref = await f.addDoc(f.collection(db, 'albums'), {
    ...body,
    status: status ?? 'draft',
    photoCount: 0,
    createdBy: uid,
    createdAt: f.serverTimestamp(),
  });
  return ref.id;
}

export async function setAlbumStatus(id: string, status: AlbumStatus): Promise<void> {
  const { db, f, uid } = await adminCtx();
  await f.updateDoc(f.doc(db, 'albums', id), { status, updatedBy: uid, updatedAt: f.serverTimestamp() });
}

/**
 * Recompute the album's photo count and cover from its photos. Called after
 * every change, so the album card can never drift from what is in it. The
 * cover is the chosen one if it still exists, otherwise the first photo.
 */
export async function syncAlbumSummary(albumId: string, preferredCoverUrl?: string): Promise<void> {
  const { db, f, uid } = await adminCtx();
  const photos = await fetchPhotos(albumId);
  const albumSnap = await f.getDoc(f.doc(db, 'albums', albumId));
  const current = albumSnap.data()?.coverUrl as string | undefined;
  const thumbs = new Set(photos.map((p) => p.thumbUrl));
  const cover =
    (preferredCoverUrl && thumbs.has(preferredCoverUrl) && preferredCoverUrl) ||
    (current && thumbs.has(current) && current) ||
    photos[0]?.thumbUrl;
  await f.updateDoc(f.doc(db, 'albums', albumId), {
    photoCount: photos.length,
    coverUrl: cover ?? f.deleteField(),
    updatedBy: uid,
    updatedAt: f.serverTimestamp(),
  });
}

/** Deletes every photo (files and documents), then the album. Drafts only. */
export async function deleteAlbum(albumId: string): Promise<void> {
  const { db, f } = await adminCtx();
  // Check first: the rules refuse deleting a published album, and finding
  // that out after its photos were removed would empty a public album.
  const snap = await f.getDoc(f.doc(db, 'albums', albumId));
  if (snap.data()?.status !== 'draft') throw new Error('Unpublish the album before deleting it.');
  const photos = await fetchPhotos(albumId);
  for (const p of photos) await deletePhoto(p, { sync: false });
  await f.deleteDoc(f.doc(db, 'albums', albumId));
}

// ---------------------------------------------------------------- admin: photos

export interface Prepared {
  full: Blob;
  thumb: Blob;
  width: number;
  height: number;
}

async function encode(bitmap: ImageBitmap, maxEdge: number, quality: number) {
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  // JPEG has no alpha: give transparent PNGs a white page, not black.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new Error('This browser could not encode the image.');
  return { blob, width, height };
}

/** Decode, orient, resize and re-encode. Throws a readable error for unsupported files. */
export async function preparePhoto(file: File): Promise<Prepared> {
  if (!file.type.startsWith('image/') && !/\.(heic|heif)$/i.test(file.name)) {
    throw new Error('Not an image file.');
  }
  if (file.size > MAX_INPUT_BYTES) throw new Error('Larger than 40 MB.');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error(
      /\.(heic|heif)$/i.test(file.name) || /hei[cf]/i.test(file.type)
        ? 'HEIC photos cannot be read by this browser. Export as JPEG first, or upload from Safari.'
        : 'This image could not be read.',
    );
  }
  try {
    const full = await encode(bitmap, FULL_EDGE, 0.85);
    const thumb = await encode(bitmap, THUMB_EDGE, 0.8);
    return { full: full.blob, thumb: thumb.blob, width: full.width, height: full.height };
  } finally {
    bitmap.close();
  }
}

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
}

/**
 * Upload one prepared photo and record it. If the Firestore write fails the
 * files are removed again, so a failure never leaves orphans in the bucket.
 */
export async function uploadPhoto(
  albumId: string,
  prepared: Prepared,
  order: number,
  onProgress?: (fraction: number) => void,
): Promise<Photo> {
  const [{ app }, st] = await Promise.all([import('./firebase'), import('firebase/storage')]);
  const { db, f, uid } = await adminCtx();
  const storage = st.getStorage(app());
  const photoId = newId();
  const path = `albums/${albumId}/${photoId}/full.jpg`;
  const thumbPath = `albums/${albumId}/${photoId}/thumb.jpg`;
  const meta = { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000, immutable' };

  const total = prepared.full.size + prepared.thumb.size;
  let thumbDone = 0;
  const thumbTask = st.uploadBytesResumable(st.ref(storage, thumbPath), prepared.thumb, meta);
  thumbTask.on('state_changed', (s) => {
    thumbDone = s.bytesTransferred;
  });
  await thumbTask;
  const fullTask = st.uploadBytesResumable(st.ref(storage, path), prepared.full, meta);
  fullTask.on('state_changed', (s) => onProgress?.((thumbDone + s.bytesTransferred) / total));
  await fullTask;

  try {
    const [url, thumbUrl] = await Promise.all([
      st.getDownloadURL(st.ref(storage, path)),
      st.getDownloadURL(st.ref(storage, thumbPath)),
    ]);
    const data = {
      path,
      thumbPath,
      url,
      thumbUrl,
      width: prepared.width,
      height: prepared.height,
      order,
      uploadedBy: uid,
      uploadedAt: f.serverTimestamp(),
    };
    await f.setDoc(f.doc(db, 'albums', albumId, 'photos', photoId), data);
    return { id: photoId, albumId, ...data } as unknown as Photo;
  } catch (error) {
    await Promise.allSettled([
      st.deleteObject(st.ref(storage, path)),
      st.deleteObject(st.ref(storage, thumbPath)),
    ]);
    throw error;
  }
}

export async function updatePhoto(p: Photo, changes: { caption?: string; order?: number }): Promise<void> {
  const { db, f } = await adminCtx();
  const body: Record<string, any> = {};
  if (changes.order !== undefined) body.order = changes.order;
  if (changes.caption !== undefined) {
    const c = changes.caption.trim();
    if (c.length > LIMITS.caption) throw new Error(`Captions must be ${LIMITS.caption} characters or fewer.`);
    body.caption = c ? c : f.deleteField();
  }
  await f.updateDoc(f.doc(db, 'albums', p.albumId, 'photos', p.id), body);
}

/** Removes the record first, then the files, so a photo is never shown broken. */
export async function deletePhoto(p: Photo, opts: { sync?: boolean } = {}): Promise<void> {
  const [{ app }, st] = await Promise.all([import('./firebase'), import('firebase/storage')]);
  const { db, f } = await adminCtx();
  const storage = st.getStorage(app());
  await f.deleteDoc(f.doc(db, 'albums', p.albumId, 'photos', p.id));
  const results = await Promise.allSettled([
    st.deleteObject(st.ref(storage, p.path)),
    st.deleteObject(st.ref(storage, p.thumbPath)),
  ]);
  // A file that is already gone is fine; anything else is worth surfacing.
  const failed = results.find(
    (r) => r.status === 'rejected' && (r.reason as { code?: string })?.code !== 'storage/object-not-found',
  );
  if (opts.sync !== false) await syncAlbumSummary(p.albumId);
  if (failed) console.warn('Photo record removed but a file could not be deleted', p.path, failed);
}

/**
 * Move a photo to another album. The files stay where they are (paths are
 * only references), so this is a new record in the target and the old record
 * removed — no re-upload.
 */
export async function movePhoto(p: Photo, targetAlbumId: string, order: number): Promise<void> {
  if (targetAlbumId === p.albumId) return;
  const { db, f, uid } = await adminCtx();
  const batch = f.writeBatch(db);
  const data: Record<string, any> = {
    path: p.path,
    thumbPath: p.thumbPath,
    url: p.url,
    thumbUrl: p.thumbUrl,
    width: p.width,
    height: p.height,
    order,
    uploadedBy: uid,
    uploadedAt: f.serverTimestamp(),
  };
  if (p.caption) data.caption = p.caption;
  batch.set(f.doc(db, 'albums', targetAlbumId, 'photos', p.id), data);
  batch.delete(f.doc(db, 'albums', p.albumId, 'photos', p.id));
  await batch.commit();
  await syncAlbumSummary(p.albumId);
  await syncAlbumSummary(targetAlbumId);
}

export function readableError(error: unknown): string {
  const e = error as { code?: string; message?: string };
  if (e?.code === 'permission-denied' || e?.code === 'storage/unauthorized') {
    return 'That change was refused. Check your administrator access is active, then try again.';
  }
  if (e?.code === 'storage/quota-exceeded') return 'The storage quota is full. Ask a super administrator.';
  if (e?.code === 'storage/retry-limit-exceeded' || e?.code === 'unavailable') {
    return 'The connection dropped. Check your network and try again.';
  }
  return e?.message ?? 'Something went wrong. Please try again.';
}
