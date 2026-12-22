import assert from "node:assert/strict";
import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { startChromium } from "../../harness/chromium.mjs";
import { startGateway } from "../../harness/gateway.mjs";
import { runE2E } from "../../harness/run-context.mjs";
import { materializeWorkspace } from "../../harness/workspace-fixture.mjs";

await runE2E(import.meta.url, {
  testId: "workspace-file-create-edit-conflict-rename-delete-user-flow",
  tier: "browser-real-app-server",
  modelPolicy: "no model turn; isolated real Gateway and app-server",
  retainSuccessLogs: true,
}, async context => {
  const stamp = Date.now();
  const projectName = `file-crud-${stamp}`;
  const secondProjectName = `file-crud-switch-${stamp}`;
  const evidence = { stage: "setup", projectName, secondProjectName, steps: [], disk: [], cleanup: [], diagnostics: [] };
  const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "workspace-file-crud" });
  const { path: secondWorkspace } = await materializeWorkspace(context, "minimal", { instanceId: "workspace-file-crud-switch" });
  const longFileName = "scroll-end.txt";
  const endMarker = "KCODER_LONG_FILE_LAST_LINE_VISIBLE";
  const longFileSource = "\uFEFF" + [...Array.from({ length: 999 }, (_, index) => `${index + 1}: 中文 ${"long-file-content-".repeat(6)}`), endMarker].join("\r\n") + "\r\n\r\n";
  await writeFile(resolve(workspace, longFileName), longFileSource);
  const oversizedSource = ("oversized-preview-line ".repeat(4) + "\n").repeat(6000);
  await writeFile(resolve(workspace, "oversized-preview.txt"), oversizedSource);
  const refreshPath = resolve(workspace, "refresh.txt");
  await writeFile(resolve(workspace, "验收 记录.md"), "Owned draft reference\n");
  await writeFile(refreshPath, "702\n");
  const csv = '姓名,编号,备注信息\r\n大白,00123,"甲,乙"\r\n测试,"00456","含""引号"""\r\n';
  await writeFile(resolve(workspace, "cities.csv"), csv);
  await writeFile(resolve(workspace, "cities-bom.csv"), "\uFEFF" + csv);
  const gateway = await startGateway(context, { label: "workspace-file-crud-gateway", workspace, auth: true });
  const chromium = await startChromium(context, { label: "workspace-file-crud-chromium" });
  const page = await chromium.newPage({ viewport: { width: 1440, height: 960 } });
  page.on("pageerror", error => evidence.diagnostics.push({ type: "pageerror", stage: evidence.stage, text: error.message }));
  let projectId = "";
  let secondProjectId = "";
  let failure;

  try {
    await login(page, gateway);
    projectId = await createProject(page, workspace, projectName);
    secondProjectId = await createProject(page, secondWorkspace, secondProjectName);
    await selectProject(page, projectId, projectName);
    // Exercise the browser download path without a platform file picker.
    await page.evaluate(() => Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }));
    const checkCopy = async (name, expected) => {
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 15_000 }),
        page.getByTestId("preview-save-as").click(),
      ]);
      assert.equal(download.suggestedFilename(), name);
      const copy = context.pathInState("copy-" + name);
      await download.saveAs(copy);
      assert.ok((await readFile(copy)).equals(Buffer.from(expected)), "Save As preserves the full file bytes");
      evidence.steps.push({ label: "saved-local-copy", name, bytes: Buffer.byteLength(expected) });
    };
    evidence.stage = "workspace-draft-ownership";
    const draft = page.locator('[data-testid="chat-message-input"]:visible').first();
    await draft.fill("Check this file @验收 记录.md");
    await page.locator('[data-testid^="workspace-mention-option-"]:visible').filter({ hasText: "验收 记录.md" }).first().click();
    const reference = draft.locator('[data-composer-path]');
    await reference.waitFor({state:"visible"});
    const path = await reference.getAttribute("data-composer-path");
    assert.equal(resolve(path), resolve(workspace, "验收 记录.md"));
    await page.getByTestId("project-work-button").first().click();
    await page.getByTestId("no-project-option").click();
    await page.getByTestId("project-work-menu").waitFor({ state: "hidden" });
    assert.equal((await draft.innerText()).trim(), "");
    await selectProject(page, projectId, projectName);
    await reference.waitFor({ state: "visible" });
    assert.equal(await reference.getAttribute("data-composer-path"), path);
    assert.match(await draft.innerText(), /Check this file/);
    await page.getByTestId("task-suggestion-category-review").click();
    await page.getByTestId("task-suggestion-review-changes").click();
    await page.getByTestId("suggestion-append").click();
    assert.equal(await reference.getAttribute("data-composer-path"), path);
    assert.match(await draft.innerText(), /Check this file/);
    assert.equal(await page.getByTestId("message-user").count(), 0);
    await draft.fill("");
    evidence.steps.push({ label: "spaced-path-draft-retained-by-project-and-append" });
    evidence.stage = "open-files";
    await page.getByTestId("toggle-right-workspace-panel-button").click();
    await page.getByTestId("right-workspace-file-option").click();
    await page.getByTestId("workspace-file-tree").waitFor({ state: "visible", timeout: 30_000 });
    await waitForTreeItem(page, "README.md");

    evidence.stage = "utf8-csv-preview";
    for (const [name, source] of [["cities.csv", csv], ["cities-bom.csv", "\uFEFF" + csv]]) {
      await assertCsvPreview(page, context, name);
      await checkCopy(name, source);
      assert.deepEqual(await readFile(resolve(workspace, name)), Buffer.from(source));
    }
    evidence.steps.push({ label: "csv-both-bom-modes-render-Chinese-quoted-fields-and-leading-zeros" });

    evidence.stage = "clean-file-refresh";
    await clickTreeItem(page, "refresh.txt");
    const previewLine = value => page.getByTestId("workspace-file-preview-code-view").locator("[data-line]").filter({ hasText: value }).first();
    await previewLine("702").waitFor({ state: "visible" });
    await writeFile(refreshPath, "703\n");
    await writeFile(resolve(workspace, "new-sibling.txt"), "sibling");
    await page.getByTestId("workspace-file-refresh-button").click();
    await waitForTreeItem(page, "new-sibling.txt");
    await previewLine("703").waitFor({ state: "visible" });
    await writeFile(refreshPath, "704\n");
    await clickTreeItem(page, "refresh.txt");
    await previewLine("704").waitFor({ state: "visible" });
    evidence.steps.push({ label: "refresh-and-same-file-click-read-new-disk-contents" });

    evidence.stage = "long-file-preview-bottom";
    await waitForTreeItem(page, longFileName);
    await clickTreeItem(page, longFileName);
    await page.getByTestId("workspace-file-preview-code-view").waitFor({ state: "visible" });
    const originalCodeSize = await page.evaluate(() => document.documentElement.style.getPropertyValue("--text-code"));
    const bottomChecks = [];
    for (const sample of [{ width: 1440, height: 960, codeSize: 12 }, { width: 1100, height: 720, codeSize: 16 }]) {
      await page.setViewportSize({ width: sample.width, height: sample.height });
      await page.evaluate(size => document.documentElement.style.setProperty("--text-code", `${size}px`), sample.codeSize);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await page.getByTestId("workspace-file-preview-code-view").evaluate(root => {
          const scroll = root.firstElementChild;
          scroll.scrollTop = scroll.scrollHeight;
        });
        await page.waitForTimeout(100);
      }
      const endLine = page.getByTestId("workspace-file-preview-code-view").locator("[data-line]").filter({ hasText: endMarker }).last();
      await endLine.waitFor({ state: "attached", timeout: 10_000 });
      const finalLineBounds = await endLine.boundingBox();
      const viewportBounds = await page.getByTestId("workspace-file-preview-code-view").boundingBox();
      const scrollMetrics = await page.getByTestId("workspace-file-preview-code-view").evaluate(root => {
        const element = root.firstElementChild;
        return { scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
      });
      bottomChecks.push({ sample, finalLineBounds, viewportBounds, scrollMetrics });
      await context.writeArtifactJson(`long-file-bottom-${sample.codeSize}px.json`, bottomChecks);
      await shot(page, context, `long-file-preview-${sample.codeSize}px.png`);
      assert.ok(finalLineBounds && viewportBounds && finalLineBounds.y + finalLineBounds.height <= viewportBounds.y + viewportBounds.height + 1,
        `last line is clipped at scroll bottom: ${JSON.stringify(bottomChecks.at(-1))}`);
    }
    evidence.stage = "long-file-editor-bottom";
    await page.getByTestId("workspace-file-edit-button").click();
    const longEditor = page.getByTestId("workspace-file-editor");
    await longEditor.locator(".cm-content").click();
    await page.keyboard.press("Control+End");
    const editorMarker = "KCODER_EDITOR_LAST_LINE_SAVED";
    await page.keyboard.press("Enter");
    await page.keyboard.insertText(editorMarker);
    const editorLastLine = longEditor.locator(".cm-line").filter({ hasText: editorMarker }).last();
    await editorLastLine.waitFor({ state: "visible" });
    const editorLineBounds = await editorLastLine.boundingBox();
    const editorViewportBounds = await longEditor.boundingBox();
    assert.ok(editorLineBounds && editorViewportBounds && editorLineBounds.y + editorLineBounds.height <= editorViewportBounds.y + editorViewportBounds.height + 1, "editor last line is fully visible");
    await shot(page, context, "long-file-editor-bottom.png");
    await checkCopy(longFileName, longFileSource + "\r\n" + editorMarker);
    assert.equal(await readFile(resolve(workspace, longFileName), "utf8"), longFileSource);
    await page.getByTestId("workspace-file-save-button").click();
    await longEditor.waitFor({ state: "detached", timeout: 30_000 });
    const savedLongFile = await readFile(resolve(workspace, longFileName));
    await context.writeArtifactJson("newline-preservation.json", {bytes:savedLongFile.length,expectedBytes:Buffer.byteLength(longFileSource+"\r\n"+editorMarker),hasBom:savedLongFile.subarray(0,3).equals(Buffer.from([239,187,191])),crlf:(savedLongFile.toString().match(/\r\n/g)||[]).length,lf:(savedLongFile.toString().match(/\n/g)||[]).length,tail:savedLongFile.toString().slice(-70)});
    assert.ok(savedLongFile.equals(Buffer.from(longFileSource + "\r\n" + editorMarker)), "editing preserves UTF-8 BOM, CRLF and original trailing empty lines byte-for-byte");
    await page.evaluate(value => { if (value) document.documentElement.style.setProperty("--text-code", value); else document.documentElement.style.removeProperty("--text-code"); }, originalCodeSize);
    await page.setViewportSize({ width: 1440, height: 960 });
    evidence.steps.push({ label: "long-file-preview-and-editor-bottom-visible", bottomChecks });

    evidence.stage = "truncated-preview-readonly";
    await clickTreeItem(page, "oversized-preview.txt");
    await page.getByText("文件过大，仅显示前 256 KiB", { exact: true }).waitFor({ timeout: 10000 });
    assert.equal(await page.getByTestId("workspace-file-edit-button").count(), 0);
    assert.equal(await page.getByTestId("workspace-file-editor").count(), 0);
    assert.equal(await readFile(resolve(workspace, "oversized-preview.txt"), "utf8"), oversizedSource);
    await checkCopy("oversized-preview.txt", oversizedSource);
    await shot(page, context, "oversized-preview-readonly.png");

    evidence.stage = "create-directory";
    await createEntry(page, "workspace-file-create-directory-button", "dev-notes");
    await waitForTreeItem(page, "dev-notes");
    assert.equal((await stat(resolve(workspace, "dev-notes"))).isDirectory(), true);
    evidence.disk.push({ label: "directory-created", path: resolve(workspace, "dev-notes") });

    evidence.stage = "create-file";
    await createEntry(page, "workspace-file-create-file-button", "scratch.txt");
    await waitForTreeItem(page, "scratch.txt");
    const scratchPath = resolve(workspace, "dev-notes", "scratch.txt");
    assert.equal(await readFile(scratchPath, "utf8"), "");
    await page.getByTestId("workspace-file-edit-button").waitFor({ state: "visible", timeout: 30_000 });
    evidence.steps.push({ label: "directory-and-file-created" });
    await shot(page, context, "01-created.png");

    evidence.stage = "edit-save";
    await editCurrentFile(page, `SAVED_${stamp}\n`);
    await page.getByTestId("workspace-file-save-button").click();
    await page.getByTestId("workspace-file-editor").waitFor({ state: "detached", timeout: 30_000 });
    assert.equal(await readFile(scratchPath, "utf8"), `SAVED_${stamp}\n`);
    evidence.steps.push({ label: "file-edited-and-saved" });

    evidence.stage = "dirty-guard";
    await page.getByTestId("workspace-file-edit-button").click();
    await replaceEditor(page, `UNSAVED_${stamp}\n`);
    assert.equal(await page.getByTestId("workspace-file-save-button").isDisabled(), false);
    await page.getByTestId("workspace-file-refresh-button").click();
    assert.equal(await page.getByTestId("workspace-file-unsaved-dialog").count(), 0);
    await page.getByTestId("new-chat-button").click();
    await page.getByTestId("workspace-file-unsaved-cancel").click();
    const editor = page.getByTestId("workspace-file-editor").locator(".cm-content");
    assert.equal((await editor.innerText()).trimEnd(), `UNSAVED_${stamp}`);
    assert.equal(await readFile(scratchPath, "utf8"), `SAVED_${stamp}\n`);
    evidence.steps.push({ label: "dirty-refresh-and-cancel-new-chat-retain-draft" });
    await clickTreeItem(page, "README.md");
    await page.getByTestId("workspace-file-unsaved-dialog").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("workspace-file-unsaved-cancel").click();
    assert.equal(await page.getByTestId("workspace-file-editor").isVisible(), true);
    await clickTreeItem(page, "README.md");
    await page.getByTestId("workspace-file-unsaved-dialog").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("workspace-file-unsaved-discard").click();
    await page.getByTestId("workspace-file-path").filter({ hasText: "README.md" }).waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(await readFile(scratchPath, "utf8"), `SAVED_${stamp}\n`);
    await clickTreeItem(page, "scratch.txt");
    await page.getByTestId("workspace-file-path").filter({ hasText: "scratch.txt" }).waitFor({ state: "visible", timeout: 30_000 });
    evidence.steps.push({ label: "dirty-navigation-cancel-and-discard" });

    evidence.stage = "project-switch";
    await selectProject(page, secondProjectId, secondProjectName);
    await waitForFilePath(page, secondWorkspace);
    await selectProject(page, projectId, projectName);
    await waitForFilePath(page, workspace);
    await clickTreeItem(page, "dev-notes");
    await waitForTreeItem(page, "scratch.txt");
    await clickTreeItem(page, "scratch.txt");
    evidence.steps.push({ label: "project-switch-returned-to-correct-root" });

    evidence.stage = "external-conflict";
    await page.getByTestId("workspace-file-edit-button").click();
    await replaceEditor(page, `LOCAL_${stamp}\n`);
    await writeFile(scratchPath, `EXTERNAL_${stamp}\n`, "utf8");
    await page.getByTestId("new-chat-button").click();
    await page.getByTestId("workspace-file-unsaved-save").click();
    const saveError = page.getByTestId("workspace-file-save-error");
    await saveError.waitFor({ state: "visible", timeout: 30_000 });
    assert.match(await saveError.innerText(), /changed on disk|磁盘.*变更|冲突/i);
    assert.equal(await page.getByTestId("workspace-file-unsaved-dialog").isVisible(), true);
    await page.getByTestId("workspace-file-unsaved-cancel").click();
    assert.equal((await editor.innerText()).trimEnd(), `LOCAL_${stamp}`);
    assert.equal(await readFile(scratchPath, "utf8"), `EXTERNAL_${stamp}\n`);
    await page.getByTestId("workspace-file-conflict-reload-button").click();
    await page.getByTestId("workspace-file-conflict-cancel").click();
    assert.equal((await editor.innerText()).trimEnd(), `LOCAL_${stamp}`);
    await page.getByTestId("workspace-file-conflict-reload-button").click();
    await page.getByTestId("workspace-file-conflict-confirm").click();
    await page.getByTestId("workspace-file-edit-button").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("workspace-file-edit-button").click();
    const reloadedEditor = page.getByTestId("workspace-file-editor").locator(".cm-content");
    await reloadedEditor.waitFor({ state: "visible", timeout: 30_000 });
    assert.match(await reloadedEditor.innerText(), new RegExp(`EXTERNAL_${stamp}`));
    await page.getByTestId("workspace-file-cancel-edit-button").click();
    await page.getByTestId("workspace-file-editor").waitFor({ state: "detached", timeout: 30_000 });
    evidence.steps.push({ label: "external-conflict-detected-and-reloaded" });
    await shot(page, context, "02-conflict-reloaded.png");

    evidence.stage = "rename";
    await page.getByTestId("workspace-file-rename-button").click();
    const renameInput = page.getByTestId("workspace-file-entry-name-input");
    await renameInput.fill("final-note.txt");
    await page.getByTestId("workspace-file-entry-confirm-button").click();
    const finalPath = resolve(workspace, "dev-notes", "final-note.txt");
    await waitForTreeItem(page, "final-note.txt");
    await access(finalPath);
    await assertMissing(scratchPath);
    evidence.steps.push({ label: "file-renamed" });

    evidence.stage = "delete-file";
    await clickTreeItem(page, "final-note.txt");
    await page.getByTestId("workspace-file-delete-button").click();
    await page.getByTestId("workspace-file-delete-confirm-button").click();
    await waitForTreeItemAbsent(page, "final-note.txt");
    await assertMissing(finalPath);

    evidence.stage = "delete-directory-refresh";
    await clickTreeItem(page, "dev-notes");
    await page.getByTestId("workspace-file-delete-button").click();
    await page.getByTestId("workspace-file-delete-confirm-button").click();
    await waitForTreeItemAbsent(page, "dev-notes");
    await assertMissing(resolve(workspace, "dev-notes"));
    await page.getByTestId("workspace-file-refresh-button").click();
    await waitForTreeItem(page, "README.md");
    await waitForTreeItemAbsent(page, "final-note.txt");
    await waitForTreeItemAbsent(page, "dev-notes");
    evidence.steps.push({ label: "entries-deleted-and-refresh-consistent" });
    await shot(page, context, "03-deleted-clean.png");

    evidence.stage = "save-before-new-chat";
    await clickTreeItem(page, "refresh.txt");
    await previewLine("704").waitFor({ state: "visible" });
    await editCurrentFile(page, "705\n");
    const previousPane = await page.locator('[data-active-workbench-pane="true"]').first().elementHandle();
    await page.getByTestId("new-chat-button").click();
    await page.getByTestId("workspace-file-unsaved-save").click();
    await previousPane.waitForElementState("hidden", { timeout: 15_000 });
    assert.equal(await readFile(refreshPath, "utf8"), "705\n");
    evidence.steps.push({ label: "new-chat-switches-pane-after-successful-save" });
    evidence.stage = "passed";
  } catch (error) {
    failure = error;
    if (evidence.stage === "delete-directory-refresh") {
      evidence.remainingNames = await readdir(resolve(workspace, "dev-notes")).catch(problem => [problem.code]);
    }
    evidence.failure = error instanceof Error ? error.stack || error.message : String(error);
    evidence.body = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
    await shot(page, context, `failure-${evidence.stage}.png`).catch(() => undefined);
  } finally {
    if (await page.getByTestId("workspace-file-entry-name-input-overlay").isVisible().catch(() => false)) {
      await page.getByRole("button", { name: "取消" }).last().click().catch(() => page.keyboard.press("Escape"));
    }
    for (const project of [{ id: secondProjectId, name: secondProjectName }, { id: projectId, name: projectName }]) if (project.id) {
      try { await removeProject(page, project.name, project.id); evidence.cleanup.push({ kind: "project", id: project.id, remaining: 0 }); }
      catch (error) { evidence.cleanup.push({ kind: "project", id: project.id, error: String(error) }); }
    }
    await context.writeArtifactJson("workspace-file-crud.json", evidence);
  }
  if (failure) throw failure;
  return evidence;
});

async function assertCsvPreview(page, context, name) {
  // Observe the actual canvas paint without modifying the table or its inputs.
  const observer = await page.evaluateHandle(() => {
    const prototype = CanvasRenderingContext2D.prototype;
    const original = prototype.fillText;
    const cells = new Set();
    prototype.fillText = function (...args) {
      if (this.canvas.closest(".excel-wrapper")) cells.add(String(args[0]));
      return original.apply(this, args);
    };
    return { cells, restore() { prototype.fillText = original; } };
  });
  try {
    await clickTreeItem(page, name);
    await page.getByTestId("workspace-file-path").filter({ hasText: name }).waitFor({ state: "visible" });
    await page.waitForFunction(probe => ["大白", "00123", "甲,乙", "00456", '含"引号"'].every(value => probe.cells.has(value)),
      observer, { timeout: 30_000 });
    await shot(page, context, `preview-${name}.png`);
  } finally {
    await observer.evaluate(probe => probe.restore());
    await observer.dispose();
  }
}

async function login(page, gateway) {
  const response = await page.goto(gateway.baseUrl, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200);
  const input = page.locator('input[name="token"]');
  if (await input.count()) {
    await input.fill(gateway.authToken);
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 30_000 }), page.locator('button[type="submit"]').click()]);
  }
  await page.getByTestId("desktop-sidebar").waitFor({ state: "visible", timeout: 30_000 });
}

async function createProject(page, workspace, name) {
  await page.getByTestId("projects-create-button").click();
  await page.getByTestId("project-create-local-option").click();
  const picker = page.getByTestId("standalone-folder-project-dialog");
  const pathInput = picker.getByTestId("device-folder-path-input");
  await pathInput.fill(workspace);
  await pathInput.press("Enter");
  await page.waitForTimeout(300);
  assert.equal(await pathInput.inputValue(), workspace, "目录选择器没有稳定到目标绝对路径");
  await picker.getByTestId("confirm-device-folder-picker-button").click();
  const dialog = page.getByTestId("local-project-create-dialog");
  await dialog.getByTestId("local-project-create-name-input").fill(name);
  await dialog.getByTestId("confirm-local-project-create-button").click();
  await dialog.waitFor({ state: "detached", timeout: 30_000 });
  const project = byProject(page, name);
  await project.waitFor({ state: "visible", timeout: 30_000 });
  const testId = await project.locator('[data-testid^="project-row-"]').first().getAttribute("data-testid");
  const id = testId?.replace("project-row-", "") || "";
  assert.match(id, /^\d+$/);
  return id;
}

function byProject(page, name) { return page.getByTestId("project-item").filter({ hasText: name }).first(); }

async function waitForTreeItem(page, label) {
  await page.getByTestId("workspace-file-tree-pierre").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(expected => {
    const tree = document.querySelector('[data-testid="workspace-file-tree-pierre"]');
    return [...(tree?.shadowRoot?.querySelectorAll('button[data-type="item"]') ?? [])].some(button => {
      const path = button.getAttribute("data-item-path") || "";
      return button.getAttribute("aria-label") === expected || path.endsWith(`/${expected}`) || button.textContent?.includes(expected);
    });
  }, label, { timeout: 30_000 });
}

async function dispatchTreeContextMenu(page, label) {
  const dispatched = await page.getByTestId("workspace-file-tree-pierre").evaluate((tree, expected) => {
    const button = [...(tree.shadowRoot?.querySelectorAll('button[data-type="item"]') ?? [])].find(candidate => {
      const path = candidate.getAttribute("data-item-path") || "";
      return candidate.getAttribute("aria-label") === expected || path.endsWith(`/${expected}`) || candidate.textContent?.includes(expected);
    });
    if (!(button instanceof HTMLElement)) return false;
    button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, composed: true, button: 2 }));
    return true;
  }, label);
  assert.equal(dispatched, true, `无法右键文件树项目 ${label}`);
}

async function clickTreeItem(page, label) {
  const point = await page.getByTestId("workspace-file-tree-pierre").evaluate((tree, expected) => {
    const button = [...(tree.shadowRoot?.querySelectorAll('button[data-type="item"]') ?? [])].find(candidate => {
      const path = candidate.getAttribute("data-item-path") || "";
      return candidate.getAttribute("aria-label") === expected || path.endsWith(`/${expected}`) || candidate.textContent?.includes(expected);
    });
    if (!(button instanceof HTMLElement)) return null;
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, label);
  assert.ok(point, `无法点击文件树项目 ${label}`);
  await page.mouse.click(point.x, point.y);
}

async function waitForTreeItemAbsent(page, label) {
  await page.waitForFunction(expected => {
    const tree = document.querySelector('[data-testid="workspace-file-tree-pierre"]');
    return ![...(tree?.shadowRoot?.querySelectorAll('button[data-type="item"]') ?? [])].some(button => {
      const path = button.getAttribute("data-item-path") || "";
      return button.getAttribute("aria-label") === expected || path.endsWith(`/${expected}`) || button.textContent?.includes(expected);
    });
  }, label, { timeout: 30_000 });
}

async function createEntry(page, buttonTestId, name) {
  await page.getByTestId(buttonTestId).click();
  await page.getByTestId("workspace-file-entry-name-input").fill(name);
  await page.getByTestId("workspace-file-entry-confirm-button").click();
  await page.waitForTimeout(300);
  const mutationError = page.getByTestId("workspace-file-mutation-error");
  if (await mutationError.isVisible().catch(() => false)) throw new Error((await mutationError.innerText()).trim());
  const dialogError = page.getByTestId("workspace-file-entry-name-input-overlay").locator(".text-red-500, .text-red-600, .text-red-700");
  if (await dialogError.isVisible().catch(() => false)) throw new Error((await dialogError.innerText()).trim());
}

async function editCurrentFile(page, content) {
  await page.getByTestId("workspace-file-edit-button").click();
  await replaceEditor(page, content);
}

async function replaceEditor(page, content) {
  const editor = page.getByTestId("workspace-file-editor").locator(".cm-content");
  await editor.waitFor({ state: "visible", timeout: 30_000 });
  await editor.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText(content);
}

async function selectProject(page, id, name) {
  await page.getByTestId("project-work-button").first().click();
  await page.getByTestId(`project-option-${id}`).click();
  await page.getByTestId("project-work-button").filter({ hasText: name }).waitFor({ state: "visible", timeout: 30_000 });
}

async function waitForFilePath(page, expected) {
  await page.waitForFunction(path => document.querySelector('[data-testid="workspace-file-path"]')?.textContent?.trim() === path, resolve(expected), { timeout: 30_000 });
}

async function assertMissing(path) {
  await assert.rejects(access(path));
}

async function removeProject(page, name, id) {
  const project = byProject(page, name);
  await project.hover();
  await page.getByTestId(`project-menu-${id}`).click();
  await page.getByTestId(`remove-project-${id}`).click();
  await page.getByTestId(`remove-project-dialog-${id}-confirm-button`).click();
  await page.locator(`[data-testid="project-row-${id}"]:visible`).waitFor({ state: "detached", timeout: 30_000 });
}

async function shot(page, context, name) {
  const path = context.pathInCase("system-chromium", "workspace-file-crud", name);
  await mkdir(dirname(path), { recursive: true });
  await page.screenshot({ path, fullPage: true });
}
