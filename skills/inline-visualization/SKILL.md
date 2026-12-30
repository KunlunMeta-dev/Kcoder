---
name: inline-visualization
description: "Render or revise a diagram, chart, map or interactive explanation inside Studio with ShowWidget. Use file workflows for downloadable deliverables."
license: MIT
metadata:
  kcoder:
    category: visualization
    references: on_demand
    tags: [widget, chart, diagram, map, interactive, 内嵌, 图表, 交互演示, 可视化, 流程图, 地图]
    requires_tools: [show_widget]
---

# Studio inline visuals

Use when `ShowWidget` is available and a visual helps the user understand a relationship, comparison, trend or adjustable scenario. For an existing visual, update its saved revision. A request to open a file, build a website or deliver a slide deck needs that actual artifact. A short factual answer rarely needs a widget.

## Choose the smallest working form

- For a small diagram, use `format: "svg"`, a viewBox, title and description, legible labels and generous spacing. Keep longer text in wrapping HTML. Do not rely on color alone.
- For data, use managed HTML with inert JSON declarations. For a chart use `data-kcoder-chart` and `libraries: ["chart_js"]`. A map uses `data-kcoder-map` and `["d3","topojson"]`. An adjustable compound-interest example uses the supported recipe.
- For these declarations, complex layouts, chart limits or rendering failures, use `Read` on [managed examples and recovery](references/managed-widgets.md) relative to the Skill base directory. Skip this read for a straightforward SVG.
- Managed mode cannot execute arbitrary JavaScript, load external resources, submit forms or embed frames. Use isolated HTML only when the attached tool and host explicitly support and authorize it. If interaction is essential, disclose any unavailable behavior.

## Call once, then use the receipt

| Goal | Fields |
|---|---|
| New render | `action: "render"`, `title`, `summary`, `format` and `widget_code`. Omit IDs, revision and read selectors. |
| Read | `action: "read"` with an actual `widget_id`. Omit revision for latest. Use `include_source: true` only if needed. Check truncation at 64 KiB. |
| Update | Send the complete render fields with the same `widget_id` and current `expected_revision`. On conflict read the latest version and reconcile changes. |
| Lost result | Read with the original provider `lookup_tool_call_id`, adding `lookup_attempt_id` if needed. Never invent an ID or repeat a render to check it. |

Send markup as a single JSON string, without another serialization layer or Markdown fences. Nonblank title and summary must fit 256 and 4096 UTF-8 bytes respectively. Markup must fit 1 MiB. Keep the summary useful for text-only clients. Use the returned identity rather than file paths or guessed reference values.

Verify numbers, units, labels and sources. A committed result proves storage. Claim visual success only when a rendering observation supports it. A pending or offscreen component needs no new render. Repair a confirmed problem only when `repair_allowed` permits, at most twice per task.

Give the conclusion in ordinary text. Insert the saved component on its own line in the final answer. Concatenate `::kcoder-widget{widget_id=`, the JSON-quoted returned ID, ` revision=`, the returned numeric revision and `}`. Keep the reference outside code fences. Do not repeat the markup or create a duplicate widget.
