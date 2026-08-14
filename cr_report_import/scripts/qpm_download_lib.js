// @ts-check
/**
 * Shared QPM download logic used by download_cycle.js:
 *  - START_URL / PROFILE_DIR constants
 *  - autoLogin: SSO login (handles captcha via auth_helpers)
 *  - downloadOne: download the Fixed-CR report (xlsx) for ONE baseline using
 *    an already-authenticated page. Hard-reloads between baselines, polls the
 *    server-side downloads page, and verifies the received filename matches
 *    the build so a stale/sibling row never downloads the wrong report.
 */

require('./load_env'); // load QPM_USER/QPM_PASS from .env if present
const path = require('path');
const fs = require('fs');
const { promptCaptchaIfPresent } = require('./auth_helpers');

const START_URL = 'https://qpm.qualcomm.com/#/main/software';
const PROFILE_DIR = path.join(__dirname, '..', 'storage', 'profile');

/**
 * @typedef {Object} DownloadOpts
 * @property {number} [pollInterval]    秒，下载页轮询间隔（默认 8）
 * @property {number} [reportTimeout]   秒，单基线报表最大等待（默认 300）
 * @property {number} [inprogressGrace] 秒，In Progress 宽限期（默认 30）
 * @property {number} [buildTimeout]    秒，等待 SP Build 出现（默认 12）
 */

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Read the Release Date (date part only, YYYY-MM-DD) for a given SP Build from
 * its row in the Available Releases table. Returns '' if not found.
 * @param {import('playwright').Page} page
 * @param {string} buildText
 * @returns {Promise<string>}
 */
async function extractReleaseDate(page, buildText) {
  if (!buildText) return '';
  let text = '';
  const row = page.getByRole('row').filter({ hasText: buildText }).first();
  if (await row.count().then((/** @type {number} */ c) => c > 0).catch(() => false)) {
    text = (await row.innerText().catch(() => '')) || '';
  }
  if (!text) {
    const el = page.getByText(buildText, { exact: false }).first();
    text = (await el.locator('xpath=ancestor::tr[1]').innerText().catch(() => '')) || '';
  }
  const m = text.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}

/**
 * @param {import('playwright').Page} page
 * @param {{ headed?: boolean }} [opts]
 */
async function autoLogin(page, opts = {}) {
  const user = process.env.QPM_USER;
  const pass = process.env.QPM_PASS;

  const email = page.locator('#email');
  const cta = page.locator('[data-test-id="cta"]').first();
  const spCombo = page.getByRole('combobox', { name: 'Select SP', exact: true });

  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (await spCombo.isVisible().catch(() => false)) return;

    const accept = page.getByRole('button', { name: /^accept$/i }).first();
    if (await accept.isVisible().catch(() => false)) await accept.click().catch(() => {});

    // If a captcha / verification-code prompt appears, ask the user for it.
    await promptCaptchaIfPresent(page, { headed: opts.headed });

    if (await email.isVisible().catch(() => false)) {
      if (user && pass) {
        await email.fill(user).catch(() => {});
        await page.locator('#PASSWORD_INPUT').fill(pass).catch(() => {});
      } else {
        console.log('QPM_USER/QPM_PASS not set — clicking Sign In using any saved/autofilled credentials.');
      }
      if (await cta.isVisible().catch(() => false)) {
        await cta.click().catch(() => {});
      } else {
        await page.getByRole('button', { name: /sign\s*in/i }).first().click().catch(() => {});
      }
      await page.waitForTimeout(2000);
      // A captcha may only appear after submitting the credentials.
      await promptCaptchaIfPresent(page, { headed: opts.headed });
    } else if (await cta.isVisible().catch(() => false)) {
      await cta.click().catch(() => {});
      await page.waitForTimeout(1500);
    } else {
      await page.waitForTimeout(1000);
    }
  }
}

/**
 * Download the Fixed-CR report for a single baseline. Assumes the browser is
 * already authenticated. Navigates to a fresh Software page first so each call
 * starts from a clean state.
 *
 * @param {import('playwright').Page} page
 * @param {string} baseline
 * @param {string} outDir
 * @param {DownloadOpts} [opts]
 * @returns {Promise<{ dest: string, releaseDate: string, build: string }>} Throws on failure.
 */
async function downloadOne(page, baseline, outDir, opts = {}) {
  const pollIntervalMs = (opts.pollInterval || 8) * 1000;
  const reportTimeoutMs = (opts.reportTimeout || 300) * 1000;
  const inProgressGraceMs = (opts.inprogressGrace || 30) * 1000;
  const buildTimeoutMs = (opts.buildTimeout || 12) * 1000;
  // Start from a clean Software page for every baseline. A plain goto() on this
  // hash-routed SPA is only a soft navigation and leaves stale dropdown/overlay
  // panels from a previously skipped baseline in the DOM (which then breaks the
  // next baseline's search). A hard reload guarantees a pristine DOM. If the SP
  // selector doesn't come back, reload once more before giving up.
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  const spCombo = page.getByRole('combobox', { name: 'Select SP', exact: true });
  const comboReady = await spCombo
    .waitFor({ state: 'visible', timeout: 40000 })
    .then(() => true)
    .catch(() => false);
  if (!comboReady) {
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await spCombo.waitFor({ state: 'visible', timeout: 60000 });
  }

  console.log(`  selecting baseline: ${baseline}`);
  await spCombo.click();
  // A stale (hidden) dropdown filter can linger in the SPA DOM, so target only
  // the visible searchbox to avoid a strict-mode "resolved to N elements" error.
  await page
    .getByRole('searchbox')
    .filter({ visible: true })
    .first()
    .fill(baseline);
  await page.waitForTimeout(1500);

  const buildRe = new RegExp(escapeRegExp(baseline) + '(?:\\.[A-Za-z0-9]+)?-\\d+');
  const buildNumRe = new RegExp(escapeRegExp(baseline) + '(?:\\.[A-Za-z0-9]+)?-(\\d+)');

  let buildItems = page.getByText(buildRe);
  let hasBuilds = await buildItems.first().isVisible().catch(() => false);
  if (!hasBuilds) {
    const exactOpt = page.getByText(baseline, { exact: true }).first();
    if (await exactOpt.isVisible().catch(() => false)) {
      await exactOpt.click();
    } else {
      const looseOpt = page
        .getByRole('option')
        .filter({ hasText: baseline })
        .first();
      if (await looseOpt.isVisible().catch(() => false)) {
        await looseOpt.click();
      } else {
        // Nothing matched the search yet — give options a short moment to
        // render, then skip fast if the baseline simply isn't in the dropdown
        // (avoids a 60s auto-wait on a click that would never resolve).
        const anyText = page.getByText(baseline, { exact: false }).first();
        const appeared = await anyText
          .waitFor({ state: 'visible', timeout: 6000 })
          .then(() => true)
          .catch(() => false);
        if (!appeared) {
          throw new Error('baseline not found in SP dropdown');
        }
        await anyText.click();
      }
    }
    await page.waitForTimeout(1500);
    buildItems = page.getByText(buildRe);
  }

  const foundBuild = await buildItems
    .first()
    .waitFor({ timeout: buildTimeoutMs })
    .then(() => true)
    .catch(() => false);
  if (!foundBuild) {
    throw new Error('no SP Build in search results');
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
  console.log(`  latest build: ${chosen.trim() || '(index ' + bestIdx + ')'}`);

  const releaseDate = await extractReleaseDate(page, chosen.trim());
  console.log(`  release date: ${releaseDate || '(not found)'}`);

  await buildItems.nth(bestIdx).click();

  console.log('  opening Fixed CRs and requesting download...');
  await page.getByRole('tab', { name: 'Fixed CRs' }).click();
  await page.getByRole('button', { name: 'Download' }).click();
  await page.getByText('downloads page').click();

  // The QPM downloads page is a SERVER-SIDE history shared across baselines and
  // runs (newest first). If this baseline's report is still generating, the top
  // row belongs to a different (older) baseline — clicking it would download the
  // WRONG report. The build string (e.g. "Olympic.LE.1.2.r1-00349-...") is
  // unique and the report filename starts with it, so we match the row by build
  // and verify the received file starts with that build, reloading/retrying
  // while the report is still being generated.
  console.log('  waiting for the report on the downloads page...');
  const buildText = chosen.trim();
  const matchKey = buildText || baseline;
  // The QPM downloads list does NOT auto-refresh, so we actively poll: quick
  // presence check, and if the report row isn't there yet, reload and re-check
  // every few seconds until it appears (or the total budget is exhausted). This
  // catches the report within ~one poll interval of it being generated instead
  // of blindly waiting minutes.
  const deadline = Date.now() + reportTimeoutMs;
  let dest = '';
  let lastErr = null;
  let firstCheck = true;
  let inProgressSince = 0;
  while (Date.now() < deadline) {
    const reportRow = page
      .getByRole('row')
      .filter({ hasText: matchKey })
      .filter({ has: page.locator('#downloadExcelFixedCR') })
      .first();

    const ready = await reportRow
      .waitFor({ state: 'visible', timeout: firstCheck ? 8000 : 4000 })
      .then(() => true)
      .catch(() => false);
    firstCheck = false;
    if (!ready) {
      // The build's report row may exist but still be generating. If its status
      // stays "In Progress" beyond the grace period, skip this baseline rather
      // than wait out the full timeout.
      const buildRow = page
        .getByRole('row')
        .filter({ hasText: matchKey })
        .first();
      const rowText = (await buildRow.innerText().catch(() => '')) || '';
      // A failed generation never recovers — skip immediately (permanent, so it
      // is NOT retried on pass 2).
      if (/\bfailed\b/i.test(rowText)) {
        throw new Error('report status Failed, skipped');
      }
      if (/in\s*-?\s*progress/i.test(rowText)) {
        if (!inProgressSince) {
          inProgressSince = Date.now();
          console.log('  report status: In Progress (waiting grace period)...');
        } else if (Date.now() - inProgressSince >= inProgressGraceMs) {
          throw new Error('report still In Progress after grace, skipped');
        }
      } else {
        inProgressSince = 0; // not (yet) listed as In Progress
      }
      lastErr = new Error('report not ready');
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.waitForTimeout(pollIntervalMs);
      continue;
    }

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 120000 }),
      reportRow.locator('#downloadExcelFixedCR').click(),
    ]);

    const suggested = download.suggestedFilename() || `FixedCR_${baseline}.xlsx`;
    // Guard against a stale/sibling row: the file must start with THIS build.
    const okName = buildText
      ? suggested.startsWith(buildText)
      : suggested.includes(baseline);
    if (!okName) {
      lastErr = new Error(
        `got "${suggested}" (not build "${matchKey}"), retrying`
      );
      console.log(`  ${lastErr.message}`);
      await download.cancel().catch(() => {});
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.waitForTimeout(pollIntervalMs);
      continue;
    }

    const safe = suggested.replace(/[^\w.\-]+/g, '_');
    dest = path.join(outDir, safe);
    await download.saveAs(dest);
    break;
  }
  if (!dest) {
    throw lastErr || new Error('failed to obtain report for ' + baseline);
  }

  const metaPath = dest.replace(/\.xlsx$/i, '.meta.json');
  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        baseline,
        build: chosen.trim(),
        releaseDate,
        file: path.basename(dest),
      },
      null,
      2
    )
  );

  console.log(`  saved: ${path.basename(dest)}`);
  return { dest, releaseDate, build: chosen.trim() };
}

module.exports = {
  START_URL,
  PROFILE_DIR,
  escapeRegExp,
  extractReleaseDate,
  autoLogin,
  downloadOne,
};
