---
name: webapp-testing
description: "Test a local web app or HTML file in a real browser with Playwright. Verify UI behavior, inspect the DOM, capture screenshots or diagnose console errors. 本地网页交互测试、截图与前端排错。"
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    category: development
    tags: [browser, Playwright, E2E, screenshots, DOM, 网页测试, 浏览器, 控制台]
---

# Local web application testing

Identify the user-visible action, expected outcome and authorized test target. Prefer the project's existing browser harness and fixtures. KCoder's `WebBrowser` reads text and HTML. Use an available browser automation runner for rendered JavaScript, interactions or screenshots.

## Choose a target

Resolve helper paths from the **Skill base directory** returned on activation. Set `TESTING` to that absolute path and `OUT` to a new private output directory. The Python examples require Playwright and its Chromium runtime. Adapt the selectors to the actual page.

- **Static HTML** — Use [the local file example](examples/static_html_automation.py) with a trusted test fixture. If the page needs HTTP or module loading, serve the fixture on loopback.
- **Running app** — Verify the exact origin belongs to the intended test target. Use [element discovery](examples/element_discovery.py) or [console observation](examples/console_logging.py). Leave pre-existing servers running.
- **Start an app** — Run `python3 -B "$TESTING/scripts/with_server.py" --help`. Use a free, run-owned port. The helper runs trusted shell commands in the foreground and verifies ownership of listening processes. Linux requires `/proc`. macOS requires `lsof` and `ps` and only covers foreground process groups. On Windows use the project's supported launcher. Never start detached daemons.

For a Vite project, choose a free `PORT` and set `READY` to a selector that becomes visible after the app loads. Each additional server takes its own `--server` and `--port` pair. The helper's timeout covers startup per server. Bound the browser test separately.

```bash
python3 -B "$TESTING/scripts/with_server.py" \
  --server "npm run dev -- --host 127.0.0.1 --port $PORT --strictPort" --port "$PORT" \
  -- python3 -B "$TESTING/examples/element_discovery.py" \
  "http://127.0.0.1:$PORT" --ready "$READY" --screenshot "$OUT/page.png"
```

## Verify behavior

Use an isolated browser context. Register console and page-error handlers before navigating. Wait for a meaningful visible state, such as a loaded row or enabled button. Streaming apps may never become network-idle. Prefer locators by role and accessible name. After each action assert the resulting UI or durable state. For example, reload a saved draft and check its title.

Use synthetic data. Avoid submitting real forms, exposing credentials in logs or capturing unrelated screens. After an uncertain write, check the original receipt or resulting state before retrying. Always close your own browser and release owned resources. Report the tested route, action, observed result and evidence path. Keep failed checks separate from missing dependencies.
