---
name: opencode-offload-configure
description: Configure opencode-offload allowed OpenCode models and natural-language routing instructions interactively with the user. Activate when opencode_status or opencode_models reports configured:false (or setup_hint), when a task is rejected as unconfigured or outside allowed_models, or when the user asks to configure or update OpenCode model preferences.
---

# Configure OpenCode Offload Models & Routing

Guide the user through configuring `~/.config/opencode-offload/config.json` in plain human terms (display names, providers, effort levels, and task-routing rules) without asking them to memorize API model slugs.

## Workflow

### 1. Discover Live Catalog & Current Config

Call `opencode_models({ refresh: true, include_all: true })`. Inspect:
- `configured`, `config_path`, `config_error` (if present), `allowed_models`, `default_model`, and `routing_instructions`.
- Enabled entries in `models[]` (`name`, `provider`, `slug`, `paid`, `cost`, `context_limit`, `variants`).

If OpenCode is unreachable (`models: []` with `error`), tell the user to start their local OpenCode v2 service and stop.

**Completion criterion:** Live enabled catalog and current config state are retrieved.

### 2. Interview the User in Human Terms

Present relevant models using **human display names, provider, free vs paid tier, and supported effort levels** (group by provider or filter to what the user mentions rather than dumping dozens of raw slugs). Ask concisely:

1. **Allowed models (`allowed_models`):** Which models (and providers/pools) the bridge is permitted to invoke, and whether any entry should be pinned to a specific effort level.
2. **Default model (`default_model`):** Which allowed model to use when a call omits `model` (defaults to the first entry in `allowed_models`).
3. **Routing & failover rules (`routing_instructions`):** Plain-English instructions for when to pick each allowed model, preferred effort levels by task complexity, cross-family review pairing, and failover order on rate limits (`429`) or auth errors (`401`).

**Completion criterion:** The user has stated their allowed models, any effort constraints, and their routing/failover policy.

### 3. Propose & Confirm Before Writing

Map each chosen human display name and provider to its exact `models[].slug` from Step 1, verify any pinned `#variant` is listed in that model's `variants[]`, and keep `routing_instructions` concise (`<= 2000` chars) with zero credentials or tokens.

Present a clear summary for user approval:
- Target file path (`config_path`, mode `0600`)
- Each entry in `allowed_models` (`Display Name` · `provider` · resolved `slug` · supported `variants`)
- `default_model`
- Exact `routing_instructions` text

Wait for explicit user agreement before writing any file.

**Completion criterion:** User explicitly confirms the proposed configuration.

### 4. Write Atomically & Verify Live

Write the approved JSON to the resolved target path (`~/.config/opencode-offload/config.json` or `$XDG_CONFIG_HOME/opencode-offload/config.json`, or `OPENCODE_OFFLOAD_CONFIG_FILE` if set):
- Create parent directory with mode `0700`.
- Refuse if the target path is a symlink.
- Write to a sibling temp file with mode `0600` and atomically rename into place.

Then call `opencode_models({ refresh: false })` and confirm `configured: true`, matching `allowed_models`, `default_model`, and `routing_instructions`. Changes take effect immediately with zero daemon restart.

**Completion criterion:** `opencode_models` reports `configured: true` with exact approved `allowed_models`, `default_model`, and `routing_instructions`.

## Config Schema Reference

```json
{
  "allowed_models": [
    "<provider>/<primary-model>",
    "<provider>/<fallback-model>"
  ],
  "default_model": "<provider>/<primary-model>",
  "routing_instructions": "Plain-English guidance for task-to-model routing, effort levels, and failover order."
}
```

| Field | Rules |
| --- | --- |
| `allowed_models` | Optional array (1..64) of `provider/model` (permits any valid `#variant`) or `provider/model#variant` (pins exact effort). Hard-enforced fail-closed on `opencode_run`, `opencode_start`, `opencode_continue`, `opencode_ask`, `opencode_steer`, and non-reject/non-cancel `opencode_respond` / `opencode_reply_await`. |
| `default_model` | Optional `provider/model[#variant]` used when `model` is omitted (defaults to `allowed_models[0]`; must satisfy `allowed_models` when set). |
| `routing_instructions` | Optional plain-English string (`<= 2000` chars, zero secrets), secret- and home-path-redacted when surfaced in `opencode_models` and `opencode_status`. |
| `updated_at` | Optional ISO-8601 timestamp. |

**Precedence & safety:**
- Model override order: explicit `model` arg > `OPENCODE_OFFLOAD_DEFAULT_MODEL` (still validated against `allowed_models`) > `config.json` `default_model` > `allowed_models[0]`.
- Config file lookup order: `OPENCODE_OFFLOAD_CONFIG_FILE` > `<stateDir>/config.json` > `~/.config/opencode-offload/config.json` (XDG fallback skipped when `OPENCODE_OFFLOAD_STATE_DIR` is set for isolated tests).
- A corrupt, symlinked, or schema-invalid `config.json` fails closed on task dispatch instead of silently dropping `allowed_models`.
- Never store API keys, tokens, or passwords in `config.json`.
