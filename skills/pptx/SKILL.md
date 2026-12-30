---
name: pptx
description: "Create, read or edit a PowerPoint slide deck (.pptx) or template (.potx), including layouts, native charts and speaker notes. PPT 演示文稿、幻灯片、模板、演讲备注。"
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    references: on_demand
    tags: [PowerPoint, PPT, presentation, 演示文稿, 幻灯片, 演讲备注, 演讲稿]
---

# PPTX creation, editing, and analysis

Use `Read` for the guide matching the task. Resolve [bundled scripts and dependencies](references/scripts.md) from the skill base directory. Preserve the original deck and work in a fresh output directory.

## Inspect

`Read` returns slide titles, text, tables and speaker notes. Run `python scripts/slide_text.py deck.pptx` for chart data and picture alt text, or `python scripts/thumbnail.py deck.pptx deck-thumbs` for a layout grid. Use a distinct prefix for each deck. No repacking is needed to answer questions.

## Create

1. Use [content, layout and typography](references/design.md) to plan a coherent sequence. Preserve supplied branding. Make each slide support a point with legible evidence. Leave room for wrapping and citations.
2. Follow [pptxgenjs, charts and structured decks](references/creation.md). Local Studio provides Node and `require('pptxgenjs')`. Use one `new pptxgen()` per file. Set `pres.layout` before adding slides. The default 16:9 canvas is 10 × 5.625 inches. Use six hex digits without `#`, fresh options objects, `bullet: true` and `isTextBox: true` on non-placeholder text. Put speaker notes in `slide.addNotes("...")` once per slide.
3. Use native `addChart` where possible. For stacked bars set `barGrouping: "stacked"`, a title, `chartColors`, `showValue: true` and `dataLabelPosition` of `ctr`, `inEnd` or `inBase`. Define both axes on dual-axis charts. Apply theme colors with `scripts/apply_theme.js` after `writeFile()`.

## Edit a template or existing deck

Follow [slide structure and OOXML editing](references/templates.md). Keep `.potx` for an edited template. To deliver a deck, use PowerPoint Save As or follow the guide’s package conversion to produce `.pptx`. Changing the filename alone leaves a template. Select layouts before editing text. Unpack via Python `zipfile`. Duplicate with `python scripts/add_slide.py unpacked/ slide2.xml --after slide2.xml`, finalize `<p:sldIdLst>` in `ppt/presentation.xml` and run `python scripts/clean.py unpacked/` before replacing content. Preserve notes and formatting. Compare resolved chart targets in `ppt/slides/_rels/slideN.xml.rels`. If shared, create a separate chart and workbook for independent edits. Pack from inside the working directory into a fresh output.

## Verify each output

Follow [content, file and visual checks](references/verification.md). Extract slide text and check order, omissions and placeholders. Run `python scripts/office/validate.py output.pptx` and add `--original template.pptx` for template-derived work. Render through LibreOffice and `pdftoppm`, inspect every slide for overflow, contrast, overlap and alignment, and re-render after corrections. Disclose any unavailable checks.
