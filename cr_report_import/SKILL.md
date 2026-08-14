---
name: cr-report-import
description: 'Automate downloading CR (change request) reports from a source web page and importing/uploading them into a target web page. Use when the user asks to download a CR report, export CR data, transfer CR reports between systems, sync CR reports, or run the auto CR import workflow. Triggers: "下载CR报表", "导入CR报表", "CR报表迁移", "download CR report", "import CR report".'
argument-hint: '[baseline] (optional; omit to run the full QPM → SQL → MySQL pipeline over all baselines)'
---
# CR Report Import Automation

Automate the Qualcomm QPM → MySQL CR (change request) pipeline: fetch the list
of Qualcomm baselines from Quectel DevOps, download each baseline's **Fixed CR**
report (`.xlsx`) from QPM, generate a single accumulated SQL file, then import
it into MySQL (with a review-and-confirm step).

The workflow is fully scripted under `./scripts/`. Prefer these scripts over
ad-hoc browser automation — the SPA selectors and QPM quirks are already handled.

> **⚠️ Before every run (Step 0)**: run `node scripts/archive_previous.js` first.
> It archives the previous run's artifacts (reports under `downloads/`, download
> state files, SQL files under `sql/`) into a dated zip under `history/` and
> cleans them up, so every run starts from a clean state. See "Step 0" below.

## When to Use

- Download Qualcomm Fixed-CR reports from QPM for one or many baselines
- Refresh the baseline list from Quectel DevOps
- Generate an accumulated `REPLACE INTO qualcomm_cr_release_info` SQL file
- Import the generated CR data into the MySQL database

## Pipeline Overview

```
Step 0: archive_previous.js (before every run: archive & clean old artifacts) →
fetch_baselines.js  →  download_cycle.js (all baselines, 1 per invocation)  →  create_sql.py (batch)  →  import_sql.py (Step 4 test + Step 5 prod)
   (baseline list)         (xlsx per baseline, state persisted)   (one .sql file)             (write to MySQL + verify)
```

| Step | Script | Output |
| ------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 0. **Archive previous run** | `scripts/archive_previous.js` (**required before every run**) | `history/cr_import_<timestamp>.zip` (previous reports/state/SQL archived, then cleaned) |
| 1. Fetch baselines | `scripts/fetch_baselines.js` | `downloads/qualcomm_baselines.json` |
| 2. Download CRs | `scripts/download_cycle.js` (all baselines, 1 per invocation) | `downloads/<build>_FixedCRs_*.xlsx` (+ `.meta.json`), `download_state.json`, `download_report.{json,txt}` |
| 3. Generate SQL | `scripts/python/create_sql.py qualcomm_cr_release_update_batch ./downloads` | `sql/insert_qualcomm_cr_release_info.sql` |
| 4. Import to DB | `scripts/python/import_sql.py` | rows written to **test** MySQL (direct, no confirm, then verify) |
| 5. Import to prod | `scripts/python/import_sql.py` (auto after Step 4 OK) | rows written to **prod** MySQL if `MYSQL_PROD_*` configured (then verify) |


## Directory Structure

```
cr-report-import/
├─ SKILL.md                      # this file (English)
├─ SKILL_CN.md                   # Chinese translation of this file
├─ package.json                  # npm scripts + playwright dep
├─ .env                          # local credentials (git-ignored) — see "Configuration"
├─ .gitignore
├─ downloads/                    # generated: baselines JSON, xlsx reports, meta (git-ignored)
├─ sql/                          # generated: insert_qualcomm_cr_release_info.sql
├─ storage/profile/              # persistent browser profile / session (git-ignored)
├─ download_state.json           # generated: per-baseline status queue (pending/done/failed)
├─ download_report.{json,txt}    # generated: per-run success/failure report
├─ history/                      # archived zips from previous runs (Step 0)
└─ scripts/
   ├─ archive_previous.js        # step 0: archive old artifacts into a dated zip and clean up
   ├─ load_env.js                # dependency-free .env loader (Node)
   ├─ auth_helpers.js            # env check, captcha prompt, profile save (shared)
   ├─ qpm_download_lib.js        # shared: autoLogin + downloadOne (single-baseline download)
   ├─ login.js                   # one-off manual login to establish the profile
   ├─ fetch_baselines.js         # step 1: scrape Qualcomm baselines from DevOps
   ├─ download_cycle.js          # step 2: download ALL baselines (1 per invocation, state-driven, 3-round retry)
   ├─ download_cr.js             # step 2 (single baseline, clears downloads/ each run)
   ├─ dev tools: discover.js / inspect.js / recorded.js   # selector debugging only
   └─ python/
      ├─ requirements.txt        # openpyxl, pandas, pymysql, playwright
      ├─ create_sql.py           # step 3: xlsx → SQL (single or batch mode)
      ├─ import_sql.py           # step 4: SQL → MySQL (with confirm)
      ├─ download_cr.py          # python port of download_cr.js (optional)
      └─ rename_columns.py       # optional: rename xlsx column headers
```

## Prerequisites & Setup (once)

```powershell
cd .github/skills/cr-report-import

# Node deps (Playwright drives the browser; uses system Chrome via channel="chrome")
npm install

# Python deps (into the workspace .venv)
& ..\..\..\.venv\Scripts\python.exe -m pip install -r scripts/python/requirements.txt
```

Playwright uses the system Chrome (`channel="chrome"`) by default, so a Chromium
download is not required. Override with `$env:QPM_CHANNEL="msedge"` if needed.

## Configuration (`.env`)

Credentials and the DB connection live in a git-ignored `.env` at the skill
root. On first use, the scripts detect missing values and print guidance.

```ini
# QPM (report download)
QPM_USER=you@quectel.com
QPM_PASS=********

# Quectel DevOps (baseline list page)
DEVOPS_USER=you@quectel.com
DEVOPS_PASS=********

# MySQL — test environment (Step 4)
MYSQL_HOST=<ip>
MYSQL_PORT=<port>
MYSQL_USER=<username>
MYSQL_PASSWORD=<password>
MYSQL_DATABASE=<database>

# MySQL — production environment (Step 5; leave empty to skip)
# When all MYSQL_PROD_* are filled and Step 4 succeeds + verifies,
# import_sql.py automatically imports the same SQL into prod.
MYSQL_PROD_HOST=<prod-ip>
MYSQL_PROD_PORT=<prod-port>
MYSQL_PROD_USER=<prod-username>
MYSQL_PROD_PASSWORD=<prod-password>
MYSQL_PROD_DATABASE=<prod-database>
```

Values already set in the shell environment take precedence over `.env`.
Never commit `.env`; never request secrets through non-terminal prompts.

## Login & Session

The QPM scripts use a **persistent browser profile** at `storage/profile/`
(keeps cookies + localStorage + sessionStorage; QPM stores its auth token in
sessionStorage, so `storageState` alone is insufficient).

- First run with no profile: `QPM_USER`/`QPM_PASS` are required (else the script
  prints `.env` setup guidance and exits).
- `autoLogin` fills the SSO form automatically. If a **captcha / verification
  code** appears, the script prompts you to type it in the terminal (for image
  captchas, re-run with `--headed` so you can see it).
- After a successful login the profile is saved/updated automatically and reused
  on subsequent runs.
- To establish or refresh the session manually: `node scripts/login.js`
  (opens a window; finish any SSO/2FA, then press Enter).

## Running the Pipeline

### Step 0 — Archive & clean the previous run (required before every run)

```powershell
node scripts/archive_previous.js
```

Archives the previous run's artifacts — the xlsx reports and meta under
`downloads/`, the root-level state files (`download_state.json`,
`download_report.{json,txt}`, `retry_baselines.json`), and the `.sql` files
under `sql/` — into a dated zip under `history/` (e.g.
`history/cr_import_20260813_150549.zip`), then deletes the originals so every
run starts from a clean state. `storage/` (the browser login session) is never
touched, so you stay logged in. If there is nothing to archive, the script
prints a message and exits with code 0.

### Step 1 — Fetch baselines

```powershell
node scripts/fetch_baselines.js --out ./downloads/qualcomm_baselines.json
# --headed to watch / log into DevOps SSO manually the first time
```

Keeps only rows whose chip vendor is Qualcomm and writes their original-baseline
names.

Pagination waits (prevent missing rows when the grid hasn't refreshed yet):
- `--page-wait <ms>` — wait after clicking "Next page" (default `3000`).
- `--settle-wait <ms>` — settle wait before extracting each page (default `1000`).
Increase them if the grid is slow and some baselines are missed.

### Step 2 — Download all CR reports (one baseline per invocation)

```powershell
node scripts/download_cycle.js
# or specify a baseline:
node scripts/download_cycle.js --baseline "MDM9206.TX.3.0.1"
```

**Step 2 downloads ALL baselines in the list.** Each invocation downloads only
**1 baseline** (auto-picked from the queue) and then exits, so no single script
run lasts long and the browser session is never held open. Drive the whole list
by invoking the script once per baseline — the `download_state.json` state
machine picks the next target every time. There is **no `--continue`** mode;
each call processes exactly one baseline, then the caller invokes it again.

Retries are driven by the state file, not by a single long-running process:

1. **Round 1** — download every not-yet-done baseline (one per invocation).
2. **Round 2** — retry the baselines that failed in round 1.
3. **Round 3** — retry the baselines still failing after round 2.
4. **Round 4** — extra retry **only** for "report not ready" / "In Progress"
   timeouts (QPM report generation is slow; retrying later often succeeds).
5. Baselines still failing after their retry budget are marked permanent
   (retryable=false); force a retry with `--force-retry`.

Each baseline has a generous timeout (`--report-timeout` default 180s,
`--inprogress-grace` default 30s) since QPM report generation is slow.

Each baseline has a strict timeout (`--report-timeout`, `--inprogress-grace`).
Baselines still incomplete stay in the `download_state.json` queue with their
last round recorded, and the next invocation picks them up automatically
(native incremental & resume support). **Step 3 must wait until Step 2 has
finished downloading every baseline.**

To download a specific baseline, pass `--baseline "MDM9206.TX.3.0.1"`.

State machine (`download_state.json`, persisted across cycles):

```
pending ──round 1 download OK──▶ done
   │
   └──round 1 fail/timeout──▶ failed (lastRound=1)
                              │  round 2 retry OK ──▶ done
                              └──round 2 fail ──▶ failed (lastRound=2)
                                                   │  round 3 retry OK ──▶ done
                                                   └──round 3 fail ──▶ failed (lastRound=3)
                                                                        │ report not ready?
                                                                        │  yes: round 4 retry ──▶ done
                                                                        │  no:  permanent failed
                                                                        └──round 4 fail ──▶ failed (retryable=false)
                                                                             (force retry with --force-retry)
```

| Option                     | Default                          | Purpose                                     |
| -------------------------- | -------------------------------- | ------------------------------------------- |
| `--baselines <file>`     | `downloads/qualcomm_baselines.json` | baseline list source                      |
| `--out <dir>`            | `./downloads`                  | output directory                             |
| `--state <file>`         | `./download_state.json`        | per-baseline status queue                    |
| `--baseline <name>`      | — (auto-pick next)            | download a specific baseline by name |
| `--force`                | off                              | with --baseline, force re-download of a done baseline |
| `--force-retry`          | off                              | retry permanent failures (e.g. baseline not found) |
| `--max-attempts <N>`     | 6                                | max attempts per baseline across cycles       |
| `--report-timeout <s>`   | 180                              | max wait per baseline for report generation    |
| `--inprogress-grace <s>` | 30                               | grace period for "In Progress" reports        |
| `--build-timeout <s>`    | 12                               | wait for the SP Build to appear               |
| `--poll-interval <s>`    | 8                                | polling interval on the download page         |
| `--headed`               | off                              | show the browser window (for image captchas)  |

**Exit codes**: `0`=this invocation's target downloaded successfully; `1`=this
invocation's target failed (retried in a later round / next invocation);
`2`=no pending baselines (all done or nothing retryable).

**Per-download result output**: the console prints a "This run's results" block
(baseline / round / result / Build / release date / file / elapsed / overall
progress) and rewrites `download_report.{json,txt}` to reflect overall progress;
`download_state.json` is updated accordingly.

> Single-baseline stateless variant: `node scripts/download_cr.js --baseline "<BASELINE>"`.

### Step 3 — Generate the accumulated SQL

```powershell
& ..\..\..\.venv\Scripts\python.exe scripts/python/create_sql.py qualcomm_cr_release_update_batch ./downloads
```

**This step is enforced: it only runs after Step 2 has finished downloading
every baseline.** The script checks `download_state.json` first — if any
baselines are still `pending` or retryable-`failed`, it refuses to generate SQL
and exits (code 1). Keep re-running `node scripts/download_cycle.js` until Step 2
is complete, then re-run this step.

Reads every `.xlsx` in `downloads/` (using each report's `.meta.json` for
`baseline_name` / `published_date`) and writes ALL CRs into a single file
`sql/insert_qualcomm_cr_release_info.sql` (first file truncates, the rest append).
For a single file: `create_sql.py qualcomm_cr_release_update <file.xlsx>`.

### Step 4 — Import into MySQL (test) + verify

```powershell
& ..\..\..\.venv\Scripts\python.exe scripts/python/import_sql.py
```

Imports the SQL into the **test** database (`MYSQL_*`) **without a confirmation
prompt**, then **verifies** the import by sampling 40 `(cr_id, baseline_name)`
pairs from the SQL and checking they exist in the table. Before writing it
prints the SQL path, statement count, target DB, and a preview so you can
review the content in the log.

### Step 5 — Import into prod (automatic, if configured)

After Step 4 succeeds and verification passes, `import_sql.py` automatically
imports the same SQL into the **production** database if all `MYSQL_PROD_*`
values are filled in `.env` (also verified after import). If prod config is
empty, Step 5 is skipped.

Options:
- `import_sql.py [sql_file]` — test import + verify, then auto prod import if configured.
- `import_sql.py [sql_file] --test-only` — test only, skip prod.
- `import_sql.py [sql_file] --prod` — prod only (fails if `MYSQL_PROD_*` incomplete).

Pass a path to import a specific file:
`import_sql.py ./sql/insert_qualcomm_cr_release_info.sql`.

## Error Handling

- **First-run without `.env`**: the script prints the required keys and exits —
  fill `.env` (or set the vars inline) and retry.
- **Captcha / verification code**: type it at the terminal prompt; for image
  captchas re-run with `--headed`.
- **Login/session expired**: re-run `node scripts/login.js`, or just re-run the
  download (autoLogin re-authenticates and refreshes the profile).
- **Report stuck "In Progress"**: it's slow server-side generation, not a hang;
  `download_cycle.js` skips the baseline after `--inprogress-grace` (marked
  retryable) and retries it in a later round.
- **Report status "Failed" / no SP Build / baseline not in dropdown**: permanent
  QPM-side conditions — marked as permanent failure; `download_cycle.js` does
  not auto-retry by default (force with `--force-retry`).
- **Selector not found after a UI change**: use the dev tools
  (`discover.js` / `inspect.js`) or `npx playwright codegen https://qpm.qualcomm.com`
  to recapture selectors, then update the script.
- **Import failed**: the transaction is rolled back; fix the cause and re-run.
- **Verification failed after import**: some sampled `(cr_id, baseline_name)` rows are missing;
  re-run the import (REPLACE INTO is idempotent).
- **Prod config incomplete (`--prod`)**: fill all `MYSQL_PROD_*` in `.env` and re-run.

## Notes

- Never request passwords/tokens through non-terminal prompts. Credentials live
  only in the git-ignored `.env` (or the shell env).
- `discover.js`, `inspect.js`, `recorded.js` are development/debugging aids for
  building selectors — they are not part of the production pipeline.
- `downloads/`, `storage/`, `.env`, and the `download_report.*` / `download_state.json` /
  `retry_baselines.json` artifacts are git-ignored. `history/` is git-ignored too.
