---
name: opencode-offload-configure
description: Configure opencode-offload model allowlist, default model, and routing instructions. Activate when opencode_status or opencode_models reports configured: false or config_error, when task dispatch fails model or config policy, or when the user asks to change OpenCode model routing.
---

# Configure OpenCode Offload Models & Routing

Configure the target file at `config_path` returned by `opencode_models` in plain human terms (display names, providers, effort levels, task-routing rules) so the user chooses by display name, provider, and effort level.

## Workflow

### 1. Discover Live Catalog & Current Config

Call `opencode_models({ refresh: true, include_all: true })`. Immediately after, resolve `targetPath` by expanding a leading `~/` in `config_path` against `$HOME`, and use `targetPath` for all filesystem checks and writes. Inspect `configured`, `config_path`, `config_error`, `allowed_models`, `default_model`, `routing_instructions`, and `enabled: true` entries in `models[]` (`name`, `provider`, `slug`, `paid`, `cost`, `context_limit`, `variants`, `review_family`).

Handle blockers before interviewing:
- **`error` present:** report the live fetch failure (note `cached: true` if cached models are returned), ask the user to start/repair OpenCode v2, and stop.
- **Zero enabled models (no `error`):** ask the user to enable at least one model in OpenCode, and stop.
- **`config_error` present:** explain it cleanly. If `config_error` reports an invalid `OPENCODE_OFFLOAD_DEFAULT_MODEL` slug, ask the user to fix or unset the env var (and restart/recycle the bridge) and **stop** (no `config.json` edit can clear it).
- **Target safety (unconditional):** check `targetPath` and any existing parent directory: an absent target or owned regular file (including a corrupt config) may be replaced; stop on a symlink, non-regular target, foreign-owned target/parent, or non-directory parent.

**Completion criterion:** No `error`, at least one enabled model, safe target path, and config state understood.

### 2. Interview the User in Human Terms

Present relevant enabled models by human display name, provider, free/paid tier, context limit, supported efforts (`variants`), and `review_family`, grouped/filtered concisely, and keep raw slugs for Step 3 confirmation. Ask directly:
1. **Allowed models (`allowed_models`):** which models/providers the bridge may invoke, and any optional effort pins (`#variant`).
2. **Default model (`default_model`):** which allowed model applies when `model` is omitted (defaults to `allowed_models[0]`; `OPENCODE_OFFLOAD_DEFAULT_MODEL` overrides when set).
3. **Routing instructions (`routing_instructions`):** plain-English task routing, preferred effort by complexity, cross-family review pairing, and `429`/`401` failover order.

**Completion criterion:** Allowed models, effort pins, default choice, and routing/failover policy are stated.

### 3. Propose & Confirm Before Writing

Map each chosen display name + provider to its exact `models[].slug`; verify every pinned `#variant` is in that model's `variants[]`, `default_model` satisfies `allowed_models` (`provider/model#variant` requires that exact `#variant`; an unpinned `provider/model` is rejected), and the proposal validates against the Config Schema Reference below. If `OPENCODE_OFFLOAD_DEFAULT_MODEL` is a valid slug, either permit it in `allowed_models` or stop until the user unsets/updates `OPENCODE_OFFLOAD_DEFAULT_MODEL` in the bridge environment.

Present for approval: target `targetPath` (mode `0600`; note if replacing a corrupt file), each allowed model as Display Name / provider / slug / variants, `default_model` plus any env override, and the exact `routing_instructions` text. Wait for explicit user approval.

**Completion criterion:** User explicitly approves the proposed configuration.

### 4. Write Atomically & Verify Live

Write only after approval, with `updated_at` set to the current ISO-8601 timestamp:
- Create only missing parent directories of `targetPath` at `0700`; leave existing directories (e.g. `~/.config`) unchanged.
- Re-check `targetPath` with `lstat`/no-follow: stop on symlink, non-regular, or foreign-owned; an owned regular file (including a corrupt config) may be replaced.
- Create a unique sibling temp file for `targetPath` (`0600`, exclusive, no-follow), write JSON, fsync, close, atomically rename onto `targetPath`, verify `targetPath` mode `0600`, and clean up the temp file on error.

Verify with `opencode_models({ refresh: false })`: confirm `configured: true`, no `config_error`, a regular `0600` target file, and matching `allowed_models`, effective `default_model`, and `routing_instructions`. Changes take effect immediately (no daemon restart).

**Completion criterion:** Live verification matches the approved configuration exactly.

## Config Schema Reference

```json
{
  "allowed_models": [
    "<provider>/<primary-model>",
    "<provider>/<fallback-model>"
  ],
  "default_model": "<provider>/<primary-model>",
  "routing_instructions": "Plain-English guidance for task-to-model routing, effort levels, and failover order.",
  "updated_at": "2026-01-01T00:00:00.000Z"
}
```

| Field | Rules |
| --- | --- |
| `allowed_models` | Optional `provider/model` (permits any valid `#variant`) or `provider/model#variant` (requires that exact #variant; unpinned provider/model is rejected); 1..64 entries when present. Omitting `allowed_models` permits all models when `default_model` is set; explicit `[]` fails closed. Hard-enforced fail-closed across task launch, continuations, steering, escalations, and opencode_ask (include every primary, review, and failover model needed). |
| `default_model` | Optional `provider/model[#variant]` used when `model` is omitted (defaults to `allowed_models[0]`; must satisfy `allowed_models` when set). |
| `routing_instructions` | Optional plain-English string, `<= 2000` chars, non-secret and no home paths; redacted for secrets and home paths on `opencode_models`/`opencode_status`. |
| `updated_at` | Optional date-parseable ISO-8601 timestamp. |

**Precedence & fail-closed rules:**
- Only the 4 top-level keys above (omit unset optional keys — null or empty values fail closed, and empty/whitespace routing_instructions normalizes to null); at least allowed_models or default_model must be set (unless OPENCODE_OFFLOAD_DEFAULT_MODEL is set) for configured: true — the keys are `allowed_models`, `default_model`, `routing_instructions`, and `updated_at`, in a regular, owned, non-symlink, non-world-writable JSON object `<= 64 KiB`; unknown keys or any violation yields `config_error` (no `setup_hint`) and fails closed (`include_all: true` marks models `allowed: false`).
- Model override order: `model` arg > `OPENCODE_OFFLOAD_DEFAULT_MODEL` (validated against `allowed_models`; a valid env default sets `configured: true`) > `default_model` > `allowed_models[0]`.
- Config lookup: `OPENCODE_OFFLOAD_CONFIG_FILE` (exclusive) > `<stateDir>/config.json` > `$XDG_CONFIG_HOME/opencode-offload/config.json` (default `~/.config/opencode-offload/config.json`), with XDG skipped when `OPENCODE_OFFLOAD_STATE_DIR` is set.
- Store only model policy in `config.json`; keep credentials/tokens outside it.
