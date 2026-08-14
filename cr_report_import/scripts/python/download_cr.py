#!/usr/bin/env python3
"""Download a Fixed-CR report (xlsx) from QPM for a given baseline.

Python port of scripts/download_cr.js. Runs in a single persistent browser
session (so QPM's sessionStorage-based auth stays valid) and auto-logs in with
the QPM_USER / QPM_PASS environment variables if the SSO form appears.

Flow:
    combobox "Select SP" -> searchbox = baseline -> pick baseline
    -> click the LATEST SP Build (highest -NNNNN) -> "Fixed CRs" tab
    -> "Download" -> "downloads page" -> row's #downloadExcelFixedCR -> save xlsx

Usage (PowerShell):
    $env:QPM_USER="you@quectel.com"; $env:QPM_PASS="********"
    python scripts/python/download_cr.py --baseline "MDM9206.TX.2.0"
    python scripts/python/download_cr.py --baseline "MDM9206.TX.2.0" --out ./downloads --headed

Setup:
    pip install -r scripts/python/requirements.txt
    # Uses system Chrome via channel="chrome" (no Chromium download needed).
"""
import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

START_URL = "https://qpm.qualcomm.com/#/main/software"
SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_DIR = SCRIPT_DIR.parent.parent  # .../cr-report-import
PROFILE_DIR = SKILL_DIR / "storage" / "profile"
DEFAULT_OUT = SKILL_DIR / "downloads"


def parse_args(argv):
    p = argparse.ArgumentParser(description="Download a QPM Fixed-CR report.")
    p.add_argument("--baseline", required=True, help='e.g. "MDM9206.TX.2.0"')
    p.add_argument("--out", default=str(DEFAULT_OUT), help="output directory")
    p.add_argument("--headed", action="store_true", help="show the browser window")
    p.add_argument(
        "--channel",
        default=os.environ.get("QPM_CHANNEL", "chrome"),
        help='browser channel (default "chrome")',
    )
    return p.parse_args(argv)


def auto_login(page):
    user = os.environ.get("QPM_USER")
    password = os.environ.get("QPM_PASS")

    email = page.locator("#email")
    cta = page.locator('[data-test-id="cta"]').first
    sp_combo = page.get_by_role("combobox", name="Select SP", exact=True)

    # The SSO redirect chain takes several seconds. Poll until either the login
    # form appears, the account-chooser CTA appears, or the app is already loaded.
    deadline = time.time() + 90
    while time.time() < deadline:
        # Already authenticated — the Software page is up.
        if _visible(sp_combo):
            return

        # Accept cookie banner if shown (it can block the form).
        accept = page.get_by_role("button", name=re.compile(r"^accept$", re.I)).first
        if _visible(accept):
            _click(accept)

        if _visible(email):
            if not user or not password:
                print("SSO login required but QPM_USER/QPM_PASS not set — log in manually.")
                return
            email.fill(user)
            page.locator("#PASSWORD_INPUT").fill(password)
            if _visible(cta):
                _click(cta)
            else:
                _click(page.get_by_role("button", name=re.compile(r"sign\s*in", re.I)).first)
            page.wait_for_timeout(2000)
        elif _visible(cta):
            # Account chooser / "continue" screen (no form): just proceed.
            _click(cta)
            page.wait_for_timeout(1500)
        else:
            # Still redirecting — wait and retry.
            page.wait_for_timeout(1000)


def _visible(locator):
    try:
        return locator.is_visible()
    except Exception:
        return False


def _click(locator):
    try:
        locator.click()
    except Exception:
        pass


def main(argv):
    args = parse_args(argv)

    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            str(PROFILE_DIR),
            headless=not args.headed,
            channel=args.channel,
            no_viewport=True,
            accept_downloads=True,
        )
        page = context.pages[0] if context.pages else context.new_page()
        page.set_default_timeout(60000)

        try:
            print("Opening QPM...")
            page.goto(START_URL, wait_until="domcontentloaded")
            auto_login(page)

            # Wait for the authenticated Software page (SP selector present).
            sp_combo = page.get_by_role("combobox", name="Select SP", exact=True)
            sp_combo.wait_for(timeout=120000)

            print(f"Selecting baseline: {args.baseline}")
            sp_combo.click()
            page.get_by_role("searchbox").fill(args.baseline)
            page.get_by_text(args.baseline, exact=True).first.click()

            # SP Builds look like "MDM9206.TX.2.0-00274-STD.PROD-1". There can be
            # several; pick the LATEST one (highest -NNNNN build number).
            build_re = re.compile(re.escape(args.baseline) + r"-\d+")
            build_items = page.get_by_text(build_re)
            build_items.first.wait_for(timeout=60000)
            count = build_items.count()
            best_idx, best_num = 0, -1
            num_re = re.compile(re.escape(args.baseline) + r"-(\d+)")
            for i in range(count):
                txt = _inner_text(build_items.nth(i))
                m = num_re.search(txt)
                num = int(m.group(1)) if m else -1
                if num > best_num:
                    best_num, best_idx = num, i
            chosen = _inner_text(build_items.nth(best_idx)).strip()
            print(f"Latest build: {chosen or f'(index {best_idx})'}")

            # Capture this build's Release Date (date part only, YYYY-MM-DD)
            # from the releases table BEFORE clicking (which navigates away).
            release_date = _extract_release_date(page, chosen)
            print(f"Release date: {release_date or '(not found)'}")

            build_items.nth(best_idx).click()

            print("Opening Fixed CRs and requesting download...")
            page.get_by_role("tab", name="Fixed CRs").click()
            page.get_by_role("button", name="Download").click()
            page.get_by_text("downloads page").click()

            # On the downloads page, each generated report is a row exposing
            # #downloadExcelFixedCR. Older reports may still be listed, so target
            # the row whose text matches THIS baseline — not just the first one.
            print("Waiting for the report to be ready on the downloads page...")
            report_row = (
                page.get_by_role("row")
                .filter(has_text=args.baseline)
                .filter(has=page.locator("#downloadExcelFixedCR"))
                .first
            )
            try:
                report_row.wait_for(state="visible", timeout=180000)
                download_btn = report_row.locator("#downloadExcelFixedCR")
            except Exception:
                # Fallback: no role=row match (different DOM) — first download icon.
                download_btn = page.locator("#downloadExcelFixedCR").first
                download_btn.wait_for(state="visible", timeout=180000)

            with page.expect_download(timeout=120000) as dl_info:
                download_btn.click()
            download = dl_info.value

            suggested = download.suggested_filename or f"FixedCR_{args.baseline}.xlsx"
            safe = re.sub(r"[^\w.\-]+", "_", suggested)
            dest = out_dir / safe
            download.save_as(str(dest))

            # Save the release date alongside the report so the import step can
            # use it to fill `published_date`.
            meta_path = dest.with_suffix(".meta.json")
            meta_path.write_text(
                json.dumps(
                    {
                        "baseline": args.baseline,
                        "build": chosen,
                        "releaseDate": release_date,
                        "file": dest.name,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            print(f"\nDownloaded CR report: {dest}")
            print(f"Saved release date ({release_date or 'n/a'}): {meta_path}")
        finally:
            context.close()


def _inner_text(locator):
    try:
        return locator.inner_text() or ""
    except Exception:
        return ""


def _extract_release_date(page, build_text):
    """Return the Release Date (date part only, YYYY-MM-DD) for a build row."""
    if not build_text:
        return ""
    text = ""
    row = page.get_by_role("row").filter(has_text=build_text).first
    try:
        if row.count() > 0:
            text = row.inner_text() or ""
    except Exception:
        text = ""
    if not text:
        try:
            el = page.get_by_text(build_text, exact=False).first
            text = el.locator("xpath=ancestor::tr[1]").inner_text() or ""
        except Exception:
            text = ""
    m = re.search(r"\d{4}-\d{2}-\d{2}", text)
    return m.group(0) if m else ""


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as exc:  # noqa: BLE001
        print(f"\nFailed: {exc}", file=sys.stderr)
        sys.exit(1)
