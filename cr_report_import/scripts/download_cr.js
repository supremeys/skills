// @ts-check
/**
 * Download a Fixed-CR report (xlsx) from QPM for a given baseline.
 *
 * Built from a recorded codegen session. Runs in a single persistent browser
 * session (so QPM's sessionStorage-based auth stays valid) and auto-logs in
 * with QPM_USER / QPM_PASS if the SSO form appears.
 *
 * Recorded flow:
 *   combobox "Select SP" -> searchbox = baseline -> pick baseline
 *   -> click first SP Build -> "Fixed CRs" tab -> "Download"
 *   -> "downloads page" -> row's #downloadExcelFixedCR -> save xlsx
 *
 * Usage:
 *   $env:QPM_USER="you@quectel.com"; $env:QPM_PASS="********"
 *   node scripts/download_cr.js --baseline "MDM9206.TX.3.0.1"
 *   node scripts/download_cr.js --baseline "MDM9206.TX.3.0.1" --out "./downloads" --headed
 */
require('./load_env'); // load QPM_USER/QPM_PASS from .env if present
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const {
  ensureEnvConfigured,
  promptCaptchaIfPresent,
  profileExists,
  notePersistedProfile,
} = require('./auth_helpers');

const START_URL = 'https://qpm.qualcomm.com/#/main/software';
const PROFILE_DIR = path.join(__dirname, '..', 'storage', 'profile');

function parseArgs(argv) {
  const args = {
    baseline: '',
    out: path.join(__dirname, '..', 'downloads'),
    headed: false,
    channel: process.env.QPM_CHANNEL || 'chrome',
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--headed') args.headed = true;
    else if (a === '--channel') args.channel = argv[++i];
  }
  return args;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Read the Release Date (date part only, YYYY-MM-DD) for a given SP Build from
// its row in the Available Releases table. Returns '' if not found.
async function extractReleaseDate(page, buildText) {
  if (!buildText) return '';
  let text = '';
  const row = page.getByRole('row').filter({ hasText: buildText }).first();
  if (await row.count().then((c) => c > 0).catch(() => false)) {
    text = (await row.innerText().catch(() => '')) || '';
  }
  if (!text) {
    // Fallback: climb from the build element to its table row.
    const el = page.getByText(buildText, { exact: false }).first();
    text = (await el.locator('xpath=ancestor::tr[1]').innerText().catch(() => '')) || '';
  }
  const m = text.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}

async function autoLogin(page, opts = {}) {
  const user = process.env.QPM_USER;
  const pass = process.env.QPM_PASS;

  const email = page.locator('#email');
  const cta = page.locator('[data-test-id="cta"]').first();
  const spCombo = page.getByRole('combobox', { name: 'Select SP', exact: true });

  // The SSO redirect chain takes several seconds. Poll until either the login
  // form appears, the account-chooser CTA appears, or the app is already loaded.
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    // Already authenticated — the Software page is up.
    if (await spCombo.isVisible().catch(() => false)) return;

    // Accept cookie banner if shown (it can block the form).
    const accept = page.getByRole('button', { name: /^accept$/i }).first();
    if (await accept.isVisible().catch(() => false)) await accept.click().catch(() => {});

    // If a captcha / verification-code prompt appears, ask the user for it.
    await promptCaptchaIfPresent(page, { headed: opts.headed });

    // SSO email/password form.
    if (await email.isVisible().catch(() => false)) {
      // Fill credentials only when provided via env. Otherwise rely on the
      // browser's saved credentials / autofill already populating the fields.
      if (user && pass) {
        await email.fill(user).catch(() => {});
        await page.locator('#PASSWORD_INPUT').fill(pass).catch(() => {});
      } else {
        console.log('QPM_USER/QPM_PASS not set — clicking Sign In using any saved/autofilled credentials.');
      }
      // Auto-click the Sign In button (CTA or a button labelled "sign in").
      if (await cta.isVisible().catch(() => false)) {
        await cta.click().catch(() => {});
      } else {
        await page.getByRole('button', { name: /sign\s*in/i }).first().click().catch(() => {});
      }
      // Give the submit a moment, then keep polling for the app to load.
      await page.waitForTimeout(2000);
      // A captcha may only appear after submitting the credentials.
      await promptCaptchaIfPresent(page, { headed: opts.headed });
    } else if (await cta.isVisible().catch(() => false)) {
      // Account chooser / "continue" screen (no form): just proceed.
      await cta.click().catch(() => {});
      await page.waitForTimeout(1500);
    } else {
      // Still redirecting — wait and retry.
      await page.waitForTimeout(1000);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.baseline) {
    console.error('Missing --baseline "<BASELINE>"');
    process.exit(1);
  }

  // First-run guard: without a saved profile we need credentials to log in.
  const profileExistedBefore = profileExists(PROFILE_DIR);
  if (!profileExistedBefore) {
    ensureEnvConfigured(['QPM_USER', 'QPM_PASS']);
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.mkdirSync(args.out, { recursive: true });

  // Clean previously downloaded reports so each run starts fresh.
  for (const name of fs.readdirSync(args.out)) {
    if (/\.(xlsx|meta\.json)$/i.test(name)) {
      try {
        fs.unlinkSync(path.join(args.out, name));
        console.log(`Removed old download: ${name}`);
      } catch {}
    }
  }

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: !args.headed,
    channel: args.channel,
    viewport: null,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(60000);

  console.log('Opening QPM...');
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await autoLogin(page, { headed: args.headed });

  // Wait for the authenticated Software page (SP selector present).
  const spCombo = page.getByRole('combobox', { name: 'Select SP', exact: true });
  await spCombo.waitFor({ timeout: 120000 });
  // Login succeeded — persist/refresh the browser profile for next time.
  notePersistedProfile(PROFILE_DIR, profileExistedBefore);

  console.log(`Selecting baseline: ${args.baseline}`);
  await spCombo.click();
  await page.getByRole('searchbox').fill(args.baseline);
  await page.waitForTimeout(1500);

  // SP Builds look like "MDM9206.TX.2.0-00335-STD.PROD-1" or, for some product
  // lines, carry a revision segment: "Olympic.LE.1.0.r1-00646-NBOOT.NEFS.PROD-1".
  // Allow an optional ".rN"/".xyz" segment between the baseline and "-NNNNN".
  const buildRe = new RegExp(escapeRegExp(args.baseline) + '(?:\\.[A-Za-z0-9]+)?-\\d+');
  const buildNumRe = new RegExp(escapeRegExp(args.baseline) + '(?:\\.[A-Za-z0-9]+)?-(\\d+)');

  // Some UIs list specific builds directly in the SP dropdown (e.g. Olympic),
  // while others require selecting the product first before builds appear in a
  // table. Handle both: if the dropdown already shows builds, use them; else
  // click the product/baseline option and then look for builds on the page.
  let buildItems = page.getByText(buildRe);
  let hasBuilds = await buildItems.first().isVisible().catch(() => false);
  if (!hasBuilds) {
    const exactOpt = page.getByText(args.baseline, { exact: true }).first();
    if (await exactOpt.isVisible().catch(() => false)) {
      await exactOpt.click();
    } else {
      const looseOpt = page
        .getByRole('option')
        .filter({ hasText: args.baseline })
        .first();
      if (await looseOpt.isVisible().catch(() => false)) {
        await looseOpt.click();
      } else {
        await page.getByText(args.baseline, { exact: false }).first().click();
      }
    }
    await page.waitForTimeout(1500);
    buildItems = page.getByText(buildRe);
  }

  const foundBuild = await buildItems
    .first()
    .waitFor({ timeout: 60000 })
    .then(() => true)
    .catch(() => false);
  if (!foundBuild) {
    // Diagnostics: dump what the page actually shows so we can fix selectors.
    console.log('\n[diag] No build matched /' + buildRe.source + '/. Dumping candidates...');
    const cands = await page.evaluate((baseline) => {
      const texts = new Set();
      document.querySelectorAll('*').forEach((el) => {
        if (el.children.length) return; // leaf nodes only
        const t = (el.textContent || '').trim();
        if (!t || t.length > 80) return;
        if (t.includes(baseline) || /-\d{3,}/.test(t)) texts.add(t);
      });
      return Array.from(texts).slice(0, 60);
    }, args.baseline);
    console.log('[diag] candidate texts:\n' + JSON.stringify(cands, null, 2));
    const opts = await page
      .getByRole('option')
      .allInnerTexts()
      .catch(() => []);
    console.log('[diag] role=option texts:\n' + JSON.stringify(opts.slice(0, 40), null, 2));
    throw new Error('Could not locate an SP Build for baseline ' + args.baseline + ' (see [diag] output above).');
  }
  const count = await buildItems.count();
  let bestIdx = 0;
  let bestNum = -1;
  for (let i = 0; i < count; i++) {
    const txt = (await buildItems.nth(i).innerText().catch(() => '')) || '';
    const m = txt.match(buildNumRe);
    const num = m ? parseInt(m[1], 10) : -1;
    if (num > bestNum) {
      bestNum = num;
      bestIdx = i;
    }
  }
  const chosen = (await buildItems.nth(bestIdx).innerText().catch(() => '')) || '';
  console.log(`Latest build: ${chosen.trim() || '(index ' + bestIdx + ')'}`);

  // Capture this build's Release Date (date part only, YYYY-MM-DD) from its
  // row in the Available Releases table BEFORE clicking (which navigates away).
  const releaseDate = await extractReleaseDate(page, chosen.trim());
  console.log(`Release date: ${releaseDate || '(not found)'}`);

  await buildItems.nth(bestIdx).click();

  console.log('Opening Fixed CRs and requesting download...');
  await page.getByRole('tab', { name: 'Fixed CRs' }).click();
  await page.getByRole('button', { name: 'Download' }).click();
  await page.getByText('downloads page').click();

  // On the downloads page, each generated report is a row exposing
  // #downloadExcelFixedCR. Older reports (other baselines) may still be listed,
  // so target the row whose text matches THIS baseline — not just the first one.
  // It may take a moment for the new report to finish generating.
  console.log('Waiting for the report to be ready on the downloads page...');
  const reportRow = page
    .getByRole('row')
    .filter({ hasText: args.baseline })
    .filter({ has: page.locator('#downloadExcelFixedCR') })
    .first();

  let downloadBtn;
  if (await reportRow.waitFor({ state: 'visible', timeout: 180000 }).then(() => true).catch(() => false)) {
    downloadBtn = reportRow.locator('#downloadExcelFixedCR');
  } else {
    // Fallback: no role=row match (different DOM) — use the first download icon.
    downloadBtn = page.locator('#downloadExcelFixedCR').first();
    await downloadBtn.waitFor({ state: 'visible', timeout: 180000 });
  }

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120000 }),
    downloadBtn.click(),
  ]);

  const suggested = download.suggestedFilename() || `FixedCR_${args.baseline}.xlsx`;
  const safe = suggested.replace(/[^\w.\-]+/g, '_');
  const dest = path.join(args.out, safe);
  await download.saveAs(dest);

  // Save the release date alongside the report so the import step can use it
  // to fill `published_date`.
  const metaPath = dest.replace(/\.xlsx$/i, '.meta.json');
  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        baseline: args.baseline,
        build: chosen.trim(),
        releaseDate,
        file: path.basename(dest),
      },
      null,
      2
    )
  );

  console.log(`\nDownloaded CR report: ${dest}`);
  console.log(`Saved release date (${releaseDate || 'n/a'}) to: ${metaPath}`);
  await context.close();
}

main().catch((err) => {
  console.error('\nFailed:', err && err.message ? err.message : err);
  process.exit(1);
});
