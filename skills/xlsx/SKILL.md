---
name: xlsx
description: "Create, edit, audit or convert an Excel spreadsheet (.xlsx, .xlsm, .xltx), clean CSV/TSV data, or check formulas and charts. Excel 表格、电子表格、工作簿、公式、财务模型。"
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    references: on_demand
    tags: [Excel, CSV, spreadsheet, 电子表格, 工作簿, 公式, 财务模型]
---

# XLSX creation, editing, and analysis

## Choose the workflow

- **Quick look** — `Read` shows cell coordinates and cached formula values. `[no cached value]` requires recalculation before relying on the number. `markitdown file.xlsx` gives a sheet overview without coordinates.
- For a model audit, open the original twice with `openpyxl.load_workbook`. Use the default for formulas and `data_only=True` for cached values. Never save the latter. Keep read-only work separate from changes.
- For bulk import or export, use `pandas`. Check the delimiter, encoding, row count, header positions, dates and identifiers with leading zeros. Keep formulas and styles in a workbook-aware path.
- Before editing, use `Read` on [workbook and chart compatibility](references/workbooks.md) under the skill base directory. Save a new copy. Preserve template conventions, formulas outside the request, VBA with `keep_vba=True` and rich text with `rich_text=True`. Check drawings and slicers before a round trip. Only the top-left cell (A1 in A1:C1) of a merged range is writable.

## Build and check

Match requested worksheet names, headers and calculations. Use live formulas such as `=SUM(B2:B9)`, guard zero or missing denominators and specify each result's `number_format`. Quote sheet names with spaces, as in `='Staff List'!B2`. Prefer `INDEX` and `MATCH` over unsupported lookup or spill functions.

Label assumptions and cite their sources. For [financial models](references/finance.md), separate blue hardcoded inputs from black formulas, reference assumptions with absolute addresses, and store 12% as `0.12` formatted `0.0%`. Respect existing styles. For new files use a consistent professional font such as Arial. For fill-in templates include an input legend and an example row unless the user needs an empty template.

For every output containing formulas, follow [recalculation and exceptions](references/formulas.md). Run `python scripts/recalc.py output.xlsx` from the skill base with the output path resolved. The helper uses LibreOffice on a copy and writes cached results to the supplied file. Inspect the JSON even on exit 0. An `error` means no recalculation. Fix `errors_found` and recheck. Inspect `not_computed` even on success and flag unresolved dependencies or stale values. Independently check sample outputs and boundary rows against expected numbers. Never claim unverified formulas passed.

Try the needed Python imports first. Install missing dependencies only in an authorized environment.
