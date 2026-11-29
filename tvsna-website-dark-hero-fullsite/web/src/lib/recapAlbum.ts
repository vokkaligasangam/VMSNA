/*
  Fills a <RecapAlbum> section (components/events/RecapAlbum.astro) with the
  first photos of an event's recap album. Leaves it hidden if the album is
  missing, unpublished or empty, or if loading fails — the event page reads
  the same either way.
*/
import { fetchAlbum } from './media';

const STRIP = 6;

export async function mountRecapAlbum(section: HTMLElement, albumId: string): Promise<void> {
  try {
    const result = await fetchAlbum(albumId);
    if (!result || result.album.status !== 'published' || result.photos.length === 0) return;

    const { album, photos } = result;
    const href = `/media/view/?id=${encodeURIComponent(album.id)}`;
    const grid = section.querySelector<HTMLElement>('[data-recap-grid]')!;
    const link = section.querySelector<HTMLAnchorElement>('[data-recap-link]')!;

    grid.replaceChildren(
      ...photos.slice(0, STRIP).map((p) => {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = href;
        const img = document.createElement('img');
        img.src = p.thumbUrl;
        img.alt = p.caption ?? '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.width = 320;
        img.height = 320;
        a.append(img);
        li.append(a);
        return li;
      }),
    );
    const n = album.photoCount || photos.length;
    link.href = href;
    link.textContent = `See all ${n} ${n === 1 ? 'photograph' : 'photographs'} in “${album.title}”`;
    section.hidden = false;
  } catch (error) {
    console.warn('Could not load the recap album', error);
  }
}
