# Model Routing & Provider Health

## 1. Quota Tier → Offload Scope

- Read `agy usage --json` `command.data.groups[].buckets[]` (`window`, `remaining_fraction` `0..1`, `disabled`, `reset_time`) for the target Antigravity model group.
- Include only active buckets (`!bucket.disabled`; disabled buckets may report `1` or omit `remaining_fraction` and are excluded), and compute the minimum active `remaining_fraction` across active windows; Gemini and Claude/GPT (3P) groups are independent pools.
- Zero active buckets in the target group: pause and ask the user.
- Binding `reset_time`: wait until the active bucket holding the pool below threshold resets (if multiple active buckets are below threshold, wait for the latest `reset_time` among them; weekly can bind tighter than 5h).

| Minimum active `remaining_fraction` | Offload scope |
| --- | --- |
| **`≥50%`** | Selective offload: Antigravity keeps orchestration, architecture, stage specs, complex synthesis, and Pass-2 reviews; OpenCode takes token-heavy implementation, multi-file refactors, large test suites, and broad scans. |
| **`15%–<50%`** | Standard hybrid offload: Antigravity keeps orchestration, architecture, stage specs, and Pass-2 security/release sign-offs; OpenCode takes all bounded Executor work plus bulk read-only exploration. |
| **`<15%`** | Strict quota preservation: pause non-urgent Pass-2 until the binding bucket's `reset_time`; Antigravity keeps orchestration and mandatory Pass-2 sign-offs, OpenCode takes all Executor work and exploration. |

Pass-1 remains an OpenCode `readonly` task per Step 4 whenever the review funnel applies, consistent across all tiers.

Keep Orchestrator Ownership in Antigravity across every tier; when quota cannot cover an orchestrator-owned step, wait for the binding `reset_time`.

## 2. Model Selection, Allowlist & `#variant`

- Choose only `models[]` entries with `enabled: true` and `allowed: true` on a healthy provider (§3), following `routing_instructions` for primary/failover order (`default_model` applies when `model` is omitted; `opencode_models({ include_all: true })` inspects non-allowed models).
- A non-empty `allowed_models` is bridge-enforced fail-closed across launch, continuations, steering, escalation approvals/answers, and `opencode_ask`; `provider/model` permits the base slug or any `#variant`, while `provider/model#variant` requires that exact `#variant` and rejects an unpinned base slug.
- `models[].allowed` is base-slug-level, so a pinned allowlist entry requires a pinned `#variant` from `allowed_models` at launch; omitting `allowed_models` (a `default_model`-only or `OPENCODE_OFFLOAD_DEFAULT_MODEL`-only config) reports `allowed_models: []` on `opencode_models` and permits any catalog model, so still filter by `enabled: true` and `routing_instructions`.
- Inspect the model's live `variants[]` before appending `#variant`; the bridge validates slug syntax and allowlist membership only, and unsupported `#variant` values fail upstream at OpenCode model resolution.
- Pass `max_cost_usd: 0` on `paid: false` (`$0`) models to enforce zero spend (`cost_usd_tree > 0` trips `budget_exceeded`).

## 3. Provider Health & Failover (429, 401, unknown)

`provider_health` is workspace-scoped and keyed by **provider** (`status`: `"ok" | "cooldown" | "auth_error" | "unknown"`, optional `kind`: `"free_limit" | "quota" | "auth" | "other"`, `http_status`, `retry_after_ms`, `cooldown_until`, `last_seen_at`, `last_error`). `provider_health` is **provider-wide**: an unhealthy status on one model marks all models sharing that `provider` unhealthy until expired or cleared.

A provider is **healthy** when its entry is absent (no task/`opencode_ask` completion or provider idle error observed in this workspace yet) or `status: "ok"` (including expired `cooldown_until`). Health is derived passively from workspace task/`opencode_ask` completions and redacted idle-error observations; credentials remain inside OpenCode.

| Class | Observed signals → `provider_health` | Action |
| --- | --- | --- |
| **Rate / Free-Tier Cooldown (`429`)** | Signals (evaluated after `401`/auth): `status=429`, `provider.free-limit` / `free-limit` / `free_limit`, `provider.go-active`, `provider.quota` / `quota` → `status: "cooldown"`, `kind: "free_limit"` (`"quota"` when only quota matched); `cooldown_until` is set only when `retryAfterMs` parsed (clamped `<=24h`, auto-expires to `"ok"` on read); without `cooldown_until`, clears only on a later successful task/`opencode_ask` or superseding observation. | Dispatch a **fresh task** (`new task_id`) on the next allowed `enabled: true` model on a healthy (`"ok"`/absent) provider per `routing_instructions` (`opencode_continue` takes no `model` parameter and reuses the original model); resume the primary once its provider health is `"ok"`/absent. |
| **Authentication Error (`401`)** | Signals `status=401`, `provider.auth`, `unauthorized`, `invalid api key`, `authentication` → `status: "auth_error"` (no timed expiry; clears only after re-authentication in OpenCode and a later successful task/superseding observation). | Dispatch a **fresh task** (`new task_id`) on the next allowed `enabled: true` model on a healthy (`"ok"`/absent) provider per `routing_instructions` and ask the user to re-authenticate the affected provider in OpenCode. |
| **Unclassified Idle Error (`unknown`)** | Any other `idle error:` or HTTP `status=NNN` → `status: "unknown"`, `kind: "other"` (no timed expiry; clears on a later successful task/`opencode_ask` or superseding observation). | Dispatch a **fresh task** (`new task_id`) on the next allowed `enabled: true` model from a healthy (`"ok"`/absent) provider per `routing_instructions`; if none exists, surface `last_error` and ask the user. |

Exhaustion (provider-level): if no allowed `enabled: true` model has a provider with absent or `"ok"` health (or every candidate is in unexpired cooldown / `auth_error` / `unknown`), pause and ask the user — or update `allowed_models` via [`opencode-offload-configure`](../../opencode-offload-configure/SKILL.md) with user approval.
