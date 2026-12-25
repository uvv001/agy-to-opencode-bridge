# OpenCode Contract Cookbook

Reference for authoring least-privilege, bridge-verified OpenCode task contracts, Tier A `agy-bridge` collaboration, detached snapshots, `widen_globs`, and warm-fork `opencode_ask` queries.

## Delegation Framing

Specify **targets, reasons, and hard invariants**; let the worker choose internal helper structure:

- **Target:** Observable behavior, files/interfaces to create or update, and tests to pass.
- **Reason:** Why the change exists and which invariant or failure mode it closes.
- **Invariants (`invariants[]`):** Non-negotiable constraints persisted in `task.contract` across OpenCode compaction (e.g., ToS boundaries — no credential forwarding, no `agy` spawns, loopback-only default, fail-closed checks, untouched files).

## Mode Templates

| `mode` | `isolation` | `verification` | Primary use |
| --- | --- | --- | --- |
| `implement` | `"worktree"` | **Required** (`>=1` allowlisted `argv[]`) | New features, endpoints, tests |
| `fix` | `"worktree"` | **Required** (`>=1` allowlisted `argv[]`) | Bug fixes, Pass-1/Pass-2 review remediation |
| `refactor` | `"worktree"` | Recommended (`argv[]`) | Mechanical restructures preserving behavior |
| `review` | `"readonly"` | Optional (omit for static/code audit) | Pass-1 adversarial code review on live worktree source |
| `research` | `"readonly"` | Optional | Large codebase surveys, log/schema extraction |
| `docs` | `"worktree"` | Optional | Mechanical doc updates (architecture/stage plans stay in Antigravity) |

### Example: `implement` / `fix` Contract

```json
{
  "task_id": "feat-retry-guard",
  "mode": "implement",
  "isolation": "worktree",
  "base_ref": "HEAD",
  "model": "<provider>/<implementer-model>#high",
  "goal": "Implement bounded retry guard in src/http/retry.ts so transient 503s retry at most twice without exceeding caller AbortSignal. Add unit tests in tests/retry.test.mjs.",
  "context_files": ["src/http/retry.ts", "tests/retry.test.mjs"],
  "invariants": [
    "Respect caller AbortSignal immediately; never sleep after abort.",
    "Leave public exports backward-compatible."
  ],
  "allowed_shell_prefixes": ["pnpm run typecheck", "node --test"],
  "max_wall_seconds": 1800,
  "max_idle_seconds": 900,
  "max_cost_usd": 0.25,
  "max_escalations": 2,
  "budgets": { "auto_fix_attempts": 0 },
  "verification": {
    "commands": [
      { "argv": ["pnpm", "run", "typecheck"] },
      { "argv": ["node", "--test", "tests/retry.test.mjs"] }
    ],
    "timeout_seconds": 300
  }
}
```

### Example: Pass-1 `review` Contract (Live Worktree Source)

Point `workspace` at the implementation worktree (so the reviewer inspects live files and `git diff`, not only `changes.patch`):

```json
{
  "task_id": "feat-retry-guard-pass1",
  "mode": "review",
  "isolation": "readonly",
  "workspace": "<sibling-worktree-path>",
  "model": "<provider>/<different-family-reviewer-model>#high",
  "goal": "Adversarial first-principles review of HEAD vs base_ref. Try to break abort handling, timer leaks, and retry bounds. Report BLOCKERS (file:line, scenario, fix), NON-BLOCKING, and VERDICT.",
  "context_files": ["src/http/retry.ts", "tests/retry.test.mjs"],
  "max_wall_seconds": 900,
  "max_cost_usd": 0.20
}
```

## Verification Gate (`verification.commands[].argv`)

- Executed **by the bridge** with `shell: false` in an isolated environment (ephemeral `HOME`, scrubbed `ANTIGRAVITY_*` / OpenCode secrets, offline `pnpm_config_*` flags).
- Runs in `bwrap` (`--unshare-user --unshare-pid --unshare-net`, `residual_exposures: []`) when supported; otherwise runs under `non-userns-fallback` and discloses residual exposures honestly in the receipt.
- **Anchored bare-binary allowlist:** `pnpm` (`test` | `run` | `typecheck` | `lint` | `build` | `check` | `exec` with allowlisted binaries), `npm` (`test` | `run` | `run-script`), `yarn` (`test` | `run`), `node --test`, `tsc --noEmit`, `pytest`, `go` (`test` | `vet`), `cargo` (`test` | `check` | `clippy`), `vitest`, `jest`, `eslint`, `ruff` (`check` | `format --check`), `mypy`, `dotnet` (`test` | `build`).
- Commands with shells/wrappers, code-exec flags (`-c`, `-e`, `--eval`, `--script-shell`, `-exec`), metacharacters, or path traversal are **rejected preflight** (`status: "rejected"`, zero worktree/session created).
- Failing verification always withholds the checkpoint commit (`git.committed: false`) and blocks `opencode_land` regardless of terminal status.

## Shell & Permission Controls

- **Defaults:** `allow_shell: false`, `allow_manifests: false`, `forbidden_globs: [".env*", "**/.env*", "**/*.pem"]`.
- **`allowed_shell_prefixes`** (`worktree` only; rejected in `readonly`): Pre-authorize narrow, plain commands (e.g., `["pnpm run typecheck", "node --test"]`). Post-allow hardening still escalates chaining (`&&`, `||`, `;`, `|`, `&`), redirection, expansion, `--`, code-exec flags, and destructive commands; forbidden globs remain denied. *Residual:* literal `*` and `?` in trailing arguments cannot be escaped in the wildcard matcher.
- **`widen_globs`** (on `opencode_reply_await` / `opencode_respond` when approving a pending permission on a non-readonly task): Narrowly allows explicitly approved non-forbidden edit/write globs without relaxing `forbidden_globs`, broad manifest `ask` rules (wildcards hitting manifests are rejected; only an explicitly named manifest file may be approved), or existing `deny` rules. Fails closed on `readonly` tasks, non-approval decisions, wildcard-all globs, or forbidden-glob matches.

## Budgets & `auto_fix_attempts`

| Parameter | Default | Behavior |
| --- | --- | --- |
| `max_wall_seconds` | `2700` (`null` unbounded; set per task, e.g. `1800`–`7200`) | Hard wall-clock cap; interrupts session tree and ends `budget_exceeded` |
| `max_idle_seconds` | `900` (`null` unbounded) | Pauses during pending escalations, background shells, and open Tier A ask-tickets (persisted via `idle_paused_since_ms`) |
| `max_cost_usd` | `5.0` (`null` unbounded) | Cumulative recursive `parentID` cost ceiling; `0` is valid for `$0` free-tier models (`cost > 0` trips) |
| `max_escalations` | `2` (`null` unbounded) | Restart-safe deduplicated counter across permissions, forms, and Tier A ask-tickets; breach interrupts immediately |
| `budgets.auto_fix_attempts` | `0` (accepts `0` or `1`) | `0`: failed verification ends `failed` with patch preserved. `1`: runs at most one atomic, budget-gated continuation injecting the redacted verification failure tail; never commits if verification fails |

## Tier A `agy-bridge` Callbacks & `wake_on` Checkpoints

When OpenCode supports reverse-WS `client-mcp`, the daemon maintains one ref-counted `agy-bridge` connection per active Location (zero TCP listeners; degrades cleanly to `caps_degraded: ["client_mcp"]` if unavailable):

- **`bridge_read_blackboard({ key, offset?, limit? })` & `opencode://blackboard/{key}`:** Reads `<canonical-main-root>/.ai/blackboard/<key>.md` (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`, zero symlinks via `O_DIRECTORY|O_NOFOLLOW` + `O_NOFOLLOW`, pre-slice secret redaction, 1 MiB raw / 2 MiB post-JSON cap). Write shared specs/notes to `.ai/blackboard/<key>.md` so workers in sibling worktrees can self-serve without duplicating context in every prompt.
- **`bridge_report_checkpoint({ name, summary })` + `wake_on`:** Records a redacted checkpoint (`name <= 64`, `summary <= 300`) in receipt and `live-status.md`. Subscribe on `opencode_start` / `opencode_run` / `opencode_continue` via `wake_on: ["completed", "failed", "budget_exceeded", "needs_permission", "needs_input", "checkpoint:tests-green"]` (up to `32` entries). Unlisted checkpoints record silently (`woke: false`).
- **`bridge_ask_orchestrator({ question, options?, context_refs? })`:** Returns `{ ticket_id, status: "pending", expires_at }` in `<10 s` (non-blocking — never holds WS open), pauses idle timer, blocks premature completion, counts against `max_escalations`, and wakes Antigravity with `status: "needs_input"` (`escalation.kind === "ticket"`). Reply via `opencode_reply_await` (delivered via `steer` when active or `queue` when idle).

## Detached Dispatch & `live-status.md`

- Use `opencode_start(..., detached: true)` when launching background work from headless `agy -p` runs or when you intentionally do not want an active reactive waiter.
- `stop-gate.sh` skips plain-running detached tasks while still nudging escalated or completed-unlanded tasks.
- The daemon atomically updates `.ai/opencode-offload/tasks/<id>/live-status.md` (`0600`, redacted) every 60 s and on state transitions; inspect at zero extra LLM cost via `opencode_read_artifact({ task_id, kind: "live_status" })`, or rebind later with `opencode_attach({ task_id })`.

## Warm-Context Q&A (`opencode_ask`)

Call `opencode_ask({ task_id, question })` (lazy foreground, `<=30 s` deadline, `question <= 2000` chars) to query a worker's warm session without mutating primary history:

- Runs on a disposable read-only fork (with pre-prompt `PATCH` permissions denying `edit`/`write`/`patch`/`apply_patch`/`shell`/`bash`/`subagent`/`task`/`question`/`execute`/`agy-bridge_*` + default `*` deny) or `fresh-readonly-fallback` if fork is unsupported.
- Enforces pre-truncation redaction and hard `<=900`-char (`<=225` est. token) cap with `[truncated]`, always interrupts before archiving/deleting in `finally`, and labels output as untrusted data.
