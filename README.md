# Penny

Penny is a small self-hosted envelope budget. Every dollar gets a job. It runs as one [Cloudflare Worker](https://developers.cloudflare.com/workers/) with a [D1](https://developers.cloudflare.com/d1/) database, and it is meant to be deployed by you, for you.

Bank lines come in from [SimpleFIN](https://simplefin.org/). You assign income to categories, cover overspending, and see whether each account can pay its own bills. A shortfall under a cushion you choose (default $25) raises a push alert, with email as the backup.

The screenshots below use the fake budget in `tools/seed-demo.sql`.

![Budget, with Ready to Assign and an overspent Groceries category](docs/budget.png)

![Two-week forecast, with a $15 shortfall on Household Checking](docs/bills.png)

![Review, asking for a category on a pending cafe charge](docs/review.png)

## What you can do

- Budget the current month and the next one. Older months stay as they were.
- Track on-budget and tracking accounts. SimpleFIN accounts and accounts you keep by hand. In an account you keep by hand, you can edit or delete any line you typed; each change goes in the audit log.
- Enter a pending transaction, categorize it, and let a later bank line match it. A match can come from the bank's pending line or its posted line. Your entry is the line that stays, with its category, even when the bank posts the charge under a new id.
- See a per-account forecast for the next 14 days, or 45.
- Get a heads-up when an account would drop below its cushion.
- Install Penny on an iPhone home screen and turn on Web Push. Email covers the same alerts.
- Call a JSON API with a token, so an assistant can read and write.

v1 leaves out splits, reports, reconciliation, goals, multi-budget, and YNAB-style credit-card payment categories. A credit card is an ordinary account: once it is on budget, spending on it reduces Ready to Assign until you categorize the charge. For a bank-linked account, Penny uses the bank's available balance only when it is at most the balance, as on a checking account with holds. Many card feeds report available credit there instead, so for a card Penny uses the balance owed.

## Money

Amounts are integer cents. Ready to Assign is on-budget cash minus the available amount of every category, including categories that are overspent. It uses today's balances, so Penny shows it only for this month and next. For an earlier or later month the budget page leaves it out, and `/api/budget` and `/api/parity` return `null` for it.

During the month, overspending stays in that category and Ready to Assign does not move. At the next month, a negative available becomes zero, and Ready to Assign drops by that amount. Positive available carries forward.

A transfer between two on-budget accounts is two linked lines and does not need a category. A transfer to a tracking account is spending and needs one, both when you record it and when you link two bank lines as one transfer. An outflow with no category reduces Ready to Assign until you give it a job.

On the first import, a category's available is the balance brought over from YNAB. Later assignments and activity change it from there. The import script checks Penny against YNAB and stops if the current month does not match.

## Forecast and alerts

Each bill belongs to the account that pays it. Penny keeps one occurrence per bill per due date, however often the forecast is rebuilt. A date marked "about" is planned `flex_days` early (default 2), and never before today while the real date is still ahead; it turns late only once the due date itself has passed. Income is planned on its latest day, and income whose day has passed without the deposit showing up is not counted at all, so a late paycheck cannot hide a shortfall. Same-day bills are applied before income.

A posted bank line marks a bill occurrence paid when it matches the bill's payee pattern, direction and account, falls within 5 days of the due date (or within `flex_days` of it for an "about" bill whose flex is wider), and the amount fits: within 10% or $1 of a fixed amount, or for "highest of the last 3" anywhere from half of that amount up to 10% or $1 over it. The nearest occurrence in real days wins, and a bank line pays one occurrence only. A line that matches everything but the amount goes to Review as **Did this pay ...?**, with **Mark ... paid** and **Not this bill**.

A bill whose day has passed without a matching bank line is late. For 7 days after its date, a late bill that has a payee pattern still counts against today's balance in the forecast and in alerts, since an autopay charge that has not cleared can still land. Penny leaves out a late bill that has no payee pattern, because it cannot see that bill being paid and would count it twice. Use **Skip** on Bills to drop one you know is settled. This applies to bills only: late income never counts. A bill whose charge is already pending at the bank (a pending line in the bill's account that matches its payee pattern and amount, within the same window as a posted payment) shows as covered and is not taken off the balance again, because the bank's balance already has it. Penny stores nothing for this: if the pending line disappears, the bill counts again.

If the lowest balance in the alert window is under the cushion, the gap is rounded up to the next whole dollar. A $10 low with a $25 cushion asks you to move $15. The afternoon alert looks from today through the next few days (default 3). The morning alert repeats when today is still short. Push text names the bill and the amount. It does not name the account. Email and the dashboard can name the account. Penny does not store full account numbers.

The hourly SimpleFIN pull is hard-capped at 23 accepted requests in any rolling 24 hours. The cap check reserves the slot in one database statement, so overlapping pulls cannot pass the cap. Auth failures, network errors, and 5xx release that slot. A 429 or a quota warning keeps it. Only one pull runs at a time: a pull holds a lease for up to 5 minutes, and **Refresh now** during a pull says one is already running (`POST /api/sync` returns 409 `busy`). An alert is stored and sent once even when two runs raise it at the same moment. A quota response pauses pulls for 6 hours. Turning sync off in Settings stops pulls and alerts.

## Self-hosting

You need a Cloudflare account and a Node 22 machine for the one-time setup. Another person can deploy this; nothing here is tied to a particular domain or bank.

Penny needs the **Workers Paid** plan. On Workers Free a Cron Trigger gets 10 ms of CPU time and 50 D1 queries per invocation, which an hourly bank pull, forecast rebuild and alert check do not fit in. On Paid the limits are 1,000 D1 queries per invocation and, for an hourly Cron Trigger, 15 minutes of CPU time. A routine hourly run uses about 30 D1 queries, and that number does not grow with the number of bills or bank lines (a `db.batch()` counts as one query). A large first pull, or one after a long outage, is written in batches of at most 100 statements. Each batch is all-or-nothing. If one fails, the batches before it stay, the pull is recorded as failed (`write_failed`), and the next pull asks for the same days again and writes the rest. See the [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

### 1. Cloudflare and the database

```bash
git clone <this repo>
cd penny-budget
npm ci
npx wrangler login
npx wrangler d1 create penny
```

Copy the database id into `wrangler.jsonc` (`d1_databases[0].database_id`). The committed id is a placeholder.

```bash
npm run db:migrate
```

That applies `migrations/` to the remote D1 database. Wrangler records which files have run, so apply them only with this command, not by hand.

Upgrading an existing Penny: take a D1 Time Travel bookmark or an export first. `0006_integrity.sql` adds foreign keys, one link per transfer line, and indexes. If an existing row breaks one of those rules (a second link for an already linked line, or a row that points at a deleted line, category or bill), the migration copies that row into `audit_log` with actor `migration` and removes it, so the upgrade cannot fail on it. The app cannot create such rows with this version, so normally nothing is removed. Earlier builds of this branch could link one line twice; 0006 then keeps the oldest link, which may be Penny's automatic link rather than the one you chose. The line from the dropped link lost its category when it was linked, so it comes back in Review as uncategorized. Each row a migration removed also shows once in Review, as **An upgrade removed ...**, with what it was, **Noted** to dismiss it, and **Link these two again** when both lines of a dropped link are free. Check with `SELECT * FROM audit_log WHERE actor = 'migration'`. Never rebuild `transactions` or `bills` in a new migration; see `migrations/README.md`. `0007_occurrence_nominal_dates.sql` stores bill occurrences by due date instead of planned date. Rows from before it are given their due date by the next forecast rebuild (the hourly cron, or saving a bill or a setting), which also merges the extra copies an "about" bill could pile up, keeping a paid or skipped copy. `0008_date_checks.sql` adds triggers that refuse an impossible date or month on new and changed rows; rows already stored are left as they are.

### 2. Email

In the Cloudflare dashboard, turn on [Email Routing](https://developers.cloudflare.com/email-routing/) for a domain you control. Verify the destination address. The Worker binding is named `EMAIL`.

- `EMAIL_FROM` is the sender on that domain, such as `penny@example.com`.
- `ALERT_EMAIL` is the verified destination.

Leave either one unset and Penny skips email. Push still works.

### 3. Cloudflare Access

Create an Access application for the hostname you will deploy, and a policy that allows you. Copy the application's audience (AUD) tag.

Penny checks `Cf-Access-Jwt-Assertion` on every request, including CSS, the service worker, and the API. `REQUIRE_ACCESS` is `"true"` in `wrangler.jsonc`. Leave it that way on a public deployment.

In the Access application's settings, under cookie settings, set the `CF_Authorization` cookie's SameSite attribute to `Lax` (or `Strict`). Then another site cannot make your browser send the Access cookie with a cross-site post.

Penny also checks every write itself. A form post or other write without a bearer token must carry an `Origin` header equal to Penny's host, or, when the browser sends no `Origin`, `Sec-Fetch-Site: same-origin`. A write with neither is refused with 403 `bad_origin`. Browsers send these headers on their own, so the dashboard works as usual.

### 4. Secrets

Generate a Web Push key pair. The command prints three lines and writes nothing to disk.

```bash
npm run vapid
```

Set each secret with `npx wrangler secret put <NAME>`. Names only; values stay in Cloudflare.

| Secret | What it is |
| --- | --- |
| `SIMPLEFIN_ACCESS_URL` | The SimpleFIN access URL. It already contains its own username and password. |
| `CF_ACCESS_TEAM_DOMAIN` | Your Access team subdomain, such as `your-team`, or the full `your-team.cloudflareaccess.com` host. |
| `CF_ACCESS_AUD` | The Access application audience tag. |
| `VAPID_PUBLIC_KEY` | Public key from `npm run vapid`. |
| `VAPID_PRIVATE_KEY` | Private key from `npm run vapid`. |
| `VAPID_SUBJECT` | A `mailto:` address for the push service. |
| `EMAIL_FROM` | Sender address on your Email Routing domain. |
| `ALERT_EMAIL` | Verified destination for backup alerts. |

`.dev.vars.example` lists the same names for local development. Copy it to `.dev.vars` and set `REQUIRE_ACCESS=false` only on your machine. Do not deploy that file.

### 5. Deploy

```bash
npx wrangler deploy
```

The Worker has one cron trigger, `17 * * * *`. Every hour at :17 the handler works out the local hour of that scheduled run in the Settings timezone (default America/Chicago). It uses the time the run was scheduled for, so a run that starts late still counts for its hour.

- It pulls SimpleFIN, except in the quiet hour (default 2 AM), so a normal day makes 23 attempts. The rolling cap refuses a 24th.
- It rebuilds the bill forecast every hour, even in the quiet hour or with sync off. Saving a bill, saving settings and **Refresh now** rebuild it too. Viewing a page or calling a GET route never writes to the database (apart from a token's last-used time).
- When the local hour is the alert hour (default 16), it sends the afternoon alert. When it is the reminder hour (default 8), it sends the morning alert. Any timezone and any hour from 0 to 23 works, so alerts arrive at about 17 minutes past the hour you choose.
- Each alert is recorded once per local hour, so a retried run, or the repeated hour when daylight saving ends, does not send it twice. If you pick an hour that daylight saving skips (such as 2 AM in spring), that day has no alert at that hour.

If you deployed an earlier version, the next `wrangler deploy` replaces its five crons with this one.

### 6. SimpleFIN

Connect your banks in SimpleFIN and exchange the setup token for an access URL. Put that URL in `SIMPLEFIN_ACCESS_URL`, then deploy again or update the secret and use **Refresh now** on Settings.

Penny links a feed account when the SimpleFIN id is already saved, or when exactly one account name matches. Otherwise it creates a hidden tracking account, so a card, loan or brokerage feed cannot change Ready to Assign, and Review asks **New bank account: put it on budget?** Choose **Put it on budget** or **Keep it as tracking**. If it duplicates an account you imported, open the new account from Review or Accounts and move the feed onto the imported one.

### 7. iPhone home screen and push

Web Push on iOS needs the installed app, iOS 16.4 or later.

1. In Safari, open the Access hostname and sign in.
2. Share, then **Add to Home Screen**.
3. Open Penny from the home screen icon, not from the Safari tab.
4. Settings, **Turn on alerts**, then allow notifications.
5. **Send a test alert** to confirm push or email.

The service worker shows a notification and does not cache the budget.

### 8. An assistant

Settings, **Create token**, role **Read and write** or **Read**. Penny shows the `penny_...` secret once and stores only its hash.

Calls from outside a browser also need Cloudflare Access. Create an Access service token for the application. Access checks `CF-Access-Client-Id` and `CF-Access-Client-Secret` and forwards `Cf-Access-Jwt-Assertion`. Send the Penny token as `Authorization: Bearer penny_...`. A read token can GET. Writing returns 403.

There is no AI in the app. The API is there so a tool you run can read and write.

## API

All routes are under `/api`. Responses are JSON. A `POST`, `PUT` or `PATCH` must send `content-type: application/json`, or it gets 415 `bad_content_type`, even when it has no body (such as `POST /api/sync`). `DELETE` needs no body. A body that is not valid JSON, or is JSON `null` or a bare value, returns 400 `bad_json`. A body over 2 MB returns 413 `body_too_large`; a declared `content-length` over the limit is refused before the body is read. A call with `Authorization: Bearer penny_...` needs no `Origin` header; a call without one must come from Penny's own origin (see Cloudflare Access above). Every `*_cents` field must be a JSON integer within ±100,000,000,000. A fraction, a string or a missing amount returns 400 `bad_amount`. The database also refuses non-integer amounts. Dates are `YYYY-MM-DD` and months `YYYY-MM`, and they must be real: `2026-13-45`, `2026-02-30` or month `2026-13` returns 400 `bad_date` (for a bill, `bad_bill`; for an assignment or move, `month_locked`). The database refuses them too.

| Method | Path | |
| --- | --- | --- |
| GET | `/api/health` | Liveness. |
| GET | `/api/budget?month=YYYY-MM` | Ready to Assign, categories, activity, available. `readyToAssignCents` is `null` unless the month is this month or next. A month that is not real returns 400 `bad_date`. |
| POST | `/api/budget/assign` | `{ category_id, month, assigned_cents }` |
| POST | `/api/budget/move` | `{ from_category_id, to_category_id, month, amount_cents }` |
| GET | `/api/accounts` | Balances. |
| POST | `/api/accounts` | Create an account. |
| PATCH | `/api/accounts/:id` | Rename, hide, or set a SimpleFIN id. |
| POST | `/api/accounts/:id/balance` | Adjust a manual account. |
| POST | `/api/accounts/:id/link` | Move a feed onto another account. |
| GET | `/api/accounts/:id/transactions` | Recent lines. |
| POST | `/api/transactions` | Add a manual line. |
| POST | `/api/transactions/:id` | Set a line's category: `{ category_id }`, or `null` for Ready to Assign. |
| PATCH | `/api/transactions/:id` | Correct a line you typed into a manual account: any of `{ date, amount_cents, payee, memo, category_id }`. Bank lines, opening balances and lines in feed accounts return 404. One side of a transfer cannot change its date or amount (400 `in_transfer`). Recorded in the audit log. |
| DELETE | `/api/transactions/:id` | Delete a line you typed: a pending one in any account, or any one in a manual account. If it is one side of a transfer, both sides are deleted. If the other side is a bank line, or a line the bank has already posted, nothing is deleted (400 `in_transfer`), so a transfer cannot leave money behind. Recorded in the audit log. |
| POST | `/api/transfers` | Record a transfer with `{ from_account_id, to_account_id, amount_cents, date, payee, category_id }`, or link two existing lines with `{ outflow_id, inflow_id, category_id }`. A link needs a negative outflow, an inflow of the same size in another account, and neither line already linked (400 `bad_pair`, `same_account` or `already_linked`). A link from an on-budget account to a tracking account keeps the outflow's category or takes `category_id`, and returns 400 `needs_category` without one. |
| GET | `/api/bills` | Bills. |
| POST | `/api/bills` | Create one: `{ name, amount_cents, scheduleKind, scheduleDay, scheduleMonth, scheduleDate, direction, accountId, categoryId, payeePattern, amountRule, dateCertainty, flexDays, autopay, active }`. `scheduleKind` is `monthly`, `weekly`, `yearly` or `once`. A weekly day is 0 (Sunday) to 6, a monthly or yearly day 1 to 31, a month 1 to 12, and a one-off bill needs `scheduleDate`. A bad value returns 400 `bad_bill`, `bad_name` or `bad_amount`; an unknown account or category returns 400 `not_found`. |
| PATCH | `/api/bills/:id` | Update one. Send only the fields to change, with the same names and checks as `POST`. Open occurrences are planned again from the new schedule; paid and skipped ones stay. 404 if the bill is not there. |
| GET | `/api/forecast?days=14` | Per-account projection. `days` is a whole number from 1 to the `forecast_days` setting (default 45), which is also what you get without it. Anything else returns 400 `bad_days` with `max`. |
| GET | `/api/review` | Items waiting on you. |
| POST | `/api/review/match` | `{ manual_id, simplefin_id }` |
| POST | `/api/review/keep-both` | Same body. Remembered so it will not auto-match. |
| POST | `/api/review/new-account` | `{ account_id, kind }`, where `kind` is `on_budget` or `tracking`. Answers Review's question about a new feed account. |
| POST | `/api/review/bill-paid` | `{ occurrence_id, transaction_id }`. Marks an open bill occurrence paid by a posted line that Review asked about. 400 `already_linked` if the line already paid another occurrence. |
| POST | `/api/review/dismiss` | `{ kind, target_id }`. For a row an upgrade removed, `kind` is `migration` and `target_id` is its `audit_log` id. |
| GET | `/api/alerts` | Recent alerts. |
| POST | `/api/alerts/:id/resolve` | Mark one done. |
| GET | `/api/settings` | Current settings. |
| PATCH | `/api/settings` | Known keys only, such as `cushion_cents`. Each value is checked: hours are whole numbers 0-23, day counts have limits, `timezone` must be a zone name such as `America/New_York`. One bad value returns 400 `bad_settings` with its `key`, and nothing is saved. |
| POST | `/api/sync` | Pull SimpleFIN now. Counts against the cap. 409 `busy` if a pull is already running, 429 for other refusals such as the cap. |
| GET | `/api/sync/runs` | Recent pulls. |
| GET | `/api/push/public-key` | VAPID public key. |
| POST | `/api/push/subscribe` | `{ endpoint, keys: { p256dh, auth }, deviceLabel }` |
| POST | `/api/push/unsubscribe` | `{ id }` |
| GET | `/api/tokens` | Names and roles. No secrets. |
| POST | `/api/tokens` | `{ name, role }` returns `{ token }` once. |
| DELETE | `/api/tokens/:id` | Remove a token. |
| GET | `/api/export` | JSON backup. Write role. Token hashes are omitted. |
| GET | `/api/parity?month=YYYY-MM` | Figures the import script compares. A month that is not real returns 400 `bad_date`. |
| POST | `/api/import/ynab` | Import or update categories, assignments, an allowlisted account, and matched transaction categories. Send `dry_run: true` to change nothing. A second run matches groups and categories on `ynab_id`. |
| POST | `/api/import/ynab/assignments` | Update one month's assignments. |
| GET | `/api/audit` | Recent actions, without before/after snapshots. |
| POST | `/api/alerts/test` | Send a test alert. |

## Import from YNAB

The script reads a YNAB personal access token from the environment at runtime. It is never printed. `--budget-id` is required. The script does not pick the first budget, which may be an old archive. The 2026 budget id starts with `b3d0529f`.

`--map-file` is a JSON file. `accounts` maps a YNAB account name to an existing Penny name or label. Those accounts are not created, get no opening balance, and their kind is not changed. `create` is the only list of YNAB accounts that become new manual accounts. Each of those gets an opening balance and not its transaction history. Every other YNAB account, and its transactions, is skipped. `tools/ynab-map.example.json` maps Jeremy Checking – 2528 and Wilma Checking – 4400 onto the SimpleFIN checking accounts, and creates X Money savings.

For mapped accounts, the script loads YNAB transactions since `--since`, or since Penny's oldest bank line when `--since` is omitted. A Penny row matches when the account is the same, the amount in cents is exact (YNAB milliunits, half away from zero), and the dates are within 3 days. A closer payee or memo wins when several rows qualify. A tie is left uncategorized and counted as ambiguous. One Penny row is used once. A split is left uncategorized and reported; it is not given the first split's category. Unmatched YNAB rows are reported and not inserted.

`--dry-run` prints the same summary and writes nothing. A real run prints it too. Account balance differences, such as 2528 showing one figure in YNAB and another in SimpleFIN, are warnings. They do not stop the import and they do not write a balance adjustment.

Against local `wrangler dev` with `REQUIRE_ACCESS=false`, omit `--penny-token`. The script sends `Origin` so the local write is accepted. With `--penny-token`, that token is used instead. Behind Cloudflare Access, also set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. Those headers go to Penny, never to YNAB.

```bash
YNAB_TOKEN='...' npm run import:ynab -- \
  --api http://localhost:8787 \
  --budget-id 'b3d0529f-...' \
  --map-file tools/ynab-map.example.json \
  --since 2026-11-15 \
  --month 2026-12 \
  --dry-run
```

Drop `--dry-run` to write. Add `--penny-token 'penny_...'` when Penny requires a token. Optional: `--assignments-only`, and `--access-client-id` / `--access-client-secret` in place of the environment variables. Do not commit tokens.

Credit-card payment categories come across as ordinary categories. Penny does not keep YNAB's credit-card envelope math. A difference in Ready to Assign or a category is printed as a warning after a real run.

## Local development

```bash
cp .dev.vars.example .dev.vars
npm ci
npm run db:migrate:local
npx wrangler d1 execute penny --local --file=tools/seed-demo.sql
npm run dev
```

Open `http://127.0.0.1:8787`. With `REQUIRE_ACCESS=false`, the dashboard is open on your machine as a local write actor. A `penny_...` token still restricts the role.

```bash
npm test
npm run typecheck
```

Tests cover Ready to Assign, rollover, overspending, transfers, matching, the SimpleFIN cap, the forecast, and the shortfall rounding as pure functions. Most of the rest run the real Worker code against the real `migrations/` on an in-memory SQLite stand-in for D1 (`test/helpers/d1.mjs`, built on `node:sqlite`, Node 22.5 or later, no Cloudflare login). They cover the write functions and that each one is all-or-nothing, deleting a transfer side the bank has matched (refused), a SimpleFIN pull, `rebuildForecast`, late bills, "about" bills across their flex window and through payment (with a faked clock), late income (never counted), bills whose charge is pending at the bank, and paid-bill matching, the scheduled handler running twice at once, the number of D1 queries in a cron run, a large first pull written in chunks and resumed after a failed chunk, the sync lease and the strict cap, the migrations applied over older data and the rows they removed shown in Review, foreign keys and unique transfer links, the Access JWT check (algorithm, audience, issuer, expiry, key id, signature) and `REQUIRE_ACCESS`, the Origin and content-type checks, a read token on every write route, GET routes not writing, HTML escaping of hostile payees and names, input validation (amounts, real calendar dates and months, settings, bills, JSON bodies, body size), and the YNAB import script with a stubbed `fetch`. `npm run typecheck` regenerates Worker types, then runs `tsc`. CI runs the tests, the tests again with the clock faked a year ahead (`PENNY_FAKE_NOW=2027-06-30T05:30:00Z npm test` does the same locally; see `test/helpers/fake-clock.mjs`), the typecheck, and `tools/secret-scan.sh`.

## License

MIT. Copyright (c) 2026 Jeremy Collins. See [LICENSE](LICENSE).
