#!/usr/bin/env python3
"""Rename column headers in a downloaded QPM Fixed-CR xlsx report.

By default it operates on the most recently downloaded report under
``cr-report-import/downloads`` and renames headers on the ``CR List`` sheet
(header row 1). The rename mapping is ``{old name: new name}`` and can be
supplied on the command line and/or loaded from a JSON file.

Examples (PowerShell):
    # Use the built-in DEFAULT_RENAME mapping, edit in place (a .bak is kept):
    python scripts/python/rename_columns.py

    # Rename specific columns on the latest file, write to a new file:
    python scripts/python/rename_columns.py `
        --rename "CR Number=CR编号" --rename "Title=标题" `
        --out ./downloads/renamed.xlsx

    # Pick a specific input file and a JSON mapping:
    python scripts/python/rename_columns.py `
        --in "./downloads/MDM9206.TX.2.0-...xlsx" --map ./mapping.json

The original Fixed-CR sheet ("CR List") has these columns:
    CR Number, Image Build Id, Fix Status, Category, Blocking Severity,
    Subsystem, Functional Area, Title, Software Image, Impact Category,
    Problem Description, Problem Scenario, Problem Recovery, Problem Occurrence,
    Failure Frequency, Scenario Likelihood, Change Description,
    Change Verification, Certification Impacts, Side Effects, Affected Files,
    Commit ID, VCS Project, Probable Fix Availability Date,
    Security Vulnerability, Security Rating, Security CWE,
    Security Access Vector, Tags, Related Crs, CVE, Regression,
    Risk Assessment, OEM Branch Specific, Gap Security Bulletin Month,
    OEM Security Bulletin Month, Is Crash, Is Externally Reported
"""
import argparse
import glob
import json
import os
import shutil
import sys
from pathlib import Path

import openpyxl

SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_DIR = SCRIPT_DIR.parent.parent  # .../cr-report-import
DOWNLOADS_DIR = SKILL_DIR / "downloads"

DEFAULT_SHEET = "CR List"
DEFAULT_HEADER_ROW = 1

# Edit this mapping to control the default renaming ({old header: new header}).
# Only headers present in the sheet are touched; others are ignored.
DEFAULT_RENAME = {
    "CR Number": "CR Number",
    "Title": "Title",
    "Fix Status": "Fix Status",
}


def latest_download():
    files = glob.glob(str(DOWNLOADS_DIR / "*.xlsx"))
    if not files:
        return None
    return max(files, key=os.path.getmtime)


def parse_args(argv):
    p = argparse.ArgumentParser(description="Rename xlsx column headers.")
    p.add_argument("--in", dest="inp", help="input xlsx (default: latest in downloads/)")
    p.add_argument("--out", help="output xlsx (default: edit input in place, keep .bak)")
    p.add_argument("--sheet", default=DEFAULT_SHEET, help=f'sheet name (default "{DEFAULT_SHEET}")')
    p.add_argument("--header-row", type=int, default=DEFAULT_HEADER_ROW,
                   help="1-based header row number (default 1)")
    p.add_argument("--rename", action="append", default=[],
                   metavar="OLD=NEW", help='rename one column; repeatable')
    p.add_argument("--map", dest="map_file", help="JSON file with {old: new} mapping")
    return p.parse_args(argv)


def build_mapping(args):
    mapping = dict(DEFAULT_RENAME)
    if args.map_file:
        with open(args.map_file, "r", encoding="utf-8") as fh:
            mapping.update(json.load(fh))
    for item in args.rename:
        if "=" not in item:
            raise SystemExit(f'Invalid --rename "{item}" (expected OLD=NEW)')
        old, new = item.split("=", 1)
        mapping[old.strip()] = new.strip()
    # Drop no-op entries (old == new) so we only report real changes.
    return {k: v for k, v in mapping.items() if k != v}


def main(argv):
    args = parse_args(argv)

    src = args.inp or latest_download()
    if not src or not os.path.isfile(src):
        raise SystemExit("No input xlsx found. Pass --in or download a report first.")

    mapping = build_mapping(args)
    if not mapping:
        print("No effective renames configured (edit DEFAULT_RENAME or pass --rename).")
        return

    wb = openpyxl.load_workbook(src)
    if args.sheet not in wb.sheetnames:
        raise SystemExit(f'Sheet "{args.sheet}" not found. Sheets: {wb.sheetnames}')
    ws = wb[args.sheet]

    changed = []
    not_found = set(mapping)
    for cell in ws[args.header_row]:
        old = cell.value
        if isinstance(old, str) and old in mapping:
            cell.value = mapping[old]
            changed.append((old, mapping[old]))
            not_found.discard(old)

    if not changed:
        print(f'No matching headers on "{args.sheet}" row {args.header_row}. Nothing changed.')
        return

    dest = args.out or src
    if not args.out:
        backup = src + ".bak"
        if not os.path.exists(backup):
            shutil.copy2(src, backup)
            print(f"Backup saved: {backup}")
    wb.save(dest)

    print(f"Sheet: {args.sheet}  (file: {os.path.basename(dest)})")
    for old, new in changed:
        print(f"  {old!r} -> {new!r}")
    if not_found:
        print("Not found (skipped): " + ", ".join(sorted(not_found)))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as exc:  # noqa: BLE001
        print(f"\nFailed: {exc}", file=sys.stderr)
        sys.exit(1)
