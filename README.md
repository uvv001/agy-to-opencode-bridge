# Antigravity → OpenCode Offload Bridge (`v0.1.5`)

A local MCP bridge and Antigravity plugin (`opencode-offload`) that lets
Google Antigravity CLI (`agy`) orchestrate and offload coding, refactoring,
research, review, and verification tasks to a local **OpenCode v2** service
(`v2.5.x–2.6.x`) over loopback HTTP/SSE — minimizing Google subscription quota
burn while keeping Antigravity in control of planning, review, and landing.

> **Pre-1.0 (`v0.1.x`) & platform scope:** This project is under active early
> development and is currently tested on **Linux** (macOS/Windows are untested).
>
> **Direction & ToS boundary:** Antigravity drives OpenCode (never the reverse).
> The bridge never forwards Antigravity credentials, never spawns `agy`, never
> opens unauthenticated network listeners, and never auto-merges unreviewed
> diffs.

## Highlights

- **Zero external runtime dependencies:** Built on Node `>=24` built-in
  `node:http` and compiled via `pnpm run build:plugin` into a self-contained
  zero-`node_modules` ESM bundle (`plugins/opencode-offload/dist/`).
- **Shared local daemon & zero-polling wakeups:** A disposable MCP `stdio` shim
  connects over a `0600` Unix domain socket (`bridge.sock`) to a single local
  daemon (`cwd: stateDir`) that manages long-running tasks (30–120+ min) via
  Antigravity background MCP tools, SSE event streaming, and lifecycle hooks.
- **Isolated execution & bridge-owned verification:** Write tasks run in
  isolated sibling git worktrees (`agent/<task_id>`) with scoped OpenCode
  permissions; `implement` and `fix` tasks run allowlisted `argv[]`
  verification commands (`shell: false`, `bwrap` sandbox when available) in the
  bridge before committing. Landing into the main workspace is always explicit
  via `opencode_land` (`dry_run: true` by default).
- **Multi-repo & non-git safe:** Concurrent git repositories (JS and non-JS)
  and non-git folders (`isolation: "readonly"`) share one daemon with strict
  per-workspace authority isolation resolved via standard MCP `roots/list`.
- **Rich worker interaction:** 16 MCP tools (5 eager + 11 lazy), 7 redacted MCP
  resource templates, reverse-WebSocket `agy-bridge` callbacks (blackboard,
  checkpoints, non-blocking orchestrator ask-tickets), disposable warm-fork
  `opencode_ask`, live safe-field `opencode_models`, and 3 bundled skills
  (`opencode-offload`, `opencode-offload-configure`, `hybrid-orchestrator`).

## Requirements

- **Linux** (with optional `bwrap` / bubblewrap for sandboxed verification)
- **Git** (required for `isolation: "worktree"` and `opencode_land`)
- **Node.js `>=24`** (and `pnpm` for building/typechecking from source)
- **Antigravity CLI (`agy`)**
- **Local OpenCode v2 service** running on loopback (discovered automatically
  from `$XDG_STATE_HOME/opencode/service.json`, defaulting to
  `~/.local/state/opencode/service.json`; no port configuration needed — non-loopback
  URLs are rejected fail-closed)

## Quick Install, Configure & Upgrade

Build, validate, and install the plugin globally so it is available across all
Antigravity workspaces:

```sh
pnpm install
pnpm run build:plugin
agy plugin validate --strict plugins/opencode-offload
agy plugin install ./plugins/opencode-offload
agy plugin list --json
```

### Agent-Driven Model & Routing Configuration

The bridge ships with **no hardcoded model defaults** and requires **no setup
script**. Once installed globally, open any Antigravity session and either ask
to configure `opencode-offload` or invoke a bridge tool:

- When unconfigured (`configured: false`), `opencode_status`, `opencode_models`,
  and unconfigured `opencode_run` / `opencode_start` calls prompt Antigravity to
  activate the bundled
  [`opencode-offload-configure`](plugins/opencode-offload/skills/opencode-offload-configure/SKILL.md)
  skill.
- Antigravity queries your live OpenCode catalog, interviews you in human model
  names and effort levels (never asking for API slugs), summarizes the proposed
  `allowed_models`, `default_model`, and plain-English `routing_instructions`,
  and writes `~/.config/opencode-offload/config.json` (mode `0600`) only after
  you confirm.
- When `allowed_models` is set, the bridge enforces it fail-closed across task
  dispatch and interaction (`opencode_run`, `opencode_start`, `opencode_continue`,
  `opencode_ask`, `opencode_steer`, and non-reject/non-cancel `opencode_respond`
  / `opencode_reply_await`). Base `provider/model` entries allow any valid
  `#variant`; pinned `provider/model#variant` entries restrict the effort level
  too.
- `OPENCODE_OFFLOAD_DEFAULT_MODEL` and `OPENCODE_OFFLOAD_CONFIG_FILE` remain
  supported for headless/scripted overrides.

To upgrade an existing global install after pulling updates, re-run
`pnpm run build:plugin` and `agy plugin install ./plugins/opencode-offload`. An
idle daemon automatically recycles on the next shim connection when the
`build_fingerprint` changes; active tasks are never interrupted.

### Uninstall & Local Paths

To remove the globally installed plugin:

```sh
agy plugin uninstall opencode-offload
```

Local runtime & configuration files (outside your repositories):
- User model config: `~/.config/opencode-offload/config.json` (or `$XDG_CONFIG_HOME/opencode-offload/config.json`)
- Plugin install directory: `~/.gemini/config/plugins/opencode-offload`
- Daemon runtime state (`bridge.sock`, `status.json`, `workspaces.json`): `~/.gemini/antigravity-cli/plugin_data/opencode-offload` (via `PLUGIN_DATA`) or `$XDG_STATE_HOME/opencode-offload` (`~/.local/state/opencode-offload`)
- Per-workspace task artifacts: `<workspace>/.ai/opencode-offload/` (automatically excluded via `.git/info/exclude`)

For full tool, resource, hook, skill, and multi-repo usage details, see
[`plugins/opencode-offload/README.md`](plugins/opencode-offload/README.md).

## Repository Layout

| Path | Description |
| --- | --- |
| [`src/bridge/`](src/bridge/) | TypeScript source for the MCP shim, Unix-socket daemon, OpenCode HTTP/SSE driver, reverse-WS `client-mcp`, policy, worktree, and verification gate |
| [`plugins/opencode-offload/`](plugins/opencode-offload/) | Installable Antigravity plugin (`plugin.json`, `mcp_config.json`, `hooks.json`, hooks, rules, and skills) |
| [`scripts/build-plugin.mjs`](scripts/build-plugin.mjs) | Deterministic atomic builder for `plugins/opencode-offload/dist/` and `build-info.json` |
| [`tests/compat/`](tests/compat/) | Unit, hygiene, upgrade, HTTP/SSE transport, and live OpenCode/Antigravity compatibility suites |
| [`docs/future-backlog.md`](docs/future-backlog.md) | Deferred capabilities tracked for future work |

## Development & Verification

```sh
# Type-check source and tests
pnpm run typecheck

# Rebuild self-contained plugin dist/ + build-info.json
pnpm run build:plugin

# Validate plugin manifest, hooks, rules, skills, and MCP config
agy plugin validate --strict plugins/opencode-offload

# Run all offline unit, transport, hygiene, and daemon-upgrade suites
pnpm test

# Run live compatibility suites (requires running local OpenCode v2 service
# and either OPENCODE_E2E_MODEL or a configured default_model)
OPENCODE_E2E_MODEL=<provider>/<model> pnpm run compat:v01-e2e
OPENCODE_E2E_MODEL=<provider>/<model> pnpm run compat:m3-3-e2e
```

## License

[MIT](LICENSE)
