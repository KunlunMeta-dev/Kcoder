# Upstream source

- Project: https://github.com/anthropics/skills
- Upstream path: `skills/pdf`
- Upstream commit: `e4bb5d960d87126ff3b3a8af1a104b7db67560ba` (2026-11-16, "Update docx, pptx and xlsx skills: zipfile unpack, zip -y, validate.py and soffice.py fixes (#2221)")
- License: Apache License 2.0, see [LICENSE.txt](LICENSE.txt). Upstream relicensed this skill from its former proprietary terms in commit `2c5958ecac7cee2b583967a2c4981d0f4a75c579` ("Move Office skills to the Apache 2.0 license (#2146)").
- Upstream ships no `NOTICE` file for this skill.

## KCoder changes relative to that commit

- KCoder revised `SKILL.md` for English and Chinese discovery and enabled `metadata.kcoder.references: on_demand`. Moved Python and CLI recipes into `references/` and linked the original `FORMS.md` and `REFERENCE.md`. Added page and output checks. Standalone examples include their imports and the rotation example retains all pages. Password examples use protected input.
- All files are shipped with mode `0644`. KCoder bundles skill resources without executable bits; upstream marks some scripts executable.
- Added this `UPSTREAM.md`.
