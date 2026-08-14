// @ts-check
/**
 * Shared auth/session helpers for the QPM scripts:
 *  - ensureEnvConfigured: first-run guard that prompts the user to fill .env
 *    when required credentials are missing.
 *  - promptTerminal: read a line from the terminal (used for captcha codes).
 *  - promptCaptchaIfPresent: detect a captcha / verification-code field during
 *    login and prompt the user to type the code, then fill & submit it.
 *  - profileExists / notePersistedProfile: report whether a saved browser
 *    profile already exists so callers can log "saved" vs "updated".
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ENV_PATH = path.join(__dirname, '..', '.env');

/** Read a single line from the terminal. Returns the trimmed answer. */
function promptTerminal(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (ans) => {
      rl.close();
      resolve((ans || '').trim());
    });
  });
}

/**
 * First-run guard. If any of `requiredKeys` is missing/empty in process.env,
 * print clear guidance on how to configure `.env` and exit(1).
 */
function ensureEnvConfigured(requiredKeys) {
  const missing = requiredKeys.filter(
    (k) => !process.env[k] || !String(process.env[k]).trim()
  );
  if (missing.length === 0) return;

  const hasEnvFile = fs.existsSync(ENV_PATH);
  console.error('\n============================================================');
  console.error(' 首次使用：需要先配置凭据 (.env)');
  console.error('============================================================');
  if (!hasEnvFile) {
    console.error(`未找到 .env 文件：${ENV_PATH}`);
    console.error('请创建该文件并填入以下内容（该文件已被 .gitignore，勿提交）：');
  } else {
    console.error(`.env 已存在，但缺少：${missing.join(', ')}`);
    console.error('请在该 .env 文件中补全以下内容：');
  }
  console.error('');
  for (const k of requiredKeys) console.error(`  ${k}=<你的值>`);
  console.error('');
  console.error('示例：');
  console.error('  QPM_USER=you@quectel.com');
  console.error('  QPM_PASS=your_password');
  console.error('');
  console.error('或在当前终端临时设置后重试：');
  console.error('  $env:QPM_USER="you@quectel.com"; $env:QPM_PASS="********"');
  console.error('============================================================\n');
  process.exit(1);
}

/**
 * Detect a captcha / verification-code input on the current page. If present,
 * prompt the user to type the code in the terminal, fill it in, and submit.
 * Returns true if a code was entered. Safe to call repeatedly.
 */
async function promptCaptchaIfPresent(page, opts = {}) {
  const headed = !!opts.headed;
  const captcha = page
    .locator(
      [
        'input[name*="captcha" i]',
        'input[id*="captcha" i]',
        'input[placeholder*="captcha" i]',
        'input[name*="verif" i]',
        'input[id*="verif" i]',
        'input[placeholder*="verif" i]',
        'input[name*="otp" i]',
        'input[id*="otp" i]',
        'input[autocomplete="one-time-code"]',
        'input[placeholder*="验证码"]',
        'input[name*="验证码"]',
      ].join(', ')
    )
    .first();

  const visible = await captcha.isVisible().catch(() => false);
  if (!visible) return false;

  console.log('\n>>> 登录需要输入验证码 (captcha / verification code)。');
  if (!headed) {
    console.log(
      '    当前为无头模式；若为图片验证码你可能看不到图像，建议用 --headed 重新运行以查看。'
    );
  }
  const code = await promptTerminal('    请输入验证码后按回车：');
  if (!code) return false;

  await captcha.fill(code).catch(() => {});
  // Submit: prefer the sign-in CTA, else press Enter in the field.
  const cta = page.locator('[data-test-id="cta"]').first();
  if (await cta.isVisible().catch(() => false)) {
    await cta.click().catch(() => {});
  } else {
    const signIn = page.getByRole('button', { name: /sign\s*in|登录|确定|提交/i }).first();
    if (await signIn.isVisible().catch(() => false)) {
      await signIn.click().catch(() => {});
    } else {
      await captcha.press('Enter').catch(() => {});
    }
  }
  await page.waitForTimeout(2000);
  return true;
}

/** True if a non-empty persistent browser profile already exists. */
function profileExists(profileDir) {
  try {
    return fs.existsSync(profileDir) && fs.readdirSync(profileDir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Ensure the profile dir exists and log whether the session profile was newly
 * saved (first login) or updated (reused). Call AFTER a successful login.
 */
function notePersistedProfile(profileDir, existedBefore) {
  fs.mkdirSync(profileDir, { recursive: true });
  if (existedBefore) {
    console.log(`已更新登录 profile：${profileDir}`);
  } else {
    console.log(`已保存登录 profile（首次）：${profileDir}`);
  }
}

module.exports = {
  promptTerminal,
  ensureEnvConfigured,
  promptCaptchaIfPresent,
  profileExists,
  notePersistedProfile,
};
