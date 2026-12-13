#!/usr/bin/env node
/**
 * Build the site in preview mode and deploy it to a Firebase Hosting preview
 * channel. The live site (vmsna.org) is not touched.
 *
 *   npm run deploy:preview                     -> channel "beta", expires in 14d
 *   npm run deploy:preview -- review-dec 7d    -> channel "review-dec", expires in 7d
 *
 * Preview builds:
 *   - set PUBLIC_DEPLOY_ENV=preview, so every page carries
 *     <meta name="robots" content="noindex, nofollow"> (see BaseLayout.astro);
 *   - are written to web/dist-preview, never web/dist, so a later plain
 *     `firebase deploy` cannot ship noindex pages to production.
 *
 * NOTE: a preview channel shares Firestore, Auth, Functions and Stripe with
 * production. Anything a tester submits is real data.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = resolve(webDir, '..'); // holds firebase.json / .firebaserc
const outDir = join(webDir, 'dist-preview');
const previewConfig = join(rootDir, 'firebase.preview.json');

const [channel = 'beta', expires = '14d'] = process.argv.slice(2);

if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(channel) || channel === 'live') {
  fail(`Invalid channel "${channel}". Use lowercase letters, digits and hyphens (not "live").`);
}
if (!/^\d+[hdw]$/.test(expires)) {
  fail(`Invalid expiry "${expires}". Use e.g. 12h, 7d, 2w (Firebase max is 30d).`);
}

function fail(msg) {
  console.error(`\n[deploy:preview] ${msg}\n`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: true, ...opts });
  if (r.status !== 0) fail(`"${cmd} ${args[0]}" failed (exit ${r.status}).`);
}

// 1. Build in preview mode.
rmSync(outDir, { recursive: true, force: true });
run('npx', ['astro', 'build'], {
  cwd: webDir,
  // Beta asks migrated members to pay before the member area opens (beta
  // test D-4). Only this preview build: the server's ENFORCE_MEMBERSHIP_PAYMENT
  // is shared with vmsna.org and stays off until launch.
  env: { ...process.env, PUBLIC_DEPLOY_ENV: 'preview', PUBLIC_ENFORCE_MEMBERSHIP_PAYMENT: 'true' },
});

// 2. Refuse to deploy unless the noindex tag really made it into the build.
const indexHtml = join(outDir, 'index.html');
if (!existsSync(indexHtml) || !/name="robots" content="noindex/.test(readFileSync(indexHtml, 'utf8'))) {
  fail('Preview build is missing the noindex meta tag on index.html. Not deploying.');
}

// 3. Temporary firebase config pointing hosting at the preview build.
const config = JSON.parse(readFileSync(join(rootDir, 'firebase.json'), 'utf8'));
config.hosting.public = 'web/dist-preview';
writeFileSync(previewConfig, JSON.stringify(config, null, 2));

// 4. Deploy to the preview channel (use a global firebase CLI if present).
const hasFirebase = spawnSync('firebase', ['--version'], { shell: true, stdio: 'ignore' }).status === 0;
const [cli, ...cliPrefix] = hasFirebase ? ['firebase'] : ['npx', '--yes', 'firebase-tools'];
try {
  run(cli, [
    ...cliPrefix,
    'hosting:channel:deploy', channel,
    '--only', config.hosting.site,
    '--expires', expires,
    '--config', 'firebase.preview.json',
  ], { cwd: rootDir });
} finally {
  rmSync(previewConfig, { force: true });
}

console.log(`\n[deploy:preview] Done. Channel "${channel}" expires in ${expires}. Live site untouched.`);
