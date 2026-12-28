# opencode-offload (v0.1.5)

Antigravity plugin that safely offloads coding, refactoring, research, review,
and verification tasks to a **loopback OpenCode v2 bridge** (`v2.5.x–2.6.x`)
using zero external runtime dependencies (Node `>=24` built-in `node:http`),
self-contained `dist/` ESM packaging, isolated sibling git worktrees, scoped
permissions, Tier A reverse-WS callbacks, and zero-polling reactive wakeups.

All tasks run in a **single shared local daemon** (`bridge.sock`, mode `0600`,
anchored at `cwd: stateDir` inside the `0700` state dir under
`OPENCODE_OFFLOAD_STATE_DIR` / `PLUGIN_DATA` /
`$XDG_STATE_HOME/opencode-offload`). The stdio MCP process is a disposable
shim: tasks, escalation timers, and reverse-WS `agy-bridge` attachments survive
UI death, `/resume`, `/compact`, or deletion of unrelated repositories. Install
state lives under `~/` (for example `~/.gemini/config/plugins/` and
`~/.local/state/opencode-offload` or `PLUGIN_DATA`).

## Global Installation & Upgrading

The plugin builds into a self-contained zero-`node_modules` directory
(`plugins/opencode-offload/dist/`) requiring only **Node `>=24`** and a running
loopback `opencode` v2 service (discovered automatically from
`$XDG_STATE_HOME/opencode/service.json`, default
`~/.local/state/opencode/service.json`). No `sudo` is required and the plugin
installs standalone without modifying any other user skills.

1. **Build and validate** from this repository:
   ```sh
   pnpm run build:plugin
   agy plugin validate --strict plugins/opencode-offload
   ```
2. **Install globally** for all workspaces:
   ```sh
   agy plugin install ./plugins/opencode-offload
   agy plugin list --json
   ```
   (If you previously used a repo-local `.agents/plugins/opencode-offload`
   symlink during development, remove that symlink after installing globally so
   hooks and MCP servers do not load twice.)
3. **Configure allowed models & routing rules (agent-driven, zero CLI scripts):**
   In any Antigravity session, start using the bridge or ask Antigravity to
   configure `opencode-offload`. While unconfigured (`configured: false`), the
   bridge prompts the leading agent to activate the bundled
   [`opencode-offload-configure`](skills/opencode-offload-configure/SKILL.md)
   skill, which discovers your live OpenCode models, interviews you in human
   display names and effort terms, confirms the proposed allowlist and
   plain-English `routing_instructions`, and writes
   `~/.config/opencode-offload/config.json` (mode `0600`).
   - `allowed_models` is hard-enforced fail-closed by the bridge (base
     `provider/model` entries allow any valid `#variant`; pinned
     `provider/model#variant` entries restrict the effort).
   - `OPENCODE_OFFLOAD_DEFAULT_MODEL` and `OPENCODE_OFFLOAD_CONFIG_FILE` remain
     supported for headless/CI overrides.
4. **Upgrade in place** after pulling changes:
   ```sh
   pnpm run build:plugin
   agy plugin install ./plugins/opencode-offload
   ```
   On the next shim connection, `build_fingerprint` mismatch automatically
   recycles an idle daemon cleanly without restarting OpenCode. If tasks are
   still active (`active_count > 0`), active work is never interrupted and
   `opencode_status` flags `daemon_version_mismatch: true` until the daemon
   becomes idle.

## Multi-Repo & Non-Git Workspaces

- **Concurrent git repositories (JS & non-JS):** One shared daemon serves
  multiple independent git repositories concurrently with strict `git:`
  authority isolation across all 16 tools, 7 resources, `provider_health`,
  Tier A `agy-bridge` WebSockets, and all 3 hooks. Non-JS repositories (zero
  `package.json` / `node_modules`) work natively with sibling worktrees and
  `bwrap` verification.
- **Non-git folders:** `isolation: "readonly"`, `opencode_status`,
  `opencode_models`, `opencode_read_artifact`, `resources/*`, `opencode_ask`,
  `opencode_continue`, and `opencode_cleanup` work cleanly with strict `dir:`
  isolation. `isolation: "worktree"` and `opencode_land` fail fast with an
  actionable error without creating `.offload` directories or mutating
  `workspaces.json`.

## Skills (3)

- [`skills/opencode-offload/SKILL.md`](skills/opencode-offload/SKILL.md) — low-level
  MCP tool, resource, verification, and daemon lifecycle playbook.
- [`skills/opencode-offload-configure/SKILL.md`](skills/opencode-offload-configure/SKILL.md) — interactive
  agent-driven setup for `allowed_models`, `default_model`, and plain-English
  `routing_instructions` in `~/.config/opencode-offload/config.json`.
- [`skills/hybrid-orchestrator/SKILL.md`](skills/hybrid-orchestrator/SKILL.md) — standalone
  hybrid AGY↔OpenCode orchestration workflow, Orchestrator Ownership Rule,
  dual-quota routing, and two-tier cross-family review funnel with sibling
  references (`contract-cookbook.md`, `model-routing.md`, `review-pairing.md`).

## MCP tools (16 total: 5 eager + 11 lazy)

Configured in `mcp_config.json` (`node ${PLUGIN_ROOT}/dist/bridge-server.js`).

| Set | Tools |
| --- | --- |
| Eager (5) | `opencode_run`, `opencode_reply_await`, `opencode_await` (`background: "always"`), `opencode_status`, `opencode_cancel` (`background: "off"`) |
| Lazy (11) | `opencode_start`, `opencode_respond`, `opencode_read_artifact`, `opencode_cleanup`, `opencode_attach`, `opencode_land`, `opencode_poll`, `opencode_steer`, `opencode_continue`, `opencode_ask`, `opencode_models` (`background: "off"`) |

- `opencode_run` / `opencode_start(..., detached: true)` launch work with
  `isolation: "worktree"` (default, branch `agent/<task_id>`) or `"readonly"`.
  `implement`/`fix` require structured `verification.commands[].argv`.
- `opencode_ask` queries a worker's warm session on a disposable read-only fork
  (`<=30 s`, `<=900`-char redacted cap, interrupt-before-archive, zero primary
  history mutation).
- `opencode_models` returns a safe-field live OpenCode catalog (stripping
  internal headers/credentials), configured `allowed_models` /
  `routing_instructions` (filtering to allowed models unless `include_all: true`,
  or returning `setup_hint` when unconfigured), plus passive workspace-scoped
  `429` vs `401` provider health.
- Escalations (`needs_permission` / `needs_input` / Tier A ask-tickets) resolve
  via `opencode_reply_await` (with optional verified-safe `widen_globs` on
  non-readonly approvals) and are bounded by restart-safe `max_escalations`.
- `opencode_land` previews by default (`dry_run: true`); landing is always
  explicit after review and refuses failed, dirty, or conflicting tasks.

## MCP resources (7 templates)

The server advertises `resources` and serves workspace-scoped, pre-slice
redacted artifacts (1 MiB raw / 2 MiB post-JSON cap):

- `opencode://tasks/{task_id}/receipt` (`application/json`)
- `opencode://tasks/{task_id}/patch` (`text/x-diff`)
- `opencode://tasks/{task_id}/events` (`application/x-ndjson`)
- `opencode://tasks/{task_id}/output` and `opencode://tasks/{task_id}/transcript` (`text/markdown`)
- `opencode://tasks/{task_id}/verify/{index}` (`text/plain`)
- `opencode://blackboard/{key}` (`text/markdown`, zero-symlink canonical main `.ai/blackboard/<key>.md`)

`resources/list` returns existing artifacts (latest 50 tasks);
`opencode_read_artifact` remains the portable pagination fallback (including
`kind: "live_status"` for 60 s silent `live-status.md` snapshots).

## Tier A `agy-bridge` & resilience

- **Reverse-WS `client-mcp`:** One ref-counted outbound WebSocket per active
  Location (`x-opencode-ticket: "1"`, zero TCP listeners) exposing
  `bridge_read_blackboard`, `bridge_report_checkpoint` (with `wake_on`
  `checkpoint:<slug>` subscriptions), and strictly `<10 s` non-blocking
  `bridge_ask_orchestrator` tickets (idle-timer pause + completion-gate
  re-entry). Degrades cleanly to `caps_degraded: ["client_mcp"]` if unavailable.
- **Southbound conservative mode (`DriverCaps`):** Missing OpenCode
  experimental routes degrade only the affected southbound feature while
  preserving reactive background wakeups.

## Verification gate & `auto_fix_attempts`

For `implement`/`fix`, the **bridge executes** each `argv[]` command with
`shell: false` in an isolated env (ephemeral HOME, zero `ANTIGRAVITY_*` or
OpenCode secrets, offline `pnpm_config_*` flags), using an anchored bare-binary
allowlist; unsafe commands are rejected preflight. The gate runs on completion
**before committing**: failure marks the task `failed`, withholds the commit
(`git.committed: false`), and blocks landing. Optional
`budgets.auto_fix_attempts: 1` (default `0`) performs at most one atomic,
budget-gated continuation injecting the redacted verification tail and never
commits on failed verification. Sandbox is `bwrap` where available, otherwise
an honest `non-userns-fallback` disclosing residual exposures.

## Lifecycle hooks

Minimal `SessionStart`, debounced `PreInvocation`, and strict `Stop` hooks read
the daemon's atomic `status.json` (file-read only, fail-open, zero network).
`stop-gate.sh` skips plain-running `detached: true` tasks while still nudging
escalated or completed-unlanded tasks.

## Validation

```sh
agy plugin validate --strict plugins/opencode-offload
```
