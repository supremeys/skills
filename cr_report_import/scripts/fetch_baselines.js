// @ts-check
/**
 * Pre-step: fetch the list of baselines to download from Quectel DevOps.
 *
 * Opens the Baseline Summary page, reads the grid, keeps only rows whose chip
 * vendor (芯片厂商) is Qualcomm, and saves the original-vendor baselines
 * (原厂基线) to a temp JSON file so the download step can iterate over them.
 *
 * Auth: uses the same persistent browser profile as the QPM scripts. The first
 * time you hit the DevOps SSO, log in manually in the opened window (run with
 * --headed); the session is then reused.
 *
 * Usage:
 *   node scripts/fetch_baselines.js                 # headless, prints + writes temp file
 *   node scripts/fetch_baselines.js --headed        # watch / log in manually
 *   node scripts/fetch_baselines.js --out ./downloads/qualcomm_baselines.json
 */
require('./load_env');
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const PAGE_URL =
  'https://devops.quectel.com/devops/auto-entry-mgt/cr-mgt/baseline-summary-mgt';
const PROFILE_DIR = path.join(__dirname, '..', 'storage', 'profile');

function parseArgs(argv) {
  const args = {
    out: path.join(__dirname, '..', 'downloads', 'qualcomm_baselines.json'),
    headed: false,
    channel: process.env.QPM_CHANNEL || 'chrome',
    pageWait: 3000, // 毫秒，点击「下一页」后等待数据刷新（防止页面未及时刷新导致行数不全）
    settleWait: 1000, // 毫秒，每页开始提取前的稳定等待
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') args.out = argv[++i];
    else if (a === '--headed') args.headed = true;
    else if (a === '--channel') args.channel = argv[++i];
    else if (a === '--page-wait') args.pageWait = parseInt(argv[++i], 10) || 3000;
    else if (a === '--settle-wait') args.settleWait = parseInt(argv[++i], 10) || 1000;
  }
  return args;
}

// Runs in the page: locate the grid, detect the vendor/baseline columns by
// header text, and return every row's {vendor, baseline} plus diagnostics.
function extractInPage() {
  function txt(el) {
    return (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  }

  // Collect header cells from common table/grid frameworks.
  const headerSelectors = [
    'table thead th',
    '.el-table__header-wrapper th',
    '.el-table__header th',
    '.ant-table-thead th',
    '[role="columnheader"]',
  ];
  let headerCells = [];
  for (const sel of headerSelectors) {
    const found = Array.from(document.querySelectorAll(sel));
    if (found.length) {
      headerCells = found;
      break;
    }
  }
  const headers = headerCells.map(txt);

  // Find the column indices we care about by header text.
  const vendorIdx = headers.findIndex((h) => /芯片厂商|厂商|vendor/i.test(h));
  const baselineIdx = headers.findIndex((h) => /原厂基线|基线|baseline/i.test(h));

  // Collect body rows from common frameworks.
  const rowSelectors = [
    '.el-table__body-wrapper tbody tr',
    '.el-table__body tbody tr',
    '.ant-table-tbody tr',
    'table tbody tr',
    '[role="row"]',
  ];
  let bodyRows = [];
  for (const sel of rowSelectors) {
    const found = Array.from(document.querySelectorAll(sel));
    if (found.length) {
      bodyRows = found;
      break;
    }
  }

  const rows = [];
  for (const tr of bodyRows) {
    const cells = Array.from(
      tr.querySelectorAll('td, [role="cell"], [role="gridcell"]')
    ).map(txt);
    if (!cells.length) continue;
    rows.push(cells);
  }

  return { headers, vendorIdx, baselineIdx, rows };
}

// Auto-fill the DevOps login form (generic: find the password field and its
// matching username field, then click the sign-in button). Relies on the
// persistent profile so it only runs when the session has expired.
async function autoLogin(page) {
  const user = process.env.DEVOPS_USER;
  const pass = process.env.DEVOPS_PASS;
  if (!user || !pass) return false;

  const pwd = page.locator('input[type="password"]').first();
  if (!(await pwd.isVisible().catch(() => false))) return false; // no login form

  // Username/account field: prefer email/text inputs or common placeholders.
  const userField = page
    .locator(
      'input[type="text"], input[type="email"], input[name*="user" i], ' +
        'input[name*="account" i], input[name*="email" i], ' +
        'input[placeholder*="账号"], input[placeholder*="用户名"], input[placeholder*="邮箱"]'
    )
    .first();

  if (await userField.isVisible().catch(() => false)) {
    await userField.fill(user).catch(() => {});
  }
  await pwd.fill(pass).catch(() => {});

  // Click a login/sign-in button.
  const loginBtn = page
    .getByRole('button', { name: /登\s*录|sign\s*in|log\s*in|登录/i })
    .first();
  if (await loginBtn.isVisible().catch(() => false)) {
    await loginBtn.click().catch(() => {});
  } else {
    await pwd.press('Enter').catch(() => {});
  }
  await page.waitForTimeout(2500);
  return true;
}

// Advance to the next page of the grid. Returns false when already on the last
// page (next button missing/disabled). Supports Element UI / Ant Design / a
// generic "下一页 / Next" button.
// @param {number} [pageWait] 毫秒，点击后等待数据刷新（默认 3000）
async function goToNextPage(page, pageWait = 3000) {
  const next = page
    .locator(
      '.el-pagination button.btn-next, .el-pagination .btn-next, ' +
        '.ant-pagination-next, button[aria-label="下一页"], ' +
        'button[aria-label*="next" i], [aria-label="Next Page"]'
    )
    .first();
  if ((await next.count().catch(() => 0)) === 0) return false;
  const disabled = await next
    .evaluate((el) => {
      const cls = el.className || '';
      return (
        el.disabled === true ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.getAttribute('disabled') !== null ||
        /is-disabled|ant-pagination-disabled/.test(cls) ||
        (el.parentElement &&
          /ant-pagination-disabled/.test(el.parentElement.className || ''))
      );
    })
    .catch(() => true);
  if (disabled) return false;
  await next.scrollIntoViewIfNeeded().catch(() => {});
  await next.click().catch(() => {});
  // 点击「下一页」后多等一会儿，确保新一页数据已渲染完成再提取
  await page.waitForTimeout(pageWait);
  await page.waitForLoadState('networkidle').catch(() => {});
  return true;
}

async function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: !args.headed,
    channel: args.channel,
    viewport: null,
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(60000);

  console.log('Opening Baseline Summary page...');
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded' });

  // Poll until a data grid is present (gives time to complete SSO manually).
  console.log('Waiting for the baseline grid (auto-login if prompted)...');
  const deadline = Date.now() + 180000;
  let ready = false;
  while (Date.now() < deadline) {
    ready = await page
      .evaluate(() =>
        !!document.querySelector(
          '.el-table__body-wrapper tbody tr, .ant-table-tbody tr, table tbody tr, [role="row"]'
        )
      )
      .catch(() => false);
    if (ready) break;
    // Try to log in if the form is showing; after a successful login, navigate
    // back to the target page (SSO may drop us on a different landing page).
    const didLogin = await autoLogin(page);
    if (didLogin) {
      await page
        .goto(PAGE_URL, { waitUntil: 'domcontentloaded' })
        .catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
  if (!ready) {
    console.error('Timed out waiting for the baseline grid to load.');
    await context.close();
    process.exit(1);
  }
  // Let late data settle.
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(1500);

  // Walk every page, accumulating rows. A row-signature check guards against
  // infinite loops if the "next" button doesn't actually change the page.
  let vendorIdx = -1;
  let baselineIdx = -1;
  let headers = [];
  const allRows = [];
  let prevSig = '';
  let pageNo = 1;
  const MAX_PAGES = 500;
  while (pageNo <= MAX_PAGES) {
    // 等待上一页翻页后的数据稳定，避免提取到未刷新的旧行
    await page.waitForTimeout(args.settleWait);
    const data = await page.evaluate(extractInPage);
    if (pageNo === 1) {
      headers = data.headers;
      vendorIdx = data.vendorIdx;
      baselineIdx = data.baselineIdx;
      console.log('[diag] headers:', JSON.stringify(headers));
      console.log(
        `[diag] vendorIdx=${vendorIdx} baselineIdx=${baselineIdx}`
      );
      if (vendorIdx === -1 || baselineIdx === -1) {
        console.error(
          'Could not identify the vendor / baseline columns from headers above.'
        );
        if (args.headed) {
          console.log('Leaving browser open 60s for inspection...');
          await page.waitForTimeout(60000);
        }
        await context.close();
        process.exit(1);
      }
    }

    const sig = JSON.stringify(data.rows[0] || []) + '#' + data.rows.length;
    if (sig === prevSig) {
      // Page didn't change after clicking next — stop to avoid a loop.
      break;
    }
    prevSig = sig;
    console.log(`[diag] page ${pageNo}: rows=${data.rows.length}`);
    allRows.push(...data.rows);

    const moved = await goToNextPage(page, args.pageWait);
    if (!moved) break;
    pageNo++;
  }
  console.log(`[diag] pages traversed: ${pageNo}, total rows: ${allRows.length}`);

  const seen = new Set();
  const baselines = [];
  for (const cells of allRows) {
    const vendor = cells[vendorIdx] || '';
    const baseline = cells[baselineIdx] || '';
    if (!/qualcomm|高通/i.test(vendor)) continue;
    if (!baseline || seen.has(baseline)) continue;
    seen.add(baseline);
    baselines.push({ baseline, vendor });
  }

  const payload = {
    source: PAGE_URL,
    fetchedAt: new Date().toISOString(),
    vendorFilter: 'qualcomm',
    count: baselines.length,
    baselines,
  };
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(payload, null, 2), 'utf8');

  console.log(`\nFound ${baselines.length} Qualcomm baseline(s):`);
  for (const b of baselines) console.log('  - ' + b.baseline);
  console.log(`\nSaved to: ${args.out}`);

  await context.close();
}

main().catch((err) => {
  console.error('\nFailed:', err && err.message ? err.message : err);
  process.exit(1);
});
