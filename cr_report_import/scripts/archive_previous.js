// @ts-check
/**
 * archive_previous.js — 每次执行 skill 前的"初始化"步骤（Step 0）。
 *
 * 将上一次执行产出的文件打包成带日期的 zip 归档并清除，
 * 确保本次执行从初始状态开始：
 *   - downloads/ 下的全部下载报表（*.xlsx + *.meta.json + qualcomm_baselines.json）
 *   - 根目录的状态文件：download_state.json / download_report.json / download_report.txt / retry_baselines.json
 *   - sql/ 下的全部生成的 .sql 文件
 *
 * 归档 zip 输出到 ./history/cr_import_<YYYYMMDD_HHMMSS>.zip。
 * 打包成功后才会删除原文件；无旧产物时直接提示并退出（退出码 0）。
 *
 * 用法：
 *   node scripts/archive_previous.js
 *
 * 注意：storage/（浏览器登录会话）不会被归档或删除，保持登录态。
 */
require('./load_env'); // 保持与其它脚本一致的启动方式（无 .env 时也可运行）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HISTORY_DIR = path.join(ROOT, 'history');

/** 生成归档时间戳 YYYYMMDD_HHMMSS */
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 收集一个目录下的所有文件（递归），返回绝对路径数组 */
function collectDir(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...collectDir(full));
    else out.push(full);
  }
  return out;
}

function main() {
  // 1. 收集候选文件：downloads/ 全部文件 + 根目录状态文件 + sql/ 全部文件
  const files = [];
  files.push(...collectDir(path.join(ROOT, 'downloads')));
  for (const f of ['download_state.json', 'download_report.json', 'download_report.txt', 'retry_baselines.json']) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) files.push(p);
  }
  files.push(...collectDir(path.join(ROOT, 'sql')));

  if (files.length === 0) {
    console.log('[archive] 无旧产物需要归档，已是初始状态。');
    process.exit(0);
  }

  // 2. 生成 zip（Windows PowerShell Compress-Archive；单引号转义防注入）
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const zipPath = path.join(HISTORY_DIR, `cr_import_${stamp()}.zip`);
  const esc = (s) => s.replace(/'/g, "''");
  const psScript =
    `$ErrorActionPreference='Stop'; ` +
    `Compress-Archive -Path @('${files.map(esc).join("','")}') ` +
    `-DestinationPath '${esc(zipPath)}' -Force; ` +
    `if (-not (Test-Path '${esc(zipPath)}')) { throw 'zip was not created' }`;

  console.log(`[archive] 打包 ${files.length} 个文件 -> ${path.relative(ROOT, zipPath)}`);
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: 'inherit',
    });
  } catch (err) {
    console.error('[archive] 打包失败，未删除任何原文件，请手动处理。');
    console.error(err.message || err);
    process.exit(1);
  }

  // 3. 打包成功后删除原文件（保留 storage/ 登录会话）
  let removed = 0;
  for (const f of files) {
    try {
      fs.unlinkSync(f);
      removed++;
    } catch (err) {
      console.warn(`[archive] 无法删除 ${path.relative(ROOT, f)}: ${err.message}`);
    }
  }

  // 4. 清理空的 downloads/ sql/ 子目录（如有）
  for (const dir of [path.join(ROOT, 'downloads'), path.join(ROOT, 'sql')]) {
    const clean = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) clean(path.join(d, e.name));
      }
      if (fs.readdirSync(d).length === 0) fs.rmdirSync(d);
    };
    clean(dir);
  }

  console.log(`[archive] 完成：已归档 ${removed}/${files.length} 个文件，本次从初始状态开始。`);
}

main();
