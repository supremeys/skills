---
name: cr-report-import
description: 'Automate downloading CR (change request) reports from a source web page and importing/uploading them into a target web page. Use when the user asks to download a CR report, export CR data, transfer CR reports between systems, sync CR reports, or run the auto CR import workflow. Triggers: "下载CR报表", "导入CR报表", "CR报表迁移", "download CR report", "import CR report".'
argument-hint: '[baseline] (可选；省略则对全部基线运行完整的 QPM → SQL → MySQL 流水线)'
---
# CR 报表导入自动化（中文版）

自动化高通 QPM → MySQL 的 CR（变更请求）流水线：先从 Quectel DevOps 获取高通
基线列表，再从 QPM 下载每个基线的 **Fixed CR** 报表（`.xlsx`），生成一份汇总的
SQL 文件，最后导入 MySQL（带人工复核确认步骤）。

整个流程已脚本化，位于 `./scripts/` 下。请优先使用这些脚本，而不是临时写
浏览器自动化代码 —— SPA 选择器和 QPM 的各种怪癖已经处理好了。

> **⚠️ 每次执行本 skill 前（Step 0）**：先运行 `node scripts/archive_previous.js`。
> 它会将上次执行产物（`downloads/` 下的报表、download 状态文件、`sql/` 下的
> SQL 文件）打包成带日期时间的 zip 归档到 `history/` 并清除，确保每次执行都
> 从干净状态开始。详见下文「Step 0」。

## 适用场景

- 从 QPM 下载一个或多个基线的高通 Fixed-CR 报表
- 从 Quectel DevOps 刷新基线列表
- 生成汇总的 `REPLACE INTO qualcomm_cr_release_info` SQL 文件
- 将生成的 CR 数据导入 MySQL 数据库

## 流水线概览

```
Step 0: archive_previous.js（每次执行前：归档并清空旧产物）→
fetch_baselines.js  →  download_cycle.js（下载所有基线，每次调用 1 个）  →  create_sql.py (batch)  →  import_sql.py（步骤 4 测试库 + 步骤 5 生产库）
   (基线列表)                  (每基线一份 xlsx，状态持久化)        (一份 .sql 文件)             (写入 MySQL + 校验)
```

| 步骤 | 脚本 | 产出 |
| ------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 0. **归档上次产物** | `scripts/archive_previous.js`（**每次执行前必做**） | `history/cr_import_<时间戳>.zip`（旧报表/状态/SQL 归档后清除） |
| 1. 获取基线列表 | `scripts/fetch_baselines.js` | `downloads/qualcomm_baselines.json` |
| 2. 下载 CR 报表 | `scripts/download_cycle.js`（下载所有基线，每次调用 1 个） | `downloads/<build>_FixedCRs_*.xlsx`（+ `.meta.json`）、`download_state.json`、`download_report.{json,txt}` |
| 3. 生成 SQL | `scripts/python/create_sql.py qualcomm_cr_release_update_batch ./downloads` | `sql/insert_qualcomm_cr_release_info.sql` |
| 4. 导入测试库 | `scripts/python/import_sql.py` | 写入**测试库** MySQL 的行（直接导入，无需确认，导入后校验） |
| 5. 导入生产库 | `scripts/python/import_sql.py`（步骤 4 成功后自动执行） | 若配置了 `MYSQL_PROD_*` 则写入**生产库** MySQL（导入后校验） |

> 日常下载推荐使用 `download_cycle.js`（见步骤 2）。

## 目录结构

```
cr-report-import/
├─ SKILL.md                      # 本文档（英文版）
├─ SKILL_CN.md                   # 本文档（中文版）
├─ package.json                  # npm 脚本 + playwright 依赖
├─ .env                          # 本地凭据（git 忽略）— 见「配置」
├─ .gitignore
├─ downloads/                    # 生成物：基线 JSON、xlsx 报表、meta（git 忽略）
├─ sql/                          # 生成物：insert_qualcomm_cr_release_info.sql
├─ storage/profile/              # 持久化浏览器 profile / 会话（git 忽略）
├─ download_state.json           # 生成物：各基线状态队列（pending/done/failed）
├─ download_report.{json,txt}    # 生成物：每次运行的成功/失败报告
├─ history/                      # 历史归档 zip（Step 0 生成）
└─ scripts/
   ├─ archive_previous.js        # 步骤 0：归档旧产物为带日期 zip 并清空
   ├─ load_env.js                # 无依赖的 .env 加载器（Node）
   ├─ auth_helpers.js            # 环境检查、验证码提示、profile 保存（共享）
   ├─ qpm_download_lib.js        # 共享库：autoLogin + downloadOne（单基线下载）
   ├─ login.js                   # 一次性手动登录，用于建立 profile
   ├─ fetch_baselines.js         # 步骤 1：从 DevOps 抓取高通基线
   ├─ download_cycle.js          # 步骤 2：下载所有基线（每次调用 1 个，状态机驱动，3 轮重试）
   ├─ download_cr.js             # 步骤 2（单基线，每次清空 downloads/）
   ├─ 开发调试工具：discover.js / inspect.js / recorded.js   # 仅用于定位选择器
   └─ python/
      ├─ requirements.txt        # openpyxl, pandas, pymysql, playwright
      ├─ create_sql.py           # 步骤 3：xlsx → SQL（单文件或批量模式）
      ├─ import_sql.py           # 步骤 4：SQL → MySQL（带确认）
      ├─ download_cr.py          # download_cr.js 的 python 移植版（可选）
      └─ rename_columns.py       # 可选：重命名 xlsx 列头
```

## 前置条件与初始化（一次性）

```powershell
cd .github/skills/cr-report-import

# Node 依赖（Playwright 驱动浏览器；通过 channel="chrome" 使用系统 Chrome）
npm install

# Python 依赖（安装到工作区 .venv）
& ..\..\..\.venv\Scripts\python.exe -m pip install -r scripts/python/requirements.txt
```

Playwright 默认使用系统 Chrome（`channel="chrome"`），因此无需下载 Chromium。
如需要可用 `$env:QPM_CHANNEL="msedge"` 覆盖。

## 配置（`.env`）

凭据和数据库连接信息存放在 skill 根目录下 git-忽略的 `.env` 文件中。
首次使用时，脚本会检测缺失的配置项并打印指引。

```ini
# QPM（报表下载）
QPM_USER=you@quectel.com
QPM_PASS=********

# Quectel DevOps（基线列表页面）
DEVOPS_USER=you@quectel.com
DEVOPS_PASS=********

# MySQL — 测试环境（步骤 4）
MYSQL_HOST=<ip>
MYSQL_PORT=<port>
MYSQL_USER=<username>
MYSQL_PASSWORD=<password>
MYSQL_DATABASE=<database>

# MySQL — 生产环境（步骤 5；留空则跳过）
# 当 MYSQL_PROD_* 全部填写, 且步骤 4 导入成功并校验通过后,
# import_sql.py 会自动把同一份 SQL 导入生产库。
MYSQL_PROD_HOST=<生产ip>
MYSQL_PROD_PORT=<生产端口>
MYSQL_PROD_USER=<生产用户名>
MYSQL_PROD_PASSWORD=<生产密码>
MYSQL_PROD_DATABASE=<生产库名>
```

已在 shell 环境中设置的值优先于 `.env`。
切勿提交 `.env`；切勿通过非终端提示索取密钥。

## 登录与会话

QPM 脚本使用 **持久化浏览器 profile**（位于 `storage/profile/`）：
保存 cookies + localStorage + sessionStorage（QPM 将认证 token 存放在
sessionStorage 中，所以仅靠 `storageState` 不够）。

- 首次运行且无 profile 时：必须提供 `QPM_USER`/`QPM_PASS`（否则脚本打印
  `.env` 配置指引并退出）。
- `autoLogin` 会自动填写 SSO 表单。如果出现**验证码 / 校验码**，脚本会提示
  你在终端输入（图片验证码请加 `--headed` 重跑以便看到）。
- 登录成功后 profile 会自动保存/更新，后续运行直接复用。
- 手动建立或刷新会话：`node scripts/login.js`
  （会打开浏览器窗口；完成 SSO/2FA 后按回车）。

## 运行流水线

### 步骤 0 — 归档并清理上次产物（每次执行前必做）

```powershell
node scripts/archive_previous.js
```

将上一次执行产出的文件（`downloads/` 下的 xlsx 报表与 meta、根目录
`download_state.json` / `download_report.{json,txt}` / `retry_baselines.json`
状态文件、`sql/` 下的 `.sql` 文件）打包成带日期时间的 zip 归档到 `history/`
（如 `history/cr_import_20260813_150549.zip`）并删除原文件，确保每次执行
从干净状态开始。`storage/`（浏览器登录会话）不会被清理，登录态保留。
无旧产物时脚本直接提示并退出（退出码 0）。

### 步骤 1 — 获取基线列表

```powershell
node scripts/fetch_baselines.js --out ./downloads/qualcomm_baselines.json
# 首次使用加 --headed 以便观看/手动登录 DevOps SSO
```

仅保留「芯片厂商」为 Qualcomm 的行，并写出其「原厂基线」名称。

翻页等待参数（防止页面未及时刷新导致获取的基线数量不全）：
- `--page-wait <ms>` — 点击「下一页」后等待数据刷新（默认 `3000`）。
- `--settle-wait <ms>` — 每页提取前的稳定等待（默认 `1000`）。
若网格加载较慢导致漏掉部分基线，可适当调大这两个值。

### 步骤 2 — 下载全部 CR 报表（每次调用下载 1 个基线）

```powershell
node scripts/download_cycle.js
# 或指定一个基线：
node scripts/download_cycle.js --baseline "MDM9206.TX.3.0.1"
```

**步骤 2 的目标是下载列表中的全部基线。** 每次调用只下载 **1 个基线**
（自动从队列中挑选），下载完成即退出，因此不会出现长时间运行的单一脚本，
浏览器会话也不会长时间驻留。整个列表通过**每次调用脚本下载 1 个基线**、
由 `download_state.json` 状态机自动挑选下一个目标来驱动推进。**没有
`--continue` 模式**——每次调用只处理 1 个基线，然后由调用方再次调用。

重试由状态文件驱动，而不是靠一个长时间运行的进程：

1. **第 1 轮** — 下载所有尚未处理的基线（每次调用下载 1 个）。
2. **第 2 轮** — 重试第 1 轮失败的基线。
3. **第 3 轮** — 重试第 2 轮仍失败的基线。
4. **第 4 轮** — 仅针对「report not ready / In Progress 超时」类失败额外重试一轮
   （QPM 报表生成慢，稍后再试往往能成功）。
5. 超过可重试轮次后仍失败的基线标记为永久失败（retryable=false）；
   可用 `--force-retry` 强制重试。

每个基线都有较宽松的超时（`--report-timeout` 默认 180 秒、
`--inprogress-grace` 默认 30 秒），因为 QPM 报表生成较慢。未完成的
基线保留在 `download_state.json` 队列中（记录最后尝试的轮次），下次调用
自动接续（天然支持增量与断点续跑）。**步骤 3 必须等步骤 2 全部基线下载
完成后再执行。**

如需下载指定基线，传入 `--baseline "MDM9206.TX.3.0.1"`。

状态机（`download_state.json`，跨周期持久化）：

```
pending ──第 1 轮下载成功──▶ done
   │
   └──第 1 轮失败/超时──▶ failed（lastRound=1）
                              │  第 2 轮重试成功 ──▶ done
                              └──第 2 轮失败 ──▶ failed（lastRound=2）
                                                   │  第 3 轮重试成功 ──▶ done
                                                   └──第 3 轮失败 ──▶ failed（lastRound=3）
                                                                        │ 是 report not ready？
                                                                        │   是：第 4 轮重试 ──▶ done
                                                                        │   否：永久失败
                                                                        └──第 4 轮失败 ──▶ failed（retryable=false）
                                                                             （可用 --force-retry 强制重试）
```

| 选项 | 默认值 | 用途 |
| -------------------------- | -------------------------------- | ------------------------------------------- |
| `--baselines <file>`     | `downloads/qualcomm_baselines.json` | 基线列表来源 |
| `--out <dir>`            | `./downloads`                  | 输出目录 |
| `--state <file>`         | `./download_state.json`        | 各基线状态队列 |
| `--baseline <name>`      | —（自动挑选下一个）           | 按名称下载指定基线 |
| `--force`                | off                              | 配合 --baseline 强制重下已完成的基线 |
| `--force-retry`          | off                              | 重试永久性失败（如搜不到基线） |
| `--max-attempts <N>`     | 6                                | 单基线跨周期最大尝试次数 |
| `--report-timeout <s>`   | 180                              | 单基线报表最大等待时间 |
| `--inprogress-grace <s>` | 30                               | In Progress 宽限期 |
| `--build-timeout <s>`    | 12                               | 等待 SP Build 出现 |
| `--poll-interval <s>`    | 8                                | 下载页轮询间隔 |
| `--headed`               | off                              | 显示浏览器窗口（图片验证码时用） |

**退出码**：`0`=本次调用的目标下载成功；`1`=本次调用的目标下载失败
（留待后续轮次/下次调用重试）；`2`=无待处理基线（全部完成或无可重试项）。

**每次下载输出结果**：控制台打印「本次下载结果」块（基线/轮次/结果/Build/
发布日/文件/耗时/总进度），并重写 `download_report.{json,txt}` 反映全量进度；
`download_state.json` 同步更新。

> 单基线无状态清空版：`node scripts/download_cr.js --baseline "<BASELINE>"`。

### 步骤 3 — 生成汇总 SQL

```powershell
& ..\..\..\.venv\Scripts\python.exe scripts/python/create_sql.py qualcomm_cr_release_update_batch ./downloads
```

**本步骤有强制检查：只有步骤 2 全部基线下载完成后才会执行。** 脚本会先
检查 `download_state.json`——若仍有 `pending`（未处理）或 `failed` 且
`retryable`（可重试）的基线，会拒绝生成 SQL 并退出（退出码 1）。请重复运行
`node scripts/download_cycle.js` 直到步骤 2 全部完成，再执行本步骤。

读取 `downloads/` 下所有 `.xlsx`（用每个报表的 `.meta.json` 获取
`baseline_name` / `published_date`），把所有 CR 写入同一个文件
`sql/insert_qualcomm_cr_release_info.sql`（第一个文件截断写入，其余追加）。
单文件模式：`create_sql.py qualcomm_cr_release_update <file.xlsx>`。

### 步骤 4 — 导入测试库 + 校验

```powershell
& ..\..\..\.venv\Scripts\python.exe scripts/python/import_sql.py
```

把 SQL **直接导入测试库（`MYSQL_*`），无需确认**，导入后**自动校验**：
从 SQL 中抽查 40 条 `(cr_id, baseline_name)`，确认都已写入数据库表。写入前会
打印 SQL 路径、语句条数、目标数据库和预览，便于在日志中复核内容。

### 步骤 5 — 导入生产库（配置后自动执行）

步骤 4 导入成功且校验通过后，如果 `.env` 中 `MYSQL_PROD_*` 全部填写，
`import_sql.py` 会自动把同一份 SQL 导入**生产库**（导入后同样校验）。
若生产配置为空，则跳过步骤 5。

参数选项：
- `import_sql.py [sql_file]` — 导入测试库+校验，若配置了生产参数则自动导入生产库。
- `import_sql.py [sql_file] --test-only` — 只导入测试库，跳过生产库。
- `import_sql.py [sql_file] --prod` — 只导入生产库（`MYSQL_PROD_*` 不完整时报错）。

也可传入路径导入指定文件：
`import_sql.py ./sql/insert_qualcomm_cr_release_info.sql`。

## 错误处理

- **首次运行没有 `.env`**：脚本打印所需配置项后退出 —— 填写 `.env`
  （或内联设置环境变量）后重试。
- **验证码 / 校验码**：在终端提示处输入；图片验证码加 `--headed` 重跑。
- **登录/会话过期**：重新运行 `node scripts/login.js`，或直接重跑下载
  （autoLogin 会重新认证并刷新 profile）。
- **报表卡在 "In Progress"**：是服务端生成慢，不是卡死；
  `download_cycle.js` 在 `--inprogress-grace` 后跳过该基线（标记为可重试），
  后续轮次自动再试。
- **报表状态 "Failed" / 无 SP Build / 基线不在下拉框**：属于 QPM 侧的永久
  条件 —— 标记为永久失败，`download_cycle.js` 默认不再自动重试
  （可用 `--force-retry` 强制）。
- **UI 变更后找不到选择器**：使用开发调试工具
  （`discover.js` / `inspect.js`）或 `npx playwright codegen https://qpm.qualcomm.com`
  重新抓取选择器，然后更新脚本。
- **导入失败**：事务会回滚；修复原因后重跑。
- **导入后校验失败**：抽查的 `(cr_id, baseline_name)` 有缺失；重新运行导入即可（REPLACE INTO 幂等）。
- **生产配置不完整（--prod）**：在 `.env` 中填写全部 `MYSQL_PROD_*` 后重试。

## 注意事项

- 切勿通过非终端提示索取密码/token。凭据只存在于 git-忽略的 `.env`
  （或 shell 环境变量）中。
- `discover.js`、`inspect.js`、`recorded.js` 是构建选择器时的开发/调试辅助
  工具 —— 不属于生产流水线。
- `downloads/`、`storage/`、`.env` 以及 `download_report.*` / `download_state.json` /
  `retry_baselines.json` 均被 git 忽略；`history/` 同样被 git 忽略。
