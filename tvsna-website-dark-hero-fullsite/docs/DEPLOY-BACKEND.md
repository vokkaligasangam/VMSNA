# Deploying the backend — first time, Stripe in test mode

State of project `vmsna-e9bd0` on 29 Nov 2026, checked with `firebase functions:list`,
`firebase functions:secrets:get` and `firebase deploy --only functions --dry-run`:

- **Only 6 legacy functions are deployed:** `checkEmailVerification`,
  `checkVerifiedUsers`, `getUserVerificationStatus`, `notifyAdminNewApplication`,
  `sendApprovalEmail`, `sendApprovalEmailOnStatusChange` (the last two still the
  old versions linking to `dashboard.html`).
- **Nothing else in `functions/src` is live** — not the Stripe functions
  (checkout, portal, donations, webhook, reconciler), not the admin-role claims,
  not the member-directory projection, not the inbox notifications. So on the
  site today: Donate and membership checkout return 404, and the new admin pages
  admit nobody (they require the `admin` claim, which only `syncRoleClaims` grants).
- **Secrets:** `GMAIL_APP_PASSWORD` exists. `STRIPE_SECRET_KEY` and
  `STRIPE_WEBHOOK_SECRET` do not.
- **Runtime:** Node.js 20 was decommissioned for Cloud Functions on 30 Oct 2026.
  Nothing in `functions/` can be deployed until the runtime is Node 24
  (`firebase.json` → `"runtime": "nodejs24"`, `functions/package.json` →
  `"engines": { "node": "24" }`). With that change the dry run analyses every
  function and stops only on the missing Stripe secret.

Beta (`*--beta-*.web.app`) and production share this one backend — Firestore,
Auth, Functions, Stripe. **Everything below changes production.** Do it in test
mode first, in this order, and stop at any step that does not match.

Never paste a secret into chat, a file in git, or a command line someone else
can see. `firebase functions:secrets:set` prompts for the value.

---

## 0. Before anything

- [ ] The Node 24 runtime change is merged to `main`.
- [ ] Project is on the **Blaze** plan (Cloud Functions and the default Storage
      bucket require it).
- [ ] Firebase console → Storage → the default bucket exists
      (`vmsna-e9bd0.firebasestorage.app`). Media uploads need it.
- [ ] Rules tests pass (needs Java 11+ and the Firebase CLI):
      `firebase emulators:exec --only firestore,storage "node --test tests/rules"`
- [ ] Webhook tests pass: `npm --prefix functions test`

## 1. Admin roles first — `docs/RUNBOOK-admin-roles.md` §1–3

Deploy the role functions and the rules (which keep the legacy email list as
a fallback), then seed roles and have each administrator confirm their claim.
Without this, no one can use `/admin/*`.

## 2. Member directory — `docs/RUNBOOK-directory.md`

Follow its order exactly; it is arranged so the directory is never empty.
Run `rebuildDirectory` with `{ dryRun: true }` and read the report before the
real run.

## 3. Remaining rules and indexes

```bash
firebase deploy --only firestore:rules,firestore:indexes,storage
```

This enables admin-managed events, albums/photos, donation receipts and the
membership tier field. Indexes can take a few minutes to build.

## 4. Stripe test mode — `docs/RUNBOOK-stripe.md` §1–3

In the Stripe dashboard with **Test mode on**: create the membership product
and prices, enable the Customer Portal, leave the "Successful payments" email off.

```bash
cd tvsna-website-dark-hero-fullsite
firebase functions:secrets:set STRIPE_SECRET_KEY        # sk_test_… — test key only
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET    # placeholder for now; real value in step 6
```

Create `functions/.env` (git-ignored):

```
STRIPE_PRICE_STUDENT_USD=price_…        # …and the other eight, from §2
SITE_ORIGIN=https://vmsna--beta-a85outgv.web.app
ORG_LEGAL_NAME=Vokkaliga Mahajana Sangam North America Incorporated
ORG_EIN=
```

- `SITE_ORIGIN` sets Stripe's return URLs **and the links in every email**.
  Point it at beta while testing; it **must** be `https://vmsna.org` before
  live keys go in.
- Leave `ENFORCE_MEMBERSHIP_PAYMENT` **unset**. Turning it on before
  `grandfatherMemberships` has run would revoke the directory for every
  existing member.
- Leave `ORG_EIN` empty until the 501(c)(3) status and EIN are confirmed.

## 5. Deploy all functions

```bash
firebase deploy --only functions
```

The six legacy functions are updated in place (same names). Check the output
lists every function as created or updated, none failed.

## 6. Register the test webhook

Stripe dashboard (test mode) → Developers → Webhooks → add endpoint
`https://vmsna--beta-a85outgv.web.app/api/stripe/webhook` (the Hosting rewrite
to `stripeWebhook` works on the preview channel). Subscribe to the events in
`RUNBOOK-stripe.md` §5. Then:

```bash
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET    # the whsec_… Stripe shows
firebase deploy --only functions:stripeWebhook
```

## 7. Redeploy beta and run the acceptance tests

```bash
npm --prefix web run deploy:preview
```

Run `RUNBOOK-stripe.md` §4 — the webhook replay checks and donation tests
D1–D10 — with Stripe test cards only. Then one membership: apply, approve in
`/admin/queue/`, activate with `4242 4242 4242 4242`, confirm the approval
email and the receipt.

## 8. Going live (later, separately)

Live keys, `SITE_ORIGIN=https://vmsna.org`, a live webhook on
`https://vmsna.org/api/stripe/webhook`, a production `firebase deploy`, and
`RUNBOOK-stripe.md` §6 (one real payment). Not before step 7 passes in full.
