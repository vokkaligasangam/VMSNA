# Runbook: beta feedback

How reviewers' notes from the beta site reach the team, and how to triage them each week.

## How it works

1. A reviewer opens the beta site (`npm run deploy:preview`). The orange **Feedback** tab sits on the right edge of every page. It shows only on preview builds and in local dev, never on vmsna.org or on admin pages.
   - `/beta/` is the review guide: a checklist of pages and what to look for. Each reviewer's progress is saved in their own browser.
2. The panel writes a note to Firestore `betaFeedback/{id}`.
   - The reviewer chooses a type (Bug, Confusing, Wording, Idea or Praise), an optional rating and a comment, and can add a name and email.
   - The page address, screen size and browser are added automatically.
   - `validBetaFeedback()` in `firestore.rules` checks every field.
3. `notifyBetaFeedback` (`functions/src/betaFeedback.ts`) does three things:
   - opens a GitHub issue labelled `beta-feedback` and `type: <Type>`, **without the reviewer's name or email**;
   - emails `ADMIN_INBOX`, with Reply-To set to the reviewer if they left an email;
   - writes `issueNumber` and `issueUrl` back onto the note.
4. `betaFeedbackDigest` emails `ADMIN_INBOX` every **Monday at 08:00 Eastern**: the week's notes and how many issues are still open.

## One-time setup

### 1. Where the issues go

Issues go to the **private** repository
[`raghuraja060876/vmsna-beta-feedback`](https://github.com/raghuraja060876/vmsna-beta-feedback). This is the default in `functions/src/betaFeedback.ts`, and its labels already exist.

The main repository, `vokkaligasangam/VMSNA`, is public, so feedback is kept out of it. Issues never contain a reviewer's name or email in any case.

To add someone who will help triage: on that repository, open Settings → Collaborators → Add people.

### 2. Create a GitHub token

The repository owner, `raghuraja060876`, does this:

1. GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token.
2. Under **Repository access**, choose only `vmsna-beta-feedback`.
3. Under **Permissions**, set **Issues** to *Read and write*. Nothing else is needed.
4. Set an expiry date after the beta ends.

Store it as a Functions secret:

```bash
firebase functions:secrets:set GITHUB_FEEDBACK_TOKEN
```

Then give the functions read access to that secret. A project owner does this once in the console:
Secret Manager → `GITHUB_FEEDBACK_TOKEN` → Permissions → Grant access →
`863778654324-compute@developer.gserviceaccount.com` → **Secret Manager Secret Accessor**.

The function reads the token at run time (`githubToken()` in `functions/src/betaFeedback.ts`) instead of declaring it with `defineSecret()`. A declared secret makes every deploy re-apply this access, which needs `secretmanager.secrets.setIamPolicy` on whoever deploys. Reading at run time means any project editor can deploy the functions.

### 3. Configuration (optional)

To change where issues go or which beta host the issues link to, set these in `functions/.env`, which is not committed:

```bash
GITHUB_FEEDBACK_REPO=raghuraja060876/vmsna-beta-feedback
BETA_ORIGIN=https://vmsna--beta-a85outgv.web.app
```

### 4. The board

**Already created:** the private project
[Beta feedback](https://github.com/users/raghuraja060876/projects/1). It is linked to `vmsna-beta-feedback`, and its **Status** field has `New`, `Planned`, `In progress`, `Fixed on beta` and `Won't fix`.

These settings can only be changed in GitHub's website. Open the board and:

1. **Use the board layout:** click the "View 1" tab → Layout → **Board**, then rename the tab "Triage". Columns follow Status.
2. **Turn on the workflows** (⋯ menu → Workflows):
   - **Auto-add to project:** choose `vmsna-beta-feedback`, with filter `is:issue label:beta-feedback`, and turn it on.
   - **Item added to project:** set Status to `New`.
   - **Item closed:** set Status to `Fixed on beta`. This also fires for issues closed as "not planned"; for those, set Status back to `Won't fix` by hand.
3. **Add collaborators** who will triage: on the board's Settings → Manage access. They also need access to the repository.

### 5. Deploy

```bash
# rules first, so the Feedback tab can write
firebase deploy --only firestore:rules

# the two new functions (needs the secret and the access grant from step 2)
firebase deploy --only functions:notifyBetaFeedback,functions:betaFeedbackDigest

# then the beta site itself
npm --prefix web run deploy:preview
```

### 6. Check it end to end

On the beta site, send one note from the Feedback tab, marked "test". Within a minute you should see:

- an email to the admin inbox;
- an issue in the feedback repository, with no name or email in it;
- the issue in the board's `New` column.

Close the test issue when done.

## Weekly triage (Mondays)

1. Open the Monday digest email, or the board.
2. For each card in **New**:
   - **Bug or Wording you will fix:** move it to `Planned`, or straight to `In progress`.
   - **Idea:** `Planned` if it is in scope for launch; otherwise `Won't fix`, with a one-line comment saying why.
   - **Praise:** close it. It still counts as a review of that page.
   - **Duplicate:** close it, linking the original.
3. When a fix is deployed to beta, close the issue so it moves to `Fixed on beta`.
   - If the email shows the reviewer asked for a reply, reply to that email to tell them.
4. **Write issue titles for the public.** Fix descriptions will be shown on the beta progress page, so rename any title that quotes something personal.

## Troubleshooting

- **No issue was created, but the email arrived:** check the function logs for `GitHub issue … failed`. The usual causes are an expired token, a token without Issues write permission, or a wrong `GITHUB_FEEDBACK_REPO`.
- **The Feedback panel says "did not send":** the Firestore rules are not deployed, or App Check is blocking the request. See `RUNBOOK-app-check.md`.
- **Nothing in the digest:** it is skipped when there were no new notes and no open issues.
