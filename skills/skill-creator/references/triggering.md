# Test discovery and activation

First check the selected target and active skill source. A disabled or shadowed skill, an untrusted project, missing required tools, or an unavailable loader cannot be repaired by rewriting its description. Inspect the current catalog, try `DiscoverSkills` when available, and verify a deliberate `Skill` activation separately. A successful manual load does not prove automatic selection.

## Build a discriminating set

Write a JSON array of realistic prompts with boolean labels. Include everyday and technical vocabulary, multiple languages when relevant, and near misses that share terms with the intended workflow. Avoid naming the skill in every positive example.

```json
[
  {"query":"把这三个已合并的变更写成给客户看的更新说明。","should_trigger":true},
  {"query":"Turn the attached change list into release notes for store managers.","should_trigger":true},
  {"query":"核对发布说明中 A17 这个编号是否存在，只查编号。","should_trigger":false},
  {"query":"Review the release pipeline for a missing build step.","should_trigger":false}
]
```

If the user wants to review labels interactively, copy [the review template](../assets/eval_review.html) into the evaluation workspace. Fill `__EVAL_DATA_PLACEHOLDER__` with JSON, escaping literal less-than signs as `\u003c` for the script context. HTML-escape the name and description in `__SKILL_NAME_PLACEHOLDER__` and `__SKILL_DESCRIPTION_PLACEHOLDER__`. Use the reviewed export as the input set.

## Run only authorized experiments

The CLI helpers require POSIX process groups. They call a model and can incur cost. Start from an isolated, already trusted project outside the target skill and outside any unrelated project tree. Use a dedicated profile and public sample prompts. The KCoder adapter writes temporary candidates under the closest project's `.kcoder/skills/`, checks trust, and removes its own candidates. Never add trust just to make a test pass. Reusing an active skill of the same purpose can skew the comparison.

Set absolute paths for `CREATOR`, `SKILL`, `QUERIES` and a private output directory `OUT`. Use an explicitly configured `MODEL`. Run the modules from the evaluation project with the skill base on Python's import path. The commands below are alternatives. Check the total number of queries, iterations, workers and per-call time against the user's budget first.

```bash
PYTHONPATH="$CREATOR" python3 -B -m scripts.run_eval \
  --backend kcoder --skill-path "$SKILL" --eval-set "$QUERIES" --model "$MODEL" \
  --num-workers 1 --runs-per-query 1 --timeout 45 > "$OUT/selection.json"
```

A single pass is a smoke test. For a requested tuning experiment, reserve separate positive and negative examples for evaluation. Each iteration runs the queries and can also request a proposed revision. Use a hard overall deadline and a model output cap in the chosen profile.

```bash
PYTHONPATH="$CREATOR" python3 -B -m scripts.run_loop \
  --backend kcoder --skill-path "$SKILL" --eval-set "$QUERIES" --model "$MODEL" \
  --num-workers 1 --runs-per-query 1 --timeout 45 --max-iterations 2 \
  --holdout 0.4 --report none --results-dir "$OUT" > "$OUT/loop.json"
```

The default protocol is KCoder. `--cli` or `SKILL_EVAL_CLI` selects an executable only. Choose another supported backend explicitly if the user requests it. CLI startup, invalid events, timeouts and failed terminal states are infrastructure failures. Check `summary.infrastructure_errors` before interpreting selection rates. A failed run cannot count as a correct negative.

Review false positives and missed activations. The loop ranks candidates by the held-out score when available. Recheck a proposed `best_description` against fresh cases and actual task quality before applying an authorized change. The optional `scripts.generate_report` module converts the loop JSON into HTML. A proposed description changes no installed skill by itself.
