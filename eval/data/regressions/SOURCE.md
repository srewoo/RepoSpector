# Regression golden set

136 public GitHub PRs (30 in `golden.json`, 45 in `golden-2.json`, 61 in `golden-3.json`) that were merged and later reverted or fixed because they introduced a defect. Each case has one golden comment: what a reviewer should have said on the original PR. Built 2026-11-18.

**What it measures: recall only.** Each PR has one known bug. Other real bugs in the same PR are not labelled, so a reviewer's precision on this set is meaningless. Report recall (and recall by severity), not precision or F1.

## Rules (fixed before searching)

1. Original PR merged between 2025-07-01 and 2026-10-31, at most 1,500 changed lines, buggy code in TypeScript/TSX, Python, Go, Java or Ruby.
2. A later merged PR reverts or fixes it and names the original PR (or its commit) as the cause of a bug.
3. The defect is in lines the original PR added, changed or removed. Excluded: reverts for product or process reasons, flaky tests, CI/build/config, dependency bumps, docs-only, test-only, performance without a code defect, and defects caused by a later unrelated change.
4. One golden comment per case, written as a reviewer would have written it on the original PR: where, what breaks, when. No hindsight (no fix, revert or issue references).
5. Severity on Martian's scale: Critical (security, data loss, core crash), High (feature broken in common use), Medium (wrong in a specific realistic case), Low (minor).
6. Mix: TypeScript 8, Python 7, Go 6, Java 5, Ruby 4. No repos from the Martian set (cal.com, discourse, grafana, keycloak, sentry). At most 3 cases per repo.

## Process

- Search: one agent per language read GitHub with `gh` (read-only), starting from revert PRs and fix PRs that cite an earlier PR ("introduced in", "regression", "caused by"). About 120 candidates were inspected in detail; most were rejected under rule 3 (process reverts, no named cause, dependency or CI origin) or rule 1 (too old, too large).
- Verification: a separate agent per batch, which had not done the search, re-checked every case against the fix PR and the original diff, and was told to look for reasons to drop or correct. Outcome on the first 30: 22 kept, 7 corrected (mostly bundled second claims removed, or severity lowered), 1 dropped (vercel/next.js#97821: defect only visible through deployment-adapter internals). One replacement was searched and verified the same way.
- `verification.json` records each verdict and reason, and the comment as originally proposed.
- `evidence` in each case gives the fix PR, a quote naming the cause, and the original lines.

## Batch 2 (2026-11-27, `golden-2.json`, `verification-2.json`)

Same rules, plus: none of batch 1's 19 repos; target mix TypeScript 12, Python 11, Go 10, Java 9, Ruby 8. Search: one agent per language (read-only `gh`), ~150 candidates inspected in detail. Verification: three separate skeptical agents re-checked every case against the API, the original diff and the fix PR: 48 proposed → 32 keep, 13 corrected (wrong stated consequence rewritten: hudi#17994, django#19519; bundled sites narrowed: vllm#43409; severity lowered: sglang#45631; locations and evidence quotes fixed), 3 dropped (seaweedfs#12753 and forem#24521 merged after the window; typeorm#11944 an intentional, tested feature). Result: 45 cases, TypeScript 9, Python 11, Go 9, Java 9, Ruby 7; High 16, Medium 28, Low 1. Multi-range locations were split into one entry per range. Weakest on detectability (need repo knowledge): cline#15185, fastlane#30158, gumroad#7141.

## Batch 3 (2026-12-24, `golden-3.json`, `verification-3.json`)

Same rules, plus: none of the 54 repos of batches 1 and 2. Search: one agent per language (read-only `gh`; Claude Sonnet), about 180 candidates inspected in detail, 67 proposed. Each searcher checked by script that the fix PR is merged, postdates the original and contains the quote, and that the original is inside the window and size limit. Verification: a separate agent per language that had not searched, told to look for reasons to drop or correct: 39 keep, 22 corrected, 2 dropped (sorbet#10364: the authored defect is in a C++ generator; camel#26467: the claimed regression does not happen in the code). Four more were dropped afterwards as weak fits the verifiers flagged (immich#25212 a feature lost in a refactor; kit#17096 the mismatch predates the PR; zulip#36208 only a logged exception; lucene#15722 no reported failure). Typical corrections: severity lowered where the failure needs a specific setting (9 cases), overstated or wrong mechanisms rewritten (opentofu#3967, dbeaver#41592, astro#15595, nats-server#7116), inferred consequences removed (nats-server#7387, chef#15306), quotes extended to name the defect. Result: 61 cases from 43 repos: Go 15, Python 14, TypeScript 13, Java 10, Ruby 9; Critical 4, High 23, Medium 32, Low 2. Weakest on detectability (need knowledge beyond the diff): kubernetes#134514, cockroach#168518, rocketmq#9913, gradle#38047, home-assistant#183266, brew#24278, vue#14985.

Control on batch 3, run 2026-12-24 (`eval/runs/r61-recall`, default pipeline, judge Sonnet 5.5): 38/61. With batches 1 and 2 (53/75, scored by the earlier judge, Sonnet 4.5) the control for the whole set is 91/136.

## Known limits

- Labels come from model agents reading PRs, verified by a second agent, not by the projects' maintainers. Expect a few comments that are imprecise; `verification.json` shows where corrections were made.
- `original_locations` line ranges come from the PR head or diff hunks and can be approximate.
- Some cases need repository knowledge beyond the diff (for example airflow#72173: methods that do not exist on the class). That is intentional: it is the kind of bug code-graph context should help with.
- Recent PRs reduce, but do not remove, the chance that a model saw the fix in training.

## Use

```sh
node packages/eval/dist/martian-cli.js import --regressions --golden-dir eval/data/regressions --out eval/data/regressions/cases.json
node packages/eval/dist/martian-cli.js baseline --cases eval/data/regressions/cases.json --run eval/runs/regr-baseline-sonnet
node packages/eval/dist/martian-cli.js judge --cases eval/data/regressions/cases.json --run eval/runs/regr-baseline-sonnet
```

`import --regressions` reads only `golden*.json` from the directory, so `verification.json` and the generated `cases.json` can sit beside it.

All 136 cases are held out: none is used to tune prompts.
