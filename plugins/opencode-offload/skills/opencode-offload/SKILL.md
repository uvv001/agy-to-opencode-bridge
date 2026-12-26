---
name: opencode-offload
description: Delegate coding, refactoring, or read-only research tasks to local OpenCode via isolated sibling git worktrees and zero-polling reactive wakeups.
---

# OpenCode Offload Playbook (v0.1.5)

Use `opencode_run` (or `opencode_start` + `opencode_await`/`opencode_poll`) to offload self-contained implementation or exploration tasks to OpenCode while keeping your main checkout clean. For multi-step dual-quota routing, Orchestrator Ownership boundaries, and two-tier cross-family review pairing, use [`hybrid-orchestrator`](../hybrid-orchestrator/SKILL.md). For first-time setup or updating allowed models and routing rules, use [`opencode-offload-configure`](../opencode-offload-configure/SKILL.md).

## 0. Tool Surface (16 tools) & Eager/Lazy Set

The bridge exposes 16 tools. The eager set is exactly 5: the hot-path background tools `opencode_run`, `opencode_reply_await`, `opencode_await` (`background: "always"`), plus `opencode_status` and `opencode_cancel` (`background: "off"`). The other 11 tools are lazy foreground (`background: "off"`): `opencode_start`, `opencode_respond`, `opencode_read_artifact`, `opencode_cleanup`, `opencode_attach`, `opencode_land`, `opencode_poll`, `opencode_steer`, `opencode_continue`, `opencode_ask`, and `opencode_models`.

**MCP resources parity (7 templates):** the server advertises `resources` capability (`resources/templates/list`, `resources/list`, `resources/read`) and serves:
- `opencode://tasks/{task_id}/receipt` (`application/json`)
- `opencode://tasks/{task_id}/patch` (`text/x-diff`)
- `opencode://tasks/{task_id}/events` (`application/x-ndjson`)
- `opencode://tasks/{task_id}/output` (`text/markdown`)
- `opencode://tasks/{task_id}/transcript` (`text/markdown`, maps to `output`)
- `opencode://tasks/{task_id}/verify/{index}` (`text/plain`)
- `opencode://blackboard/{key}` (`text/markdown`, resolves `<canonical-main-root>/.ai/blackboard/<key>.md`, zero symlinks, pre-slice redacted)

`resources/list` returns existing derived artifacts scoped strictly to the caller's workspace (latest 50 tasks); `resources/read` enforces the same workspace authorization, derived-path containment, and secret redaction as `opencode_read_artifact`, which remains the portable fallback and pagination path.

## 1. Launching a Task

Call `opencode_run` (runs in background and wakes automatically on escalation, subscribed checkpoint, or completion) or `opencode_start(..., detached: true)` for headless runs that outlive the current session:
- **Write tasks:** Set `isolation: "worktree"` (default). Creates a sibling git worktree at `<repo-parent>/.<repo-name>.offload/<task_id>` on branch `agent/<task_id>`.
  - **Dirty-tree warning:** `isolation: "worktree"` branches from the committed `base_ref` (default `HEAD`), so uncommitted or untracked files in your main checkout are **excluded**. Commit (or pass a `base_ref` pointing at a commit containing) anything the worker must see.
- **Read-only exploration (git & non-git):** Set `isolation: "readonly"`. Readonly artifacts anchor under the canonical main checkout root (for git repos) or canonical folder root (for non-git folders) so sibling worktrees leave zero `.ai/` residue. On non-git folders, `isolation: "worktree"` and `opencode_land` fail fast cleanly.
- **Contract fields:**
  - `goal`: Crisp targets, reasons, and acceptance criteria.
  - `context_files`: Specific file paths for the worker to inspect first.
  - `invariants`: Constraints preserved across compaction in `task.contract`.
  - `model`: `provider/model[#variant]` discovered live via `opencode_models({ refresh? })`. When `allowed_models` is configured in `~/.config/opencode-offload/config.json`, the bridge enforces it fail-closed and defaults omitted `model` to `default_model` (or `allowed_models[0]`). When unconfigured (`configured: false`), activate [`opencode-offload-configure`](../opencode-offload-configure/SKILL.md) before dispatching work.
  - `allow_shell` / `allow_manifests`: Leave `false` unless explicitly approved; `shell` and manifest edits (`package.json`, `Makefile`, etc.) escalate by default.
  - `allowed_shell_prefixes`: Optional pre-authorized shell prefixes (`worktree` only; rejected in `readonly`). Compiles to exact + space-wildcard pairs with post-allow hardening against chaining, redirection, expansion, `--`, code-exec flags, destructive commands, and forbidden globs. *Residual:* literal `*` and `?` in trailing arguments cannot be escaped in the wildcard matcher.
  - `mode` + `verification`: `implement`/`fix` **require** `verification: { commands: [{ argv: string[] }], timeout_seconds? }` (1..16 commands, anchored bare-binary allowlist, bridge-executed with `shell: false` in `bwrap` or honest `non-userns-fallback` before committing). Unsafe commands reject preflight (`status: "rejected"`). Worker self-reports are never trusted.
  - **Budgets & wake filters:** `max_wall_seconds`, `max_idle_seconds` (paused during escalations/shells/open ask-tickets), `max_cost_usd` (`0` valid for `$0` free models), `max_escalations` (default `2`, restart-safe deduplicated counter across permissions, forms, and ask-tickets), `budgets.auto_fix_attempts` (`0` default; opt-in `1` runs at most one atomic, budget-gated retry on failed verification and never commits if verification fails), and `wake_on` (up to 32 statuses + `checkpoint:<slug>`).

## 2. Handling Escalations & Tier A Callbacks

When `opencode_run` wakes with:
- `status: "needs_permission"`: Inspect `escalation.action` and `escalation.resources`, then call `opencode_reply_await`:
  - Approve: `{ task_id, decision: "once" | "always", widen_globs?: [...] }` (`widen_globs` allowed only on non-readonly approvals for approved non-forbidden paths; never relaxes `forbidden_globs`, wildcards hitting manifests, or existing `deny` rules — only an exact approved manifest filename may be widened).
  - Reject safely: `{ task_id, decision: "reject", message: "Reason and alternative..." }`.
- `status: "needs_input"`: Inspect `escalation.fields` (native form, `escalation.kind === "form"`) or `escalation.question` / `escalation.options` / `escalation.context_refs` (Tier A `bridge_ask_orchestrator` non-blocking `<10 s` ticket, `escalation.kind === "ticket"`, `untrusted: true`), then call `opencode_reply_await` with `{ task_id, answer: ... }` or `{ task_id, cancel_message: "..." }`. Never paste secrets into answers.
- **Tier A `agy-bridge` (reverse-WS `client-mcp`):** Ref-counted per active Location (zero TCP listeners; degrades cleanly to `caps_degraded: ["client_mcp"]` if unsupported). Workers can call `bridge_read_blackboard`, `bridge_report_checkpoint` (waking AGY only if `checkpoint:<name>` is in `wake_on`), and non-blocking `<10 s` `bridge_ask_orchestrator`.

## 3. Inspecting Results, `opencode_ask`, `opencode_models` & Landing

- **`opencode_ask({ task_id, question })`** (lazy foreground, `<=30 s` deadline): Queries a worker's warm session on a disposable read-only fork (with pre-prompt `PATCH` permissions denying `edit`/`write`/`patch`/`apply_patch`/`shell`/`bash`/`subagent`/`task`/`question`/`execute`/`agy-bridge_*` + default `*` deny, or `fresh-readonly-fallback`). Hard-truncates redacted replies at `<=900` chars (`[truncated]`), always interrupts before archiving/deleting in `finally`, leaves primary history untouched, and frames output as untrusted data.
- **`opencode_models({ refresh?, include_all? })`** (lazy foreground): Returns cached/live OpenCode catalog projected strictly onto safe public fields (stripping internal headers/credentials), normalized `review_family` tags, configured `allowed_models` / `default_model` / `routing_instructions` (filtering to allowed models unless `include_all: true`, or returning `configured: false` + `setup_hint` when unconfigured), and workspace-scoped passive `provider_health` distinguishing `429` cooldowns (`provider.free-limit`, `provider.quota`, `provider.go-active`) from `401` auth errors (`provider.auth`).
- **Artifacts:** Read via `opencode_read_artifact` (`kind: "receipt" | "patch" | "output" | "events" | "verify" | "live_status"`) or MCP `resources/read`. The daemon writes redacted `live-status.md` (`0600`) every 60 s and on transitions.
- **Explicit Landing (`opencode_land`):** Never auto-merge. Preview with `{ task_id, strategy: "squash" | "ff" | "merge" | "cherry-pick", dry_run: true }` (default), then execute with `dry_run: false` only after review and passing verification. Failed verification withholds the commit and refuses landing.

## 3b. Bounded Poll, Course Correction & Continue

- **`opencode_poll`** (`{ task_id? | task_ids[] (1..20), wait_ms?: 1..45000, default 10000 }`): Bounded long-poll for fan-out and non-`agy` hosts.
- **`opencode_steer`** (`{ task_id, text }`, `<=1500` chars): Mid-turn course correction (`delivered_as: "steer"` when active, `"queue"` when idle; rejects over-cap/terminal tasks).
- **`opencode_continue`** (`{ task_id, instruction, wake_on?, auto_fix_attempts?, budgets? }`, `<=4000` chars): Revives a terminal/running task, injects a silent `<=40`-line `"Workspace delta since your last turn"` notice via synthetic `{ resume: false }`, and queues the instruction (omitting `wake_on` clears any prior filter).

## 4. Cleanup

Remove sibling worktrees and branches via `opencode_cleanup({ task_id, delete_branch: true })`, or abort active work with `opencode_cancel({ task_id, cleanup_worktree: true })`.

## 5. Daemon, Conservative Mode, Attach & Hooks

All tasks run in a single shared local daemon (`bridge.sock`, mode `0600`, `cwd: stateDir` inside `0700` state dir under `OPENCODE_OFFLOAD_STATE_DIR` / `PLUGIN_DATA` / `$XDG_STATE_HOME/opencode-offload`). On plugin upgrade, `build_fingerprint` mismatch automatically recycles an idle daemon; if tasks are active, `opencode_status` flags `daemon_version_mismatch: true` without interrupting work.
- **Southbound capability probe (`DriverCaps`):** Missing OpenCode experimental routes enter southbound conservative mode (`conservative_mode: true`, `caps_degraded[]`) while preserving reactive background wakeups.
- **`opencode_attach({ task_id })`:** Rebinds ownership after `/resume`, `/compact`, or `detached: true` launch and reconciles pending escalations live. Cross-workspace access is strictly denied.
- **Hooks:** Pure file-read, fail-open `SessionStart`, debounced `PreInvocation`, and `Stop` (`stop-gate.sh` skips plain-running `detached: true` tasks while nudging escalated or completed-unlanded tasks).
