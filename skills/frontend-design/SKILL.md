---
name: frontend-design
description: Design and implement a new web interface or deliberately restyle an existing page, dashboard or component. Use for visual hierarchy, typography, responsive layout and interaction design. Skip logic-only fixes and content-only edits.
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    tags: [前端设计, 网页设计, 界面美化, 页面改版, 落地页, 响应式布局, 组件设计, UI]
    references: on_demand
---

# Frontend design

Modified by KCoder for scoped UI work and implementation checks.

## Start with the actual task

Identify the primary user, their next action and the most important content. Inspect the surrounding interface, components, design tokens, accessibility conventions, locale and existing states. Preserve the framework, working behavior and requested scope. A fix to one dialog should leave unrelated pages alone. For a design review, report findings without changing code unless implementation was requested.

## Choose a direction and build it

- For a new surface, derive a focal point from the subject. A product may need an interactive demonstration, a dashboard may need the current exception and its remedy. For existing work, reuse its visual language and address the stated problem.
- Decide on semantic colors, type roles, grid, reading order and responsive transitions. Aim for one memorable feature. Reserve numbering for sequences, dividers for grouping and motion for meaningful changes. Keep repeated elements consistent.
- Match visual density to the task. Keep prose near or below 80 characters per line where suitable. Check weights, line height, fallback fonts and long localized labels. Scope CSS so a broad selector cannot silently override component spacing.
- Write compact, concrete copy in the intended locale. Use the same verb for an action and its confirmation. Give empty, loading, error and success states a purpose. Avoid invented metrics, testimonials and unsupported claims.
- Use `Read` on [design review examples](references/review.md) relative to the **Skill base directory** only when exploring alternative treatments or refining copy.

## Check the result

Run the project's relevant checks. When a browser is available, inspect the rendered interface at narrow and wide sizes, exercise the main interaction and recovery path, and test keyboard navigation, visible focus, contrast, text expansion and reduced motion. Inspect screenshots for clipping and unnecessary decoration. Fix the most consequential issue and verify it again. Report what was implemented and which checks could not be run.
