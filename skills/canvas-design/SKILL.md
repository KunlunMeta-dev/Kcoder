---
name: canvas-design
description: Compose original static visual artwork for PNG or PDF delivery, including posters, covers, art prints and coordinated multi-page pieces. Use when spatial composition, imagery and type are the main deliverable.
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    tags: [海报设计, 封面设计, 静态视觉, 艺术印刷, 版式设计, 招贴画, poster]
    references: on_demand
---

# Canvas design

Modified by KCoder for print layout, font selection and export checks.

Use this for a finished visual composition. PDF extraction, document conversion, interactive interfaces and generative sketch controls are separate tasks. Preserve an explicit brief, supplied assets, required copy, language, dimensions and output format.

## Compose

- Set the page or pixel dimensions and intended viewing distance first. Default to one page. Give the subject a clear visual hierarchy through scale, form, spacing and a restrained palette. Build an original composition. A detail from the subject can guide a shape, texture or repeated motif.
- For an open brief, choose a visual principle and make it observable. Use `Read` on [composition studies](references/composition.md) only when comparing directions. Resolve resources from the **Skill base directory**.
- Integrate type into the image. Preserve names, dates, factual details and mandatory copy. For sparse posters, let an image or typographic gesture carry the message. For denser work, group related information and keep secondary text legible at final size.
- Select complementary display and supporting faces from [canvas-fonts](canvas-fonts/) or available licensed fonts. Check glyph coverage for every language, including punctuation. Set a suitable fallback before measuring line breaks. Respect the font licenses when embedding or redistributing fonts.
- For a series, keep margins, palette and type roles coherent while varying the composition. Refine alignment, intentional overlaps, contrast and negative space before adding ornament.

## Export and inspect

Deliver the requested PNG or PDF. Favor vector shapes and embedded type for print when supported. For raster output check actual pixel dimensions. Keep required content within safe margins and extend only intended bleed past trim.

Render each exported page and inspect at full size and as a thumbnail. Check page count, crop, font substitution, missing glyphs, accidental overlaps and readable contrast. Fix the source and re-export if needed. Include a short explanation of the visual principle if useful, or a separate Markdown statement when requested. Clearly distinguish a draft or unverified export from a checked final file.
