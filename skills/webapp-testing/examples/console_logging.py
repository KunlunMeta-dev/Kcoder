"""Observe console activity on a loopback test page without logging raw messages."""
import argparse
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("url", help="Loopback URL of the test application")
parser.add_argument("--ready", required=True, help="CSS selector marking a completed render")
parser.add_argument("--output", type=Path, required=True, help="New path for the diagnostic summary")
args = parser.parse_args()
target = urlsplit(args.url)
if target.scheme not in ("http", "https") or target.hostname not in ("localhost", "127.0.0.1", "::1"):
    parser.error("Use the local test server URL")

counts = Counter()
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page()
        page.set_default_timeout(10000)
        page.on("console", lambda message: counts.update([message.type]))
        page.on("pageerror", lambda _: counts.update(["pageerror"]))
        page.goto(args.url, wait_until="domcontentloaded")
        page.locator(args.ready).first.wait_for(state="visible")
    finally:
        browser.close()

with args.output.open("x", encoding="utf-8") as output:
    print(f"Total events: {sum(counts.values())}", file=output)
    for kind, number in sorted(counts.items()):
        print(f"{kind}: {number}", file=output)
if counts["pageerror"] or counts["error"]:
    raise SystemExit("Page or console errors observed. Inspect the isolated test page.")
