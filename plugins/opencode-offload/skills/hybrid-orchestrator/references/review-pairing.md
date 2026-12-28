# Cross-Family Review Pairing & Landing Checklist

Ownership, quota routing, contract rules, and single-task mechanics live in [hybrid-orchestrator](../SKILL.md), [model-routing](model-routing.md), [contract-cookbook](contract-cookbook.md), and [opencode-offload](../../opencode-offload/SKILL.md).

## 1. Pass-1: OpenCode `readonly` Sweep

- **Target:** Set `workspace` to the live sibling worktree (`working_dir` from the implementation wake payload or `opencode_status({ task_id })`; e.g. `<repo-parent>/.<repo-name>.offload/<task_id>`). Because `isolation: "readonly"` denies `shell` (no `git diff`) and ignores `base_ref` (and `<main-root>/.ai/` lives outside the sibling worktree, including `changes.patch`), instruct the reviewer to inspect modified files directly via `read`/`glob`/`grep` and supply changed-file scope, contract invariants, and diff context inline in `goal` (or write `<main-root>/.ai/blackboard/<key>.md` for the reviewer to read via `bridge_read_blackboard`, when `client_mcp` is not degraded).
- **Model:** Select from `opencode_models().models[]` with `enabled: true`, `allowed: true`, and a healthy provider per [model-routing.md](model-routing.md) §2–§3, following routing_instructions, in a `review_family` distinct from the author's.
  Single-family fallback: if no healthy allowed `enabled: true` model belongs to a different family, still run Pass-1 on a healthy allowed `enabled: true` model in the available family, note the single-family Pass-1 constraint, and rely on Pass-2 for cross-family separation (or add a second allowed family via [`opencode-offload-configure`](../../opencode-offload-configure/SKILL.md) with user approval).
- **Adversarial mandate:** Prompt reviewers to attack live source from first principles — name the attack surface and ask what breaks (checklist prompts bias toward rubber-stamping):
  1. Security & confinement boundaries (credential isolation, permission/authorization races, path/symlink traversal, secret redaction before truncation).
  2. Concurrency, locking, timeout, and cancellation races (abort/error resource leaks, stale cache/restart recovery, state-machine re-entry).
  3. Test rigor (vacuous assertions, mocked-away paths, leaked temp dirs or orphan sessions).
- **Required output:** **BLOCKERS** (`file:line`, concrete failure scenario, fix), **NON-BLOCKING**, and `VERDICT: APPROVE | REQUEST_CHANGES`.
- **Remediation:** Fix Pass-1 blockers in a follow-up `fix` worktree branched from `base_ref: "agent/<latest_reviewed_task>"`, re-verifying via bridge `verification` before Pass-2.

## 2. Pass-2: Antigravity Fresh-Context Sign-Off

- **Isolation & mandate:** Launch a fresh-context, read-only Antigravity reviewer pointed at the live post-Pass-1 sibling worktree path and exact commit SHA, applying §1's adversarial mandate and symmetric `BLOCKERS` / `NON-BLOCKING` / `VERDICT: APPROVE | REQUEST_CHANGES` output contract.
- **Model:** Select live from `agy usage --json` active buckets per [`model-routing.md`](model-routing.md) §1 — a healthy top-tier model in a family distinct from both the OpenCode author and Pass-1 reviewer.
  If no cross-family Antigravity pool is healthy, wait for the binding `reset_time` or ask the user rather than silently failing over to the author's or Pass-1's family.
- **Delta loop:** Keep the Pass-2 reviewer parked while fixing Pass-2 blockers in a chained `fix` worktree (`base_ref: "agent/<latest_worktree_task>"`), then send the new `fix` worktree's `working_dir`, `<prev_sha>..<new_sha>`, and changed-file scope for a targeted delta audit until **`VERDICT: APPROVE`** with **`0` blockers**.
- **Retire:** Retire/kill the parked reviewer immediately after sign-off.

## 3. Cross-Family Pairing Matrix

Select author, Pass-1, and Pass-2 `review_family` values pairwise distinct whenever available — reserve a healthy Antigravity Pass-2 family first so Pass-1 does not consume the sole healthy Pass-2 family (`opencode_models().models[].review_family` emits `muse`, `deepseek`, `qwen`, `glm`, `moonshot`, `openai`, `xai`, `other`, `claude`, `gemini`):

| Implementation Author (`review_family`) | OpenCode Pass-1 Reviewer (`review_family`) | Antigravity Pass-2 Sign-Off |
| --- | --- | --- |
| Any non-`claude`, non-`gemini` family (`muse`, `deepseek`, `qwen`, `glm`, `moonshot`, `openai`, `xai`, `other`) | Different healthy allowed `enabled: true` family per `routing_instructions` | Top-tier healthy Antigravity family distinct from both author and Pass-1 |
| `claude` | Different healthy allowed `enabled: true` family (excluding `claude`, and excluding `gemini` when only Gemini/Claude Antigravity pools exist) | Top-tier healthy Antigravity family distinct from both author and Pass-1 (Gemini pool when available) |
| `gemini` | Different healthy allowed `enabled: true` family (excluding `gemini`, and excluding `claude` when only Gemini/Claude Antigravity pools exist) | Top-tier healthy Antigravity family distinct from both author and Pass-1 (Claude/GPT 3P pool when available) |

## 4. Explicit Landing & Cleanup Checklist

1. **Land target:** Land explicitly **only the final approved tip** `completed` `worktree` task of each chain (its branch carries earlier chain commits), after configured `verification` passed (when configured) and required review approved (Pass-2, or orchestrator sign-off when the funnel was waived).
   Superseded earlier chain worktrees, `readonly`, failed, and abandoned tasks skip landing directly to step 4 cleanup (unverified optional modes like `refactor`/`docs` may land once approved).
2. **Dry-run preview:** Call `opencode_land({ task_id: "<final-tip-task>", strategy: "squash", dry_run: true })` (or another allowed strategy per `opencode-offload`).
   Confirm `can_land: true`, `clean_main_tree: true`, `has_conflicts: false`, `refusal_reasons: []`, and `commits_ahead >= 1`.
3. **Execute land:** Call `opencode_land({ task_id: "<final-tip-task>", strategy: "squash", dry_run: false, commit_message: "..." })` (`commit_message <= 1000` chars, for `squash`/`merge`).
4. **Clean all chain tasks:** Call `opencode_cleanup({ task_id, delete_branch: true })` for **every** task in the chain — landed tip, earlier implementation/fix tasks, `readonly` review tasks, and failed/abandoned attempts —
   confirming `cleaned_up: true`.
5. **Post-land verification (portable):** When a worktree tip was landed, confirm `git rev-parse HEAD` matches `landed_commit_sha` on the reported `main_branch` and run the repository's configured verification/regression commands;
   confirm `git worktree list` (no `.offload/` sibling worktrees), `git branch --list "agent/*"` (no leftover chain `agent/<task_id>` branches), `git status --short` (clean main tree), and `opencode_status` (`active_count: 0`, and every chain task showing `cleaned_up: true` plus `branch_deleted: true` on worktree tasks) are all clean.
**Completion criterion:** The chain's final approved tip is landed on `main_branch` with portable post-land checks passing (or non-landable/abandoned work skipped landing), every task in the chain reports `cleaned_up: true` (with `branch_deleted: true` on worktree tasks and `active_count: 0` on `opencode_status`), and zero `.offload/` worktree, `agent/<task_id>` branch, or main-tree dirty residue remains.
