# Future Backlog — Deferred Bridge Capabilities

| Field | Value |
| --- | --- |
| **Purpose** | Capture high-value bridge capabilities intentionally deferred until a real use case or upstream host capability exists — preventing speculative overengineering and artificial verification |
| **Baseline Shipped** | `v0.1.5` (global plugin install, self-contained zero-dep `dist/`, concurrent local multi-repo & non-git daemon isolation, scriptless policy-driven model configuration) |
| **Operator Guide** | [README.md](../README.md) & [plugins/opencode-offload/README.md](../plugins/opencode-offload/README.md) |
| **Binding Constraint** | Every future item must preserve the core ToS & security invariants (no Antigravity credential forwarding, no AGY-as-backend / `agy` spawns, no undocumented local host probing, loopback-only default, explicit human-reviewed landing) and keep the plugin strictly standalone |

---

## 1. Multi-Repo / Remote OpenCode Hosts

- **Priority:** `Medium — Deferred (awaiting real use case)`
- **Why deferred:** Powerful capability, but building it without an immediate real workload risks artificial verification and false-positive confidence. Promote to a formal stage spec only when a genuine multi-repo or remote-host workflow exists to validate against.
- **Intent:**
  - Support tasks that coordinate changes or read-only audits across multiple git repositories while preserving strict per-workspace authorization boundaries (no accidental cross-repo leakage).
  - Support delegating OpenCode worker sessions to an authorized remote OpenCode host over an authenticated, encrypted transport (e.g., SSH tunnel or mTLS/authenticated HTTPS) instead of assuming loopback `service.json` exclusively.
- **Hard invariants to preserve when implemented:**
  - Never forward Antigravity credentials/tokens across local or remote hops, and never run Antigravity as a backend or spawn `agy`.
  - Explicit user-configured remote endpoint allowlist; fail closed on untrusted certificates or unauthenticated hosts; keep local `bridge.sock` `0600` UDS-only (zero unauthenticated network listeners).
  - Real end-to-end validation against an actual multi-repo workspace or real remote host (no mocked-only sign-off).

---

## 2. Antigravity Desktop App Progressive Enhancements (Sidecars & MCP Apps)

- **Priority:** `Low — Deferred`
- **Why deferred:** The Antigravity CLI (`agy`) is the baseline interface; Desktop App UX enhancements are deferred until active Desktop App workflows warrant dedicated end-to-end validation.
- **Intent:**
  - Add optional Antigravity Desktop App progressive enhancements on top of the existing `bridge.sock` daemon without breaking CLI compatibility:
    - **Sidecar lifecycle integration:** Let the Desktop App manage/observe the local `opencode-offload` daemon cleanly alongside CLI sessions.
    - **MCP Apps interactive panes:** Render live read-only/interactive HTML views inside the App for active offloaded tasks, `live-status.md` progress, diff inspection (`opencode_land` preview), and escalation approvals.
- **Hard invariants to preserve when implemented:**
  - Strictly progressive enhancement: CLI (`agy`) remains a first-class, zero-App-dependency interface.
  - Zero weakening of explicit landing (`opencode_land` default `dry_run: true`) or any ToS/security invariant.

---

## 3. MCP Tasks Dual-Mode (`io.modelcontextprotocol/tasks`, SEP-2663)

- **Priority:** `Low — Blocked on upstream agy client support`
- **Why deferred:** `agy` does not yet implement the `io.modelcontextprotocol/tasks` client extension, and Antigravity's native `mcp_config.json` `"background": "always", "timeoutSeconds": -1` already provides reliable zero-polling 30–120+ minute execution today. Implementing server-side MCP Tasks before host support lands would ship untestable dead code.
- **Trigger to promote:** Upstream `agy` adds `extensions["io.modelcontextprotocol/tasks"]` client support, or a need arises to connect a non-`agy` MCP Tasks–capable host without falling back to bounded `opencode_poll`.
- **Intent:**
  - Detect `_meta.extensions["io.modelcontextprotocol/tasks"]` per call and optionally serve standardized `CreateTaskResult` / `tasks/get` / `tasks/update` / `tasks/cancel` / `notifications/tasks` alongside the existing background-MCP tool surface (dual-mode).

---

## 4. Explicitly Dropped / Non-Goals

- **Speculative `opencode-acp` fallback driver (`@agentclientprotocol/sdk`):** **Dropped** (`2026-12-24`). Building a second southbound driver solely to insure against hypothetical OpenCode HTTP/SSE drift is overengineering: `DriverCaps` + southbound conservative mode + `tests/compat/` already detect and isolate OpenCode changes directly, while ACP exposes fewer capabilities (no native worktree/diff API, no keyed compaction-surviving instructions, no silent `synthetic` deltas, no warm `/fork` Q&A, no reverse-WS `client-mcp`). Revisit *only* if a concrete requirement emerges to drive a **non-OpenCode** ACP worker through this bridge.
