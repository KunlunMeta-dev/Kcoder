import assert from "node:assert/strict";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, toNamespacedPath } from "node:path";
import { addLocalProject, holdProjectDirectory, observeProjectConnections } from "../../harness/workbench-project.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { repoRoot, runE2E } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { closeRpcAndWait, initializeRpc, openPageGatewayRpc } from "../../harness/rpc.mjs";

const variant = process.env.KCODER_E2E_VARIANT_ID ?? "";
const measureNavigation = variant.startsWith("plugin-navigation-performance-");
const populatedNavigation = measureNavigation && /-populated(?:-|$)/.test(variant);
const rememberSecondMarket = populatedNavigation || (measureNavigation && /-markets(?:-|$)/.test(variant));

// QA: real marketplace errors during installation must retain list/detail retry controls. A real
// missing workspace must produce a removable local draft without remote archive.
// Recovery repairs only fixture files; RunContext owns and cleans every resource.
await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: "plugins-install-error-and-failed-local-draft-recovery",
  tier: "full-integration",
  modelPolicy: measureNavigation ? "one loopback response to seed a conversation before plugin navigation" : "model-independent error recovery; no model request is expected",
  retainSuccessLogs: true,
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "recovery" });
  const profile = context.pathInState("profile");
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await context.writeStateJson("profile/settings.json", {});
  await context.writeStateJson("profile/credentials.json", {});
  const model = measureNavigation ? await startApprovalModelFixture(context, {
    textOnly: true, textOnlyResponse: () => "PLUGIN_NAVIGATION_OWNED_REPLY",
  }) : null;
  const settingsFile = await context.writeStateJson("settings.json", {
    active_provider: "recovery-fixture",
    providers: { "recovery-fixture": {
      api_format: "openai_chat_completions", endpoint: model?.baseUrl ?? "http://127.0.0.1:1/v1",
      default_model: "recovery-fixture", context_window_tokens: 128000,
      output_headroom_tokens: 8192, max_output_tokens: 8192, no_proxy: true,
      ...(model ? { authentication: { mode: "none" }, discover_models: false, max_retries: 0 } : {}),
    } },
  });
  const serversFile = await context.writeStateJson("servers.json", [{
    id: "local", label: "Failure Recovery", runtime: "kcoder", transport: "local",
    command: process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, "target/debug/kcoder"), workspace, settingsFile,
  }]);
  const gateway = await startGateway(context, { workspace, serversFile, auth: true, env: { KCODER_CONFIG_DIR: profile,
    ...(process.platform === "win32" ? { KCODER_STUDIO_APP_SERVER_IDLE_MS: "800" } : {}),
  } });
  const chromium = await startChromium(context);
  const page = await chromium.newPage({ viewport: { width: 1280, height: 900 } });
  await observeProjectConnections(page, gateway);
  const navigationRequests = measureNavigation ? observePluginNavigationRequests(page) : null;
  const evidence = { stage: "login" };
  const archiveRequests = [];
  // Capture only our bounded structured diagnostic; no raw console transcript.
  const installDiagnostics = [];
  page.on("console", async message => {
    if (!message.text().startsWith("[KCoder Studio plugins] install failed")) return;
    const payload = await message.args()[1]?.jsonValue();
    installDiagnostics.push(payload);
  });
  page.on("websocket", socket => socket.on("framesent", event => {
    try {
      const frame = JSON.parse(String(event.payload));
      const method = frame.method === "runtime.tasks.archive"
        ? frame.method
        : frame.method === "local_executor_request" && frame.params?.method === "runtime.tasks.archive"
          ? frame.params.method
          : null;
      if (method) archiveRequests.push({ method, id: String(frame.id ?? "") });
    } catch { /* Only method identity is retained; never raw frame bodies. */ }
  }));
  const draftWorkspace = process.platform === "win32" ? context.pathInState("unopened-project") : workspace;
  let workspaceMoved = false;
  try {
    await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/login")), page.locator('button[type="submit"]').click()]);
    await page.getByTestId("desktop-sidebar").waitFor({ timeout: 60000 });
    if (model) {
      evidence.stage = "plugin-navigation-performance";
      return await measurePluginPageNavigation(context, page, model, navigationRequests, { gateway, workspace });
    }

    evidence.stage = "marketplace-fixture";
    const source = context.pathInState("marketplace");
    await mkdir(source, { recursive: true });
    const manifest = resolve(source, "plugins/demo/.claude-plugin/plugin.json");
    const validManifest = JSON.stringify({ name: "workspace-automation-toolkit", version: "1.0.0", description: "Recovery fixture plugin", skills: "./skills", interface: { logo: "./icon.svg" } });
    await mkdir(resolve(source, ".claude-plugin"), { recursive: true });
    await mkdir(resolve(source, "plugins/demo/.claude-plugin"), { recursive: true });
    await mkdir(resolve(source, "plugins/demo/skills/demo"), { recursive: true });
    await writeFile(resolve(source, ".claude-plugin/marketplace.json"), JSON.stringify({
      name: "recovery-market", owner: { name: "Fixture" },
      plugins: [{ name: "workspace-automation-toolkit", source: "./plugins/demo", description: "Recovery fixture plugin" }, { name: "unsupported", source: { source: "unsupported-fixture" } }],
    }));
    await writeFile(resolve(source, "plugins/demo/icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12" fill="black"/></svg>');
    await writeFile(manifest, validManifest);
    await writeFile(resolve(source, "plugins/demo/skills/demo/SKILL.md"), "---\nname: recovery-demo\ndescription: Owned inert catalog fixture\n---\nSynthetic skill content for marketplace availability.\n");
    await page.getByTestId("plugins-button").click();
    await page.getByTestId("plugins-workspace").waitFor({ timeout: 30000 });
    const sourceSwitcher = page.getByTestId("plugins-marketplace-source-switcher");
    const manageMarketplaces = sourceSwitcher.getByTestId("plugins-manage-marketplaces-button");
    const addMarketplace = sourceSwitcher.getByTestId("plugins-add-marketplace-button");
    const marketplaceAddName = await addMarketplace.getAttribute("aria-label");
    const marketplaceAddTitle = await addMarketplace.getAttribute("title");
    assert.ok(["添加插件市场", "Add marketplace"].includes(marketplaceAddName),
      `the add control must expose a localized accessible name, got: ${marketplaceAddName}`);
    assert.equal(marketplaceAddTitle, marketplaceAddName,
      "the add control tooltip must use the same localized copy as its accessible name");
    assert.equal(await sourceSwitcher.getByRole("button", { name: marketplaceAddName, exact: true }).count(), 1,
      "the add control must be discoverable by its accessible name");

    await manageMarketplaces.waitFor({ state: "visible", timeout: 30000 });
    assert.equal(await manageMarketplaces.isEnabled(), true, "the preceding marketplace control must be keyboard-focusable");
    assert.equal(await addMarketplace.isEnabled(), true, "the add control must remain enabled for keyboard navigation");
    await manageMarketplaces.focus();
    const managerFocused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
    assert.equal(managerFocused, "plugins-manage-marketplaces-button",
      "the preceding marketplace control must receive focus before the Tab check");
    await page.keyboard.press("Tab");
    const focusedControl = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
    assert.equal(focusedControl, "plugins-add-marketplace-button",
      "keyboard Tab navigation from the marketplace manager button must reach the adjacent add control");
    await page.keyboard.press("Enter");
    const addMenu = page.getByTestId("plugins-add-marketplace-menu");
    await addMenu.waitFor({ state: "visible", timeout: 10000 });
    await addMenu.getByTestId("plugins-add-custom-marketplace-button").waitFor({ state: "visible" });
    await addMarketplace.click();
    await addMenu.waitFor({ state: "hidden", timeout: 10000 });
    await addMarketplace.click();
    await addMenu.waitFor({ state: "visible", timeout: 10000 });
    await addMenu.getByTestId("plugins-add-custom-marketplace-button").click();
    await page.getByTestId("plugins-marketplace-config-dialog").waitFor({ state: "visible", timeout: 10000 });
    evidence.marketplaceAddControl = {
      accessibleName: marketplaceAddName,
      title: marketplaceAddTitle,
      managerFocused: managerFocused === "plugins-manage-marketplaces-button",
      keyboardTabFocusableAfterManage: focusedControl === "plugins-add-marketplace-button",
      keyboardEnterOpensMenu: true,
      pointerClickOpensMenu: true,
      customMarketplaceOpensDialog: true,
    };
    await page.getByTestId("plugins-marketplace-browse-directory").click();
    await page.getByTestId("device-folder-path-input").fill(`${dirname(source)}/`);
    await page.getByTestId("device-folder-path-input").press("Enter");
    await page.getByTestId("device-folder-entry-button").filter({ hasText: /^marketplace$/ }).click();
    await page.getByTestId("confirm-device-folder-picker-button").click();
    assert.equal(resolve(await page.getByTestId("plugins-marketplace-path-input").inputValue()), source);
    const includesPath = (paths, expected) => paths.some(item => toNamespacedPath(item) === toNamespacedPath(expected));
    const trust = page.getByTestId("plugins-marketplace-trust-directory");
    assert.equal(await trust.isChecked(), false);
    await trust.check();
    await page.getByTestId("plugins-marketplace-path-input").fill(source + "-changed");
    assert.equal(await trust.isChecked(), false, "changing the directory clears consent");
    await page.getByTestId("plugins-marketplace-path-input").fill(source);
    await trust.check();
    await page.getByTestId("plugins-marketplace-proxy-input").fill("invalid-proxy");
    await page.getByTestId("plugins-marketplace-save-button").click();
    await page.getByText(/插件代理地址无效/).waitFor();
    await page.getByTestId("plugins-marketplace-proxy-input").fill("");

    await page.getByTestId("plugins-marketplace-save-button").click();
    await page.getByTestId("plugins-marketplace-config-dialog").waitFor({ state: "detached", timeout: 30000 });
    const trustState = JSON.parse(await readFile(resolve(profile, "trusted-folders.json"), "utf8"));
    assert.ok(includesPath(trustState.trusted, source), "consent persists on the selected runtime target");
    assert.equal(includesPath(trustState.trusted, workspace), false, "consent must not trust the workspace ancestor");
    await page.getByTestId("plugin-marketplace-diagnostics").waitFor();
    const install = page.getByTestId("plugin-marketplace-install-workspace-automation-toolkit@recovery-market");
    await install.waitFor({ timeout: 30000 });
    const installTarget = page.getByTestId("plugins-install-target");
    await installTarget.waitFor({ timeout: 30000 });
    await installTarget.locator("summary").click();
    const installTargetText = (await installTarget.innerText()).replace(/\s+/g, " ").trim();
    assert.ok(installTargetText.includes("local"), `the fixture must display its owned target: ${installTargetText}`);
    assert.ok(installTargetText.replaceAll("\\", "/").includes(workspace.replaceAll("\\", "/")), `the fixture must display its owned workspace: ${installTargetText}`);
    const manageEntry = page.getByTestId("plugins-manage-button");
    await manageEntry.waitFor({ state: "visible", timeout: 30000 });
    assert.equal(await manageEntry.isEnabled(), true, "the marketplace must expose its existing management entry");
    assert.equal(await install.isEnabled(), true, "the owned catalog item must be available to install before it is installed");
    const itemRow = page.getByTestId("plugin-marketplace-row-workspace-automation-toolkit@recovery-market");
    const itemRowText = (await itemRow.innerText()).replace(/\s+/g, " ").trim();
    assert.ok(itemRowText.includes("Recovery fixture plugin"), "the owned catalog item must show its fixture description");
    assert.match((await install.innerText()).trim(), /安装|Install/i, "the item must present its available install state");
    evidence.catalog = { target: "local", workspace, itemId: "workspace-automation-toolkit@recovery-market",
      itemState: "available", installLabel: (await install.innerText()).trim(), descriptionVisible: true,
      managementEntryVisible: await manageEntry.isVisible() };

    evidence.stage = "trust-management";
    await manageEntry.click();
    await page.getByTestId("plugin-management-page").waitFor({ timeout: 30000 });
    await page.getByTestId("plugins-trust-manage-button").click();
    const trustRow = page.getByTestId("plugin-trust-entry").filter({ hasText: source });
    await trustRow.getByTestId("plugin-trust-revoke").click();
    assert.equal(includesPath(JSON.parse(await readFile(resolve(profile, "trusted-folders.json"), "utf8")).trusted, source), true, "opening confirmation must not mutate trust");
    await page.getByTestId("plugin-trust-apply").click();
    await trustRow.getByTestId("plugin-trust-trust").waitFor();
    const revoked = JSON.parse(await readFile(resolve(profile, "trusted-folders.json"), "utf8"));
    assert.equal(includesPath(revoked.trusted, source), false);
    assert.ok(includesPath(revoked.revoked_defaults, source));
    await trustRow.getByTestId("plugin-trust-trust").click();
    await page.getByTestId("plugin-trust-apply").click();
    await trustRow.getByTestId("plugin-trust-revoke").waitFor();
    assert.ok(includesPath(JSON.parse(await readFile(resolve(profile, "trusted-folders.json"), "utf8")).trusted, source));
    await page.getByTestId("plugins-trust-manage-button").click();
    await page.getByTestId("plugin-management-page").getByRole("button", { name: /返回|Back/ }).click();
    await page.getByTestId("plugins-workspace").waitFor({ timeout: 30000 });

    evidence.stage = "original-plugin-icon";
    const icon = page.getByTestId("plugin-marketplace-row-workspace-automation-toolkit@recovery-market").locator("img");
    await icon.waitFor({ timeout: 30000 });
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-testid="plugin-marketplace-row-workspace-automation-toolkit@recovery-market"] img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert.match(await icon.getAttribute("src"), /^data:image\/svg\+xml;base64,/);

    evidence.stage = "list-install-error";
    await writeFile(manifest, "{ invalid fixture manifest");
    await install.focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("plugin-marketplace-action-error").waitFor({ timeout: 30000 });
    assert.equal(await page.getByTestId("plugin-detail-back-button").count(), 0, "nested Enter must not open the detail");
    assert.equal(await install.isEnabled(), true, "failed installation must leave retry available");
    evidence.listError = await page.getByTestId("plugin-marketplace-action-error").innerText();
    assert.match(evidence.listError, /操作失败，详情见诊断信息/);
    await page.waitForTimeout(100);
    assert.deepEqual(installDiagnostics, [{ failureCode: "unknown", phase: "plugin-install", retryable: false }]);
    evidence.diagnostic = installDiagnostics[0];
    await page.getByTestId("plugin-marketplace-dismiss-error").click();
    assert.equal(await page.getByTestId("plugin-marketplace-action-error").count(), 0);

    evidence.stage = "detail-install-error";
    await itemRow.getByRole("heading", { name: "workspace-automation-toolkit", exact: true }).click();
    await page.getByTestId("plugin-detail-back-button").waitFor({ timeout: 30000 });
    const detailInstall = page.locator('[data-testid^="plugin-detail-toggle-"]');
    await detailInstall.click();
    await page.getByTestId("plugin-detail-action-error").waitFor({ timeout: 30000 });
    evidence.detailError = await page.getByTestId("plugin-detail-action-error").innerText();
    await page.screenshot({ path: context.pathInArtifacts("plugin-install-error.png") });
    await writeFile(manifest, validManifest);
    await page.getByTestId("plugin-detail-dismiss-error").click();
    await detailInstall.click();
    await page.getByRole("button", { name: "在对话中试用", exact: true }).waitFor({ timeout: 30000 });
    assert.equal(await page.getByTestId("plugin-detail-action-error").count(), 0);
    await page.getByTestId("plugin-detail-back-button").click();
    await page.getByTestId("plugins-installed-strip-item-workspace-automation-toolkit@recovery-market").waitFor({ timeout: 30000 });
    const installed = page.getByTestId("plugins-installed-strip-item-workspace-automation-toolkit@recovery-market");
    const widths = await installed.evaluate(async item => {
      await document.fonts.ready;
      const name = item.querySelector('span.truncate');
      return { available: name.clientWidth, required: name.scrollWidth, strip: item.parentElement.clientWidth };
    });
    assert.ok(widths.strip > 360 && widths.available >= widths.required, JSON.stringify(widths));

    evidence.stage = "failed-draft";
    await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await page.getByTestId("desktop-sidebar").waitFor({ timeout: 60000 });
    let project = page.locator('[data-testid="project-item"]:visible').filter({ hasText: "Failure Recovery" }).first();
    if (draftWorkspace !== workspace) {
      await mkdir(draftWorkspace);
      project = await addLocalProject(page, draftWorkspace, "Draft recovery project");
    }
    await project.hover();
    await project.getByTestId("project-new-conversation-button").click();
    await page.getByTestId("chat-message-input").click();
    await page.keyboard.insertText("Fixture draft must fail before thread creation.");
    await holdProjectDirectory(page, draftWorkspace, context.abortSignal);
    workspaceMoved = true;
    await page.getByTestId("send-message-button").click();
    const draftError = page.locator('[data-testid^="runtime-task-creation-error-"]').first();
    await draftError.waitFor({ timeout: 60000 });
    evidence.draftError = await draftError.innerText();
    const taskId = (await draftError.getAttribute("data-testid")).slice("runtime-task-creation-error-".length);
    assert.equal(taskId.includes(":"), false, "fixture must fail before a backend task is allocated");
    const remove = page.getByTestId(`runtime-local-task-archive-${taskId}`);
    assert.equal(await remove.getAttribute("aria-label"), "移除失败任务");
    assert.equal(await remove.isEnabled(), true);
    await page.screenshot({ path: context.pathInArtifacts("failed-draft-visible.png") });
    await page.getByTestId(`runtime-local-task-time-${taskId}`).hover();
    await remove.click();
    await draftError.waitFor({ state: "detached", timeout: 10000 });
    assert.equal(await page.locator('[data-testid^="runtime-local-task-archive-toast-"]').count(), 0);
    assert.deepEqual(archiveRequests, [], "removing the failed local draft must not send runtime.tasks.archive through the owned Gateway socket");
    await rename(`${draftWorkspace}.held`, draftWorkspace);
    workspaceMoved = false;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("desktop-sidebar").waitFor({ timeout: 60000 });
    assert.equal(await page.locator('[data-testid^="runtime-task-creation-error-"]').count(), 0);
    evidence.stage = "passed";
    await context.writeArtifactJson("checks.json", { ...evidence, archiveRequests });
    return { pluginRowRetry: true, pluginDetailRetry: true, localDraftRemovedWithoutArchive: true,
      ownedCatalogTargetAndItemState: true, managementEntryVisible: true };
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts(`failure-${evidence.stage}.png`) }).catch(() => {});
    await context.writeArtifactJson("checks.json", { ...evidence, failure: error.message });
    throw error;
  } finally {
    if (workspaceMoved) await rename(`${draftWorkspace}.held`, draftWorkspace);
    await page.close();
  }
});

function observePluginNavigationRequests(page) {
  let phase;
  page.on("request", request => {
    if (!phase) return;
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) phase.documentRequests++;
    if (request.resourceType() === "script") phase.scriptRequests++;
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return;
    phase.http[path] = (phase.http[path] ?? 0) + 1;
  });
  page.on("websocket", socket => {
    const pending = new Map();
    socket.on("framesent", ({ payload }) => {
      if (!phase) return;
      try {
        const wire = JSON.parse(String(payload));
        const method = wire.params?.method ?? wire.method;
        if (typeof method !== "string" || !/^[a-z0-9_./-]{1,128}$/i.test(method)) return;
        phase.rpc[method] = (phase.rpc[method] ?? 0) + 1;
        if (wire.id !== undefined && /^(plugin|marketplace)\//.test(method))
          pending.set(wire.id, { phase, method, started: performance.now() });
      } catch { /* Request bodies and headers are outside the measurement. */ }
    });
    socket.on("framereceived", ({ payload }) => {
      if (!pending.size) return;
      try {
        const frame = JSON.parse(String(payload));
        const record = pending.get(frame.id);
        if (!record) return;
        pending.delete(frame.id);
        record.phase.rpcSamples.push({ method: record.method, elapsedMs: performance.now() - record.started,
          responseOk: Object.hasOwn(frame, "result") && !Object.hasOwn(frame, "error") });
      } catch { /* Only transport timing and outcome are retained. */ }
    });
  });
  return {
    start(name) { return phase = { name, documentRequests: 0, scriptRequests: 0, rpc: {}, rpcSamples: [], http: {} }; },
    stop() { phase = null; },
  };
}

async function seedPluginNavigation(context, page, gateway, workspace) {
  const rpc = await openPageGatewayRpc(context, page, gateway, "owned-navigation-seed");
  const makePlugin = async (root, name, skills = 0) => {
    await mkdir(resolve(root, ".claude-plugin"), { recursive: true, mode: 0o700 });
    await writeFile(resolve(root, ".claude-plugin/plugin.json"), JSON.stringify({
      name, version: "1.0.0", description: "Owned plugin navigation fixture", ...(skills ? { skills: "./skills" } : {}),
    }));
    for (let index = 0; index < skills; index++) {
      const label = `${name}-skill-${index}`;
      const directory = resolve(root, "skills", label);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(resolve(directory, "SKILL.md"), `---\nname: ${label}\ndescription: Owned navigation fixture\n---\nSynthetic content.\n`);
    }
  };
  try {
    await initializeRpc(rpc, "owned-navigation-seed");
    for (const suffix of ["a", "b"]) {
      const name = `navigation-market-${suffix}`;
      const plugin = `navigation-addon-${suffix}`;
      const source = resolve(workspace, "owned-navigation", name);
      await mkdir(resolve(source, ".claude-plugin"), { recursive: true, mode: 0o700 });
      await writeFile(resolve(source, ".claude-plugin/marketplace.json"), JSON.stringify({
        name, owner: { name: "Owned fixture" }, plugins: [{ name: plugin, source: `./plugins/${plugin}` }],
      }));
      await makePlugin(resolve(source, "plugins", plugin), plugin, 1);
      const added = await rpc.request("marketplace/add", { source, trustSourceDirectory: true });
      assert.equal(added.marketplaceName, name);
    }
    if (populatedNavigation) {
      for (let index = 0; index < 12; index++) {
        const name = `navigation-installed-${String(index).padStart(2, "0")}`;
        const path = resolve(workspace, "owned-navigation", "installed-fixtures", name);
        await makePlugin(path, name, 12);
        assert.ok((await rpc.request("plugin/install", { path })).plugin?.id);
      }
    }
    const before = await rpc.request("plugin/list", { all: true });
    const installed = before.plugins.filter(plugin => plugin.id.startsWith("navigation-installed-"));
    assert.equal(installed.length, populatedNavigation ? 12 : 0);
    const skillCounts = installed.map(plugin => plugin.components.filter(component => component.kind === "skill").length);
    assert.ok(skillCounts.every(count => count === 12));
    return { installedFixturePlugins: installed.length, skillsPerFixture: populatedNavigation ? 12 : 0,
      installedFixtureSkills: skillCounts.reduce((total, count) => total + count, 0) };
  } finally {
    await closeRpcAndWait(rpc, "owned-navigation-seed");
  }
}

async function measurePluginPageNavigation(context, page, model, requests, { gateway, workspace }) {
  const reply = page.getByText("PLUGIN_NAVIGATION_OWNED_REPLY", { exact: true });
  const project = page.getByTestId("project-item").filter({ hasText: "Failure Recovery" }).first();
  await project.hover();
  await project.getByTestId("project-new-conversation-button").click();
  await page.getByTestId("chat-message-input").click();
  await page.keyboard.insertText("PLUGIN_NAVIGATION_OWNED_CONVERSATION");
  await page.getByTestId("send-message-button").click();
  await reply.waitFor({ timeout: 30_000 });
  const taskId = new URL(page.url()).searchParams.get("taskId");
  assert.ok(taskId, "a real conversation must be ready before measuring plugin navigation");

  const rememberedMarket = rememberSecondMarket ? {
    ...(await seedPluginNavigation(context, page, gateway, workspace)), label: "navigation-market-b",
    row: "plugin-marketplace-row-navigation-addon-b@navigation-market-b",
  } : null;
  let marketplaceSwitch;
  if (rememberedMarket) {
    await page.getByTestId("plugins-button").click();
    const selector = page.getByTestId("plugins-marketplace-selector");
    await selector.locator(`option[value="local:${rememberedMarket.label}"]`).waitFor({ state: "attached", timeout: 15_000 });
    assert.notEqual(await selector.inputValue(), `local:${rememberedMarket.label}`);
    marketplaceSwitch = requests.start("switch-to-second-market");
    try {
      await selector.selectOption(`local:${rememberedMarket.label}`);
      await page.getByTestId(rememberedMarket.row).waitFor({ timeout: 15_000 });
      await page.waitForTimeout(350);
    } finally {
      requests.stop();
    }
    await page.getByTestId("plugins-page").getByTestId(`runtime-local-task-row-${taskId}`).click();
    await reply.waitFor({ timeout: 15_000 });
  }

  const marker = await page.evaluate(() => {
    window.__ownedPluginNavigationDocument = crypto.randomUUID();
    return window.__ownedPluginNavigationDocument;
  });
  const samples = [];

  const startFrameMeasurement = options => page.evaluate(({ button, route, ready, shell, task }) => {
    window.__ownedPluginNavigationTiming = null;
    const visible = selector => {
      const node = document.querySelector(selector);
      return node && node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
    };
    document.addEventListener('click', event => {
      if (!(event.target instanceof Element) || !event.target.closest(`[data-testid="${CSS.escape(button)}"]`)) return;
      const started = performance.now();
      let shellMs;
      let pageLoadingFrames = 0;
      const observe = () => {
        const elapsed = performance.now() - started;
        if (visible('[data-testid="page-loading-state"]')) pageLoadingFrames++;
        const arrived = task ? new URL(location.href).searchParams.get('taskId') === task : location.pathname.endsWith(route);
        if (arrived && shellMs === undefined && visible(shell)) shellMs = elapsed;
        if (arrived && shellMs !== undefined && visible(ready)) {
          window.__ownedPluginNavigationTiming = { shellMs, interactiveMs: elapsed, pageLoadingFrames };
        } else if (elapsed < 15000) {
          requestAnimationFrame(observe);
        } else {
          window.__ownedPluginNavigationTiming = { timedOut: true, shellMs, pageLoadingFrames };
        }
      };
      requestAnimationFrame(observe);
    }, { capture: true, once: true });
  }, options);

  const measure = async (name, frameOptions) => {
    await startFrameMeasurement(frameOptions);
    const phase = requests.start(name);
    try {
      const navigation = frameOptions.task ? page.getByTestId("plugins-page") : page;
      await navigation.getByTestId(frameOptions.button).filter({ visible: true }).click();
      await page.waitForFunction(expected => window.__ownedPluginNavigationTiming ||
        window.__ownedPluginNavigationDocument !== expected, marker, { timeout: 17_000 });
      const observation = await page.evaluate(() => ({ marker: window.__ownedPluginNavigationDocument,
        timing: window.__ownedPluginNavigationTiming }));
      Object.assign(phase, observation.timing, { sameDocument: observation.marker === marker });
      assert.equal(phase.sameDocument, true, `${name}: navigation recreated the document`);
      assert.equal(phase.documentRequests, 0);
      assert.ok(Number.isFinite(phase.interactiveMs), `${name}: destination did not become interactive`);
      if (name.endsWith("plugins")) {
        phase.alerts = await page.getByTestId("plugins-workspace").getByRole("alert").count();
        if (rememberedMarket) assert.equal(await page.getByTestId("plugins-marketplace-selector").inputValue(), `local:${rememberedMarket.label}`);
      }
      if (name.endsWith("conversation")) await reply.waitFor({ timeout: 15_000 });
      await page.waitForTimeout(350);
    } finally {
      samples.push(phase);
      requests.stop();
    }
  };

  try {
    for (let index = 1; index <= 4; index++) {
      await measure(`${index}-plugins`, {
        button: "plugins-button", route: "/plugins", shell: '[data-testid="plugins-workspace"]',
        ready: rememberedMarket ? `[data-testid="${rememberedMarket.row}"]` : '[data-testid="plugins-refresh-button"]:not(:disabled)',
      });
      await measure(`${index}-conversation`, {
        button: `runtime-local-task-row-${taskId}`, task: taskId, shell: '[data-testid="chat-message-input"]',
        ready: '[data-testid="message-assistant"]',
      });
    }
    assert.equal(model.requests.length, 1, "navigation must not replay the seed conversation");
    return { entries: 4, returnsToOriginalConversation: 4, documentReloads: 0, samples };
  } finally {
    await context.writeArtifactJson("plugin-navigation-performance.json", { samples, modelRequests: model.requests.length, rememberedMarket, marketplaceSwitch });
  }
}
