# Review Pairing, Ownership & Landing Hygiene

Reference for enforcing the Orchestrator Ownership Rule, running the Adversarial Two-Tier Review Funnel with cross-family pairing, and executing explicit landing and cleanup.

## 1. Orchestrator Ownership Rule

Keep architectural authority in Antigravity and execution volume in OpenCode:

| Work Type | Owner | Rationale |
| --- | --- | --- |
| System architecture, protocol contracts, threat models | **Antigravity Orchestrator** | High-judgment cross-cutting decisions degrade when fragmented across worker contexts |
| Stage plans, milestone specs, skill/policy design | **Antigravity Orchestrator** | Preserves a single coherent source of truth and prevents spec drift |
| Final security, concurrency, and release sign-off (Pass-2) | **Antigravity Tier-1 Reviewer** | Independent fresh-context verification on top-tier reasoning models |
| Bounded implementation, unit/E2E suites, fixtures | **OpenCode Worker (`worktree`)** | High token volume with objective bridge-executed `verification.commands[].argv` |
| Empirical API/runtime probes & mechanical refactors | **OpenCode Worker** | Fast iteration at `$0`/low-cost provider spend with isolated worktrees |
| Pass-1 adversarial bug & hygiene sweep | **OpenCode Reviewer (`readonly`)** | Catches functional, edge-case, and test-rigor flaws before spending Antigravity Tier-1 quota |

*Standalone skill boundary:* This plugin is self-contained; all hybrid AGY↔OpenCode orchestration rules live inside `plugins/opencode-offload/skills/` without modifying any other user-installed skills.

## 2. Adversarial Two-Tier Review Funnel

Never use compliance checklists ("verify items 1..N landed") as review prompts — checklist prompts bias reviewers toward rubber-stamping. Mandate **first-principles adversarial attacks** on live source:

### Tier 1 — Pass-1 Sweep (OpenCode `readonly` Review)

- **Target:** Point `workspace` directly at the live implementation worktree (e.g., `<repo-parent>/.<repo-name>.offload/<task_id>`) so the reviewer reads the actual modified source files and `git diff <base_sha>..HEAD`, not only `changes.patch`.
- **Cross-family rule:** Select an OpenCode model whose `review_family` (from `opencode_models`) differs from the implementation author's `review_family`.
- **Mandate:** Instruct the reviewer to actively break the change across:
  1. Security & confinement boundaries (no credential forwarding or `agy` spawns, permission races, path/symlink traversal, secret redaction before truncation).
  2. Concurrency, locking, timeout, and cancellation races (resource leaks on abort/error, stale cache/restart recovery, state-machine re-entry).
  3. Test rigor (vacuous assertions, mocked-away code paths, leaked `/tmp` dirs or orphan sessions).
- **Required output:** Grouped into **BLOCKERS** (`file:line`, concrete failure scenario, fix), **NON-BLOCKING**, and `VERDICT: APPROVE | REQUEST_CHANGES`.
- **Remediation:** Fix all Pass-1 blockers in a new worktree branched from `base_ref: "agent/<impl_task_id>"`, re-verifying with bridge `verification` and unit tests before Pass-2.

### Tier 2 — Pass-2 Final Sign-Off (Antigravity Fresh-Context Reviewer)

- **Isolation:** Launch a fresh-context, read-only Antigravity reviewer (omit conversation `fork`, `workspace: "inherit"`) against the exact post-Pass-1 commit SHA in the live worktree.
- **Model selection & failover:**
  - Prefer a Tier-1 model from a **different family** than both the OpenCode author and Pass-1 reviewer: `gemini-4-neon-high` or `claude-opus-5-5-high`.
  - Check `agy usage --json` (`!bucket.disabled`) before spawning. If the primary Tier-1 family is at `0%` / `429`, fail over cleanly to the healthy Tier-1 family (`claude-opus-5-5-high` ↔ `gemini-4-neon-high` → `gemini-4-hydrogen-high`).
- **Delta loop:** Keep the Pass-2 reviewer parked while fixing Pass-2 blockers (in a worktree branched from the prior fix branch), then request a targeted delta audit on `<prev_sha>..<new_sha>` until **`VERDICT: APPROVE`** with **`0` blockers**. Retire/kill the reviewer immediately after sign-off.

## 3. Cross-Family Pairing Matrix

Use `opencode_models().models[].review_family` so no two consecutive stages share a model family:

| Implementation Author (`review_family`) | OpenCode Pass-1 Reviewer (`review_family`) | Antigravity Pass-2 Sign-Off |
| --- | --- | --- |
| Any non-Claude, non-Gemini family (`muse`, `deepseek`, `qwen`, `glm`, `moonshot`, `openai`, `xai`, `other`) | Any **different** healthy `review_family` from the user's configured `allowed_models` / `opencode_models` catalog (per `routing_instructions`) | Top-tier Antigravity model (e.g., `gemini-4-neon-high` or `claude-opus-5-5-high`) |
| `claude` (OpenCode) | Different healthy non-`claude` family from `opencode_models` | `gemini-4-neon-high` (avoid same-family Claude Pass-2) |
| `gemini` (OpenCode) | Different healthy non-`gemini` family from `opencode_models` | `claude-opus-5-5-high` (fail over to `gemini-4-neon-high` only if 3P pool is `0%`) |

## 4. Explicit Landing & Cleanup Hygiene

Landing is always explicit and happens **only** after `verification.passed === true` and Pass-2 `VERDICT: APPROVE`:

1. **Dry-run preview:** Call `opencode_land({ task_id: "<final-fix-task>", strategy: "squash", dry_run: true })`. Confirm `can_land: true`, `clean_main_tree: true`, `has_conflicts: false`, and expected `commits_ahead`.
2. **Execute land:** Call `opencode_land({ task_id: "<final-fix-task>", strategy: "squash", dry_run: false, commit_message: "..." })` (keep `commit_message <= 1000` chars).
3. **Clean all chain worktrees & branches:** Call `opencode_cleanup({ task_id, delete_branch: true })` for the landed task **and** every earlier implementation/fix/review task in the chain.
4. **Post-land verification:** Run `git worktree list`, `git status --short`, `pnpm run typecheck`, `agy plugin validate --strict`, and relevant regression suites on the landed `master` commit; confirm zero leaked `/tmp/oc-*` directories and zero orphan OpenCode sessions.
