# RepoSpector

Open-source AI code review for GitHub and GitLab. See `RepoSpector.md` for the product and technical spec, and `PLAN.md` for build status.

This repo contains the shared review core and pipeline, the eval harness, an MCP server that runs reviews on your own Claude Code or Codex session with no API key (local changes, or any GitHub/GitLab PR/MR by URL through your connected GitHub/GitLab MCP), the Chrome extension, and a CI mode.

All three products run the same review pipeline. They differ in who answers its prompts: the extension and CI mode call a model provider with your own API key; the MCP server uses the model of the session it runs in and holds no key.

## Layout

| Path | What it is |
| --- | --- |
| `packages/core` | Finding and verdict schemas, fingerprints, diff parser, prompts, merge and ranking rules, calibration, git-host clients. No I/O of its own; runs in Node and the browser. |
| `packages/pipeline` | The review pipeline every product runs: five steps (fetch, context, review, verify, filter), the run record a review resumes from, and the model interface each product implements. |
| `packages/providers` | Model providers called with the user's own API key (Anthropic, OpenAI, Gemini, Ollama). Used by the extension and CI mode. |
| `packages/eval` | Golden-case format, scorers, and runners that score the pipeline and the MCP flow. |
| `packages/mcp` | Local MCP server (`repospector-mcp`) and the Claude Code plugin in `packages/mcp/plugin`. Runs the pipeline on the session's model. |
| `packages/extension` | The Chrome extension: side panel, key vault, storage, posting, feedback. Runs the pipeline with the user's key. |
| `packages/ci` | `repospector-ci`: the pipeline for CI, publishing a comment-only review. `action.yml` wraps it as a GitHub Action. |

## Develop

```sh
npm install
npm run check   # typecheck + tests
npm run build
```

Node 22 or later.

## Use the MCP server locally

```sh
npm run build
claude mcp add repospector -- node /absolute/path/to/packages/mcp/dist/index.js
```

The server reviews the git repo it starts in (or `--repo <dir>`). Then load the skill in `packages/mcp/plugin/skills/repospector` and run `/repospector`.

The plugin pins the exact `repospector-mcp` version from `packages/mcp/package.json`, so it never silently runs an older release (npm's `repospector-mcp` up to 0.6.0 is the previous codebase).

## Releasing

Versions live only in each `package.json`; `npm run build` copies them into the code, the extension manifest, the plugin and the docs (`scripts/sync-versions.mjs`), and a test fails if they drift.

- **Chrome Web Store:** set `version` in `packages/extension/package.json` (1–4 numbers, higher than the published one), then `npm run package:extension`. Upload `packages/extension/release/repospector-extension-<version>.zip`.
- **npm:** set `version` in `packages/mcp/package.json` (MAJOR.MINOR.PATCH, higher than the published one), commit, then `npm run release:mcp -- --dry-run` and `npm run release:mcp`. It builds, runs every test, bundles `@repospector/core` in (it is not on npm), installs the packed tarball into an empty folder and checks it answers `--version`, `native status` and an MCP handshake, and only then publishes. You need to be logged in to npm (`npm login`).

## Review every pull request in CI

`repospector-ci review` runs the shared pipeline (one review pass, a verifier that labels and scores, your team's `.RepoSpector/feedback.jsonl`, read at the pull request's base commit so a pull request cannot add entries that demote its own findings) on the pull or merge request of the CI job and publishes a comment-only review. It never approves, requests changes or merges, and a finding already on the request is not posted again.

By default it publishes only **high-confidence** findings: verified, with a verifier confidence of 85 or more. On Martian's 50 pull requests with Claude Sonnet 5.5, 41 of 51 findings in that tier matched a labelled defect (80%; 75% on the 37 held-out ones), against 66 of 163 below it (`rank calibrate`, see `core/src/review/calibration.ts` for the caveats). `--post verified` or `--post all` publishes more; everything found is always in the job log and `--out` file.

GitHub Actions:

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write
  checks: read # CI results of the pull request
  issues: read # linked issues
# One review per pull request at a time: a new push cancels the review of the previous one.
concurrency:
  group: repospector-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: <owner>/RepoSpector@<commit>
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          # Optional: have another provider's model check the findings.
          # openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          # verifier-provider: openai
```

Use the `pull_request` event, not `pull_request_target`: the second gives a fork's pull request your secrets, and this action is not built to run there. Pin the action to a commit, as above.

Cost: every push reviews the whole pull request again, and there is no spend cap. The `concurrency` group above stops reviews piling up; a provider-side budget is the only hard limit.

`--fail-on high` (or `medium`; the action's `fail-on` input) fails the job with exit 2 when a verified finding has at least that impact, and with exit 3 when the review could not check everything: the verifier's reply or a part of the diff was unreadable, files were left out, or findings stayed unchecked. A gate that cannot tell does not pass. The report names what was missing.

On GitLab, publishing uses the only call GitLab offers, which publishes all of the token owner's draft notes on the merge request. If the token has drafts that are not RepoSpector's, the run stops and says so; use a token that is only used for reviews.

GitLab CI (merge request pipelines): build this repository (`npm ci --ignore-scripts && npm run build:ci`), then run `node packages/ci/dist/index.js review` with `GITLAB_TOKEN` (a project or personal access token with the `api` scope; the job token cannot post notes) and a model key. Pull requests from forks get no secrets on GitHub, so the job has no key there and fails with a message saying which variable is missing.

To use the repository's own lint, type-check or test commands as a second signal, check out the pull request head, install dependencies, and name the commands:

```yaml
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}
      - run: npm ci
      - uses: <owner>/RepoSpector@<commit>
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          checks: |
            tsc=npx tsc --noEmit
            lint=npx eslint .
```

The commands run code from the pull request. In the action they run in their own step, which is given no token and no model key, and their results reach the review as a file (`repospector-ci checks --out f.json`, then `review --checks-from f.json`); with `--check` on the command line they run in the review's own process with tokens and keys removed from their environment. Neither is a sandbox: code in the same job can still read other processes of the same user and the runner's files. For pull requests from people you do not trust, do not set `checks`, or run `repospector-ci checks` in a separate job that has no secrets and pass its file on as an artifact. A finding at a place where one of them reported a problem (same file, within two lines) is marked "also flagged by" that tool, and if it is verified with a score of 70 or more it is published with the high-confidence ones. The tool may mean a different problem than the finding, and how often the two agree has not been measured, so the tool's message is shown beside it. Tool output is matched by file and line in code and is never sent to a model. If the folder is not at the reviewed head commit (GitHub's default checkout is a merge commit), the commands are not run and the report says so. The extension applies the same rule to the CI results it reads from the host, and the MCP server to the check results the agent submits.

Not yet done: the action has not run on a real pull request (tested against a fake GitHub API only), and the package is not on npm.

## Review a pull request or merge request by URL

In Claude Code, ask: "review this MR with repospector: <link>". The repository does not need to be cloned, and the server can run outside any git repository.

RepoSpector cannot call another MCP server, and it does not use `gh`/`glab` for this. Your agent fetches everything with the GitHub or GitLab MCP server you have connected, and RepoSpector checks what it is given:

1. `start_pr_review(url)` returns a `reviewId` and the steps.
2. The agent fetches the PR/MR (head and base commit ids, title, changed files with patches) and calls `provide_pr`.
3. The agent fetches each changed file at the head commit, plus the files that define what the diff calls (found with the host's code search), and calls `provide_files`. Content is checked against the git blob id the host reports (a dropped final newline is repaired; any other difference is refused). Secret files (`.env`, keys) are refused and never sent to a model. Files cannot be replaced within a review.
4. `plan_review(reviewId)` builds the same plan as a local review. Repository context is the definitions, parsed with tree-sitter, found in the provided files. `get_context` searches the provided files only.
5. The review runs as below (`review_step`). It reads only what was provided. `post_review` first returns a preview (`dryRun`, the default) for the agent to show you; only a second call with `dryRun: false`, for the same review, target and findings, returns the draft (a pending review, or draft notes) for the agent to post through the same MCP server, and only to the same PR/MR. Where the server cannot read the pull request's head commit itself, the result says the head was not checked.

Cost: file contents pass through the agent, so they count as its output tokens. Large PRs cost more than a local review of the same change.

## How a review runs

The server plans the review, writes every prompt, and checks, merges and ranks the answers. It calls no model: the agent starts a fresh subagent for each prompt, on the model of your session.

1. `plan_review` diffs head against base (by default your working tree, including untracked files, against the merge-base with main). It skips lockfiles, generated, binary and deleted files, rates the risk, and decides the passes. It also looks up, in the whole-repo code graph at the reviewed revision, the code (first 20 lines) of what the diff's added lines call, construct or extend (test files, definitions the diff adds, and names defined in more than 3 places left out; at most 30 files, 60k chars, secrets masked). It waits up to 2 minutes for the graph on a first build; if it is not ready the review goes on with the diff.
2. `review_step` runs the pipeline and returns the prompts it needs answered next. A subagent reads its prompt with `get_prompt` (in pages of about 40,000 characters, because Claude Code stores larger tool results in a file instead of passing them on) and hands the answer in with `submit_reply`. The agent then calls `review_step` again, until its status is `done`. The first round is the review pass and the passes beside it; the second is the verifier, answered by a subagent that saw none of the review.
3. The passes: the **review pass** (the extension's measured instructions, word for word, on the diff); a **repository-context pass** when definitions were found; a **team-rules pass** when the reviewed revision has `.RepoSpector/rules.md`, `REVIEW.md`, `CLAUDE.md` or `AGENTS.md`; a **linked-issue pass** when issues were handed over; a walkthrough; and, at the default depth on changes that are not trivial, **focused passes** on security and tests (plus concurrency for risky changes; `depth: "deep"` adds duplication). `depth: "single"` runs no focused passes: that is exactly the extension's pipeline, at about half the cost.
4. The **verifier** labels every finding `verified` or `suspected` (with the reason), scores how likely it is real (0–100) and rates its impact. Nothing is deleted: findings are ordered most likely first, suspected ones last. On Martian's held-out PRs, deleting refuted findings cost more real bugs than it saved noise.
5. The result lists the findings, the walkthrough, what was not covered, and notes on anything that went wrong (a pass that could not be answered is named; the review goes on without it, except the review pass itself).

A review in progress is stored under `$REPOSPECTOR_CACHE_DIR/runs` (mode 0600, the newest 20). After a server restart, `review_step` with the same `runId` continues from the passes already answered. While a review runs its file holds the diff with secrets masked; a finished review's file holds findings only (for a pull/merge request, also its masked diff, which posting needs).

What the server can and cannot guarantee: it writes the prompts, so the review and verifier instructions cannot drift, and it refuses answers to prompts it did not ask. It cannot prove each prompt was answered by a fresh subagent; that is up to the client following the skill.

**Model transport.** By default prompts are handed to the agent's subagents as described. `--model-transport sampling` (or `REPOSPECTOR_MODEL_TRANSPORT=sampling`) asks the client to run each prompt through MCP sampling instead, when the client offers it; `review_step` then returns `running` until the review is done. That path is tested against a test client only, not against Claude Code or Codex.

**Focused passes are not measured.** The review pass, the repository-context pass and the verifier are the prompts scored on the golden sets (through a plain model call; a subagent answering the same prompt is close to that but has not been scored). The focused passes are new instructions with no score yet. `martian extension --focus security,tests` and `martian mcp-flow` measure them.

**The older flow.** `plan_review({ flow: "agents" })` runs the previous design: specialist subagents explore the repository with tools and submit findings (`get_agent_prompt`, `submit_findings`, `skip_specialist`, `verify_batch`, `finalize`, `get_context_pack`, `submit_summary`). On the same 15 pull requests it found about as much as the pipeline at two to six times the cost, with about twice the false positives. It is kept so the two can be compared on the same pull requests, and should be removed once the pipeline flow has been scored.

`get_context(runId, symbol)` shows where a function, class or field is defined and used at the reviewed revision, for the agent or the user after a review. Candidate files are found by text search and then parsed with tree-sitter (Python, Go, Java, Ruby, JavaScript, TypeScript, TSX); other languages fall back to text matches marked `kind: "text"`.

**Code graph.** `plan_review` builds a per-commit code graph (definitions, calls with their calling function, and extends/implements links, parsed with tree-sitter). It is stored locally in SQLite under `$REPOSPECTOR_CACHE_DIR` (default `~/.cache/repospector`), keyed by file content, so later commits only re-parse changed files. Nothing in it leaves your machine. It needs Node 22.13 or later for `node:sqlite`; on older Node, `get_context` parses matching files on demand instead. Delete the cache directory at any time to reset it.

`post_review` (optional, on request) puts findings on a GitHub pull request or GitLab merge request as drafts: a pending review on GitHub, draft notes on GitLab. Only you see them until you publish. It is marked as a tool that changes something outside your machine, and it refuses to post until it has returned a preview of the same findings for the same target in this session. It uses your existing `gh` or `glab` login (GitHub Enterprise and self-managed GitLab work via the URL's host); the server stores no token. Without a `gh`/`glab` login it posts nothing and returns the draft (`handoff`) for your agent to post with a GitHub or GitLab MCP server you have connected, with rules it must follow: confirm with you, check the PR head and existing markers, never submit or publish (`via`: `auto` default, `cli`, `agent`). It previews by default (`dryRun`), refuses if the PR head is not the reviewed commit, puts findings outside the changed lines in the review summary, skips findings already posted (hidden fingerprint marker), and defuses @mentions and secrets in the text.

`record_feedback` stores your reaction to a finding (accepted or rejected, with a reason) on this machine. On later reviews, a finding you rejected, or one similar to 3 or more rejected comments in the same category, is shown as `suspected` with the reason; it is never hidden. `export_feedback` merges your reactions into `.RepoSpector/feedback.jsonl` so the team shares them by committing the file; every review reads that file too. Similarity is word overlap for now; the spec's on-device embeddings can replace it behind the same function.

**Before the review** (all optional, all handed over by the agent before the first `review_step`, since the server calls no model and no other MCP server):
- `provide_issues(runId, issues)`: issues or tickets the change addresses (GitHub/GitLab issues, Jira or Linear through their MCP servers). `plan_review` lists `ticketRefs` it found in the branch name, commit subjects, or PR title and body (`#12`, `owner/repo#12`, `ABC-123`). Adds the linked-issue pass.
- `submit_check_results(runId, checks)`: linters, type checkers, scanners and tests. For local reviews `plan_review` lists `localChecks`, the repository's own commands (package.json scripts, ruff, mypy, pytest, go vet/test, cargo clippy/test, rubocop, make lint/test); they run code from the repository, so the agent runs only those the user approves. For URL reviews the agent passes CI check runs, annotations or failed job logs. Problems on lines the change adds become findings, and a model finding at the same place is marked `alsoFlaggedBy`. Tool output is matched by file and line in code and never put in a prompt.

**Re-review.** The server remembers the last finished review per PR/MR URL or local branch (`reviews.json` in the cache dir, 0600: file, line, claim and status only). `plan_review` and `start_pr_review` return `previousReview`; `plan_review({ since: "last" })` (local) or `provide_pr({ changedSince })` (URL) reviews only files changed since, and the result returns the earlier findings in other files as `carriedOver`.

**Posting.** At most 15 inline comments by default (`maxInline`), most likely first; the rest are listed in the review body, under the walkthrough. Suggested fixes are not written in this flow (the older flow's specialists may add a `fix`, posted as a one-click suggestion); ask your agent for a fix to a finding instead.

**Model.** The skill tells the orchestrating agent to start every subagent on its own model, overriding a configured default subagent model, so the user's choice of model applies to the whole review. A subagent that fails or is stopped (for example by a model safety safeguard) is started once more; after that the agent reports the prompt as failed with `submit_reply`, and the result names the pass that did not run.

The high-confidence mark uses the cutoff for an unmeasured model (90 of 100): the server cannot see which model the session runs.

## Score a reviewer

```sh
node packages/eval/dist/cli.js score --cases cases.json --predictions predictions.json [--tolerance 5] [--split heldout] [--json]
```

`predictions.json` maps case id to an array of `{ file, startLine, endLine, claim }`. A prediction matches a labeled issue in the same file within the line tolerance, one to one. Line matching is deterministic but stricter than an LLM judge: a correct finding placed on a different line counts as a miss. Use it to compare setups on the same cases, not as a substitute for Martian's judged scores.

## Known gaps

- The golden sets are still small (Martian's 50 PRs, 136 regression cases; the default pipeline finds 91 of the 136); gains of a few recall points cannot be resolved yet.
- The judge behind every score before 2026-12-24 (Claude Sonnet 4.5) is no longer served. New runs are judged by Claude Sonnet 5.5, which agrees with the old judge on 99% of 717 pairs; scores across that date are close but not identical.
- The feedback filter matches by word overlap everywhere. The extension can also match by meaning (an opt-in sentence-embedding model that runs in the browser, settings → Advanced); the MCP server and CI mode cannot yet, because that needs a native model runtime as a new dependency.
- A tool report at a finding's place lifts it into the high-confidence tier only together with a verifier score of 70 or more. That rule is a judgment, not a measurement: the benchmark pull requests have no tool output to test it on.
- Nothing executes code written by a model. Confirming a finding with a generated failing test is not built: the test would be written from untrusted pull request content and run in a CI job.
- The MCP server's `review_step` flow is new and not scored: its review, context and verifier prompts are the measured ones, but they are answered by subagents rather than plain model calls, and the focused passes have no score at all. Until it is scored on the same pull requests, the older flow stays available (`flow: "agents"`).
- MCP sampling as the model transport is tested against a test client only.
- A pull/merge request review resumed after a server restart no longer has the provided files, so `get_context` finds nothing for it; the review itself resumes.
- CI mode (`packages/ci`, `action.yml`) is tested against a fake host only; it has not run on a real pull request, and it reads no repository context (diff only).
- The extension's second pass with code from other files is off unless turned on in settings (Advanced): it about doubles the cost and no gain in real defects found could be shown on the benchmark pull requests.
- Duplicate merging between passes is by position (same file, within 5 lines), which can merge two different bugs. Focused passes also compare the claims' words and keep both when they differ; the measured passes keep the position rule until a change to it is scored.
- `npm audit` is clean as of 2026-12-30 (the two advisories in transitive dependencies of the MCP SDK, cross-spawn and hono, were fixed with `npm audit fix`).
- Scores have two known weaknesses. Prompt choices were made looking at all 50 Martian pull requests and at the regression set, so neither is a clean held-out set any more; treat the numbers as tuned-on. And the run files behind them (`eval/runs/`) are not in the repository, so the calibration table cannot be reproduced from a clone without running the benchmark again.
- Files that are secrets as a whole (`.env`, private keys, credential files) are left out of the diff in every product before a model sees it, and listed in the result as not reviewed. Elsewhere only known token formats are masked: a password in an ordinary source file is sent as it is.
- Two merge rules are known to be too coarse and are unchanged, because changing them needs a new benchmark run: the older MCP flow's duplicate rule merges overlapping findings of one category, and finding fingerprints ignore digits ("returns 404" and "returns 500" at one place share one).
- The high-confidence tier has a cutoff per model: 85 for Claude Sonnet 5.5 (41 of 51 real on all 50 benchmark pull requests, 30 of 40 on the 37 held-out ones), 92 for Claude Sonnet 5.6 (about 7 in 10), and 90 for every other model, where it is an estimate or unmeasured. OpenAI, Gemini and Ollama models are not calibrated.
- A second check by another model of the same family (Sonnet, Haiku or Opus re-scoring Sonnet's findings) was measured and does not improve precision. A second check by another provider is still unmeasured.
- The older MCP flow (`flow: "agents"`) finds about as much as the extension's pipeline but reports about twice as many false positives on the same pull requests, on either Claude Sonnet 5.5 or Claude Opus 5.5; Sonnet costs about 40% as much.
- In the older flow, `depth: "single"` (one tool-using reviewer subagent on the extension's instructions) measured on 15 pull requests with Claude Sonnet 5.5: fewer than half as many findings at 44% of the cost, higher precision (39% against 24%) and lower recall (26% against 38%). The same instructions as a plain model call reached 41.5% recall on those pull requests, which is why `review_step` hands the prompt to a subagent that uses no tools.
- The Chrome extension (`packages/extension`) is not yet on the Chrome Web Store, and has not posted to a real pull request yet.
- The extension's local mode needs the `repospector-mcp` version in `packages/mcp/package.json` on npm. Until it is published, register the host from a checkout: `node packages/mcp/dist/index.js native install --extension-id <id> --repo <path>`.
