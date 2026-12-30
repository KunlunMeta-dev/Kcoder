# Evaluate a skill on real tasks

Use this workflow for task quality. For matching a description to a query, use [trigger evaluation](triggering.md).

## Define success

Start with representative requests, including one edge case from actual feedback. For a release-note skill, test mixed customer and internal changes, then a change with no evidence. For a document skill, check that the generated file reopens and the requested data survives. Taste and audience fit need human review.

Keep test inputs separate from expected results. A portable fixture in `evals/evals.json` can use this form. A host may instead keep evaluations outside its published packages.

```json
{
  "skill_name": "release-summary",
  "evals": [
    {
      "id": 1,
      "prompt": "Write a customer update for merged change A17, which restores offline export. The deployment token is an internal note.",
      "expected_output": "A short draft explaining the restored export capability.",
      "files": [],
      "expectations": ["Explains offline export", "Cites A17", "Excludes deployment notes"]
    }
  ]
}
```

## Compare fairly

Use a fresh work directory per iteration, case, configuration and run. For example, use `iteration-1/eval-1/with_skill/run-1/` and `iteration-1/eval-1/without_skill/run-1/`. For a revision compare against the previous version with its original resources. Keep model, tools, task, inputs, permission scope, time and token budgets comparable. Confirm which version was actually active and that the baseline did not inherit its instructions. If isolation is unavailable, label the result a single-run check.

Independent cases can run concurrently within the agreed budget. If `Agent` is available, give each worker the same raw prompt, input paths and an exclusive output directory. Never send the expected answer. For example, ask it to complete the supplied release-note request, save the draft under its assigned `outputs/` and record what it could verify. Track each returned agent ID and wait for terminal results. A queued call or elapsed timeout proves no completion. Keep failed and interrupted runs visible. Reconcile unknown effects before attempting a repeat.

Save the input prompt and case ID in `eval_metadata.json` under the case directory. Also put a copy in each run directory so the reviewer can find it. Save deliverables under `outputs/`, and a redacted transcript or evidence record alongside that directory. Keep measured durations and available token counts in `timing.json` following [schemas](schemas.md). Missing measurements are unknown. A report generator's default zero is not a measurement.

## Grade and review

Use [the grader](../agents/grader.md) for expectation-by-expectation checks. Verify the actual artifact or authoritative receipt before accepting a claim. Each entry in `grading.json` needs `text`, `passed` and `evidence` in its `expectations` array. Include `summary` with `passed`, `failed`, `total` and `pass_rate`. Reconcile expected runs with collected grades because the aggregator can skip missing files. Keep application failures and infrastructure errors separate.

For a blind comparison, hide configuration labels, randomize the A/B order, give [the comparator](../agents/comparator.md) both outputs and the original request, then use [the analyzer](../agents/analyzer.md) to trace differences back to the instructions. Separate repeated failures from outliers.

Set `RUN` to the absolute iteration directory, `NAME` to the target skill name and `CREATOR` to this skill's absolute base directory. These commands aggregate existing runs and create a local, standalone review page without launching a server.

```bash
python3 -B "$CREATOR/scripts/aggregate_benchmark.py" "$RUN" --skill-name "$NAME"
python3 -B "$CREATOR/eval-viewer/generate_review.py" "$RUN" \
  --skill-name "$NAME" --benchmark "$RUN/benchmark.json" --static "$RUN/review.html"
```

Inspect `benchmark.json`, `benchmark.md` and the report before sharing. The viewer embeds output content. Use only material suitable for its intended audience. On later iterations, add `--previous-workspace "$PREVIOUS"` to load earlier outputs and feedback. Static reviews download `feedback.json`. Read the returned file when provided, and keep each iteration's feedback with its own data.

Use qualitative comments and failure patterns to improve the general decision rule. For example, replace repeated date parsing code with a tested helper if several runs independently rebuilt it. Preserve successful behavior, rerun the affected cases and one unrelated control, and stop when the requested goal or authorized budget is reached.
