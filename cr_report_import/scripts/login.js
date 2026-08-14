// @ts-check
/**
 * Log into QPM in a PERSISTENT browser profile so the download script can
 * reuse the session. A persistent profile keeps cookies, localStorage AND
 * sessionStorage on disk (unlike storageState, which drops sessionStorage) —
 * QPM stores its auth token in sessionStorage, so this is required.
 *
 * Credentials are read from environment variables — NEVER hardcode them:
 *   QPM_USER  e.g. taber.jiang@quectel.com
 *   QPM_PASS  your QPM password
 *
 * Usage:
 *   $env:QPM_USER="you@quectel.com"; $env:QPM_PASS="********"
 *   node scripts/login.js
 *
 * Browser selection (no chromium download required):
 *   $env:QPM_CHANNEL="chrome"   # or "msedge"; defaults to "chrome"
 *
 * A browser window opens, auto-fills the form, and waits for you to press
 * Enter once you confirm the app is logged in (handles SSO / 2FA).
 */
require('./load_env'); // load QPM_USER/QPM_PASS from .env if present
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const {
  promptCaptchaIfPresent,
  profileExists,
  notePersistedProfile,
} = require('./auth_helpers');

const LOGIN_URL = 'https://qpm.qualcomm.com/#/main/software';
const PROFILE_DIR = path.join(__dirname, '..', 'storage', 'profile');

function waitForEnter(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, () => {
      rl.close();
      resolve();
    });
  });
}

async function main() {
  // Credentials are optional. If omitted, just log in manually in the window.
  const user = process.env.QPM_USER;
  const pass = process.env.QPM_PASS;

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const profileExistedBefore = profileExists(PROFILE_DIR);

  const channel = process.env.QPM_CHANNEL || 'chrome';
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel,
    viewport: null,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });

  // Dismiss the cookie banner if present.
  const accept = page.getByRole('button', { name: /^accept$/i }).first();
  if (await accept.isVisible().catch(() => false)) {
    await accept.click().catch(() => {});
  }

  // Auto-fill the QPM sign-in form using the known selectors.
  // (#email, #PASSWORD_INPUT, "Sign in" button)
  if (user && pass) {
    try {
      const userField = page.locator('#email');
      await userField.waitFor({ timeout: 15000 });
      await userField.fill(user);

      const passField = page.locator('#PASSWORD_INPUT');
      await passField.fill(pass);

      await page.getByRole('button', { name: /sign in/i }).first().click();

      // If QPM asks for a captcha / verification code, prompt for it.
      await page.waitForTimeout(2000);
      await promptCaptchaIfPresent(page, { headed: true });
    } catch {
      console.log('Auto-login form not detected — please log in manually in the browser window.');
    }
  } else {
    console.log('No credentials provided — please log in manually in the opened browser window.');
  }

  // IMPORTANT: the hash URL is identical before/after login, so we cannot rely
  // on waitForURL. Wait for the user to confirm a successful login via Enter.
  await waitForEnter(
    '\n>>> After you SEE the QPM app fully loaded and logged in, press Enter here to save the session... '
  );

  await page.waitForLoadState('networkidle').catch(() => {});
  // Persist/refresh the profile so the download scripts can reuse the session.
  notePersistedProfile(PROFILE_DIR, profileExistedBefore);

  await context.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
