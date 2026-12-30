# Upstream source

- Project: https://github.com/anthropics/skills
- Upstream path: `skills/xlsx`
- Upstream commit: `e4bb5d960d87126ff3b3a8af1a104b7db67560ba` (2026-11-16, "Update docx, pptx and xlsx skills: zipfile unpack, zip -y, validate.py and soffice.py fixes (#2221)")
- License: Apache License 2.0, see [LICENSE.txt](LICENSE.txt). Upstream relicensed this skill from its former proprietary terms in commit `2c5958ecac7cee2b583967a2c4981d0f4a75c579` ("Move Office skills to the Apache 2.0 license (#2146)").
- Upstream ships no `NOTICE` file for this skill.

## KCoder changes relative to that commit

- `SKILL.md`: the quick look guidance points to KCoder's `Read` tool, which lists cells with coordinates and cached formula values and marks formulas without a cached value.
- KCoder revised `SKILL.md` for English and Chinese discovery and enabled `metadata.kcoder.references: on_demand`. Moved recalculation semantics, formula compatibility, workbook details and financial conventions into `references/`. Clarified read-only audits, validation and the handling of missing dependencies.
- All files are shipped with mode `0644`. KCoder bundles skill resources without executable bits; upstream marks some scripts executable.
- Added this `UPSTREAM.md`.
