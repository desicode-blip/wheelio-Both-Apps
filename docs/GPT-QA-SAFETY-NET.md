# GPT QA safety net (December 2026)

WashKrew now uses GPT (OpenAI) as a second, independent tester. Claude leads the
engineering work; GPT works under Claude as a reviewer and red-team tester. A
different AI makes different mistakes, so it catches things Claude can miss.

GPT only **reads and reports**. It never writes code, merges, deploys or touches
Firebase. Claude checks every GPT finding before anything changes, and Ajay still
approves all backend changes.

## What GPT does today

| Job | When | What GPT sees | Where the result goes | Rough cost |
| --- | --- | --- | --- | --- |
| **PR second review** (`.github/workflows/gpt-pr-review.yml`) | Every pull request into `staging`, `dev` or `main`, and every new push to it | Only the PR's changed lines | One comment on the PR, updated on each push | about $0.05 to $0.40 per push (`gpt-6.2-sol`) |
| **Weekly safety check** (`.github/workflows/gpt-safety-check.yml`) | Every Monday 03:00 India time, or on demand | Firestore and Storage rules, Cloud Functions source, admin portal source | A new GitHub issue labelled `gpt-safety-check` (you get an email); last week's is closed | about $1 to $2 per run (`gpt-6.2-astra`) |

| **GPT build** (`.github/workflows/gpt-build.yml`) | Only when someone presses Run workflow | The brief in `tools/gpt-qa/prompts/`, the current admin portal source and the list of backend functions; GPT may search the web for research | GPT's own version on the branch `gpt/admin-redesign`, shown as a draft PR marked "do not merge" | about $2 to $4 per version (`gpt-6.2-astra` with web search) |

Expected total: under **$15 a month**, plus a few dollars for each GPT build. A hard spending cap on the OpenAI key makes
anything more impossible.

Both jobs run on GitHub's servers. Nothing runs on anyone's laptop, and nothing
uses Claude.

## Guardrails (how GPT is kept in its lane)

- **Read-only.** The workflows get a short-lived GitHub token that can only read
  code and post a comment (PR review) or open an issue (safety check). No push,
  merge or deploy rights exist in these workflows.
- **No Firebase access at all.** GPT gets no Firebase credentials. It reads source
  files, not the live database, so it cannot see or change real customers,
  payments, KYC documents or locations.
- **Secrets never leave GitHub.** Before anything is sent to OpenAI, the scripts
  drop secret files (`.env`, signing keys, `google-services.json`,
  `GoogleService-Info.plist`, real `env/*.json`, `operations.json`) and mask
  anything that looks like an API key, token, private key or Indian mobile
  number. `node tools/gpt-qa/selftest.mjs` checks this offline.
- **OpenAI does not train on these requests** (API data is not used for training by
  default). Requests run in OpenAI's background mode so long answers never time
  out, which means OpenAI keeps them for up to 30 days.
- **Spending cap.** The OpenAI key lives in its own OpenAI project with a monthly
  budget. When the budget is reached, GPT simply stops; nothing else breaks.
- **Never blocks the team.** If GPT is down, out of budget or the key is missing,
  the PR review quietly skips and never fails a PR. Drafts, PRs from forks and
  PRs labelled `no-gpt` are skipped.
- **Public repository pause.** GPT reports can point at weak spots, so both jobs
  refuse to publish while the repository is public. Make the repository private,
  or (not recommended) set the variable `GPT_QA_ALLOW_PUBLIC` to `true`.
- **Off switch.** Set the repository variable `GPT_QA_ENABLED` to `false` and both
  jobs stop at once. Delete the `OPENAI_API_KEY` secret to cut GPT off entirely.

## One-time setup (Aman, about 10 minutes)

1. **Create a separate OpenAI project.** Go to https://platform.openai.com, sign
   in, open the project menu at the top left, choose **Create project**, and name it
   `WashKrew QA`. A separate project keeps its spending and key apart from
   anything else.
2. **Add credit and a budget.** In **Settings > Billing**, add a payment method and
   a small prepaid credit (for example $20). Then, in the `WashKrew QA` project,
   open **Limits** and set a monthly budget of **$25**. Turn on the email alert.
3. **Create the API key.** In the `WashKrew QA` project, open **API keys > Create
   new secret key**, name it `github-washkrew-qa`, and if offered choose
   **Restricted** permissions that only allow sending requests to models
   (labels change over time; if unsure, the default is acceptable because the
   project budget still caps spending). Copy the key; OpenAI shows it only once.
4. **Store the key in GitHub, not in chat.** Open
   https://github.com/desicode-blip/wheelio-both-apps/settings/secrets/actions,
   click **New repository secret**, name it `OPENAI_API_KEY`, paste the key, and
   save. Do not paste the key into Claude, WhatsApp or email.
5. **Make the repository private** (recommended, see "Public repository pause"):
   https://github.com/desicode-blip/wheelio-both-apps/settings, scroll to
   **Danger Zone > Change repository visibility > Make private**.
6. **Merge the PR** that added these files into `staging`, and also into `dev`.
   GitHub only runs the weekly schedule, and only shows the Run workflow button,
   from the default branch (`dev`).

To try the safety check straight away: **Actions > GPT weekly safety check > Run
workflow**, optionally typing a focus such as `wallet refunds and coupons`.

## GPT's competing admin portal redesign (10 December 2026)

Aman asked for two independent redesigns of the admin portal, one by Claude and
one by GPT, to compare side by side. GPT's brief is
`tools/gpt-qa/prompts/admin-redesign.md`: customer search as the home page (all
customers, by phone, by locality), a side menu with modules such as Pricing and
Payroll, no redundant fields such as routine change notes, built for thousands of
customers and Captains, and based on web research into the best dashboards.

To run it: **Actions > GPT build > Run workflow**, task `admin-redesign`. It takes
about 10 to 40 minutes. To ask for a revision, run it again and type the feedback
in the feedback box; GPT receives its previous version and the feedback.

Limits on this job:
- GPT's files are accepted only under `apps/admin/gpt/`, only as html, css,
  js/mjs, md, json or svg, and with a size limit. Anything else is refused.
- They are committed only to the `gpt/admin-redesign` branch. The workflow refuses
  any branch that does not start with `gpt/`, and it never deploys.
- GPT's version runs on made-up mock data, so comparing it needs no login and never
  touches real customers. Backend functions it needs that do not exist yet (such as
  customer search by phone or locality) are described in
  `apps/admin/gpt/BACKEND-CONTRACT.md` for Ajay, not built.
- It runs even while the repository is public, because a design is not a security
  report. The current portal code is already in the repository.

## Optional settings (repository variables)

Set these under **Settings > Secrets and variables > Actions > Variables**. All are
optional.

| Variable | Default | Meaning |
| --- | --- | --- |
| `GPT_QA_ENABLED` | on | `false` switches both jobs off |
| `GPT_QA_REVIEW_MODEL` | `gpt-6.2-sol` | Model for PR reviews |
| `GPT_QA_REVIEW_EFFORT` | `high` | Reasoning effort for PR reviews |
| `GPT_QA_SAFETY_MODEL` | `gpt-6.2-astra` | Model for the weekly safety check |
| `GPT_QA_SAFETY_EFFORT` | `high` | Reasoning effort for the safety check |
| `GPT_QA_BUILD_MODEL` | `gpt-6.2-astra` | Model for GPT builds |
| `GPT_QA_BUILD_EFFORT` | `high` | Reasoning effort for GPT builds |
| `GPT_QA_BRANCH` | `staging` | Branch the weekly safety check reads, and the starting point for GPT builds |
| `GPT_QA_ALLOW_PUBLIC` | off | `true` lets GPT post while the repository is public |

## How findings flow

1. GPT posts a PR comment or a weekly issue.
2. Claude reads it, checks each finding against the code, and marks each one
   real, already handled, or wrong.
3. Real ones are fixed by Claude in a normal PR, with a test that proves the fix.
4. Ajay reviews and approves backend changes as before.
5. Aman sees a short summary from Claude; the raw GPT report stays on GitHub.

## Next phases (not built yet)

- **Spec-only test writer.** GPT gets a plain-English rule (for example "a missed
  payroll job is reassigned by 11 PM") without seeing the code, and writes test
  cases. Claude turns them into real tests. Different author, different blind spots.
- **Emulator attack tests.** The weekly findings each include an "Emulator test".
  Claude turns those into tests that run against the local Firebase emulator
  (`npm run firebase:test`, project `demo-wheelio`), never the live project.
- **App simulator QA.** Scripted runs of the Captain and Customer apps on a
  GitHub-hosted Android emulator (for example with Maestro), with GPT reading
  the screenshots as a lazy Captain, a confused customer or a slow network.
  This needs a test-only Firebase project first, because `wheelio-apps` is live.

## Files

- `.github/workflows/gpt-pr-review.yml`, `.github/workflows/gpt-safety-check.yml`
- `tools/gpt-qa/lib.mjs` shared helpers (filters, masking, OpenAI and GitHub calls)
- `.github/workflows/gpt-build.yml`, `tools/gpt-qa/build-admin-redesign.mjs`
- `tools/gpt-qa/review-pr.mjs`, `tools/gpt-qa/safety-check.mjs`
- `tools/gpt-qa/prompts/` GPT's written instructions, in plain English
- `tools/gpt-qa/selftest.mjs` offline check of the secret filters

Local dry run (sends nothing): `GPT_QA_DRY_RUN=true OPENAI_API_KEY=x GPT_QA_ALLOW_PUBLIC=true node tools/gpt-qa/safety-check.mjs`
prints how much would be sent, then stops when it tries to open the issue.
