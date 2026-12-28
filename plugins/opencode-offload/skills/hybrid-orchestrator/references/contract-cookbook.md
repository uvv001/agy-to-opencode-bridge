# OpenCode Contract Cookbook

Single-task launch/escalation/landing/cleanup mechanics and tool index live in [opencode-offload](../../opencode-offload/SKILL.md).

## Mode Contracts

Put targets, reasons, and checkable deliverables in `goal`, scope paths in `context_files[]`, and non-negotiable constraints in `invariants[]` — the bridge compiles all three (plus policy and verification) into `task.contract` across compaction.

| `mode` | `isolation` | `verification` | Primary use |
| --- | --- | --- | --- |
| `implement` | `"worktree"` | Required (`>=1` allowlisted `argv[]`) | New features, endpoints, tests |
| `fix` | `"worktree"` | Required (`>=1` allowlisted `argv[]`) | Bug fixes, Pass-1/Pass-2 remediation |
| `refactor` | `"worktree"` | Recommended (`argv[]`) | Mechanical restructures preserving behavior |
| `review` | `"readonly"` | Optional (omit for static/code audit) | Pass-1 adversarial review on live worktree source |
| `research` | `"readonly"` | Optional | Large codebase surveys, log/schema extraction |
| `docs` | `"worktree"` | Optional | Mechanical doc updates |

### Example: `implement` / `fix`

```json
{
  "task_id": "feat-retry-guard", "mode": "implement", "isolation": "worktree",
  "model": "<provider>/<model>#high",
  "goal": "Implement bounded retry guard in src/http/retry.ts so transient 503s retry at most twice without exceeding caller AbortSignal. Add unit tests in tests/retry.test.mjs.",
  "context_files": ["src/http/retry.ts", "tests/retry.test.mjs"], "invariants": ["Respect caller AbortSignal immediately; never sleep after abort.", "Leave public exports backward-compatible."],
  "allowed_shell_prefixes": ["pnpm run typecheck", "node --test"], "max_wall_seconds": 1800, "max_cost_usd": 0.25,
  "verification": { "commands": [{ "argv": ["pnpm", "run", "typecheck"] }, { "argv": ["node", "--test", "tests/retry.test.mjs"] }], "timeout_seconds": 300 }
}
```

### Example: Pass-1 `review` (readonly, live worktree)

`isolation: "readonly"` denies `shell` (no `git diff`/`git show`) and ignores `base_ref`: set `workspace` to the live sibling worktree (`working_dir` from the implementation wake/receipt) to read modified files in place, and pass changed-file scope + diff/contract context inline in `goal` (or via `.ai/blackboard/<key>.md` + `bridge_read_blackboard`; `changes.patch` lives under `<main-root>/.ai/opencode-offload/tasks/<impl_id>/`, outside the sibling worktree).

```json
{
  "task_id": "feat-retry-guard-pass1", "mode": "review", "isolation": "readonly",
  "workspace": "<sibling-worktree-path>", "model": "<provider>/<reviewer-model>#high",
  "goal": "Adversarial Pass-1 review of changed files src/http/retry.ts and tests/retry.test.mjs (bounded retry guard: <=2 retries on transient 503s, immediate caller AbortSignal cancellation). Try to break abort races, timer leaks, and retry bounds; report concrete file:line defects with reproduction cases. End with VERDICT: APPROVE or VERDICT: REQUEST_CHANGES.",
  "context_files": ["src/http/retry.ts", "tests/retry.test.mjs"], "invariants": ["Cite exact file:line evidence for every finding.", "End with VERDICT: APPROVE or VERDICT: REQUEST_CHANGES."],
  "max_wall_seconds": 900, "max_cost_usd": 0.20
}
```

## Verification Gate (`verification.commands[].argv`)

- Executed by the bridge with `shell: false`, ephemeral `HOME`, scrubbed `ANTIGRAVITY_*`/OpenCode secrets, and offline `pnpm_config_*`, in `bwrap` (`--unshare-user --unshare-pid --unshare-net`, `residual_exposures: []`) or `non-userns-fallback` disclosing 3 residual exposures: host FS paths, host network, host PID namespace.
- Bounds: `1..16` commands, `<=64` args/command, `1..512` chars/arg, relative paths only (no absolute/`~`/`..`/sensitive roots/`--`); `timeout_seconds` (`1..7200`, default `1200`) is the overall gate deadline across all commands, bounded by remaining `max_wall_seconds`.
- Anchored bare-binary allowlist: `pnpm` (`test` | `run` | `typecheck` | `lint` | `build` | `check` | `exec` strictly for `tsc` | `vitest` | `jest` | `eslint` | `biome` | `prettier`), `npm` (`test` | `run` | `run-script`), `yarn` (`test` | `run`), `node --test`, `tsc --noEmit`, `pytest`, `go` (`test` | `vet`), `cargo` (`test` | `check` | `clippy`), `vitest`, `jest`, `eslint`, `ruff` (`check` | `format --check`), `mypy`, `dotnet` (`test` | `build`).
- Wrappers, metacharacters, traversal, or forbidden code-exec/loader/config flags (`-c`, `-e`, `-r`, `--eval`, `--script-shell`, `--require`, `--import`, `--config`, `-exec`, etc.) reject preflight (`status: "rejected"`, zero worktree/session created). Failed verification withholds `git.committed: false` and blocks `opencode_land`.

## Shell & Permission Controls

- Defaults: `allow_shell: false`, `allow_manifests: false`, `forbidden_globs: [".env*", "**/.env*", "**/*.pem"]`; custom `forbidden_globs` unions with the defaults (cannot drop them).
- `allowed_shell_prefixes` (`worktree` only; mutually exclusive with `allow_shell: true`; max `32` prefixes, `<=200` chars each): pre-authorizes narrow plain commands; rejects control chars/tabs/newlines, metacharacters/quotes/wildcards, leading env-assignments or paths, dangerous binaries/wrappers, bare `node`/`deno`/`bun`/`git`, non-read-only `git` subcommands (only `status` | `diff` | `log` | `show` | `rev-parse` | `ls-files` | `branch --list` | `worktree list`), `--`, and code-exec flags. Post-allow hardening escalates chaining, redirection, expansion, and destructive patterns; forbidden globs remain denied. Residual: literal `*`/`?` in trailing args cannot be escaped.
- `widen_globs` (non-readonly permission approval on `opencode_reply_await`/`opencode_respond`; max `32` entries): narrowly adds `edit`/`write` allows for clean relative non-forbidden globs (rejects whitespace/control chars, `{}`/`[]`/`\`, absolute/`./`/`..`/empty segments, wildcard-all, or forbidden matches); when `allow_manifests: false`, wildcards matching protected manifests (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod`) reject — only an exact manifest filename passes. Existing live `deny` rules and forbidden denies re-assert last; fails closed if live permission patching is unavailable.

## Budgets, TTL & `auto_fix_attempts`

| Parameter | Default | Behavior |
| --- | --- | --- |
| `max_wall_seconds` | `2700` (`null` unbounded) | Hard wall-clock cap; ends `budget_exceeded` |
| `max_idle_seconds` | `900` (`null` unbounded) | Pauses during escalations, background shells, open ask-tickets |
| `max_cost_usd` | `5.0` (`null` unbounded) | Recursive `parentID` tree cost; live runs trip `budget_exceeded` at `>` (`0` valid for `$0` models, trips at `> 0`), while `opencode_continue` / auto-fix refuse a new turn at `>=` (`> 0` when `0`) |
| `max_escalations` | `2` (integer `0..1000` \| `null`) | Restart-safe deduplicated across permissions, forms, tickets |
| `escalation_ttl_seconds` | `1800` | Expiry auto-rejects permissions, cancels forms, marks tickets expired with a best-assumption continuation notice |
| `auto_fix_attempts` / `budgets.auto_fix_attempts` | `0` (accepts `0` \| `1`) | Conflicting flat/nested or unknown `budgets` keys reject; `1` runs at most one budget-gated retry injecting the redacted failure tail and commits only if verification passes |

## Tier A `agy-bridge` Callbacks & `wake_on` Checkpoints

- One ref-counted reverse-WS `client-mcp` lease per active Location (zero TCP listeners; unsupported/failed probes add `"client_mcp"` to `caps_degraded` with `conservative_mode: true`).
- `bridge_read_blackboard({ key, offset?, limit? })` & `opencode://blackboard/{key}`: reads `<canonical-main-root>/.ai/blackboard/<key>.md` (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`, no "..", zero symlinks via `O_NOFOLLOW`, pre-slice redacted); slice reads default `limit: 8000` (max `64000`), full resource reads cap at 1 MiB raw / 2 MiB post-JSON.
- `bridge_report_checkpoint({ name, summary })` + `wake_on`: records a redacted checkpoint (`name` matching lowercase `^[a-z0-9][a-z0-9._-]{0,63}$`, `summary <= 300` (over-cap rejected)); `wake_on` accepts up to `32` total entries (valid statuses: `completed` | `needs_permission` | `needs_input` | `failed` | `budget_exceeded`, plus `checkpoint:<slug>`); omitting `wake_on` wakes on all statuses (and on `opencode_continue`, clears any prior filter); terminal statuses always wake; checkpoints wake only when listed.
- `bridge_ask_orchestrator({ question, options?, context_refs? })`: non-blocking `<10 s` ticket returning `status: "pending"` (or `"rejected"` with `reason` when `max_escalations` is breached); caps: `question <= 2000`, `options <= 16 x 300`, `context_refs <= 16 x 500`, `answer`/`cancel_message <= 4000` (over-cap rejected, not truncated); pauses idle timer, wakes with `needs_input` (`escalation.kind === "ticket"`), replied via `opencode_reply_await` or `opencode_respond`.

## Detached Runs, `live-status.md` & `opencode_ask`

- `detached: true` & `live-status.md`: use `opencode_start(..., detached: true)` for headless `agy -p` runs or intentional hands-off dispatch; `stop-gate.sh` skips plain-running detached tasks while nudging escalated, completed-unlanded, and unawaited non-detached `running` tasks. The daemon atomically writes redacted `.ai/opencode-offload/tasks/<id>/live-status.md` (`0600`) every 60 s and on transitions (`opencode_read_artifact({ task_id, kind: "live_status" })`).
- `opencode_ask({ task_id, question })`: lazy foreground (`<=30 s`, `question <= 2000` chars) on a disposable read-only fork with pre-prompt `PATCH` permissions denying write/shell/subagent/bridge tools (falls back to `fresh-readonly-fallback` if fork is unsupported or `forkSession` fails; fails closed on permission-patch/verification failure). Redacts before capping to `<=900` chars (appending `[truncated]` only when truncated), cleans up the disposable session in finally, leaves primary history untouched, and marks output `untrusted: true`.
