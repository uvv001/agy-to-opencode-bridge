# Antigravity → OpenCode Offload Bridge (`v0.1.4`)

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
  `opencode_ask`, live safe-field `opencode_models`, and 2 bundled skills
  (`opencode-offload`, `hybrid-orchestrator`).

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

Build, validate, install the plugin globally, and optionally configure your
default OpenCode model(s) interactively:

```sh
pnpm install
pnpm run build:plugin
agy plugin validate --strict plugins/opencode-offload
agy plugin install ./plugins/opencode-offload
agy plugin list --json

# Optional first-time setup: queries your local OpenCode models and writes
# ~/.config/opencode-offload/config.json (mode 0600)
pnpm run configure
```

### Model Configuration

The bridge ships with **no hardcoded model defaults**. Model selection resolves
in this order:

1. Explicit `model` parameter passed to `opencode_run` / `opencode_start`
   (discover live slugs from your OpenCode instance via `opencode_models`).
2. `OPENCODE_OFFLOAD_DEFAULT_MODEL` environment variable (`provider/model[#variant]`).
3. `default_model` in `~/.config/opencode-offload/config.json` (or
   `$XDG_CONFIG_HOME/opencode-offload/config.json`, or `OPENCODE_OFFLOAD_CONFIG_FILE`),
   written interactively by `pnpm run configure` or non-interactively via:
   ```sh
   pnpm run configure -- --default-model <provider>/<model>[#<variant>]
   ```

If no `model` is passed and no default is configured, the bridge fails closed
with an actionable message, and the bundled skills inspect `opencode_models`
and ask you which models to use.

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
| [`scripts/configure.ts`](scripts/configure.ts) | Interactive / CLI setup for `~/.config/opencode-offload/config.json` |
| [`tests/compat/`](tests/compat/) | Unit, hygiene, upgrade, HTTP/SSE transport, and live OpenCode/Antigravity compatibility suites |
| [`docs/future-backlog.md`](docs/future-backlog.md) | Deferred capabilities tracked for future work |

## Development & Verification

```sh
# Type-check source, scripts, and tests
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
