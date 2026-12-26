import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { KUNLUN_FIXTURE_USERNAME, startKunlunKbFixture } from "../../harness/kunlun-kb-fixture.mjs";
import { buildGatewayMobileWebManifest, writeGatewayMobileWebManifest } from "../../../mobile/scripts/gateway-mobile-web-manifest.mjs";
import { exportMobileWeb } from "../../harness/mobile-web-export.mjs";
import { repoRoot, runE2E, waitFor } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

// Server knowledge (Knowledge Hub) in the real Mobile Web build, through the real Gateway and
// Native app-server, against a loopback fake Kunlun KB. Model-independent: answers come from
// the fixture's scripted SSE. Mobile is read-only; nothing here writes to the server.

const HANDBOOK = "Engineering Handbook";

await runE2E(import.meta.url, {
  testId: "mobile-knowledge-hub-read-only-flow",
  tier: "full-integration",
  modelPolicy: "model-independent fake Kunlun KB; Mobile Web UI, Gateway routing and target adapter only",
  retainSuccessLogs: true,
}, async context => {
  const password = `kh-mobile-${randomBytes(18).toString("base64url")}`;
  context.registerSecret(password);
  const kunlun = await startKunlunKbFixture(context, { password, chatStepMs: 1500, supportsQueryRewrite: false });
  const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "mobile-knowledge-hub" });
  const configDir = context.pathInState("config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  // File-backed credentials keep the owned profile independent of any desktop keyring.
  await context.writeStateJson("config/settings.json", { credential_store: "file" });
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, "target/debug/kcoder");
  const serversFile = await context.writeStateJson("servers.json", [{
    id: "local", label: "Owned local target", runtime: "kcoder", transport: "local", command: binary, workspacePath: workspace,
  }]);
  let dist = process.env.KCODER_E2E_MOBILE_WEB_ROOT;
  if (!dist) {
    const mobileWeb = await exportMobileWeb(context, { label: "mobile-knowledge-hub-export", outputName: "mobile-web-export", deployMount: true });
    dist = mobileWeb.path;
    await writeGatewayMobileWebManifest(dist, await buildGatewayMobileWebManifest(dist, { expectedFiles: mobileWeb.bundleFiles }));
  }
  const gateway = await startGateway(context, { label: "mobile-knowledge-hub-gateway", workspace, kcoderBin: binary, auth: true, serversFile,
    env: { KCODER_CONFIG_DIR: configDir, KCODER_STUDIO_MOBILE_WEB_ROOT: dist } });
  const browser = await startChromium(context, { label: "mobile-knowledge-hub-chromium" });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "zh-CN", colorScheme: "light" });
  context.addCleanup("close Mobile Knowledge Hub page", () => page.close());
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  const visible = page.locator(':not([inert], [inert] *, [aria-hidden="true"], [aria-hidden="true"] *):visible');
  const ui = id => page.getByTestId(id).and(visible);
  const shotDir = context.pathInCase("system-chromium", "mobile-knowledge-hub");
  await mkdir(shotDir, { recursive: true });
  const shots = [];
  const shot = async name => {
    const path = join(shotDir, `${name}.png`);
    await page.screenshot({ path });
    shots.push(path);
    // Phone layouts must not scroll horizontally.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `${name}: no horizontal overflow at 390px (${overflow}px)`);
  };
  // Every RPC frame the page sends; used to prove Mobile never sends a write or a password twice.
  const sent = [];
  const sockets = [];
  await page.routeWebSocket("**/rpc*", socket => {
    const upstream = socket.connectToServer();
    sockets.push(socket);
    socket.onMessage(raw => {
      try { const frame = JSON.parse(String(raw)); if (frame.method) sent.push(frame.method); } catch { /* binary frames */ }
      upstream.send(raw);
    });
    upstream.onMessage(raw => socket.send(raw));
  });
  let completed = false;
  const failureShot = context.pathInArtifacts("mobile-knowledge-hub-failure.png");
  context.addCleanup("capture failed Mobile Knowledge Hub UI", async () => {
    if (!completed) await page.screenshot({ path: failureShot, fullPage: true }).catch(() => {});
  });
  const openHub = async () => {
    await page.goto(`${gateway.baseUrl}/mobile/knowledge-hub`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("knowledge-hub-screen").waitFor({ timeout: 120_000 });
  };
  const openHandbook = async () => {
    const kb = kunlun.knowledgeBaseByName(HANDBOOK);
    await ui(`knowledge-hub-kb-${kb.id}`).click({ timeout: 60_000 });
    await ui("knowledge-hub-kb-panel").waitFor();
  };

  // Pair Mobile with the Gateway, then use the Settings entry like a user would.
  await page.goto(`${gateway.baseUrl}/mobile/`);
  await ui("welcome-direct-connection").click({ timeout: 120_000 });
  await ui("gateway-endpoint").fill(gateway.baseUrl);
  await ui("gateway-token").fill(gateway.authToken);
  await ui("gateway-connect").click();
  await page.waitForURL(url => url.pathname.startsWith("/mobile/h/"), { timeout: 60_000 });
  await page.goto(`${gateway.baseUrl}/mobile/settings`, { waitUntil: "domcontentloaded" });
  await ui("settings-knowledge-hub").click({ timeout: 60_000 });
  await page.getByTestId("knowledge-hub-gate").waitFor({ timeout: 120_000 });
  assert.equal(await page.getByTestId("knowledge-hub-kb-list").count(), 0, "no knowledge content before signing in");
  await shot("01-gate-light");

  // Sign-in: insecure warning, one error line per class, the password cleared after submit.
  await ui("knowledge-hub-connect").click();
  await ui("knowledge-hub-login-sheet").waitFor();
  await ui("knowledge-hub-address").fill("http://192.168.1.20");
  await ui("knowledge-hub-insecure-warning").waitFor();
  await ui("knowledge-hub-address").fill("http://127.0.0.1:1");
  await ui("knowledge-hub-username").fill(KUNLUN_FIXTURE_USERNAME);
  await ui("knowledge-hub-password").fill(password);
  await ui("knowledge-hub-login-submit").click();
  await page.getByTestId("knowledge-hub-login-error-kind-unreachable").waitFor({ state: "attached", timeout: 90_000 });
  assert.equal(await ui("knowledge-hub-password").inputValue(), "", "the password leaves the form on submit");
  assert.match(await ui("knowledge-hub-login-error").innerText(), /Owned local target/, "unreachable names the runtime target");
  await shot("02-login-unreachable-light");
  await ui("knowledge-hub-address").fill(kunlun.baseUrl);
  await ui("knowledge-hub-password").fill("wrong-password-for-mobile-e2e");
  await ui("knowledge-hub-login-submit").click();
  await page.getByTestId("knowledge-hub-login-error-kind-invalidCredentials").waitFor({ state: "attached", timeout: 60_000 });
  assert.equal(kunlun.counters.loginFailures, 1);
  await ui("knowledge-hub-password").fill(password);
  await ui("knowledge-hub-login-submit").click();
  await ui("knowledge-hub-connection").waitFor({ timeout: 60_000 });
  await ui(`knowledge-hub-kb-${kunlun.knowledgeBaseByName(HANDBOOK).id}`).waitFor({ timeout: 60_000 });
  assert.equal(kunlun.counters.logins, 1);
  await shot("03-kb-list-light");

  // Documents, preview and chunks with a citation handle.
  await openHandbook();
  await ui("knowledge-hub-doc-doc-expense").waitFor({ timeout: 30_000 });
  await shot("04-documents-light");
  await ui("knowledge-hub-doc-doc-expense").click();
  await ui("knowledge-hub-preview").filter({ hasText: "500 CNY" }).waitFor({ timeout: 30_000 });
  await shot("05-preview-light");
  await ui("knowledge-hub-doc-view-chunks").click();
  await ui("knowledge-hub-chunks").filter({ hasText: "Submit expense reports" }).waitFor({ timeout: 30_000 });
  await ui("knowledge-hub-document-back").click();

  // A server upgrade after login must be discovered on opening the search test.
  kunlun.enableQueryRewrite();
  const infoReads = () => kunlun.requests.filter(entry => entry.path === "/api/v1/server/info").length;
  const beforeUpgradeCheck = infoReads();
  await ui("knowledge-hub-kb-tab-search").click();
  await ui("knowledge-hub-search-query").fill("expense receipt");
  await ui("knowledge-hub-search-mode-keyword").click();
  await ui("knowledge-hub-search-run").click();
  await ui("knowledge-hub-search-hit").first().waitFor({ timeout: 30_000 });
  assert.match(await ui("knowledge-hub-search-hit").first().innerText(), /receipt/i);
  await shot("06-search-light");

  await ui("knowledge-hub-search-query").fill("reimbursement");
  await ui("knowledge-hub-search-query-rewrite").click();
  await ui("knowledge-hub-search-run").click();
  const alternatives = ui("knowledge-hub-search-rewrites");
  await alternatives.getByText(/expense receipt/).waitFor();
  await alternatives.getByText(/purchase reports/).waitFor();
  assert.equal(infoReads(), beforeUpgradeCheck + 1, "the saved connection checks the new deployment once");
  await ui("knowledge-hub-search-hit").first().waitFor();
  await shot("06b-search-rewrite");
  await ui("knowledge-hub-search-kbs").click();
  const secondSource = ui("knowledge-hub-search-kb-kb-release");
  await secondSource.click();
  assert.equal(await secondSource.getAttribute("aria-checked"), "true");
  await ui("knowledge-hub-search-kbs").click();
  await ui("knowledge-hub-search-query").fill("receipt release");
  await ui("knowledge-hub-search-run").click();
  await ui("knowledge-hub-search-hit").filter({ hasText: HANDBOOK }).first().waitFor();
  await ui("knowledge-hub-search-hit").filter({ hasText: "Release Checklist" }).first().waitFor();

  // Q&A: streamed answer with progress, citation chips that open the cited chunk.
  await ui("knowledge-hub-kb-tab-chat").click();
  await ui("knowledge-hub-chat-input").fill("Which expenses need a receipt?");
  await ui("knowledge-hub-chat-send").click();
  await ui("knowledge-hub-chat-live").waitFor({ timeout: 30_000 });
  await ui("knowledge-hub-chat-stop").waitFor({ timeout: 30_000 });
  await shot("07-qa-streaming-light");
  await ui("knowledge-hub-chat-answer-text").filter({ hasText: "500 CNY" }).last().waitFor({ timeout: 60_000 });
  await ui("knowledge-hub-chat-live").waitFor({ state: "detached", timeout: 60_000 });
  await ui("knowledge-hub-citation-chip").first().waitFor();
  assert.ok(await ui("knowledge-hub-inline-citation").count() >= 1, "the [^1] marker renders as a citation link");
  await ui("knowledge-citation-summary").filter({ hasText: HANDBOOK }).waitFor();
  await shot("08-qa-answer-light");
  await ui("knowledge-hub-citation-chip").first().click();
  await ui("knowledge-hub-chunk-focused").filter({ hasText: "receipt" }).waitFor({ timeout: 30_000 });
  await shot("09-citation-opened-light");
  await ui("knowledge-hub-document-back").click();
  assert.equal(kunlun.counters.chats, 1);

  // Reattach: reload while an answer streams; the saved run is attached, never re-asked.
  await ui("knowledge-hub-chat-input").fill("How is travel booked?");
  await ui("knowledge-hub-chat-send").click();
  await ui("knowledge-hub-chat-stop").waitFor({ timeout: 30_000 });
  await openHub();
  await openHandbook();
  await ui("knowledge-hub-kb-tab-chat").click();
  await ui("knowledge-hub-chat-sessions").click();
  // The only saved session is the one still answering; selecting it attaches to the run.
  await ui("knowledge-hub-chat-session-sheet").getByRole("radio").first().click();
  await ui("knowledge-hub-chat-live").waitFor({ timeout: 60_000 });
  // The live answer is replaced by the saved copy once the reattached stream completes.
  await ui("knowledge-hub-chat-live").waitFor({ state: "detached", timeout: 120_000 });
  await waitFor(async () => (await ui("knowledge-hub-chat-answer-text").count()) >= 2, 30_000, "both saved answers are shown");
  assert.equal(kunlun.counters.chats, 2, "reattaching never starts another answer");
  assert.ok(sent.includes("knowledgeHub/chat/attach"), "the reloaded client attached to the running answer");

  // Dark theme of the same screens.
  await page.emulateMedia({ colorScheme: "dark" });
  await ui("knowledge-hub-chat-answer-text").first().waitFor();
  await shot("10-qa-dark");
  await ui("knowledge-hub-kb-tab-search").click();
  await ui("knowledge-hub-search-query").fill("VPN");
  await ui("knowledge-hub-search-run").click();
  await ui("knowledge-hub-search-hit").first().waitFor({ timeout: 30_000 });
  await shot("11-search-dark");
  await ui("knowledge-hub-kb-tab-documents").click();
  await ui("knowledge-hub-doc-doc-expense").waitFor({ timeout: 30_000 });
  await shot("12-documents-dark");
  await ui("knowledge-hub-kb-back").click();
  await shot("13-kb-list-dark");

  // Source switcher: details and sign-out; a signed-out connection offers password-only sign-in.
  await ui("knowledge-hub-source").click();
  await ui("knowledge-hub-source-details").click();
  await ui("knowledge-hub-connection-details").waitFor();
  await shot("14-source-switcher-dark");
  await ui("knowledge-hub-source-sign-out").click();
  await ui("knowledge-hub-gate").waitFor({ timeout: 60_000 });
  await ui("knowledge-hub-signed-out").waitFor();
  await shot("15-gate-signed-out-dark");
  await page.locator('[data-testid^="knowledge-hub-sign-in-"]').and(visible).first().click();
  await ui("knowledge-hub-relogin-hint").waitFor();
  assert.equal(await ui("knowledge-hub-address").isEditable(), false, "relogin keeps the address fixed");
  await ui("knowledge-hub-password").fill("wrong-password-for-mobile-e2e");
  await ui("knowledge-hub-login-submit").click();
  await page.getByTestId("knowledge-hub-login-error-kind-invalidCredentials").waitFor({ state: "attached", timeout: 60_000 });
  await shot("16-relogin-error-dark");
  await ui("knowledge-hub-password").fill(password);
  await ui("knowledge-hub-login-submit").click();
  await ui("knowledge-hub-connection").waitFor({ timeout: 60_000 });

  const writes = sent.filter(method => /^knowledgeHub\/(kb\/(create|update|delete)|doc\/(upload|update|delete|reparse|cancel)|chunk\/update|operation\/)/.test(method));
  assert.deepEqual(writes, [], "Mobile sends no Knowledge Hub writes");
  assert.equal(sent.filter(method => method === "knowledgeHub/account/login").length, 5, "each submit sends one sign-in");
  // The password never lands in the owned profile or Gateway state.
  const leaks = await scanForSecret(context.pathInState(""), password);
  assert.deepEqual(leaks, [], "the password is not stored anywhere in the owned state");
  assert.deepEqual(pageErrors, []);
  await context.writeArtifactJson("mobile-knowledge-hub-summary.json", {
    screenshots: shots.map(path => path.slice(shotDir.length + 1)),
    rpcMethods: [...new Set(sent.filter(method => method.startsWith("knowledgeHub/")))].sort(),
    fixture: { logins: kunlun.counters.logins, loginFailures: kunlun.counters.loginFailures, chats: kunlun.counters.chats },
    sockets: sockets.length,
  });
  completed = true;
});

async function scanForSecret(root, secret, found = [], depth = 0) {
  if (depth > 8) return found;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "mobile-web-export") continue;
      await scanForSecret(path, secret, found, depth + 1);
    } else if (entry.isFile() && (await stat(path)).size < 8 * 1024 * 1024) {
      if ((await readFile(path)).includes(secret)) found.push(path);
    }
  }
  return found;
}
