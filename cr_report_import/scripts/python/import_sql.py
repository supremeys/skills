#!/usr/bin/env python3

"""
Copyright:
Copyright (c) 2021, Quectel Wireless Solutions Co., Ltd. All rights reserved.
Quectel Wireless Solutions Proprietary and Confidential.

程序说明:
    将 create_sql.py 生成的 SQL 文件直接写入 MySQL 数据库（无需确认）。

流程 (Step 4 + Step 5):
    1. Step 4: 导入测试环境数据库 (MYSQL_*), 导入后自动校验;
    2. Step 5: 若测试库导入且校验成功, 且 .env 中配置了生产环境
       (MYSQL_PROD_HOST 等 5 项均非空), 则自动把同一份 SQL 再导入
       生产环境数据库, 导入后同样校验。

用法:
    import_sql.py [sql_file]            # 测试库+校验, 成功后自动导入生产库
    import_sql.py [sql_file] --test-only  # 只导入测试库并校验, 不导入生产
    import_sql.py [sql_file] --prod       # 只导入生产库并校验
    不传 sql_file 时默认使用
    sql/insert_qualcomm_cr_release_info.sql

    执行导入前会打印 SQL 文件路径 / 语句数 / 目标库 / 内容预览,
    然后直接导入, 不再要求人工确认。
"""

# sys lib
import os
import sys
# third lib
import pymysql  # pip install pymysql


BASEDIR = os.path.dirname(__file__)
# skill 根目录 (.github/skills/cr-report-import): sql/ 与 downloads/ 同级
SKILL_ROOT = os.path.dirname(os.path.dirname(BASEDIR))


def load_env() -> None:
    """无依赖地加载 skill 根目录下的 .env, 仅填充尚未设置的环境变量。"""
    env_path = os.path.join(SKILL_ROOT, ".env")
    try:
        with open(env_path, "r", encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return  # 没有 .env 文件, 跳过
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if (value.startswith('"') and value.endswith('"')) or (
            value.startswith("'") and value.endswith("'")
        ):
            value = value[1:-1]
        # 已在环境中设置的值优先, 不覆盖
        if key and os.environ.get(key) is None:
            os.environ[key] = value


load_env()

# 测试环境 MySQL 连接配置 (默认值来自 .env, 也可用同名环境变量覆盖)
DB_CONFIG = {
    "host": os.environ.get("MYSQL_HOST", ""),
    "port": int(os.environ.get("MYSQL_PORT", "3306")),
    "user": os.environ.get("MYSQL_USER", ""),
    "password": os.environ.get("MYSQL_PASSWORD", ""),
    "database": os.environ.get("MYSQL_DATABASE", ""),
    "charset": "utf8",
}

# 生产环境 MySQL 连接配置 (Step 5 使用; 全部非空才启用)
DB_PROD_CONFIG = {
    "host": os.environ.get("MYSQL_PROD_HOST", ""),
    "port": int(os.environ.get("MYSQL_PROD_PORT", "3306") or "3306"),
    "user": os.environ.get("MYSQL_PROD_USER", ""),
    "password": os.environ.get("MYSQL_PROD_PASSWORD", ""),
    "database": os.environ.get("MYSQL_PROD_DATABASE", ""),
    "charset": "utf8",
}


def prod_config_ready() -> bool:
    """生产环境配置是否齐全（5 项核心字段均非空）。"""
    return all(
        DB_PROD_CONFIG[k] for k in ("host", "user", "password", "database")
    )


def extract_cr_baseline_pairs(stmts) -> list:
    """从 REPLACE 语句中提取 (cr_id, baseline_name) 对, 用于导入后校验。

    create_sql.py 生成的语句格式固定:
        VALUES (\n            '<cr_id>',\n            '',\n            '<baseline_name>',\n    返回按出现顺序的 [(cr_id, baseline), ...]。
    """
    import re
    pairs = []
    for s in stmts:
        m = re.search(
            r"VALUES\s*\(\s*'([^']*)'\s*,\s*'[^']*'\s*,\s*'([^']*)'",
            s,
        )
        if m:
            pairs.append((m.group(1), m.group(2)))
    return pairs


def verify_after_import(conn, stmts) -> bool:
    """导入后校验：抽查 SQL 中的 (cr_id, baseline_name) 是否已入库。

    取首部 20 条 + 尾部 20 条做存在性检查（避免全量查询过慢）。
    全部存在则校验通过, 返回 True; 否则打印缺失项并返回 False。
    """
    pairs = extract_cr_baseline_pairs(stmts)
    if not pairs:
        print("无法从 SQL 中提取 (cr_id, baseline) 用于校验, 跳过校验。")
        return True
    sample = pairs[:20] + (pairs[-20:] if len(pairs) > 20 else [])
    missing = []
    try:
        with conn.cursor() as cur:
            for cr_id, baseline in sample:
                cur.execute(
                    "SELECT COUNT(*) FROM qualcomm_cr_release_info "
                    "WHERE cr_id=%s AND baseline_name=%s",
                    (cr_id, baseline),
                )
                if cur.fetchone()[0] == 0:
                    missing.append((cr_id, baseline))
    except Exception as exc:
        print(f"校验查询失败: {exc}")
        return False
    if missing:
        print(f"校验失败: {len(missing)} 条记录未入库:")
        for cr_id, baseline in missing[:5]:
            print(f"  cr_id={cr_id} baseline={baseline}")
        return False
    print(f"校验通过: 抽查 {len(sample)} 条 (cr_id, baseline) 全部入库。")
    return True


def default_sql_path() -> str:
    """默认的 SQL 文件路径"""
    return os.path.join(SKILL_ROOT, "sql",
                        "insert_qualcomm_cr_release_info.sql")


def split_sql_statements(sql_text) -> list:
    """按分号拆分 SQL 语句, 过滤空白语句。

    SQL 感知拆分：字段值里可能含有分号（如 title 中的 "resp_mod:0x220; obj 67"），
    不能简单地 split(";")。这里跟踪单引号/双引号/反引号字符串、反斜杠转义
    以及 -- 与 /* */ 注释，只在字符串与注释之外遇到分号才切分。
    """
    stmts = []
    buf = []
    i = 0
    n = len(sql_text)
    in_squote = False
    in_dquote = False
    in_backtick = False
    in_line_comment = False
    in_block_comment = False
    while i < n:
        ch = sql_text[i]
        nxt = sql_text[i + 1] if i + 1 < n else ""

        if in_line_comment:
            buf.append(ch)
            if ch == "\n":
                in_line_comment = False
            i += 1
            continue

        if in_block_comment:
            buf.append(ch)
            if ch == "*" and nxt == "/":
                buf.append("/")
                in_block_comment = False
                i += 2
            else:
                i += 1
            continue

        # 字符串内
        if in_squote:
            buf.append(ch)
            if ch == "\\" and nxt:  # 转义字符
                buf.append(nxt)
                i += 2
            elif ch == "'":
                in_squote = False
                i += 1
            else:
                i += 1
            continue

        if in_dquote:
            buf.append(ch)
            if ch == "\\" and nxt:
                buf.append(nxt)
                i += 2
            elif ch == '"':
                in_dquote = False
                i += 1
            else:
                i += 1
            continue

        if in_backtick:
            buf.append(ch)
            if ch == "`":
                in_backtick = False
            i += 1
            continue

        # 字符串外
        if ch == "'":
            in_squote = True
            buf.append(ch)
            i += 1
        elif ch == '"':
            in_dquote = True
            buf.append(ch)
            i += 1
        elif ch == "`":
            in_backtick = True
            buf.append(ch)
            i += 1
        elif ch == "-" and nxt == "-":
            in_line_comment = True
            buf.append(ch)
            buf.append(nxt)
            i += 2
        elif ch == "/" and nxt == "*":
            in_block_comment = True
            buf.append(ch)
            buf.append(nxt)
            i += 2
        elif ch == ";":
            s = "".join(buf).strip()
            if s:
                stmts.append(s)
            buf = []
            i += 1
        else:
            buf.append(ch)
            i += 1

    tail = "".join(buf).strip()
    if tail:
        stmts.append(tail)
    return stmts


def preview_before_import(sql_path, stmts, content, cfg=None) -> None:
    """执行导入前打印 SQL 信息与内容预览（仅提示，不要求确认）。"""
    if cfg is None:
        cfg = DB_CONFIG
    print("\n============================================================")
    print(" 即将把以下 SQL 导入数据库")
    print("============================================================")
    print(f"SQL 文件 : {sql_path}")
    print(f"语句数量 : {len(stmts)}")
    print(
        f"目标数据库: {cfg['host']}:{cfg['port']}/"
        f"{cfg['database']}  (user={cfg['user']})"
    )
    preview = "\n".join(content.splitlines()[:15])
    print("---- 内容预览 (前 15 行) ----")
    print(preview)
    print("-----------------------------")
    print(f"如需完整检查, 请打开: {sql_path}")


def write_sql_to_mysql(sql_path=None, assume_yes=False, target="test") -> bool:
    """将生成的 SQL 文件直接写入指定环境的 MySQL 数据库（无需确认）。

    target: "test" 使用 DB_CONFIG (MYSQL_*); "prod" 使用 DB_PROD_CONFIG (MYSQL_PROD_*)。
    导入成功后执行 verify_after_import 校验, 校验失败返回 False。
    """
    if sql_path is None:
        sql_path = default_sql_path()
    if not os.path.isfile(sql_path):
        print(f"SQL 文件不存在: {sql_path}")
        return False

    cfg = DB_PROD_CONFIG if target == "prod" else DB_CONFIG
    missing = [k for k in ("host", "user", "database") if not cfg[k]]
    if missing:
        print(f"MySQL 配置缺失 ({target}): {missing} (请补充 .env 或设置环境变量)")
        return False

    with open(sql_path, "r", encoding="utf-8") as fh:
        content = fh.read()
    stmts = split_sql_statements(content)
    if not stmts:
        print("没有可执行的 SQL 语句")
        return False

    # 打印信息与预览后直接导入（不再要求人工确认）
    preview_before_import(sql_path, stmts, content, cfg)

    conn = pymysql.connect(**cfg)
    try:
        with conn.cursor() as cur:
            for stmt in stmts:
                cur.execute(stmt)
        conn.commit()
    except Exception as exc:
        conn.rollback()
        print(f"写入失败, 已回滚: {exc}")
        return False
    finally:
        conn.close()
    print(
        f"成功写入 {len(stmts)} 条语句到 "
        f"{cfg['host']}/{cfg['database']}"
    )

    # 导入后校验
    try:
        conn2 = pymysql.connect(**cfg)
    except Exception as exc:
        print(f"校验连接失败: {exc}")
        return False
    try:
        ok = verify_after_import(conn2, stmts)
    finally:
        conn2.close()
    return ok


if __name__ == "__main__":
    # 用法:
    #   import_sql.py [sql_file]            # 测试库+校验, 成功后自动导入生产库
    #   import_sql.py [sql_file] --test-only  # 只导入测试库+校验
    #   import_sql.py [sql_file] --prod       # 只导入生产库+校验
    assume_yes = True
    sql_file = None
    test_only = False
    prod_only = False
    for a in sys.argv[1:]:
        if a in ("-y", "--yes"):
            assume_yes = True
        elif a in ("--test-only", "--test"):
            test_only = True
        elif a == "--prod":
            prod_only = True
        elif not a.startswith("-"):
            sql_file = a

    if prod_only:
        # 只导入生产环境
        if not prod_config_ready():
            print("生产环境配置不完整, 请在 .env 中填写 MYSQL_PROD_* 后重试。")
            sys.exit(1)
        ret = write_sql_to_mysql(sql_file, assume_yes=assume_yes, target="prod")
        sys.exit(0 if ret else 1)

    # Step 4: 导入测试环境并校验
    ret = write_sql_to_mysql(sql_file, assume_yes=assume_yes, target="test")
    if not ret:
        print("\nStep 4 导入测试库失败或校验未通过, 不执行 Step 5。")
        sys.exit(1)
    print("\nStep 4 导入测试库成功且校验通过。")

    # Step 5: 测试成功且生产配置齐全时, 自动导入生产环境
    if test_only:
        print("--test-only: 跳过生产环境导入 (Step 5)。")
        sys.exit(0)
    if not prod_config_ready():
        print("未配置生产环境 (MYSQL_PROD_* 不完整), 跳过 Step 5。")
        sys.exit(0)
    print("\n========== Step 5: 导入生产环境 ==========")
    ret_prod = write_sql_to_mysql(sql_file, assume_yes=assume_yes, target="prod")
    if not ret_prod:
        print("\nStep 5 导入生产库失败或校验未通过。")
        sys.exit(1)
    print("\nStep 5 导入生产库成功且校验通过。全流程完成。")
    sys.exit(0)
