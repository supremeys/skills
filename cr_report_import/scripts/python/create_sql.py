#!/usr/bin/env python3

"""
Copyright:
Copyright (c) 2021, Quectel Wireless Solutions Co., Ltd. All rights reserved.
Quectel Wireless Solutions Proprietary and Confidential.

程序说明:
    批量导入高通CR

"""

# sys lib
import json
import os
import sys
# third lib
import pandas as pd  # pip3 install pandas


_ROOT = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.dirname(__file__)))
)
sys.path.append(_ROOT)
BASEDIR = os.path.dirname(__file__)
# skill 根目录 (.github/skills/cr-report-import): sql/ 与 downloads/ 同级
SKILL_ROOT = os.path.dirname(os.path.dirname(BASEDIR))
FILENAME = os.path.basename(__file__).split(".")[0]


def normalize_datetime(value) -> str:
    """把 QPM 导出的日期格式转为 MySQL datetime 可接受格式。

    QPM 的日期形如 "2026-08-13 07:26:52Z"（UTC 带 Z 后缀），
    MySQL DATETIME 不接受该格式，这里去掉 Z 后缀并统一为
    "YYYY-MM-DD HH:MM:SS"；其它格式原样返回，空值返回空串。
    """
    s = str(value).strip()
    if not s or s.lower() == "nan":
        return ""
    # 去掉尾部 Z / z 后缀（UTC 标记）
    if s and s[-1] in "Zz":
        s = s[:-1].strip()
    # 兼容 ISO 的 T 分隔符: 2026-08-13T07:26:52 -> 2026-08-13 07:26:52
    s = s.replace("T", " ").strip()
    # 去掉尾部秒的小数部分（若有）: 07:26:52.123 -> 07:26:52
    if "." in s:
        head, _, tail = s.partition(".")
        if len(tail) >= 2 and tail[:2].isdigit():
            s = head
    return s


def esc(value) -> str:
    """转义字符串中的反斜杠和引号, 供SQL文本使用"""
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace('"', r"\"")
        .replace("'", r"\'")
    )


def load_meta(excel_path) -> dict:
    """读取下载步骤生成的同名 .meta.json (baseline / releaseDate)"""
    meta_path = os.path.splitext(excel_path)[0] + ".meta.json"
    try:
        with open(meta_path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def load_request_information(excel_path) -> dict:
    """读取 Request Information sheet(纵向 key-value)为字典"""
    try:
        ri = pd.read_excel(
            excel_path,
            engine="openpyxl",
            sheet_name="Request Information",
            header=None,
        )
    except Exception:
        return {}
    info = {}
    for _, r in ri.iterrows():
        key = str(r.iloc[0]).strip()
        if len(r) < 2 or pd.isna(r.iloc[1]):
            val = ""
        else:
            val = str(r.iloc[1]).strip()
        if key and key.lower() != "nan":
            info[key] = val
    return info


def deal_qualcomm_cr_release_info(
    excel_path, clear_sql=True, append=False
) -> bool:
    """qualcomm_cr_release_info 批量导入高通CR

    clear_sql: 是否先清理 sql/ 下历史 SQL 文件 (批量模式仅首个文件清理)
    append:    是否以追加模式写入 (批量模式除首个文件外均追加, 实现累加)
    """
    df = pd.read_excel(
        excel_path, engine="openpyxl", sheet_name="CR List"
    )
    df = df.fillna("", inplace=False)  # 将nan替换为空, 且不更新源表

    # baseline_name / published_date 取自下载步骤生成的 .meta.json
    meta = load_meta(excel_path)
    baseline_name = str(meta.get("baseline", ""))
    published_date = str(meta.get("releaseDate", ""))  # 已是 YYYY-MM-DD

    # build_tag / create_time / update_time 取自 Request Information sheet
    req_info = load_request_information(excel_path)
    build_tag = req_info.get("Release Tag", "")
    create_time = normalize_datetime(req_info.get("Requested Date", ""))
    update_time = normalize_datetime(req_info.get("Request Completed Date", ""))

    # open a file
    FILE_DIR = os.path.join(SKILL_ROOT, "sql")
    os.makedirs(FILE_DIR, exist_ok=True)
    # 生成前清理历史 SQL 文件, 保证每次执行都是全新结果
    if clear_sql:
        for name in os.listdir(FILE_DIR):
            if name.lower().endswith(".sql"):
                try:
                    os.remove(os.path.join(FILE_DIR, name))
                    print(f"removed old sql: {name}")
                except OSError:
                    pass
    FILE_NAME = os.path.join(FILE_DIR, "insert_qualcomm_cr_release_info.sql")
    mode = "a" if append else "w"
    with open(FILE_NAME, mode, encoding="UTF-8") as fp:
        for row in df.index:
            cr_id = str(df.loc[row, "CR Number"])
            print(f"deal {cr_id} ...")
            case_ids = ""  # 置空
            branch = "master"  # 默认 master
            # baseline_name / published_date / build_tag / create_time /
            # update_time 已在循环外从 meta.json 和 Request Information 取得
            image_build_id = str(df.loc[row, "Image Build Id"])
            fix_status = str(df.loc[row, "Fix Status"])
            category = str(df.loc[row, "Category"])
            blocking_severity = str(df.loc[row, "Blocking Severity"])
            subsystem = str(df.loc[row, "Subsystem"])
            functional_area = str(df.loc[row, "Functional Area"])
            title = esc(df.loc[row, "Title"])
            software_image = str(df.loc[row, "Software Image"])
            impact_category = str(df.loc[row, "Impact Category"])
            problem_description = esc(df.loc[row, "Problem Description"])
            problem_scenario = esc(df.loc[row, "Problem Scenario"])
            problem_recovery = esc(df.loc[row, "Problem Recovery"])
            problem_occurrence = esc(df.loc[row, "Problem Occurrence"])
            failure_frequency = esc(df.loc[row, "Failure Frequency"])
            scenario_likelihood = esc(df.loc[row, "Scenario Likelihood"])
            change_description = ""
            change_verification = esc(df.loc[row, "Change Verification"])
            certification_impacts = esc(df.loc[row, "Certification Impacts"])
            side_effects = esc(df.loc[row, "Side Effects"])
            related_files = esc(df.loc[row, "Affected Files"])
            commit_id = str(df.loc[row, "Commit ID"])
            vcs_project = esc(df.loc[row, "VCS Project"])
            probable_fix_availability_date = normalize_datetime(
                df.loc[row, "Probable Fix Availability Date"]
            )
            security_vulnerability = str(df.loc[row, "Security Vulnerability"])
            security_rating = str(df.loc[row, "Security Rating"])
            security_cwe = esc(df.loc[row, "Security CWE"])
            scurity_access_vector = str(df.loc[row, "Security Access Vector"])
            tag = str(df.loc[row, "Tags"])
            related_crs = str(df.loc[row, "Related Crs"])
            cve_or_android_bug = str(df.loc[row, "CVE"])
            regression = str(df.loc[row, "Regression"])
            risk_assessment = str(df.loc[row, "Risk Assessment"])
            oem_branch_specific = str(df.loc[row, "OEM Branch Specific"])
            android_bulletins_month = str(
                df.loc[row, "Gap Security Bulletin Month"]
            )
            oem_bulletins_month = str(
                df.loc[row, "OEM Security Bulletin Month"]
            )
            is_crash = str(df.loc[row, "Is Crash"])
            is_externally_reported = str(df.loc[row, "Is Externally Reported"])

            # add by jasper 20250205 新增高通处理建议字段(工单：2024122014510063)
            if security_rating == "Critical":
                recommendation = "Critical"
            elif security_rating == "High" or risk_assessment == "High":
                recommendation = "Strong"
            elif security_rating == "Medium" or risk_assessment == "Medium":
                recommendation = "Medium"
            else:
                recommendation = "General"

            # 批量导入qualcomm_cr_release_info列表
            fp.write(
                f"""
                REPLACE INTO qualcomm_cr_release_info (
                    cr_id,
                    case_ids,
                    baseline_name,
                    published_date,
                    build_tag,
                    branch,
                    image_build_id,
                    fix_status,
                    category,
                    blocking_severity,
                    subsystem,
                    functional_area,
                    title,
                    software_image,
                    impact_category,
                    problem_description,
                    problem_scenario,
                    problem_recovery,
                    problem_occurrence,
                    failure_frequency,
                    scenario_likelihood,
                    change_description,
                    change_verification,
                    certification_impacts,
                    side_effects,
                    related_files,
                    commit_id,
                    vcs_project,
                    probable_fix_availability_date,
                    security_vulnerability,
                    security_rating,
                    security_cwe,
                    scurity_access_vector,
                    tag,
                    related_crs,
                    cve_or_android_bug,
                    regression,
                    risk_assessment,
                    oem_branch_specific,
                    android_bulletins_month,
                    oem_bulletins_month,
                    is_crash,
                    is_externally_reported,
                    recommendation,
                    update_time,
                    create_time)
                VALUES (
                    '{cr_id}',
                    '{case_ids}',
                    '{baseline_name}',
                    '{published_date}',
                    '{build_tag}',
                    '{branch}',
                    '{image_build_id}',
                    '{fix_status}',
                    '{category}',
                    '{blocking_severity}',
                    '{subsystem}',
                    '{functional_area}',
                    '{title}',
                    '{software_image}',
                    '{impact_category}',
                    '{problem_description}',
                    '{problem_scenario}',
                    '{problem_recovery}',
                    '{problem_occurrence}',
                    '{failure_frequency}',
                    '{scenario_likelihood}',
                    '{change_description}',
                    '{change_verification}',
                    '{certification_impacts}',
                    '{side_effects}',
                    '{related_files}',
                    '{commit_id}',
                    '{vcs_project}',
                    '{probable_fix_availability_date}',
                    '{security_vulnerability}',
                    '{security_rating}',
                    '{security_cwe}',
                    '{scurity_access_vector}',
                    '{tag}',
                    '{related_crs}',
                    '{cve_or_android_bug}',
                    '{regression}',
                    '{risk_assessment}',
                    '{oem_branch_specific}',
                    '{android_bulletins_month}',
                    '{oem_bulletins_month}',
                    '{is_crash}',
                    '{is_externally_reported}',
                    '{recommendation}',
                    '{update_time}',
                    '{create_time}'
                );

                """
            )
    # end with

    if os.path.isfile(FILE_NAME):
        print(f"please review {FILE_NAME}")
        return True
    else:
        return False


def deal_qualcomm_cr_release_info_batch(downloads_dir) -> bool:
    """批量处理 downloads_dir 下所有 xlsx, 将全部 CR 累加写入同一个 SQL 文件"""
    xlsx_files = sorted(
        os.path.join(downloads_dir, n)
        for n in os.listdir(downloads_dir)
        if n.lower().endswith(".xlsx")
    )
    if not xlsx_files:
        print(f"no xlsx found in {downloads_dir}")
        return False
    total = len(xlsx_files)
    print(f"found {total} xlsx file(s) in {downloads_dir}")
    ok = False
    for i, xp in enumerate(xlsx_files, 1):
        print(f"[{i}/{total}] processing {os.path.basename(xp)} ...")
        try:
            # 仅首个文件清理历史 SQL 并覆盖写入, 其余追加, 实现累加到同一文件
            deal_qualcomm_cr_release_info(
                xp, clear_sql=(i == 1), append=(i > 1)
            )
            ok = True
        except Exception as exc:  # noqa: BLE001
            print(f"  !! skipped {os.path.basename(xp)} ({exc})")
    return ok


def check_step2_complete() -> None:
    """强制检查：Step 3 生成 SQL 前，Step 2（下载）必须已全部完成。

    读取 download_state.json（由 download_cycle.js 维护），若仍存在
    pending（未处理）或 failed 且 retryable（可重试）的基线，说明 Step 2
    尚未全部完成，直接报错退出，禁止生成 SQL。
    """
    state_path = os.path.join(SKILL_ROOT, "download_state.json")
    if not os.path.isfile(state_path):
        print("未找到 download_state.json，请先执行 Step 2 下载 CR 报表。")
        sys.exit(1)
    try:
        with open(state_path, "r", encoding="utf-8") as fh:
            state = json.load(fh)
    except Exception as exc:
        print(f"无法解析 download_state.json: {exc}")
        sys.exit(1)

    baselines = state.get("baselines", {})
    pending = [
        name for name, st in baselines.items()
        if st.get("status") == "pending"
    ]
    retryable_failed = [
        name for name, st in baselines.items()
        if st.get("status") == "failed" and st.get("retryable")
    ]

    if pending or retryable_failed:
        print("=" * 60)
        print("  Step 2（下载 CR 报表）尚未全部完成，禁止执行 Step 3！")
        print("=" * 60)
        if pending:
            print(f"  未处理基线 (pending): {len(pending)} 个")
            for n in pending[:10]:
                print(f"    - {n}")
            if len(pending) > 10:
                print(f"    ... 等共 {len(pending)} 个")
        if retryable_failed:
            print(f"  可重试失败基线 (retryable): {len(retryable_failed)} 个")
            for n in retryable_failed[:10]:
                print(f"    - {n}")
            if len(retryable_failed) > 10:
                print(f"    ... 等共 {len(retryable_failed)} 个")
        print("请先重复运行 `node scripts/download_cycle.js` 直至全部完成，")
        print("再执行本步骤生成 SQL。")
        sys.exit(1)
    print("Step 2 已全部完成，可以生成 SQL。")


def main(type, file) -> bool:
    # Step 3 前置检查：Step 2（下载）必须已全部完成
    check_step2_complete()
    ret = False
    if type == "qualcomm_cr_release_update":
        ret = deal_qualcomm_cr_release_info(file)
    elif type == "qualcomm_cr_release_update_batch":
        ret = deal_qualcomm_cr_release_info_batch(file)
    return ret


if __name__ == "__main__":
    if len(sys.argv) < 3 or len(sys.argv) > 3:
        print(
            f"{FILENAME}.py <type:changelist_param/system_require_list_info/system_version_info/product_function_rel/product_function_info/changelist_rn/changelist_rn_update/changelist_rn_no_need/ASR_CASE/Qualcomm_CASE/Ability_Map/qlearning_course_info/MTK_CASE/Unisoc_CASE/Eigencomm_CASE/Xinyi_CASE/Hisi_CASE/hardcode_blacklist/hardcode_whitelist/hardcode_invalid_whitelist/jira_info_difficult_level/cve_version_update/cve_current_update/cefs_check_cfg/open_source_cve_update/version_cve_rel_tmp/qualcomm_cr_release_update/automotive_cve_rel_update/quectel_cve_rel_update/mbn_check_cfg/automotive_osc_cve_rel/black_duck_osc_cve_rel/deal_mbn_base_info/deal_apn_special_config/deal_virtual_user/deal_mbn_info/deal_quectel_cve_rel_tmp> <file>"  # noqa
        )
        sys.exit(1)

    # init
    type = sys.argv[1]
    file = sys.argv[2]

    # start
    ret = main(type, file)
    if ret:
        exit_flag = 0
    else:
        exit_flag = 1

    # exit
    print(f"{ret}:{exit_flag}")
    sys.exit(exit_flag)
