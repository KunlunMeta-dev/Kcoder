import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceBrowserDocument } from "../../renderer/src/components/layout/workspace-panels/WorkspaceBrowserDocument";
import { workspaceMediaReader } from "../../renderer/src/lib/workspace-html-media";
import "../../renderer/src/i18n";

const root = createRoot(document.getElementById("preview")!);
Object.assign(window, {
  displayDocument(content: string | null, files?: Record<string, string>) {
    const reads: string[] = [];
    Object.assign(window, { documentReads: reads });
    // Only the owned fixture supplies chunks. Parsing, isolation and execution
    // use the same workspace reader and native document view as Studio.
    const readMedia = files && workspaceMediaReader(async (device, path, offset, _revision, workspace) => {
      reads.push(path);
      if (device !== "owned" || workspace !== "/project" || offset !== 0 || !Object.hasOwn(files, path))
        throw new Error("Unexpected fixture file request");
      const bytes = new TextEncoder().encode(files[path]);
      return { path, name: path.split("/").at(-1)!, size: bytes.length, offset, eof: true,
        contentBase64: btoa(String.fromCharCode(...bytes)) };
    }, "owned", "/project/index.html", "/project");
    root.render(
      content === null
        ? null
        : createElement(WorkspaceBrowserDocument, {
            document: { status: "ready", title: "棋盘.html", content, readMedia },
          }),
    );
  },
});
