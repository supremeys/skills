// @ts-check
/**
 * Single-session discovery: log in, then dump the authenticated Software Builds
 * DOM (fields, buttons, links, table headers) WITHOUT closing the browser, so
 * sessionStorage-based auth stays alive. Use the output to build the real
 * download selectors.
 *
 *   $env:QPM_USER="..."; $env:QPM_PASS="..."; node scripts/discover.js
 */
require('./load_env'); // load QPM_USER/QPM_PASS from .env if present
const { chromium } = require('playwright');

const LOGIN_URL = 'https://qpm.qualcomm.com/#/main/software';

function waitForEnter(prompt) {
  const readline = require('readline');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, () => { rl.close(); resolve(undefined); });
  });
}

async function dump(page, title) {
  const data = await page.evaluate(() => {
    const fields = [];
    document.querySelectorAll('input, select, textarea').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      fields.push({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        id: el.getAttribute('id') || '',
        placeholder: el.getAttribute('placeholder') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        formControlName: el.getAttribute('formcontrolname') || '',
      });
    });
    const buttons = [...new Set(
      Array.from(document.querySelectorAll('button, a'))
        .map((b) => (b.textContent || '').trim())
        .filter((t) => t && t.length < 40)
    )].slice(0, 80);
    const headers = Array.from(document.querySelectorAll('th, [role="columnheader"]'))
      .map((h) => (h.textContent || '').trim()).filter(Boolean).slice(0, 40);
    return { url: location.href, fields, buttons, headers };
  });
  console.log(`\n===== ${title} =====`);
  console.log('URL:', data.url);
  console.log('FIELDS:', JSON.stringify(data.fields, null, 2));
  console.log('BUTTONS/LINKS:', JSON.stringify(data.buttons, null, 2));
  console.log('TABLE HEADERS:', JSON.stringify(data.headers, null, 2));
}

async function main() {
  const user = process.env.QPM_USER;
  const pass = process.env.QPM_PASS;
  const channel = process.env.QPM_CHANNEL || 'chrome';

  const context = await chromium.launchPersistentContext(
    require('path').join(__dirname, '..', 'storage', 'profile'),
    { headless: false, channel, viewport: null, acceptDownloads: true }
  );
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });

  const accept = page.getByRole('button', { name: /^accept$/i }).first();
  if (await accept.isVisible().catch(() => false)) await accept.click().catch(() => {});

  if (user && pass) {
    const email = page.locator('#email');
    if (await email.isVisible().catch(() => false)) {
      await email.fill(user);
      await page.locator('#PASSWORD_INPUT').fill(pass);
      await page.getByRole('button', { name: /sign in/i }).first().click();
    }
  }

  await waitForEnter('\n>>> Log in fully (handle SSO/2FA), wait for the Software page, then press Enter... ');
  await page.waitForLoadState('networkidle').catch(() => {});

  await dump(page, 'SOFTWARE PAGE (after login)');

  await waitForEnter('\n>>> If there is a "Software Builds" view, open it manually, then press Enter to dump it... ');
  await page.waitForLoadState('networkidle').catch(() => {});
  await dump(page, 'CURRENT VIEW');

  await waitForEnter('\n>>> Press Enter to close the browser... ');
  await context.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
