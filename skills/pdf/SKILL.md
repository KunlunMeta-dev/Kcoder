---
name: pdf
description: "Read, create, merge or split PDF files, extract text, tables or images, OCR scans, fill forms, rotate pages or add watermarks. PDF 合并、拆分、表格提取、扫描件识别、表单填写、水印。"
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    references: on_demand
    tags: [PDF, OCR, form, 表格提取, 文档合并, 拆分, 扫描件识别, 水印, 表单]
---

# PDF Processing Guide

Use `Read` for a quick inspection. For a long PDF specify `pages`, such as `"1-5"`, up to 20 pages per request. A scan may return images. Check the requested range, page order and whether each relevant page has selectable text. Preserve the original file.

Resolve links and bundled scripts from the skill base directory. Consult the guides needed for the requested operations. For example, combining scanned pages requires both the pages and extraction guides. Use OCR where the image shows meaningful text missing or garbled in extraction. Check the page image first so blank pages or sparse labels do not trigger unnecessary OCR.

- [Extraction and OCR](references/extraction.md). For layout try `pdftotext -layout`. For tables use `pdfplumber` and `page.extract_tables()` per page. Inspect repeated headers and split cells before combining rows with pandas and exporting to Excel. For image-only pages use `pdf2image` and `pytesseract` with Poppler, Tesseract and the right language data. Check dependencies first. OCR text alone does not add a searchable layer to the original PDF. Verify names and numbers against the page image.
- [Pages and watermarks](references/pages.md). Use `pypdf` with `PdfReader` and `PdfWriter` to append pages in the requested order, split, rotate or inspect metadata. Map one-based page numbers to zero-based indices. For a watermark prepare a matching page and use `merge_page` on every target. Use a known password only for an authorized operation and keep it out of scripts and logs.
- [Generate with ReportLab](references/reportlab.md). Use `SimpleDocTemplate` and `Paragraph` for flowing text. Use `<sub>` and `<super>` markup for subscripts and superscripts. Register a font covering the actual characters, including Chinese text on watermarks.
- [Fill forms](FORMS.md). Start with `python scripts/check_fillable_fields.py input.pdf`. For interactive forms inspect field IDs, page numbers and valid option values before filling. For flat forms check coordinates and validate bounding boxes before annotating. Inspect the rendered result.
- [Advanced operations](REFERENCE.md) covers pypdfium2, JavaScript, precise coordinates, optimization and troubleshooting.

Reopen the saved output and verify page count, order, orientation, intended edits and preserved content. Render affected pages to check clipping and glyphs. State any pages or checks that remain unverified.
