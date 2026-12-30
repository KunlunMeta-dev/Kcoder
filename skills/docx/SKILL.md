---
name: docx
description: "Create, read, edit or review a Word document (.docx) or template (.dotx), including styles, tables, tracked changes and comments. Word 文档、模板、修订、批注、排版。"
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    references: on_demand
    tags: [Word, document, docx, Word文档, 模板, 修订, 批注, 文档排版]
---

# DOCX creation, editing, and analysis

Use `Read` on the relevant guide under the skill base directory. Resolve bundled scripts from that same directory. Keep inputs intact and work on a separate output unless the user specifies otherwise.

## Read

`Read` returns paragraphs and tables. Use `pandoc -t markdown file.docx` for headings and lists, adding `--track-changes=all` for review markup. Reading alone requires no repack. Convert a legacy `.doc` to a working `.docx` with `python scripts/office/soffice.py --headless --convert-to docx file.doc`.

## Create or revise

- For new documents, consult [docx-js layout and styles](references/creation.md). Local Studio provides Node and the CommonJS module. Try `require('docx')` before installing anything. Use one `Paragraph` per paragraph, `LevelFormat.BULLET` for lists and a styled `HeadingLevel` per heading level. Set table `columnWidths` and every cell's width in DXA. Match the requested paper size.
- For existing files, follow [OOXML edits, tracked changes and comments](references/editing.md). Use Python `zipfile` in an empty directory, run `python scripts/merge_runs.py unpacked/` and edit `word/document.xml` without pretty printing. Preserve template type, styles and relationships. Repack from inside the directory using `zip -XrDy` into a fresh archive.
- For redlines, mark old text with `w:del` and `w:delText`, new text with `w:ins`, and set the requested `w:author`. Accept changes only when requested with `python scripts/accept_changes.py in.docx out.docx`. Check deleted paragraph marks in XML if the preview shows a stray bullet.
- For comments, run `python scripts/comment.py unpacked/ "Comment"`. Insert its printed `commentRangeStart`, `commentRangeEnd` and `commentReference` markers at the target before repacking.

## Check the deliverable

Run `python scripts/office/validate.py out.docx`. For edits add `--original in.docx` and for tracked edits add `--author "Legal Team"`, replacing the example with the name used in your new `w:ins` or `w:del` elements. This enables a comparison of all text changes against the original, without filtering by author. [Render to PDF and page images](references/render.md) and check page breaks, tables, headings and annotations. Report any checks that could not run. If only code was requested, include the run and verification commands.
