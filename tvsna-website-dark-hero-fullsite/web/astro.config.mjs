import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

/**
 * Routes that carry <meta name="robots" content="noindex">, kept out of the
 * sitemap. The admin arm matches the whole subtree, not just /admin/ itself.
 */
const NOINDEX = /\/(login|account|beta|join\/submitted)\/?$|\/admin(\/|$)/;

export default defineConfig({
  site: 'https://vmsna.org',
  output: 'static',
  // Preview-channel builds (noindex) go to their own folder so they can never
  // be shipped to production by a plain `firebase deploy` of web/dist.
  outDir: process.env.PUBLIC_DEPLOY_ENV === 'preview' ? './dist-preview' : './dist',
  trailingSlash: 'always',
  build: { format: 'directory' },

  integrations: [sitemap({ filter: (page) => !NOINDEX.test(page) })],
});
