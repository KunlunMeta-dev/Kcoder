---
name: web-artifacts-builder
description: "Build a multi-component React app or interactive dashboard as one portable HTML file. 用 React 制作可离线打开的交互网页、仪表盘或单文件 HTML 原型。"
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    category: development
    tags: [React, TypeScript, Tailwind, shadcn, bundle, standalone, 网页打包, 交互原型]
---

# Portable web artifacts

Use this workflow when a multi-component interface needs a single HTML deliverable. For a small static page, plain HTML may suffice. For an in-chat Studio visualization, use the available `ShowWidget` workflow when that matches the request.

## Build

Resolve the scripts from the **Skill base directory** returned at activation. Set `BUILDER` to that absolute path. Run Bash commands from an authorized workspace, keeping generated dependencies and outputs outside the skill. The helpers need Bash, Node, pnpm, tar and package registry access. They install local dependencies and may run package lifecycle scripts. Respect project policy and the user's installation scope. If prerequisites are unavailable, use the project's existing build path or explain the blocker.

The initializer takes one unused directory name in the current directory matching `[a-z0-9][a-z0-9._-]*`. It refuses existing paths. The initializer checks Node 18 or later. Use a Node release supported by the actual Vite scaffold and package manager. The setup selects React and TypeScript, configures Tailwind, and extracts the bundled shadcn/ui components. Inspect installed versions before relying on component APIs.

```bash
bash "$BUILDER/scripts/init-artifact.sh" dashboard
```

For an existing project skip initialization. Inspect its entry point, scripts and lockfile first. Use its conventions for styling, layout, keyboard navigation, responsive states and data handling. In the generated project, import components such as `import { Button } from "@/components/ui/button"`. Use `Read` and the attached editing tools to change the actual source. Keep local assets, routes and runtime data usable from a file URL.

## Bundle and verify

From the project root containing `index.html` and `package.json`, run the following command in the same shell where `BUILDER` is set.

```bash
bash "$BUILDER/scripts/bundle-artifact.sh"
```

The bundler takes no arguments. It adds Parcel, its path resolver and html-inline, creates a missing `.parcelrc`, builds in a temporary directory and writes `bundle.html`. Inline or remove remaining remote fonts, lazy chunks and runtime fetches when offline use is required. A successful build alone cannot prove offline behavior.

Open the final file in a clean browser with the development server stopped and network requests blocked. Check the main interaction, a narrow viewport and browser errors. For Playwright guidance see the `webapp-testing` skill if available. Deliver the verified HTML path and note any unverified behavior or remaining network dependency. Publish only when requested.
