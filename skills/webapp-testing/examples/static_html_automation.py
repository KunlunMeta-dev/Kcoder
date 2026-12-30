"""Check local form behavior using an offline HTML fixture with synthetic data."""
import argparse
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("html", type=Path, help="Local fixture containing #name, #email and a submit button")
parser.add_argument("--output", required=True, type=Path, help="New private screenshot directory")
parser.add_argument("--success", required=True, help="Text shown by the fixture on successful submission")
args = parser.parse_args()
source = args.html.resolve(strict=True)
if not source.is_file():
    parser.error("Expected a local HTML file")
args.output.mkdir(mode=0o700, exist_ok=False)

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page(offline=True)
        page.set_default_timeout(10000)
        page.goto(source.as_uri(), wait_until="domcontentloaded")
        page.locator("#name").wait_for(state="visible")
        page.screenshot(path=args.output / "before.png", full_page=True)
        page.locator("#name").fill("Test User")
        page.locator("#email").fill("test@example.invalid")
        confirmation = page.get_by_text(args.success, exact=True)
        expect(confirmation).to_be_hidden()
        page.locator('button[type="submit"]').click()
        expect(confirmation).to_be_visible()
        page.screenshot(path=args.output / "after.png", full_page=True)
    finally:
        browser.close()
