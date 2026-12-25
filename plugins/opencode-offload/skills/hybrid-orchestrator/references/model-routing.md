# Dual-Quota Model Routing & Provider Health

Reference for pre-flight quota checks, Antigravity-vs-OpenCode offload thresholds, user model configuration, and `429` vs `401` failover.

## 1. Dual-Quota Pre-Flight

Run these three checks before launching a batch of work:

1. **Antigravity quota (`agy usage --json`):**
   - Inspect `command.data.groups[].buckets[]` across both **5h** and **weekly** pools.
   - **Filter `!bucket.disabled`** — disabled 5h buckets still report `1` (`100%`) and must be excluded from routing decisions.
   - Track Gemini and 3P (Claude/GPT) pools independently: a `0%` 3P weekly pool does not block Gemini models, and vice versa.
2. **Bridge capacity (`opencode_status`):**
   - Check `active_count` vs `max_parallel` (default `3`), `default_model`, `conservative_mode`, `caps_degraded`, and `opencode_version`.
3. **Live OpenCode catalog & passive health (`opencode_models({ refresh: true })`):**
   - Returns safe projected fields (`slug`, `provider`, `review_family`, `paid`, `cost`, `context_limit`, `output_limit`, `variants`, `status`, `enabled`) with zero internal `headers` or credentials.
   - Returns configured user preferences (`default_model`, plus `review_model` and `fallback_models` when set) and workspace-scoped `provider_health` observed passively from bridge task outcomes.

## 2. User Model Configuration & First-Run Discovery

This plugin ships with **no hardcoded personal model defaults or allowlists**. Configure preferred models using any of:

1. **Interactive first-time setup:** Run `pnpm run configure` from the bridge repository to inspect your local OpenCode catalog and save `~/.config/opencode-offload/config.json` (mode `0600`) with `default_model`, optional `review_model`, and optional `fallback_models`.
2. **Environment override:** Set `OPENCODE_OFFLOAD_DEFAULT_MODEL="<provider>/<model>[#<variant>]"` (or `OPENCODE_OFFLOAD_CONFIG_FILE` for a custom config path).
3. **Interactive first-use prompt:** When `default_model` is `null` and no models have been named in the session, call `opencode_models({ refresh: true })`, present the enabled models on the user's OpenCode instance, and ask the user which models/cost bounds to authorize before dispatching tasks.

### Selecting Models & Effort Variants (`#variant`) Dynamically

- **Check `variants[]` before using `#variant`:** Models differ in supported effort levels (for example, some support `minimal`/`low`/`medium`/`high`/`xhigh`/`max`, while others only accept a subset such as `low`/`high`/`max`). Requesting an unsupported `#variant` fails fast with a provider routing error; inspect `opencode_models().models[].variants` first.
- **Check `paid` and `cost`:** Prefer user-approved `$0` / subscription-included models first if configured; pass `max_cost_usd: 0` whenever enforcing strict zero-spend execution (the bridge trips only when `cost_usd_tree > 0`). Never invoke unapproved paid models.
- **Check `review_family`:** Pick a Pass-1 reviewer whose `review_family` differs from the implementer's `review_family`.

## 3. Antigravity Pool Thresholds

Route work by the **minimum remaining percentage** across active (`!bucket.disabled`) 5h and weekly buckets for the target Antigravity model family:

| Active AGY Pool Remaining | Offload Policy | Antigravity Scope | OpenCode Scope |
| --- | --- | --- | --- |
| **`≥50%`** | Selective offload | Orchestration, architecture, stage specs, complex synthesis, Pass-2 reviews, small direct edits | Token-heavy implementation, multi-file refactors, large test suites, broad codebase scans |
| **`15%–50%`** | Standard hybrid offload | Orchestration, architecture, stage specs, Pass-2 security/release sign-offs | **All** bounded Executor work (implementation, fixes, tests, probes) + bulk read-only exploration |
| **`<15%`** | Strict quota preservation | Orchestration & mandatory Pass-2 sign-offs only (or pause non-urgent Pass-2 until 5h reset) | All Executor work, exploration, **plus** Pass-1 cross-family adversarial reviews (two-tier funnel) |

*Orchestrator Ownership invariant:* Even at `<15%`, architecture, stage planning, cross-document design, and final security sign-offs remain Antigravity-owned (wait for quota reset rather than delegating architectural authorship to OpenCode).

## 4. Per-Provider Failover (`429` vs `401`)

The bridge tracks provider health passively without ever reading, copying, or supplying provider credentials (ToS R1). Handle the two error classes differently:

| Error Class | Observed Signals | `provider_health` Status | Orchestrator Action |
| --- | --- | --- | --- |
| **Rate / Free-Tier Cooldown (`429`)** | `provider.free-limit`, `provider.quota`, `provider.go-active`, `status=429` (often includes `retryAfterMs`) | `cooldown` until `cooldown_until` (auto-recovers to `ok` on expiry or next successful task) | Fail over to a healthy user-configured model from `fallback_models` (or another user-approved provider/model from `opencode_models`); resume the primary pool once `cooldown_until` passes |
| **Authentication Error (`401`)** | `provider.auth`, `status=401` | `auth_error` | Treat provider as unavailable until the user re-authenticates OpenCode externally; fail over to a healthy configured provider and notify the user cleanly — never inspect or copy credentials |

*Cost guard:* Keep routing strictly restricted to user-configured or explicitly approved models. If every configured model is in cooldown or `auth_error`, pause and ask the user rather than escalating to an unapproved paid model.
