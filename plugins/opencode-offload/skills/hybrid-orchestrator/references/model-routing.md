# Dual-Quota Model Routing & Provider Health

Reference for pre-flight quota checks, Antigravity-vs-OpenCode offload thresholds, allowlist/policy routing, and `429` vs `401` failover.

## 1. Dual-Quota Pre-Flight

Run these three checks before launching a batch of work:

1. **Antigravity quota (`agy usage --json`):**
   - Inspect `command.data.groups[].buckets[]` across both **5h** and **weekly** pools.
   - **Filter `!bucket.disabled`** — disabled 5h buckets still report `1` (`100%`) and must be excluded from routing decisions.
   - Track Gemini and 3P (Claude/GPT) pools independently: a `0%` 3P weekly pool does not block Gemini models, and vice versa.
2. **Bridge capacity (`opencode_status`):**
   - Check `configured`, `active_count` vs `max_parallel` (default `3`), `default_model`, `allowed_models`, `routing_instructions`, `conservative_mode`, `caps_degraded`, and `opencode_version`.
3. **Live OpenCode catalog & passive health (`opencode_models({ refresh: true })`):**
   - Returns safe projected fields (`slug`, `provider`, `review_family`, `paid`, `cost`, `context_limit`, `output_limit`, `variants`, `status`, `enabled`, `allowed`) with zero internal `headers` or credentials.
   - Filters to `allowed_models` by default when configured (pass `include_all: true` to view the full catalog) and returns `routing_instructions` plus workspace-scoped `provider_health`.

## 2. User Policy, Allowlist & Effort Variants

This plugin ships with **no hardcoded personal model defaults or allowlists**.

- **When `configured: false`:** Activate [`opencode-offload-configure`](../../opencode-offload-configure/SKILL.md) to interview the user in human terms (display names, providers, effort levels, and task-routing rules), confirm the proposed allowlist and `routing_instructions`, and write `~/.config/opencode-offload/config.json`.
- **When configured:** Stay strictly inside `allowed_models` (hard-enforced fail-closed by the bridge) and follow the user's `routing_instructions` for task complexity, effort level, and failover order.
- **Check `variants[]` before appending `#variant`:** Models differ in supported effort levels (for example, `minimal`/`low`/`medium`/`high`/`xhigh`/`max` vs `low`/`high`/`max` only). Requesting an unsupported `#variant` fails fast with a provider routing error; inspect `opencode_models().models[].variants` first.
- **Zero-spend guard:** Pass `max_cost_usd: 0` when enforcing strict zero-spend execution on `$0` models (`cost_usd_tree > 0` trips). Never invoke unapproved models.
- **Cross-family Pass-1 review:** Pick an allowed reviewer whose `review_family` differs from the implementer's `review_family` when available.

## 3. Antigravity Pool Thresholds

Route work by the **minimum remaining percentage** across active (`!bucket.disabled`) 5h and weekly buckets for the target Antigravity model family:

| Active AGY Pool Remaining | Offload Policy | Antigravity Scope | OpenCode Scope |
| --- | --- | --- | --- |
| **`≥50%`** | Selective offload | Orchestration, architecture, stage specs, complex synthesis, Pass-2 reviews, small direct edits | Token-heavy implementation, multi-file refactors, large test suites, broad codebase scans |
| **`15%–50%`** | Standard hybrid offload | Orchestration, architecture, stage specs, Pass-2 security/release sign-offs | **All** bounded Executor work (implementation, fixes, tests, probes) + bulk read-only exploration |
| **`<15%`** | Strict quota preservation | Orchestration & mandatory Pass-2 sign-offs only (or pause non-urgent Pass-2 until 5h reset) | All Executor work, exploration, **plus** Pass-1 cross-family adversarial reviews (two-tier funnel) |

*Orchestrator Ownership invariant:* Even at `<15%`, architecture, stage planning, cross-document design, and final security sign-offs remain Antigravity-owned (wait for quota reset rather than delegating architectural authorship to OpenCode).

## 4. Per-Provider Failover (`429` vs `401`)

The bridge tracks provider health passively without ever reading, copying, or supplying provider credentials. Handle the two error classes differently:

| Error Class | Observed Signals | `provider_health` Status | Orchestrator Action |
| --- | --- | --- | --- |
| **Rate / Free-Tier Cooldown (`429`)** | `provider.free-limit`, `provider.quota`, `provider.go-active`, `status=429` (often includes `retryAfterMs`) | `cooldown` until `cooldown_until` (auto-recovers to `ok` on expiry or next successful task) | Fail over to the next healthy model in `allowed_models` following the user's `routing_instructions`; resume the primary pool once `cooldown_until` passes |
| **Authentication Error (`401`)** | `provider.auth`, `status=401` | `auth_error` | Treat provider as unavailable until the user re-authenticates OpenCode externally; fail over to a healthy allowed provider per `routing_instructions` and notify the user cleanly — never inspect or copy credentials |

If every model in `allowed_models` is in cooldown or `auth_error`, pause and ask the user (or activate `opencode-offload-configure` to update the allowlist with approval).
