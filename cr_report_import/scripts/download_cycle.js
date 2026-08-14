// @ts-check
/**
 * Cycle-based CR download driver.
 *
 * **每次调用默认只下载 1 个基线**，下载完成（成功或失败）后即退出并关闭
 * 浏览器，避免一个脚本长时间驻留浏览器会话。重试通过状态文件驱动：
 *   - 第 1 轮：下载所有尚未处理的基线（pending）；
 *   - 第 2 轮：重试第 1 轮失败的基线（lastRound=1 且 retryable）；
 *   - 第 3 轮：重试第 2 轮仍失败的基线（lastRound=2 且 retryable）；
 *   - 第 4 轮：针对「report not ready / In Progress 超时」类失败额外重试一轮
 *     （lastRound=3 且错误为报表未就绪）；
 *   - 超过可重试轮次后仍失败的基线标记为永久失败（retryable=false），
 *     不再自动重试（可用 --force-retry 强制重试）。
 * 每次调用自动从状态队列中挑选下一个应下载的基线，处理完即退出；
 * 整个列表通过重复调用本脚本逐次推进（每次调用只下载 1 个基线，
 * 不允许一次调用长时间运行）。全部完成后退出码 2。
 *
 * 状态文件（默认 ./download_state.json）记录每个基线的处理状态与轮次，
 * 跨周期持久化；每次调用后同时重写 download_report.{json,txt}。
 *
 * Usage (PowerShell):
 *   $env:QPM_USER="you@quectel.com"; $env:QPM_PASS="********"
 *   node scripts/download_cycle.js                        # 下载下一个基线（每次调用 1 个）
 *   node scripts/download_cycle.js --baseline "MDM9206.TX.3.0.1"   # 指定单基线
 *   node scripts/download_cycle.js --headed --report-timeout 120
 *
 * Exit codes:
 *   0  = 本次处理成功（目标下载成功）
 *   1  = 本次处理失败（目标下载失败，留待后续轮次/下次调用重试）
 *   2  = 没有待处理的基线（全部完成，或无可重试项）
 */
require('./load_env'); // load QPM_USER/QPM_PASS from .env if present
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const {
  ensureEnvConfigured,
  profileExists,
  notePersistedProfile,
} = require('./auth_helpers');
const {
  START_URL,
  PROFILE_DIR,
  autoLogin,
  downloadOne,
} = require('./qpm_download_lib');

const DEFAULT_BASELINES = path.join(
  __dirname,
  '..',
  'downloads',
  'qualcomm_baselines.json'
);
const DEFAULT_STATE = path.join(__dirname, '..', 'download_state.json');
const DEFAULT_OUT = path.join(__dirname, '..', 'downloads');

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const args = {
    baselines: DEFAULT_BASELINES,
    out: DEFAULT_OUT,
    state: DEFAULT_STATE,
    headed: false,
    channel: process.env.QPM_CHANNEL || 'chrome',
    baseline: '',
    force: false, // 强制重下（忽略 done 状态，仅配合 --baseline）
    forceRetry: false, // 重试永久性失败（如搜不到基线）
    maxAttempts: 6, // 单个基线最大尝试次数（跨周期累计）
    pollInterval: 8, // 秒，下载页轮询间隔
    reportTimeout: 180, // 秒，单基线报表最大等待（报表生成慢, 已延长）
    inprogressGrace: 30, // 秒，In Progress 宽限期（已延长）
    buildTimeout: 12, // 秒，等待 SP Build 出现
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--baselines') args.baselines = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--state') args.state = argv[++i];
    else if (a === '--headed') args.headed = true;
    else if (a === '--channel') args.channel = argv[++i];
    else if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--force') args.force = true;
    else if (a === '--force-retry') args.forceRetry = true;
    else if (a === '--max-attempts') args.maxAttempts = parseInt(argv[++i], 10) || 5;
    else if (a === '--poll-interval') args.pollInterval = parseInt(argv[++i], 10) || 8;
    else if (a === '--report-timeout') args.reportTimeout = parseInt(argv[++i], 10) || 90;
    else if (a === '--inprogress-grace') args.inprogressGrace = parseInt(argv[++i], 10) || 15;
    else if (a === '--build-timeout') args.buildTimeout = parseInt(argv[++i], 10) || 12;
  }
  return args;
}

/** 判断错误是否为「临时性」（可后续轮次重试）而非永久性。 @param {string} msg */
function isRetryableError(msg) {
  if (!msg) return true;
  return !/baseline not found|no SP Build|status Failed, skipped|Could not locate/i.test(
    msg
  );
}

/** 判断是否为「报表未就绪」类错误（report not ready / In Progress 超时）。
 * 这类错误值得多给一轮重试——QPM 报表生成慢是常见原因, 稍后再试往往能成功。
 * @param {string} msg */
function isReportNotReadyError(msg) {
  return /report not ready|still In Progress after grace/i.test(msg || '');
}

/**
 * @param {string} file
 * @returns {string[]}
 */
function loadBaselines(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  const list = (data.baselines || [])
    .map((/** @type {any} */ b) => (typeof b === 'string' ? b : b.baseline))
    .map((/** @type {string} */ s) => (s || '').trim())
    .filter((/** @type {string} */ s) => s && s !== '/');
  return Array.from(new Set(list)); // 去重且保持顺序
}

/**
 * @param {string} file
 * @returns {any}
 */
function loadState(file) {
  if (!fs.existsSync(file)) {
    return { baselines: {}, updatedAt: '' };
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    console.error(`状态文件无法解析（${file}），将从空状态开始。`);
    return { baselines: {}, updatedAt: '' };
  }
}

/** 把基线列表中缺失的条目补为 pending。返回是否新增了条目。 @param {any} state @param {string[]} baselines */
function ensureStateEntries(state, baselines) {
  let changed = false;
  for (const b of baselines) {
    if (!state.baselines[b]) {
      state.baselines[b] = {
        status: 'pending', // pending | done | failed
        attempts: 0,
        retryable: true,
        lastRound: 0, // 0=未处理 | 1|2|3 = 最后尝试的轮次
        lastError: '',
        lastAttempt: '',
        file: '',
        build: '',
        releaseDate: '',
        downloadedAt: '',
      };
      changed = true;
    }
  }
  return changed;
}

/**
 * 按 3 轮规则挑选下一个要下载的基线：
 *   - 第 1 轮：所有 pending（尚未处理）的基线；
 *   - 第 2 轮：第 1 轮失败的（lastRound=1，或旧状态文件无轮次记录时按 lastRound=0 视为第 1 轮失败）；
 *   - 第 3 轮：第 2 轮失败的；
 * 已 done、永久失败（retryable=false，除非 --force-retry）、
 * 已达最大尝试次数的均跳过。
 * @param {any} state
 * @param {string[]} baselines
 * @param {any} args
 * @returns {{baseline: string, round: number}|null}
 */
function pickNextTarget(state, baselines, args) {
  const canRetry = (/** @type {any} */ st) =>
    st &&
    st.status === 'failed' &&
    (st.retryable || args.forceRetry) &&
    (st.attempts || 0) < args.maxAttempts;
  // 第 1 轮：pending（尚未处理）
  for (const b of baselines) {
    const st = state.baselines[b];
    if (st && st.status === 'pending') return { baseline: b, round: 1 };
  }
  // 第 2 轮：第 1 轮失败的
  for (const b of baselines) {
    const st = state.baselines[b];
    if (st && (st.lastRound || 0) <= 1 && canRetry(st)) {
      return { baseline: b, round: 2 };
    }
  }
  // 第 3 轮：第 2 轮失败的
  for (const b of baselines) {
    const st = state.baselines[b];
    if (st && (st.lastRound || 0) === 2 && canRetry(st)) {
      return { baseline: b, round: 3 };
    }
  }
  // 第 4 轮：仅针对「报表未就绪」类失败（lastRound=3 且 report not ready）
  for (const b of baselines) {
    const st = state.baselines[b];
    if (
      st &&
      (st.lastRound || 0) === 3 &&
      canRetry(st) &&
      isReportNotReadyError(st.lastError || '')
    ) {
      return { baseline: b, round: 4 };
    }
  }
  return null;
}

/** 输出单次下载的结果（中文、易于日志检索）。 @param {any} r */
function printResult(r) {
  const line = '='.repeat(56);
  console.log('\n' + line);
  console.log('  本次下载结果');
  console.log(line);
  console.log(`  基线        : ${r.baseline}`);
  console.log(`  轮次        : 第 ${r.round}/4 轮`);
  console.log(`  结果        : ${r.ok ? '✅ 成功' : '❌ 失败'}`);
  if (r.ok) {
    console.log(`  Build       : ${r.build || '(n/a)'}`);
    console.log(`  发布日      : ${r.releaseDate || '(未获取)'}`);
    console.log(`  文件        : ${r.file || '(n/a)'}`);
    console.log(`  保存至      : ${r.out || '(n/a)'}`);
  } else {
    console.log(`  原因        : ${r.error}`);
    console.log(
      `  后续        : ${r.retryable ? '留待下一轮自动重试' : '永久性失败，不再自动重试（可用 --force-retry 强制重试）'}`
    );
  }
  console.log(`  耗时        : ${r.elapsed}s`);
  console.log(
    `  总进度      : 已完成 ${r.doneCount}/${r.total}（失败 ${r.failedCount}，待处理 ${r.pendingCount}）`
  );
  console.log(line + '\n');
}

/** @param {any} args @param {any} state */
function writeState(args, state) {
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(args.state, JSON.stringify(state, null, 2));
}

/** @param {any} args @param {any} state @param {string[]} baselines */
function writeReport(args, state, baselines) {
  const succeeded = baselines.filter((/** @type {string} */ b) => state.baselines[b]?.status === 'done');
  const failed = baselines.filter((/** @type {string} */ b) => state.baselines[b]?.status === 'failed');
  const pending = baselines.filter((/** @type {string} */ b) => state.baselines[b]?.status === 'pending');

  const generatedAt = state.updatedAt || new Date().toISOString();
  const report = {
    generatedAt,
    baselinesFile: args.baselines,
    total: baselines.length,
    succeededCount: succeeded.length,
    failedCount: failed.length,
    pendingCount: pending.length,
    succeeded: succeeded
      .map((/** @type {string} */ b) => ({
        baseline: b,
        build: state.baselines[b].build,
        releaseDate: state.baselines[b].releaseDate,
        file: state.baselines[b].file,
        downloadedAt: state.baselines[b].downloadedAt,
      }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => a.baseline.localeCompare(b.baseline)),
    failed: failed
      .map((/** @type {string} */ b) => ({
        baseline: b,
        error: state.baselines[b].lastError,
        attempts: state.baselines[b].attempts,
        retryable: state.baselines[b].retryable,
        lastRound: state.baselines[b].lastRound,
        lastAttempt: state.baselines[b].lastAttempt,
      }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => a.baseline.localeCompare(b.baseline)),
    pending: pending.slice().sort(),
  };

  const reportJson = path.join(__dirname, '..', 'download_report.json');
  fs.writeFileSync(reportJson, JSON.stringify(report, null, 2));

  const lines = [];
  lines.push('CR 周期下载报表');
  lines.push(`生成时间: ${report.generatedAt}`);
  lines.push(`基线来源: ${args.baselines}`);
  lines.push(
    `总计: ${report.total}    成功: ${report.succeededCount}    失败: ${report.failedCount}    待处理: ${report.pendingCount}`
  );
  lines.push('');
  lines.push(`== 成功 (${report.succeeded.length}) ==`);
  report.succeeded.forEach((s, i) => {
    lines.push(
      `${i + 1}. ${s.baseline}  [${s.releaseDate || '无日期'}]  ${s.file || ''}`
    );
  });
  lines.push('');
  lines.push(`== 失败 (${report.failed.length}) ==`);
  report.failed.forEach((f, i) => {
    lines.push(
      `${i + 1}. ${f.baseline}  —  ${f.error}  (第 ${f.lastRound || '?'} 轮, 尝试 ${f.attempts} 次${f.retryable ? '，将自动重试' : '，永久失败'})`
    );
  });
  if (report.pending.length) {
    lines.push('');
    lines.push(`== 待处理 (${report.pending.length}) ==`);
    report.pending.forEach((/** @type {string} */ b, i) => lines.push(`${i + 1}. ${b}`));
  }
  const reportTxt = path.join(__dirname, '..', 'download_report.txt');
  fs.writeFileSync(reportTxt, lines.join('\n'), 'utf8');

  console.log(`\n报表已更新: ${reportJson}`);
  console.log(`报表已更新: ${reportTxt}`);
}

async function main() {
  const args = parseArgs(process.argv);
  const baselines = loadBaselines(args.baselines);
  const state = loadState(args.state);
  ensureStateEntries(state, baselines);

  const total = baselines.length;
  console.log(`基线总数: ${total}（来源: ${args.baselines}）`);

  // 1) 确定本次要下载的目标：--baseline 指定单基线；否则按 3 轮规则挑选下一个
  let target = { baseline: '', round: 0 };
  if (args.baseline) {
    if (!baselines.includes(args.baseline)) {
      console.warn(
        `警告: --baseline "${args.baseline}" 不在基线列表中，将直接尝试下载。`
      );
    }
    const st = state.baselines[args.baseline];
    if (st?.status === 'done' && !args.force) {
      console.log(
        `基线 "${args.baseline}" 此前已下载成功；如需重下请加 --force。`
      );
      writeReport(args, state, baselines);
      process.exit(2);
    }
    target = { baseline: args.baseline, round: st?.lastRound || 1 };
  } else {
    const picked = pickNextTarget(state, baselines, args);
    if (!picked) {
      console.log('没有待处理的基线：全部已下载完成（或无可重试项）。');
      writeReport(args, state, baselines);
      process.exit(2);
    }
    target = picked;
    console.log(`当前进度：第 ${target.round}/3 轮 → 下一个基线 "${target.baseline}"`);
  }

  // 2) 启动浏览器并登录（复用持久 profile）
  const profileExistedBefore = profileExists(PROFILE_DIR);
  if (!profileExistedBefore) {
    ensureEnvConfigured(['QPM_USER', 'QPM_PASS']);
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.mkdirSync(args.out, { recursive: true });

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: !args.headed,
    channel: args.channel,
    viewport: null,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(60000);

  console.log('Opening QPM and authenticating...');
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await autoLogin(page, { headed: args.headed });
  const spCombo = page.getByRole('combobox', { name: 'Select SP', exact: true });
  await spCombo.waitFor({ timeout: 120000 });
  notePersistedProfile(PROFILE_DIR, profileExistedBefore);
  console.log('Authenticated.\n');

  const downloadOpts = {
    pollInterval: args.pollInterval,
    reportTimeout: args.reportTimeout,
    inprogressGrace: args.inprogressGrace,
    buildTimeout: args.buildTimeout,
  };

  const doneCount = () =>
    baselines.filter((/** @type {string} */ b) => state.baselines[b]?.status === 'done').length;
  const failedCount = () =>
    baselines.filter((/** @type {string} */ b) => state.baselines[b]?.status === 'failed').length;

  /** 下载单个基线并更新状态；返回是否成功。第 3 轮后失败不再自动重试。 @param {string} name @param {number} round */
  async function tryDownload(name, round) {
    const startedAt = Date.now();
    /** @type {any} */
    const st = state.baselines[name] || {};
    const attempts = (st.attempts || 0) + 1;
    console.log(
      `\n----- 开始下载: ${name} (第 ${round}/4 轮, 第 ${attempts} 次尝试) -----`
    );
    try {
      const { dest, releaseDate, build } = await downloadOne(
        page,
        name,
        args.out,
        downloadOpts
      );
      state.baselines[name] = {
        status: 'done',
        attempts,
        retryable: true,
        lastRound: round,
        lastError: '',
        lastAttempt: new Date().toISOString(),
        file: path.basename(dest),
        build,
        releaseDate,
        downloadedAt: new Date().toISOString(),
      };
      writeState(args, state);
      printResult({
        ok: true,
        baseline: name,
        round,
        build,
        releaseDate,
        file: path.basename(dest),
        out: args.out,
        total,
        elapsed: Math.round((Date.now() - startedAt) / 1000),
        doneCount: doneCount(),
        failedCount: failedCount(),
        pendingCount: total - doneCount() - failedCount(),
      });
      return true;
    } catch (err) {
      /** @type {any} */
      const e = err;
      const msg = (e && e.message ? e.message : String(e)).trim();
      // 常规错误最多 3 轮; 「报表未就绪」类错误额外给 1 轮, 最多 4 轮
      const maxRound = isReportNotReadyError(msg) ? 4 : 3;
      const retryable = isRetryableError(msg) && round < maxRound;
      state.baselines[name] = {
        ...st,
        status: 'failed',
        attempts,
        retryable,
        lastRound: round,
        lastError: msg,
        lastAttempt: new Date().toISOString(),
      };
      writeState(args, state);
      printResult({
        ok: false,
        baseline: name,
        round,
        error: msg,
        retryable,
        total,
        elapsed: Math.round((Date.now() - startedAt) / 1000),
        doneCount: doneCount(),
        failedCount: failedCount(),
        pendingCount: total - doneCount() - failedCount(),
      });
      return false;
    }
  }

  // 3) 每次调用只下载 1 个基线（不允许 --continue 长时间运行单一脚本）
  const ok = await tryDownload(target.baseline, target.round);

  await context.close();
  writeReport(args, state, baselines);

  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('\nFailed:', err && err.message ? err.message : err);
  process.exit(1);
});
