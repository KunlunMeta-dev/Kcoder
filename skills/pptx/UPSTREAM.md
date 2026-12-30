# Upstream source

- Project: https://github.com/anthropics/skills
- Upstream path: `skills/pptx`
- Upstream commit: `e4bb5d960d87126ff3b3a8af1a104b7db67560ba` (2026-11-16, "Update docx, pptx and xlsx skills: zipfile unpack, zip -y, validate.py and soffice.py fixes (#2221)")
- License: Apache License 2.0, see [LICENSE.txt](LICENSE.txt). Upstream relicensed this skill from its former proprietary terms in commit `2c5958ecac7cee2b583967a2c4981d0f4a75c579` ("Move Office skills to the Apache 2.0 license (#2146)").
- Upstream ships no `NOTICE` file for this skill.

## KCoder changes relative to that commit

- `SKILL.md`: the reading guidance points to KCoder's `Read` tool for slide titles, text, tables and speaker notes first, and keeps `scripts/slide_text.py` for chart data and picture alt text.
- `SKILL.md`: the dependency notes say KCoder provides `pptxgenjs` and `node` in the local Studio target, that `require` (not `import`) resolves it, and that other targets install it when `require('pptxgenjs')` fails; `react-icons`, `react`, `react-dom` and `sharp` are marked as not provided. Upstream calls them all preinstalled.
- KCoder revised `SKILL.md` for English and Chinese discovery and enabled `metadata.kcoder.references: on_demand`. Split creation, templates, design, script options and three-stage QA into `references/`. Staging and rendering use new output paths.
- All files are shipped with mode `0644`. KCoder bundles skill resources without executable bits; upstream marks some scripts executable.
- Added this `UPSTREAM.md`.
