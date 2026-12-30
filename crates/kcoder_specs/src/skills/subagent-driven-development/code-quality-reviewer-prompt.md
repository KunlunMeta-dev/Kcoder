# Code Quality Reviewer Prompt Template

Use this template when dispatching a code quality reviewer subagent.

**Purpose:** Verify implementation is well-built (clean, tested, maintainable)

**Only dispatch after spec compliance review passes.**

Fill in `requesting-code-review/code-reviewer.md` with these values before calling `Agent`.

- `DESCRIPTION` — task summary from the implementer's report
- `PLAN_OR_REQUIREMENTS` — Task N from [plan-file]
- `BASE_SHA` — commit before the task
- `HEAD_SHA` — current commit

```
Agent:
  subagent_type: "general-purpose"
  description: "Review code quality for Task N"
  prompt: |
    [Completed review instructions from the template]
```

**In addition to standard code quality concerns, the reviewer should check:**
- Does each file have one clear responsibility with a well-defined interface?
- Are units decomposed so they can be understood and tested independently?
- Is the implementation following the file structure from the plan?
- Did this implementation create new files that are already large, or significantly grow existing files? (Don't flag pre-existing file sizes — focus on what this change contributed.)

**Code reviewer returns:** Strengths, Issues (Critical/Important/Minor), Assessment
