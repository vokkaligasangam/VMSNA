# Membership rebuild: deploy to beta for testing

How to try the rebuilt membership system (PR #13) on the beta site,
`https://vmsna--beta-a85outgv.web.app`, with Stripe in test mode.

**Beta is not a separate environment.** The preview channel shares Firestore,
Auth, Cloud Functions and Stripe with vmsna.org, so every backend step below
changes production. They are chosen to touch as little of it as possible:

| What | Effect on production |
| --- | --- |
| New `membership` database | New and empty. The default database is not touched. |
| 12 new `membership*` functions | New. They do nothing until the beta pages call them. |
| `stripeWebhook` | New (not deployed before). Receives what Stripe sends it. |
| `syncRoleClaims` | New. Turns `roles/{uid}` documents into admin claims, as `main` intends. |
| Web pages | Beta channel only. vmsna.org does not change. |

Not deployed: the default database's rules, the other functions, and anything
from the SES branch. State checked on 5 Dec 2026: only the default database
exists (us-west1), 10 functions are live, and both Stripe secrets exist.

## Rules for every step

- **Never run `firebase deploy --only functions` without naming the
  functions.** A bare deploy would update every function on the production
  backend at once, and offer to delete live functions this branch lacks.
  Since 6 Dec 2026 this branch carries the SES sender from
  `feat/support-email-ses`, so its `notifyHelpRequest` and
  `notifyContactMessage` are the same code as the live ones.
- **Test mode only.** No live Stripe key, no real card.
- Run commands from `tvsna-website-dark-hero-fullsite`, on the
  `feat/membership-rebuild` branch.
- Don't merge PR #13 into `main` before step 1 has run. Once the code is on
  `main`, every functions deploy from it needs the `membership` database to
  exist. The Firebase CLI checks the database of every Firestore trigger, even
  ones the deploy leaves out.

## 0. Check the Stripe key is a test key

The secret `STRIPE_SECRET_KEY` exists, but nothing records whether it is a test
or a live key. Show only its first 8 characters:

```powershell
(firebase functions:secrets:access STRIPE_SECRET_KEY --project vmsna-e9bd0).Substring(0, 8)
```

It must print `sk_test_`. If it prints `sk_live_`, stop. Replace it with the
test key (`firebase functions:secrets:set STRIPE_SECRET_KEY`, which prompts for
the value) before going on.

## 1. Create the membership database

```powershell
firebase deploy --only firestore --config firebase.membership-beta.json --project vmsna-e9bd0
```

`firebase.membership-beta.json` lists only the `membership` database. The
deploy creates it in us-west1, then publishes `firestore.membership.rules`
and `firestore.membership.indexes.json`. The indexes take a few minutes to
build.

Creating a database needs the Owner or Cloud Datastore Owner role; Editor is
refused with HTTP 403. **Done on 5 Dec 2026**, after the deploying account was
given Cloud Datastore Owner. The default database's rules release was checked
afterwards and had not changed. A read and a write without signing in are
both refused (403).

To undo: `firebase firestore:databases:delete membership --project vmsna-e9bd0`.

## 2. Stripe, in test mode

In the Stripe dashboard, with **Test mode** on:

1. **Dues prices.** Create a product "VMSNA membership dues" with four
   **one-time** USD prices that match the join page
   (`web/src/config/membership.ts`): Student $20, Individual $40, Family $75,
   Life $1,000. Paste each `price_…` ID into `functions/.env`, which is
   git-ignored and already sets `SITE_ORIGIN` to the beta URL, and uncomment
   those lines.
2. **Webhook.** Developers → Webhooks → add endpoint
   `https://vmsna--beta-a85outgv.web.app/api/stripe/webhook`, subscribed to:
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `checkout.session.expired`,
   `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`.
   Then put its signing secret in Firebase. The command prompts for it, so
   the secret never lands on the command line:

   ```powershell
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET --project vmsna-e9bd0
   ```

CAD is not set up, so the Canadian-dollar option refuses with a message.

## 3. Deploy the functions

Build, dry-run, then deploy the same list:

```powershell
npm --prefix functions run build
$fns = "functions:membershipGetStatus,functions:membershipSaveDraft,functions:membershipSubmit,functions:membershipWithdraw,functions:membershipRenew,functions:membershipClaimPartnerSeat,functions:membershipCheckout,functions:membershipListApplications,functions:membershipDecide,functions:membershipGrantComplimentary,functions:membershipImportInvites,functions:membershipSyncAccess,functions:stripeWebhook,functions:syncRoleClaims"
firebase deploy --only $fns --config firebase.membership-beta.json --project vmsna-e9bd0 --dry-run
firebase deploy --only $fns --config firebase.membership-beta.json --project vmsna-e9bd0
```

The output must list exactly these 14, each as **created**, and none failed.
The deploy also gives the functions' runtime service account
(`…-compute@developer.gserviceaccount.com`) access to the two Stripe secrets,
which any function that uses a secret needs. Because `stripeWebhook` declares
`GMAIL_APP_PASSWORD` for its old receipt emails, it gets access to that one too.

Making a function public needs Cloud Functions Admin
(`cloudfunctions.functions.setIamPolicy`, `run.services.setIamPolicy`). Editor
is refused before anything is deployed.

**Done on 6 Dec 2026**, after the deploying account was given Cloud Functions
Admin. All 14 were created and the other 10 functions did not change.
Checked: the 12 HTTPS functions are public and the 2 triggers are not.
`membershipCheckout` has the beta `SITE_ORIGIN` and the four test prices. The
functions use `STRIPE_SECRET_KEY` version 2 and `STRIPE_WEBHOOK_SECRET`
version 1. Calling `stripeWebhook` without a signature, directly or through the
beta site, returns 400.

To undo: `firebase functions:delete <name> --region us-central1 --project vmsna-e9bd0`
for each.

## 4. Deploy the pages to beta

```powershell
npm --prefix web run deploy:preview
```

This rebuilds the beta channel from this branch and resets its 14-day expiry.

**Done on 6 Dec 2026** from commit 38da0f4. The channel now expires on
20 Dec 2026. The live channel was not released; it was last released on
8 Feb 2026. The built JavaScript targets `vmsna-e9bd0` and contains no emulator
address.

## 5. Make yourself an administrator

The admin Applications page needs the `admin` claim on your sign-in.

1. Sign in on beta once, so your account exists.
2. Firebase console → Firestore → **(default)** database → `roles` →
   add a document whose ID is your user ID (Authentication → Users), with
   `admin: true` and `superAdmin: true` (booleans).
3. `syncRoleClaims` copies it into your claims within seconds. Sign out of
   beta and back in.

Your email address must also be **verified**. Every membership function,
including the admin ones, refuses an unverified sign-in, whatever its claims.
Use "Resend verification email" on `/login/` or the verify step on `/join/`,
then sign out and back in.

**Done on 6 Dec 2026** for the deploying account: `roles/{uid}` was written,
with an `adminAudit` entry, and the account's claims now read
`{"admin":true,"superAdmin":true}`. Its email was not yet verified.

### Admin email list cut to two (6 Dec 2026)

The built-in admin email list now has only `vokkaligasangam@gmail.com` and
`raghuraja@gmail.com` (commit add267e). The other 12 addresses were removed
from `functions/src/lib/admin.ts`, `firestore.rules`,
`web/src/lib/authStore.ts` and `scripts/admin/bootstrap-roles.mjs`.
Accounts with an admin role in `roles/{uid}` are admins as well. On 6 Dec only
the deploying account had one.

Where the change is live:

| Part | State |
| --- | --- |
| Default database rules | Live at 13:23 UTC. This was the 3 Dec ruleset with **only** the list changed, so the branch's `memberUntil` directory rule is **not** live. |
| 14 membership functions | Live at 13:21 UTC. |
| `sendApprovalEmail`, `getUserVerificationStatus` | Redeployed at 13:26 UTC. These are the only older functions that check the list. |
| Other 8 older functions | Unchanged. They don't check the list. |
| vmsna.org `/admin.html` | **Still lists all 14.** It only decides what the page shows. The rules and functions refuse removed admins. This changes when vmsna.org is redeployed at launch. |

To deploy the rules without the directory rule again, take the live ruleset,
change only `onLegacyAdminList()`, and deploy it with
`firebase deploy --only firestore:rules` and a temporary config.
Don't deploy this branch's `firestore.rules` until launch.

### Admin page functions (6 Dec 2026)

These 7 admin functions were in the code but had never been deployed. Each
returned 404, so Administrators and Diagnostics could not load, and Approval
queue showed no email-verified flags. All 7 were created at about 14:12 UTC:

`getVerificationStatuses`, `listAdminRoles`, `whoAmI`, `setAdminRole`,
`diagnoseMember`, `requeueAdminNotification`, `rebuildDirectory`

- All are admin-only callables. Signed out, each answers "Sign in required."
- `rebuildDirectory` changes the directory only when an admin runs it from
  Diagnostics, and it can preview first. Its companion trigger
  `projectMemberToDirectory`, which runs by itself whenever a member record
  changes, was **not** deployed.
- Admin pages were slow mostly because of cold starts. An idle function took
  about 1.7 s to start and 0.9 s for its first call; a warm call takes 0.3 s.
  Commit b3cd811 runs the Overview counts in parallel and wakes
  `membershipListApplications` while the sign-in check runs. Keeping one copy
  always running would remove cold starts, at a monthly cost; this is not done.

To undo: `firebase functions:delete <name> --region us-central1 --project vmsna-e9bd0`.

### Member emails (6 Dec 2026)

Before this, approving an application or paying dues sent no email: the
approval email was only a log line. Three emails now go out through Amazon
SES as `VMSNA <support@vmsna.org>`, with replies going to the admin inbox:

| Email | When | To |
|---|---|---|
| T3 approved | The committee approves, or a renewal is approved at once | The address the applicant registered with |
| T5 receipt | A dues payment activates a membership | The payer's sign-in address |
| T6 welcome | A household's first membership | The registered address |

Each email is written to `emailOutbox` in the same transaction as the
approval or payment, so a redelivered webhook or a duplicate payment queues
nothing new. `membershipSendEmail` sends each record once and marks it `sent`
or `failed`, with no automatic retry. It runs as `vmsna-mailer`, the only
account the AWS SES role trusts. Still not sent: T2 application received, T4
not approved, and C1 new application for the committee.

```powershell
$fns = "functions:membershipSendEmail,functions:membershipDecide,functions:membershipSubmit,functions:membershipRenew,functions:stripeWebhook"
firebase deploy --only $fns --config firebase.membership-beta.json --project vmsna-e9bd0 --dry-run
firebase deploy --only $fns --config firebase.membership-beta.json --project vmsna-e9bd0
```

**Done at about 16:20 UTC.** `membershipSendEmail` was created and the other
four updated. Checked: the sender runs as `vmsna-mailer` and fires only on
creates in `emailOutbox/{id}` in the `membership` database. `stripeWebhook`
uses `STRIPE_SECRET_KEY` version 2, the same version as checkout and
donations, and `STRIPE_WEBHOOK_SECRET` version 2.

The receipt and welcome for the earlier Student 2027 test payment (member
1001, receipt 2027-00001) were queued by hand at 17:18 UTC. SES accepted both
on the first attempt, and both arrived. The approval email has not yet been
tested on the beta.

To check an email: open `emailOutbox/{id}` in the `membership` database
(`status`, `to`, `sentAt` or `error`). IDs are `T3_{applicationId}`,
`T5_{paymentId}` and `T6_{householdId}`. The sender's log has a line
"SES accepted: {subject}" with the SES message ID.

## 6. What to test

Use test email addresses you control, and the Stripe test card
`4242 4242 4242 4242` (any future date, any CVC).

Make test payments **only through the beta pages**. `stripeWebhook` sends
anything that isn't a new membership payment to the old code. That includes a
test-mode Payment Link or a checkout started from the Stripe dashboard. The old
code books it in the production **(default)** database, and a one-time payment
emails a real receipt through Gmail.

1. **Apply:** go to `/join/` on beta, create a sign-in, and open the
   verification email (Firebase sends that one). Fill in the form with a
   partner email and a child, then send.
2. **Approve:** go to `/admin/applications/`, where the application is under
   "Waiting for review". Approve it.
3. **Pay:** on `/account/`, pay in US dollars with the test card. Back on the
   site, the page should show you as a member until 31 December, with a
   member number and a receipt.
4. **Partner:** sign up with the partner's email. The account page should
   offer to join the household, and joining gives the same access.
5. **Refund:** refund the payment in full in the Stripe dashboard. The
   account page should say the membership has ended.
6. **Decline:** send a second application and decline it with a shared
   reason. The applicant should see the reason.

The member directory will not open for these test members: the default
database's rules, which honour the new claim, are not deployed here. No emails
are sent apart from Firebase's own verification email. The rest are stubs
that log `[email parked, phase 4]` (Cloud Logging).

## 7. Clean up before launch

- Delete the test data: `firebase firestore:databases:delete membership`,
  then repeat step 1 for an empty database. Member numbers and receipt numbers
  then start again from 1001 and 00001.
- Delete the test accounts (Authentication → Users), and their `roles`
  documents unless they are real administrators.
- Deploy this branch's `firestore.rules` (adds the `memberUntil` directory
  rule) and vmsna.org itself (replaces the old `/admin.html` and its list).
- Set `SITE_ORIGIN=https://vmsna.org` and switch Stripe to live keys and live
  prices only as part of the real launch. The member emails link to
  `SITE_ORIGIN` too.
- Request SES production access for the VMSNA AWS account (us-west-2). In the
  sandbox, SES delivers only to verified addresses, and an email to anyone
  else is marked `failed`.
