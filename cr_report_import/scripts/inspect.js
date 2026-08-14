// @ts-check
/**
 * Inspect the QPM Software Builds page DOM using the saved session, so we can
 * find the real selectors for the SP search field and results table.
 *
 *   node scripts/inspect.js
 */
require('./load_env'); // load QPM_USER/QPM_PASS from .env if present
const { chromium } = require('playwright');
const path = require('path');

const SOFTWARE_URL = 'https://qpm.qualcomm.com/#/main/software';
const PROFILE_DIR = path.join(__dirname, '..', 'storage', 'profile');

async function main() {
  const channel = process.env.QPM_CHANNEL || 'chrome';
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel,
    viewport: null,
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(SOFTWARE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(4000);

  // Dump all inputs / selects / textareas with nearby label text.
  const fields = await page.evaluate(() => {
    function labelFor(el) {
      const id = el.getAttribute('id');
      let txt = '';
      if (id) {
        const l = document.querySelector(`label[for="${id}"]`);
        if (l) txt = l.textContent || '';
      }
      if (!txt) {
        const wrap = el.closest('mat-form-field, .form-group, .field, label');
        if (wrap) txt = (wrap.textContent || '').trim().slice(0, 60);
      }
      return txt.trim();
    }
    const out = [];
    document.querySelectorAll('input, select, textarea').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      out.push({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        name: el.getAttribute('name') || '',
        id: el.getAttribute('id') || '',
        placeholder: el.getAttribute('placeholder') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        formControlName: el.getAttribute('formcontrolname') || '',
        label: labelFor(el),
      });
    });
    return out;
  });

  console.log('=== Visible form fields ===');
  console.log(JSON.stringify(fields, null, 2));

  // Dump button texts.
  const buttons = await page.evaluate(() =>
    Array.from(document.querySelectorAll('button, a[role="button"], [mat-button], [mat-raised-button]'))
      .map((b) => (b.textContent || '').trim())
      .filter((t) => t && t.length < 40)
      .slice(0, 60)
  );
  console.log('=== Buttons / actions ===');
  console.log(JSON.stringify([...new Set(buttons)], null, 2));

  console.log('\nLeaving the window open for 60s for manual inspection...');
  await page.waitForTimeout(60000);
  await context.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
