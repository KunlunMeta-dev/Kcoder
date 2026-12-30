"""Inspect an authorized local test page after its ready indicator is visible."""
import argparse
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("url", help="Loopback URL of the test application")
parser.add_argument("--ready", required=True, help="A visible CSS selector after rendering")
parser.add_argument("--screenshot", type=Path, help="New PNG path in a private test directory")
args = parser.parse_args()
target = urlsplit(args.url)
if target.scheme not in ("http", "https") or target.hostname not in ("localhost", "127.0.0.1", "::1"):
    parser.error("Use the local test server URL")

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page()
        page.set_default_timeout(10000)
        page.goto(args.url, wait_until="domcontentloaded")
        page.locator(args.ready).first.wait_for(state="visible")
        for selector in ("button", "a[href]", "input, textarea, select"):
            elements = page.locator(selector)
            print(f"{selector}: {elements.count()}")
            for node in elements.all()[:20]:
                # Do not print input values or links containing query parameters.
                label = node.get_attribute("aria-label") or node.get_attribute("name") or node.get_attribute("id")
                if not label and selector in ("button", "a[href]"):
                    label = node.inner_text().strip()
                print(f"  {str(label or '[unlabelled]')[:80]} visible={node.is_visible()}")
        if args.screenshot:
            image = page.screenshot(full_page=True)
            with args.screenshot.open("xb") as output:
                output.write(image)
    finally:
        browser.close()
