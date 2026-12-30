import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import { repoRoot, runE2E } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

await assertRendererBuildFresh();
await runE2E(import.meta.url, {
  testId: "sidebar-title-hover",
  tier: "full-integration",
  modelPolicy: "one loopback model response establishes a real conversation; hover never starts a turn",
}, async context => {
  const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "title-hover" });
  const profile = context.pathInState("profile");
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await context.writeStateJson("profile/settings.json", {});
  await context.writeStateJson("profile/credentials.json", {});
  const model = await startApprovalModelFixture(context, {
    textOnly: true, textOnlyResponse: () => "OWNED_TITLE_HOVER_REPLY",
  });
  const settingsFile = await context.writeStateJson("settings.json", {
    active_provider: "title-fixture",
    providers: { "title-fixture": {
      api_format: "openai_chat_completions", endpoint: model.baseUrl,
      default_model: "title-fixture", context_window_tokens: 128000,
      output_headroom_tokens: 8192, max_output_tokens: 8192, no_proxy: true,
      authentication: { mode: "none" }, discover_models: false, max_retries: 0,
    } },
  });
  const label = "当前计算机";
  const serversFile = await context.writeStateJson("servers.json", [{
    id: "local", label, runtime: "kcoder", transport: "local",
    command: process.env.KCODER_E2E_KCODER_BIN ?? resolve(repoRoot, "target/debug/kcoder"), workspace, settingsFile,
  }]);
  const gateway = await startGateway(context, { workspace, serversFile, auth: true, env: { KCODER_CONFIG_DIR: profile } });
  const chromium = await startChromium(context);
  const page = await chromium.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
    await page.locator('input[name="token"]').fill(gateway.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/login")), page.locator('button[type="submit"]').click()]);
    await page.getByTestId("desktop-sidebar").waitFor({ timeout: 60_000 });
    const project = page.getByTestId("project-item").filter({ hasText: label, visible: true }).first();
    const measure = async () => {
      const name = project.locator('[data-testid^="project-title-"]');
      await name.waitFor({ state: "visible" });
      const bounds = await name.evaluate(async element => {
        await document.fonts.ready;
        return { left: element.getBoundingClientRect().left, available: element.clientWidth, required: element.scrollWidth };
      });
      assert.ok(bounds.available >= bounds.required, JSON.stringify(bounds));
      return bounds.left;
    };
    const startLeft = await measure();
    await project.hover();
    assert.equal(await measure(), startLeft);
    await project.getByTestId("project-new-conversation-button").click();
    await page.getByTestId("chat-message-input").click();
    await page.keyboard.insertText("OWNED_TITLE_HOVER_CONVERSATION");
    await page.getByTestId("send-message-button").click();
    await page.getByText("OWNED_TITLE_HOVER_REPLY", { exact: true }).waitFor({ timeout: 30_000 });
    const taskId = new URL(page.url()).searchParams.get("taskId");
    assert.ok(taskId);
    const result = await verifySidebarTitleHover(context, page, taskId);
    await page.getByTestId("plugins-button").filter({ visible: true }).click();
    await page.getByTestId("plugins-page").waitFor({ state: "visible" });
    assert.equal(await measure(), startLeft);
    await page.getByTestId("runtime-search-button").filter({ visible: true }).click();
    assert.equal(await measure(), startLeft);
    assert.equal(model.requests.length, 1);
    return result;
  } catch (error) {
    await page.screenshot({ path: context.pathInArtifacts("sidebar-title-failure.png") }).catch(() => {});
    throw error;
  } finally {
    await page.close();
  }
});

async function verifySidebarTitleHover(context, page, taskId) {
  const title = "OWNED LONG CONVERSATION TITLE — 01 02 03 04 05 06";
  const task = page.getByTestId(`runtime-local-task-row-${taskId}`).filter({ visible: true });
  await task.click({ button: "right" });
  await page.getByTestId(`runtime-local-task-menu-rename-${taskId}`).click();
  await page.getByTestId(`rename-runtime-local-task-input-${taskId}`).fill(title);
  await page.getByTestId(`confirm-rename-runtime-local-task-${taskId}`).click();
  const clip = task.getByTestId("sidebar-task-title");
  await clip.getByText(title, { exact: true }).waitFor();
  await page.mouse.move(1000, 500);
  const sizes = await clip.evaluate(element => ({ width: element.clientWidth, content: element.scrollWidth }));
  assert.ok(sizes.content > sizes.width + 20, "the owned title must overflow its actual sidebar width");

  const captureMotion = (eventName, finishAfter) => clip.evaluate((element, options) => {
    const row = element.closest('[data-testid^="runtime-local-task-row-"]');
    const label = element.firstElementChild;
    window.ownedTitleMotion = null;
    row.addEventListener(options.eventName, () => {
      const began = performance.now();
      const samples = [];
      let timing;
      const sample = () => {
        const elapsed = performance.now() - began;
        const animation = label.getAnimations()[0];
        const transform = getComputedStyle(label).transform;
        const x = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41;
        if (animation?.effect && !timing) {
          const effect = animation.effect;
          const data = effect.getTiming();
          const keyframes = effect.getKeyframes();
          timing = { duration: data.duration, infinite: data.iterations === Infinity,
            firstHold: Number(data.duration) * (keyframes[1]?.computedOffset ?? 0),
            loopReturn: keyframes[3] && Number(data.duration) * (1 - keyframes[3].computedOffset),
            easing: data.easing };
        }
        samples.push({ elapsed, x });
        const deadline = options.finishAfter || Number(timing?.duration ?? 10_000) + 950;
        if (elapsed < deadline) requestAnimationFrame(sample);
        else window.ownedTitleMotion = { samples, timing };
      };
      requestAnimationFrame(sample);
    }, { once: true });
  }, { eventName, finishAfter });
  const measured = async () => {
    await page.waitForFunction(() => Boolean(window.ownedTitleMotion), null, { timeout: 20_000 });
    return page.evaluate(() => window.ownedTitleMotion);
  };
  await captureMotion("mouseenter");
  await task.hover({ position: { x: 5, y: 12 } });
  const entered = await measured();
  assert.equal(Math.round(entered.timing.firstHold), 650);
  assert.equal(Math.round(entered.timing.loopReturn), 850);
  assert.equal(entered.timing.infinite, true);
  const firstMotion = entered.samples.find(sample => sample.x < -0.5);
  assert.ok(firstMotion?.elapsed >= 625 && firstMotion.elapsed <= 820, "first visible motion follows the initial hold");
  const speedStart = entered.samples.find(sample => sample.elapsed >= 980);
  const speedEnd = entered.samples.find(sample => sample.elapsed >= 1480);
  const speed = (speedStart.x - speedEnd.x) * 1000 / (speedEnd.elapsed - speedStart.elapsed);
  assert.ok(speed >= 24 && speed <= 28, `observed reveal speed ${speed} differs from 26px/s`);
  assert.ok(Math.min(...entered.samples.map(sample => sample.x)) <= -20, "title must visibly scroll");
  assert.ok(entered.samples.some(sample => sample.elapsed > entered.timing.duration && sample.elapsed < entered.timing.duration + 500 && Math.abs(sample.x) < 1), "the title returns to its starting position on the next cycle");
  await page.waitForFunction(testId => {
    const label = document.querySelector(`[data-testid="${CSS.escape(testId)}"] [data-testid="sidebar-task-title"]`)?.firstElementChild;
    const transform = label && getComputedStyle(label).transform;
    return transform && transform !== 'none' && new DOMMatrixReadOnly(transform).m41 < -20;
  }, `runtime-local-task-row-${taskId}`, { timeout: 12_000 });
  await page.screenshot({ path: context.pathInArtifacts("scrolled-sidebar-title.png") });

  await captureMotion("mouseleave", 650);
  await page.mouse.move(1000, 500);
  const returned = await measured();
  assert.equal(returned.timing.duration, 480);
  assert.ok(returned.samples[0].x < -5);
  assert.ok(returned.samples.some(sample => sample.elapsed >= 100 && sample.elapsed < 360 && sample.x < 0 && sample.x > returned.samples[0].x));
  assert.ok(returned.samples.filter(sample => sample.elapsed >= 540).every(sample => Math.abs(sample.x) < 0.1));
  assert.equal(await clip.evaluate(element => element.style.textOverflow), "");
  const result = { sizes, firstMotionMs: firstMotion.elapsed, holdMs: entered.timing.firstHold,
    measuredSpeedPxPerSecond: speed, loopDurationMs: entered.timing.duration, loopReturnDurationMs: entered.timing.loopReturn,
    returnDurationMs: returned.timing.duration, draftModelCallsDuringHover: 0 };
  await context.writeArtifactJson("sidebar-title-hover.json", { ...result, entered, returned });
  return result;
}

/** A controlled eviction notice exercises metadata reads while resuming the runtime is unavailable. */
