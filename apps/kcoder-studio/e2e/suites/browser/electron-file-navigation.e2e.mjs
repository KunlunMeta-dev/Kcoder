import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startOwnedAiVerify } from "../../harness/ai-verify-client.mjs";
import { startApprovalModelFixture } from "../../harness/approval-model.mjs";
import { assertRendererBuildFresh } from "../../harness/renderer-build.mjs";
import {
  appRoot,
  repoRoot,
  runE2E,
  waitFor,
} from "../../harness/run-context.mjs";

await assertRendererBuildFresh();
if (!process.env.KCODER_E2E_ELECTRON_BIN)
  throw new Error("UNMET_PREREQUISITE: owned Electron binary required");
// QA: genuine file links, directory-kind RPC receipts, native CodeMirror edits,
// cancel/save/discard navigation, disk bytes and HTML output in the Browser.
// Fixed local model output covers this navigation boundary without model variance.
await runE2E(
  import.meta.url,
  {
    testId: "native-file-links-late-kind-receipt-and-dirty-navigation",
    tier: "full-integration",
    modelPolicy:
      "model-independent real native Electron/Gateway/app-server file interaction; local link fixture, zero paid calls",
    retainSuccessEvidence: true,
    evidenceReason: "Native file navigation preserves drafts and opens HTML inside Studio",
  },
  async (context) => {
    const client = await startOwnedAiVerify(context, {
      electronBin: process.env.KCODER_E2E_ELECTRON_BIN,
      kcoderBin:
        process.env.KCODER_E2E_KCODER_BIN ||
        resolve(repoRoot, "target/debug/kcoder"),
      rendererRoot: process.env.KCODER_E2E_RENDERER_ROOT || resolve(appRoot, "renderer/dist"),
      uiReceiptFault: true,
    });
    const workspace = resolve(
      dirname(dirname(client.settingsPath)),
      "workspaces/electron-verification",
    );
    const artifacts = resolve(client.runRoot, "artifacts");
    const pathA = resolve(workspace, "nav-a/owned-nav-A.ts"),
      pathB = resolve(workspace, "nav-a/owned-nav-B.ts"),
      pathC = resolve(workspace, "nav-c/owned-nav-C.ts");
    const pathHtml = resolve(workspace, "nav-a/owned-report.html");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARwzEcQCrMw/RBpGVewAAAABJRU5ErkJggg==";
    const fileHtml = "<!doctype html><title>File report</title><h1>Owned workspace HTML report</h1>";
    const fencedHtml = "<!doctype html><title>Fenced example</title><h1>Owned fenced HTML example</h1>";
    const prompt = "Render owned file navigation links and HTML examples";
    const cmd = (action, id, args = {}) =>
      client.command(action, { selector: `[data-testid="${id}"]`, ...args });
    const link = (name) =>
      `[data-testid="assistant-markdown-link"][aria-label*="${name}"]`;
    const editor = '[data-testid="workspace-file-editor"] .cm-content';
    const previewFrame = "workspace-browser-document-frame";
    const browserTab = "right-workspace-browser-tab";
    const previewCode = "markdown-html-preview-button";
    const assertHtmlPreview = async (title, document) => {
      await cmd("waitFor", browserTab, { text: title });
      assert.equal(await cmd("getAttribute", browserTab, { value: "aria-selected" }), "true");
      await client.command("waitFor", {
        selector: `iframe[data-testid="${previewFrame}"][sandbox][title="${title}"]`,
        visible: true,
      });
      const srcdoc = await cmd("getAttribute", previewFrame, { value: "srcdoc" });
      // The template serializer removes the input doctype. The static
      // wrapper supplies its own and strips the untrusted script.
      assert.match(srcdoc, /^<!doctype html>/i);
      assert.doesNotMatch(srcdoc, /<script/i);
      assert.ok(srcdoc.includes(document.replace(/^<!doctype html>/i, '')), `the ${title} iframe contains the expected document`);
      if (document === fileHtml) {
        assert.ok(srcdoc.includes(`src="data:image/png;base64,${png}"`), "local PNG bytes reached the static preview");
        assert.ok(!srcdoc.includes("images/"), "the preview does not depend on a local file URL");
      }
      assert.match(srcdoc, /default-src 'none'/);
      assert.doesNotMatch(
        await cmd("getAttribute", previewFrame, { value: "sandbox" }),
        /allow-(?:same-origin|popups|top-navigation)/,
      );
      await cmd("waitFor", "user-message-content", { text: prompt, visible: true });
      await cmd("waitFor", "chat-message-input", { visible: true });
    };
    const fault = async () => {
      const raw = await readFile(
        resolve(artifacts, "ui-receipt-fault.json"),
        "utf8",
      ).catch(() => "{}");
      try {
        return JSON.parse(raw);
      } catch {
        return {};
      } // A polling read can overlap the owned writer.
    };
    try {
      await mkdir(dirname(pathA));
      await mkdir(dirname(pathC));
      await writeFile(pathA, "A original\n");
      await writeFile(pathB, "B original\n");
      await writeFile(pathC, "C original\n");
      // A full workspace preview must read past both the 256 KiB text
      // prefix and the first binary chunk. The static fallback strips the script.
      await mkdir(resolve(dirname(pathHtml), "images"));
      await writeFile(resolve(dirname(pathHtml), "images/图 1.PNG"), Buffer.from(png, "base64"));
      await writeFile(pathHtml, "<script>/*" + "中".repeat(496000) + "*/</script>" + fileHtml +
        '<img src="images/图%201.PNG"><img src="images/missing.png">');
      const fixture = await startApprovalModelFixture(context, {
        textOnly: true,
        textOnlyResponse: [
          `[Owned A](file://${pathA}) [Owned B](file://${pathB}) [Owned directory](file://${dirname(pathA)}) [Owned C](file://${pathC})`,
          `[Open the owned report](${pathToFileURL(pathHtml).href})`,
          `\`\`\`html\n${fencedHtml}\n\`\`\``,
        ].join("\n\n"),
      });
      await writeFile(
        client.settingsPath,
        JSON.stringify({
          active_provider: "fixture",
          permission_mode: "yolo",
          max_retries: 0,
          providers: {
            fixture: {
              api_format: "openai_chat_completions",
              authentication: { mode: "none" },
              endpoint: fixture.baseUrl,
              default_model: "fixture",
              context_window_tokens: 128000,
              max_output_tokens: 1024,
              output_headroom_tokens: 1024,
              no_proxy: true,
            },
          },
        }),
      );
      await client.command("navigate", { value: "/settings/personal/models" });
      await cmd("waitFor", "provider-edit-fixture::fixture");
      await client.command("navigate", { value: "/" });
      await cmd("waitFor", "chat-message-input");
      await cmd("fill", "chat-message-input", { value: prompt });
      await cmd("waitFor", "send-message-button", { enabled: true });
      await cmd("click", "send-message-button");
      await client.command("waitFor", {
        selector: link("owned-nav-A.ts"),
        timeoutMs: 30000,
      });
      // Establish the shared directory target before arming the next link's
      // lookup; the initial tree load is a separate real request.
      await client.command("click", { selector: link("owned-nav-B.ts") });
      await cmd("waitFor", "workspace-file-path", { text: "owned-nav-B.ts" });
      await cmd("waitFor", "workspace-file-edit-button");
      await writeFile(
        resolve(artifacts, "ui-receipt-plan.json"),
        JSON.stringify({ mode: "file-kind" }),
      );
      await client.command("click", { selector: link("owned-nav-A.ts") });
      await waitFor(
        async () => (await fault())["file-kind"]?.held,
        5000,
        "genuine A directory-kind receipt held",
      );
      await client.command("click", { selector: link("owned-nav-B.ts") });
      await cmd("waitFor", "workspace-file-path", { text: "owned-nav-B.ts" });
      await cmd("waitFor", "workspace-file-edit-button");
      await cmd("click", "workspace-file-edit-button");
      await client.command("fill", {
        selector: editor,
        value: "B newer unsaved draft",
      });
      await cmd("waitFor", "workspace-file-save-button", { enabled: true });
      assert.equal(
        Number(await cmd("getElementCount", "workspace-file-unsaved-dialog")),
        0,
        "first edit must not replay the consumed link request",
      );
      await writeFile(
        resolve(artifacts, "ui-receipt-release-file-kind"),
        "release",
      );
      await waitFor(
        async () => (await fault())["file-kind"]?.released,
        5000,
        "old A lookup released",
      );
      assert.equal((await fault())["file-kind"].timedOut, false);
      assert.match(
        await cmd("getText", "workspace-file-path"),
        /owned-nav-B\.ts$/,
      );
      assert.equal(
        await client.command("getText", { selector: editor }),
        "B newer unsaved draft",
      );
      await client.capture("native-late-lookup-retains-b-draft.png");
      await client.command("click", { selector: link("owned-nav-A.ts") });
      await cmd("waitFor", "workspace-file-unsaved-dialog");
      await cmd("click", "workspace-file-unsaved-cancel");
      assert.equal(
        await client.command("getText", { selector: editor }),
        "B newer unsaved draft",
      );
      await client.command("click", { selector: link("owned-nav-A.ts") });
      await cmd("waitFor", "workspace-file-unsaved-dialog");
      await cmd("click", "workspace-file-unsaved-save");
      await cmd("waitFor", "workspace-file-path", { text: "owned-nav-A.ts" });
      await cmd("waitFor", "workspace-file-edit-button");
      assert.equal(await readFile(pathB, "utf8"), "B newer unsaved draft");
      await cmd("click", "workspace-file-edit-button");
      await client.command("fill", {
        selector: editor,
        value: "A discarded draft",
      });
      await client.command("click", { selector: link("owned-nav-B.ts") });
      await cmd("waitFor", "workspace-file-unsaved-dialog");
      await cmd("click", "workspace-file-unsaved-discard");
      await cmd("waitFor", "workspace-file-path", { text: "owned-nav-B.ts" });
      await cmd("waitFor", "workspace-file-edit-button");
      assert.equal(await readFile(pathA, "utf8"), "A original\n");
      // An absolute link in a different directory proposes a new workspace
      // target. Its target must wait for the current file's dirty decision.
      await cmd("click", "workspace-file-edit-button");
      await client.command("fill", {
        selector: editor,
        value: "B cross-target draft",
      });
      await cmd("waitFor", "workspace-file-save-button", { enabled: true });
      await client.command("click", { selector: link("owned-nav-C.ts") });
      await cmd("waitFor", "workspace-file-unsaved-dialog");
      await cmd("click", "workspace-file-unsaved-cancel");
      assert.match(
        await cmd("getText", "workspace-file-path"),
        /owned-nav-B\.ts$/,
      );
      assert.equal(
        await client.command("getText", { selector: editor }),
        "B cross-target draft",
      );
      await client.command("click", { selector: link("owned-nav-C.ts") });
      await cmd("waitFor", "workspace-file-unsaved-dialog");
      await cmd("click", "workspace-file-unsaved-save");
      await cmd("waitFor", "workspace-file-path", { text: "owned-nav-C.ts" });
      await cmd("waitFor", "workspace-file-edit-button");
      assert.equal(await readFile(pathB, "utf8"), "B cross-target draft");
      await cmd("click", "workspace-file-edit-button");
      await client.command("fill", {
        selector: editor,
        value: "C discarded draft",
      });
      await cmd("waitFor", "workspace-file-save-button", { enabled: true });
      await client.command("click", { selector: link("owned-nav-B.ts") });
      await cmd("waitFor", "workspace-file-unsaved-dialog");
      await cmd("click", "workspace-file-unsaved-discard");
      await cmd("waitFor", "workspace-file-path", { text: "owned-nav-B.ts" });
      await cmd("waitFor", "workspace-file-edit-button");
      assert.equal(await readFile(pathC, "utf8"), "C original\n");
      await client.capture("native-cross-target-decisions.png");

      await client.command("click", { selector: link("owned-report.html") });
      await assertHtmlPreview("owned-report.html", fileHtml);
      await client.capture("native-workspace-html-preview.png");
      await cmd("click", previewCode);
      await assertHtmlPreview("HTML 预览", fencedHtml);
      assert.equal(Number(await cmd("getElementCount", browserTab)), 1);
      assert.equal(Number(await cmd("getElementCount", previewFrame)), 1);
      await client.capture("native-fenced-html-preview.png");
      assert.equal(fixture.requests.length, 1);
      return {
        native: true,
        oldKindReplyIgnored: true,
        firstEditNoModal: true,
        cancel: true,
        save: true,
        discard: true,
        localProviderRequests: 1,
        paidProviderRequests: 0,
        crossTargetCancel: true,
        crossTargetSave: true,
        crossTargetDiscard: true,
        workspaceHtmlPreview: true,
        fencedHtmlPreview: true,
        originalConversationPreserved: true,
      };
    } catch (error) {
      client.markFailed();
      await client.capture("failure.png").catch(() => {});
      throw error;
    } finally {
      assert.equal((await client.stop()).cleaned, true);
    }
  },
);
