// The browser can report requestfailed before the page delivers its abort
// observation. Keep both until the suite checks diagnostics. Only match an
// explicit abort once, for the same local read, never for a timeout or POST.
export async function observePaneReadFailures(page, baseUrl, evidence) {
  const origin = new URL(baseUrl).origin;
  const cancellations = [];
  const identities = new WeakMap();
  const { diagnostics } = evidence;
  diagnostics.cancelledReads = [];
  await page.exposeBinding("recordPaneReadAbort", ({ frame }, href, at) => {
    if (frame === page.mainFrame() && Number.isFinite(at)) cancellations.push({ href, at });
  });
  await page.addInitScript(expected => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const result = fetch(input, init);
      if (typeof input !== "string" || !init?.signal || (init.method ?? "GET") !== "GET") return result;
      const url = new URL(input, location.href);
      if (url.origin === expected && ((url.pathname === "/api/channels/inbox" && url.searchParams.get("threadId")) ||
          (["/api/channels", "/api/voice/capabilities", "/api/voice/options"].includes(url.pathname) && !url.search))) {
        result.catch(error => {
          if (error?.name === "AbortError" && init.signal.aborted && init.signal.reason?.name === "AbortError")
            void window.recordPaneReadAbort(url.href, Date.now());
        });
      }
      return result;
    };
  }, origin);
  page.on("requestfailed", request => {
    const url = new URL(request.url());
    const row = { error: request.failure()?.errorText || "unknown", path: url.pathname,
      method: request.method(), stage: evidence.stage, at: Date.now() };
    diagnostics.requestFailures.push(row);
    if (row.method === "GET" && row.error === "net::ERR_ABORTED" && url.origin === origin &&
        ["/api/channels/inbox", "/api/channels", "/api/voice/capabilities", "/api/voice/options"].includes(row.path))
      identities.set(row, url.href);
  });
  return () => {
    diagnostics.requestFailures = diagnostics.requestFailures.filter(row => {
      const href = identities.get(row);
      if (!href) return true;
      const index = cancellations.findIndex(item => item.href === href && Math.abs(item.at - row.at) <= 500);
      if (index < 0) return true;
      cancellations.splice(index, 1);
      diagnostics.cancelledReads.push(row);
      return false;
    });
  };
}
