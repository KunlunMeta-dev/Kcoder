---
name: skill-creator
description: "Create, revise, test or benchmark a reusable KCoder skill. Use for SKILL.md authoring and trigger tuning. 编写、优化或评测技能，排查误触发和漏触发。"
license: Apache-2.0
metadata:
  kcoder:
    category: skills
    tags: [skills, authoring, evals, benchmark, 技能编写, 技能评测, 触发词]
    references: on_demand
---

# Skill creator

Start with the requested outcome. For “turn this into a skill”, recover the actual inputs, successful steps, corrections, and acceptance checks from the conversation. For a revision, inspect the current skill and a failure example before changing it. Ask only about decisions that would change the result or where it belongs.

## Choose the right target

- Use the active skill catalog or `DiscoverSkills` to find related workflows. Use `Skill` to load instructions. A search result alone does not activate them.
- For an installed project skill, use `SkillManage` when attached. Check `list` and `view` for the source and `revision_sha256`. Pass that revision as `expected_revision` to `patch`, `edit`, `write_file` or `remove_file`. Re-read after each update. If a revision changed, reconcile it before retrying. Respect trust, scanning and read-only sources.
- Use `create` with `name` and complete `content` for a new project skill. For a supporting file use `write_file` with `file_path` and `file_content`. If management is unavailable, report the limitation. Do not enable tools, edit an installed bundle or change trust to get around it.
- When the user requests versioned source files, work in their designated source directory using the available file tools. Preserve unrelated edits, existing metadata, resource paths, licenses and attribution. Keep evaluation outputs outside the skill.

## Write the smallest useful workflow

A minimal entry can look like this.

```markdown
---
name: release-summary
description: "Use when turning merged changes into customer release notes. 根据已合并变更编写面向客户的发布说明。"
---

Group changes by user impact. Cite the supplied change IDs, flag missing evidence and omit internal deployment notes. Return a draft for review.
```

Choose a short lowercase hyphenated name matching the directory. Put the distinguishing task, likely vocabulary and meaningful exclusions in the description. Include relevant Chinese and English search terms when the audience uses both. Avoid broad triggers such as every mention of a file extension.

Keep the entry focused on decisions, required inputs, side effects, failure handling and observable success. Explain unusual constraints. Give one realistic input/output pair when formatting matters. Put repeated deterministic operations in `scripts/`, reusable templates in `assets/`, and conditional detail in `references/`. For substantial references, set `metadata.kcoder.references: on_demand` and link each file at its point of use. Use model-visible tool names in instructions and native identifiers in KCoder settings and `requires_tools`. Never imply that loading the skill grants access.

## Check and deliver

Read only the guide needed, using `Read` relative to this skill's activation base directory.

- For task examples, baseline comparisons, grading, iteration, or a review page, read [Benchmarking](references/benchmark.md). For data shapes see [JSON schemas](references/schemas.md).
- For false positives, missed triggers or a requested description experiment, read [Trigger evaluation](references/triggering.md). Live runs require an authorized model, isolated workspace and bounded budget.
- For a local source tree, set `CREATOR` to this skill's absolute base directory and `SKILL` to the absolute target directory. If shell execution is available, check frontmatter with `python3 -B "$CREATOR/scripts/quick_validate.py" "$SKILL"` using PyYAML. This checks the portable format only. Verify resource paths, exercise any changed helper on a fixture and check a realistic success and a nearby non-match. Report unavailable checks separately.

For a requested distributable, inspect the complete source tree for private files and links, then package from a clean staging copy. Set `OUT` to a fresh destination outside the skill and run `(cd "$CREATOR" && python3 -B -m scripts.package_skill "$SKILL" "$OUT")`. The ZIP-based `.skill` excludes root `evals/` and common caches. Check its file list and every referenced runtime resource. Give the user the resulting path and validation evidence. Installation, publication and external sharing are separate actions.
