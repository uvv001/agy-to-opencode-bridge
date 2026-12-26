import {
  ASK_ANSWER_MAX_CHARS,
  ASK_QUESTION_MAX_CHARS,
  DEFAULT_ESCALATION_TTL_SECONDS,
  DEFAULT_MAX_COST_USD,
  DEFAULT_MAX_ESCALATIONS,
  DEFAULT_MAX_IDLE_SECONDS,
  DEFAULT_MAX_WALL_SECONDS,
  WAKE_ON_MAX_ITEMS,
} from "./task-manager.ts";

export const SERVER_NAME = "opencode-offload";
export const SERVER_VERSION = "0.1.5";
export const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
export const POLL_MAX_WAIT_MS = 45000;
export const STEER_MAX_CHARS = 1500;
export const CONTINUE_MAX_CHARS = 4000;
export const ASK_MAX_ANSWER_CHARS = ASK_ANSWER_MAX_CHARS;
export const AUTO_FIX_ATTEMPTS_SCHEMA = {
  type: "integer",
  enum: [0, 1],
  default: 0,
  description:
    "Explicit opt-in bounded retry on failed verification (default 0: failed verification marks the task failed with patch preserved and commit withheld). When 1, at most one budget-bounded continuation runs with the redacted verification failure tail; never loops more than once. Also accepted as budgets.auto_fix_attempts.",
} as const;
export const BUDGETS_SCHEMA = {
  type: "object",
  description: "Nested budgets (budgets.auto_fix_attempts?: 0|1). Supply either flat auto_fix_attempts or budgets.auto_fix_attempts, not conflicting values.",
  properties: {
    auto_fix_attempts: AUTO_FIX_ATTEMPTS_SCHEMA,
  },
  additionalProperties: false,
} as const;
export const WAKE_ON_VALUES = [
  "completed",
  "needs_permission",
  "needs_input",
  "failed",
  "budget_exceeded",
] as const;
export const CHECKPOINT_WAKE_ON_REGEX_SOURCE = "^checkpoint:[a-z0-9][a-z0-9._-]{0,63}$";
export const WAKE_ON_ITEM_PATTERN = `^(?:completed|needs_permission|needs_input|failed|budget_exceeded|checkpoint:[a-z0-9][a-z0-9._-]{0,63})$`;
export const WAKE_ON_SCHEMA_ITEMS = {
  type: "string",
  pattern: WAKE_ON_ITEM_PATTERN,
  description:
    "Wake state status or bounded checkpoint:<name> slug (^checkpoint:[a-z0-9][a-z0-9._-]{0,63}$); budget_80pct is deferred.",
};

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: "opencode://tasks/{task_id}/receipt",
    name: "Task receipt",
    description: "Compact JSON receipt for an offloaded task.",
    mimeType: "application/json",
  },
  {
    uriTemplate: "opencode://tasks/{task_id}/patch",
    name: "Task patch",
    description: "Derived changes.patch unified diff for a task.",
    mimeType: "text/x-diff",
  },
  {
    uriTemplate: "opencode://tasks/{task_id}/events",
    name: "Task events",
    description: "NDJSON event log for a task.",
    mimeType: "application/x-ndjson",
  },
  {
    uriTemplate: "opencode://tasks/{task_id}/output",
    name: "Task output",
    description: "Full untruncated final assistant output for a task.",
    mimeType: "text/markdown",
  },
  {
    uriTemplate: "opencode://tasks/{task_id}/transcript",
    name: "Task transcript",
    description: "Task transcript (maps to the output artifact).",
    mimeType: "text/markdown",
  },
  {
    uriTemplate: "opencode://tasks/{task_id}/verify/{index}",
    name: "Task verification log",
    description: "Bridge verification log verify-<index>.log for a task.",
    mimeType: "text/plain",
  },
  {
    uriTemplate: "opencode://blackboard/{key}",
    name: "Workspace blackboard entry",
    description:
      "Secret-redacted main-workspace .ai/blackboard/<key>.md entry (workspace-scoped, 1 MiB raw / 2 MiB post-JSON cap).",
    mimeType: "text/markdown",
  },
];

export const START_TASK_PROPERTIES = {
  goal: { type: "string", description: "Concise task goal and acceptance criteria for the worker." },
  workspace: { type: "string", description: "Optional repository/workspace path (defaults to current repo root)." },
  isolation: {
    type: "string",
    enum: ["worktree", "readonly"],
    default: "worktree",
    description: "'worktree' creates an isolated sibling git worktree on branch agent/<task_id>; 'readonly' forbids edits.",
  },
  model: {
    type: "string",
    description:
      "Model slug in provider/model[#variant] format (discover live slugs via opencode_models, including include_all:true with allowed flags). Must satisfy allowed_models from ~/.config/opencode-offload/config.json when configured; defaults to default_model when omitted. When unconfigured, activate the opencode-offload-configure skill to configure allowed models and routing rules.",
  },
  base_ref: {
    type: "string",
    default: "HEAD",
    description: "Git base ref for sibling worktree creation (default HEAD).",
  },
  invariants: {
    type: "array",
    items: { type: "string" },
    description: "Key invariants or constraints preserved in task.contract across compaction.",
  },
  context_files: {
    type: "array",
    items: { type: "string" },
    description: "Relevant file paths for the worker to inspect.",
  },
  forbidden_globs: {
    type: "array",
    items: { type: "string" },
    description: "Globs denied for read/edit/write (default ['.env*', '**/.env*', '**/*.pem']).",
  },
  allow_manifests: {
    type: "boolean",
    default: false,
    description: "Allow editing package.json/Makefile/pyproject.toml/Cargo.toml/go.mod without escalation.",
  },
  allow_shell: {
    type: "boolean",
    default: false,
    description: "Allow non-destructive shell commands in worktree mode without escalation (default false = ask).",
  },
  allowed_shell_prefixes: {
    type: "array",
    items: { type: "string" },
    default: [],
    description:
      "Per-session pre-authorized shell command prefixes (worktree mode only; rejected in readonly). Each prefix is compiled as an exact + space-wildcard allow pair, then hardened by post-allow ask rules for metacharacters/chaining/redirection/expansion/code-exec flags and destructive patterns, plus forbidden-glob shell denies. Residual: literal `*` and `?` in trailing arguments cannot be escaped in the wildcard matcher. Default [] preserves ask-on-shell behavior.",
  },
  max_wall_seconds: {
    type: ["integer", "null"],
    default: DEFAULT_MAX_WALL_SECONDS,
    description: "Maximum total wall time in seconds (null for unbounded).",
  },
  max_idle_seconds: {
    type: ["integer", "null"],
    default: DEFAULT_MAX_IDLE_SECONDS,
    description: "Maximum idle time while running without active shells/escalations (null for unbounded).",
  },
  max_cost_usd: {
    type: ["number", "null"],
    default: DEFAULT_MAX_COST_USD,
    description: "Maximum cumulative session tree cost in USD (null for unbounded).",
  },
  escalation_ttl_seconds: {
    type: "integer",
    default: DEFAULT_ESCALATION_TTL_SECONDS,
    description: "Escalation wait TTL before auto-reject/cancel fallback (default 1800s).",
  },
  max_escalations: {
    type: ["integer", "null"],
    default: DEFAULT_MAX_ESCALATIONS,
    description:
      "Maximum number of orchestrator escalations (permissions/forms/tickets) before the task is interrupted and finalized budget_exceeded (default 2, null for unbounded). Counted deduplicated and persisted across daemon restarts.",
  },
  auto_fix_attempts: AUTO_FIX_ATTEMPTS_SCHEMA,
  budgets: BUDGETS_SCHEMA,
  detached: {
    type: "boolean",
    default: false,
    description:
      "When true (opencode_start), return promptly with {task_id, session_id, status: 'running', detached: true} without awaiting; the daemon keeps the task alive and stop-gate.sh skips plain-running detached tasks. Rebind later via opencode_attach.",
  },
  wake_on: {
    type: "array",
    maxItems: WAKE_ON_MAX_ITEMS,
    items: WAKE_ON_SCHEMA_ITEMS,
    description:
      `Optional subset of wake states/checkpoints persisted for this task (omitted wakes on all statuses; checkpoints wake only when checkpoint:<name> is explicitly listed; at most ${WAKE_ON_MAX_ITEMS} entries, deduplicated). Accepts completed, needs_permission, needs_input, failed, budget_exceeded, or checkpoint:<slug>.`,
  },
  task_id: {
    type: "string",
    description: "Optional explicit task_id slug.",
  },
  mode: {
    type: "string",
    enum: ["implement", "fix", "refactor", "review", "research", "docs"],
    description:
      "Task mode. 'implement' and 'fix' require verification.commands (>=1 allowlisted argv[] command); read-only modes make verification optional.",
  },
  verification: {
    type: "object",
    description:
      "Bridge-executed verification gate. Each command is a strictly allowlisted argv[] executed by the bridge with shell:false in an isolated environment after the worker claims completion (worker self-reports are never trusted). Failure marks the task failed and withholds the checkpoint commit.",
    properties: {
      commands: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: {
          type: "object",
          properties: {
            argv: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 64,
              description: "Anchored bare-binary argv[] (e.g. ['node','--test','test.mjs']).",
            },
          },
          required: ["argv"],
          additionalProperties: false,
        },
      },
      timeout_seconds: {
        type: "integer",
        minimum: 1,
        maximum: 7200,
        default: 1200,
        description: "Per-command timeout in seconds (default 1200, max 7200).",
      },
    },
    required: ["commands"],
    additionalProperties: false,
  },
};

export const RESPOND_PROPERTIES = {
  task_id: { type: "string", description: "Target offloaded task ID." },
  decision: {
    type: "string",
    enum: ["once", "always", "reject"],
    description: "Permission decision when status is needs_permission.",
  },
  message: {
    type: "string",
    description: "Optional feedback message sent with permission rejection.",
  },
  answer: {
    type: ["object", "string"],
    description: "Form answer object keyed by field key (e.g. { q0: 'ALPHA' }) or string for q0.",
  },
  cancel_message: {
    type: "string",
    description: "Non-fatal cancellation message for a pending question form.",
  },
  steer_message: {
    type: "string",
    description: "Optional steering prompt (or silent delta when silent=true).",
  },
  silent: {
    type: "boolean",
    default: false,
    description: "When true with steer_message, injects via synthetic {resume: false} without starting a turn.",
  },
  escalation_id: {
    type: "string",
    description:
      "Optional escalation selector (kind:sessionId:id, kind:id, or raw id). Defaults to the head pending escalation; use pending_escalations/pending_escalation_count from wake payloads to target concurrent escalations.",
  },
  widen_globs: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional path globs to narrowly allow for edit/write when approving a pending permission on a non-readonly task (decision once/always only). Fails closed on readonly tasks, non-approval decisions, empty/wildcard-all globs, or forbidden-glob matches; forbidden denies are re-asserted last. Audited in events and the receipt payload.",
  },
};

export const TOOL_DEFINITIONS = [
  {
    name: "opencode_run",
    description:
      "Start an isolated OpenCode task (sibling worktree or readonly) and await until permission/input escalation or completion.",
    inputSchema: {
      type: "object",
      properties: START_TASK_PROPERTIES,
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_reply_await",
    description:
      "Reply to a pending permission/question or steer an OpenCode task, then await until the next wake state.",
    inputSchema: {
      type: "object",
      properties: RESPOND_PROPERTIES,
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_await",
    description:
      "Await an existing OpenCode task until it hits needs_permission, needs_input, completed, failed, budget_exceeded, or cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        timeout_ms: {
          type: "integer",
          minimum: 1000,
          description: "Optional wait cap in milliseconds (omit to wait until wake state).",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_status",
    description: "Inspect compact status for one task_id or list all known tasks in the caller's workspace.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Optional task_id to inspect." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opencode_cancel",
    description: "Interrupt and cancel a running/waiting OpenCode task, optionally removing its worktree.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        cleanup_worktree: {
          type: "boolean",
          default: false,
          description: "Also remove the sibling worktree immediately.",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_start",
    description: "Start an isolated OpenCode task and return immediately with task_id without awaiting.",
    inputSchema: {
      type: "object",
      properties: START_TASK_PROPERTIES,
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_respond",
    description: "Reply to a pending permission/question or steer an OpenCode task without awaiting.",
    inputSchema: {
      type: "object",
      properties: RESPOND_PROPERTIES,
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_read_artifact",
    description:
      "Read a paginated slice of a task artifact ('patch', 'receipt', 'events', 'output' — the full untruncated final assistant response — 'verify' for bridge verification logs verify-<index>.log, or 'live_status' for the silent live-status.md progress snapshot) without bloating context.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        kind: {
          type: "string",
          enum: ["patch", "receipt", "events", "output", "verify", "live_status"],
          description: "Artifact kind to read.",
        },
        index: {
          type: "integer",
          minimum: 0,
          maximum: 63,
          default: 0,
          description: "Verification command index for kind='verify' (0..63, default 0).",
        },
        offset: { type: "integer", minimum: 0, default: 0, description: "Character offset." },
        limit: { type: "integer", minimum: 1, maximum: 64000, default: 8000, description: "Max characters to return." },
      },
      required: ["task_id", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_cleanup",
    description: "Remove the sibling worktree for a task and optionally delete its agent/<task_id> branch.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        delete_branch: {
          type: "boolean",
          default: false,
          description: "Delete the agent/<task_id> branch after removing the worktree.",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_land",
    description:
      "Land a completed worktree task's agent/<task_id> branch onto the main checkout. dry_run defaults to true (read-only preview with can_land/refusal_reasons/conflict detection, no ref, index, or working-tree mutations); pass dry_run: false explicitly after review to execute (ff|squash|merge|cherry-pick). Never auto-merges any other branch.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target completed offloaded task ID." },
        strategy: {
          type: "string",
          enum: ["ff", "squash", "merge", "cherry-pick"],
          default: "merge",
          description: "Landing strategy (default 'merge').",
        },
        dry_run: {
          type: "boolean",
          default: true,
          description: "When true (default), only preview the landing plan with no ref, index, or working-tree mutations. Pass false explicitly to execute.",
        },
        commit_message: {
          type: "string",
          maxLength: 1000,
          description: "Optional commit message (max 1000 chars) for squash/merge strategies.",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_attach",
    description:
      "Rebind a task in the caller's workspace to the calling conversation (audited takeover), reconcile pending escalations against OpenCode, and return compact status plus the head pending escalation.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_poll",
    description:
      "Bounded long-poll for one or more tasks (1..20 task_ids, wait_ms 1..45000 default 10000): returns immediately if any task is already in a wake state, otherwise wakes on the first wake event or times out without hanging past wait_ms.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        task_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "One or more target task IDs (combined with task_id; deduplicated, max 20).",
        },
        wait_ms: {
          type: "integer",
          minimum: 1,
          maximum: POLL_MAX_WAIT_MS,
          default: 10000,
          description: "Maximum wait in milliseconds (1..45000, default 10000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opencode_steer",
    description:
      "Send a mid-turn course-correction message (<=1500 chars) to a running/waiting task without awaiting. Reports delivered_as 'steer' (active session) or 'queue' (idle session).",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        text: {
          type: "string",
          minLength: 1,
          maxLength: STEER_MAX_CHARS,
          description: "Steering message (1..1500 chars; over-cap text is rejected, never truncated).",
        },
      },
      required: ["task_id", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_continue",
    description:
      "Revive a terminal or running task with an instruction (<=4000 chars): injects a silent <=40-line workspace delta since the last turn (0 extra LLM turns) then queues the instruction. Refuses tasks with pending escalations (resolve them with opencode_respond or opencode_reply_await first) or an already-exhausted max_cost_usd budget. Optional wake_on persists until changed by a later opencode_continue.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID." },
        instruction: {
          type: "string",
          minLength: 1,
          maxLength: CONTINUE_MAX_CHARS,
          description: "Follow-up instruction (1..4000 chars; over-cap instructions are rejected, never truncated).",
        },
        auto_fix_attempts: AUTO_FIX_ATTEMPTS_SCHEMA,
        budgets: BUDGETS_SCHEMA,
        wake_on: {
          type: "array",
          maxItems: WAKE_ON_MAX_ITEMS,
          items: WAKE_ON_SCHEMA_ITEMS,
          description:
            `Optional subset of wake states/checkpoints persisted for this task (omitted clears any previous filter and wakes on all wake states; at most ${WAKE_ON_MAX_ITEMS} entries, deduplicated). When non-empty, await/poll wake when the task reaches one of the listed states OR any terminal state (completed, failed, budget_exceeded, cancelled, rejected), which always wake to avoid deadlock; non-terminal states such as needs_permission/needs_input are filtered out unless listed. Checkpoints wake only when checkpoint:<name> is listed.`,
        },
      },
      required: ["task_id", "instruction"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_ask",
    description:
      "Ask a warm-context read-only fork of a task's session a bounded question (<=2000 chars) without mutating primary history. Fork (or fresh-readonly fallback) is patched with readonly+no-subagent/no-shell/no-Code-Mode permissions before prompting, answers within a <=30s deadline, is interrupted before archive/delete in finally, and returns a redacted <=900-char answer labelled untrusted. Fallback discloses mode 'fresh-readonly-fallback'.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Target offloaded task ID (workspace-authorized)." },
        question: {
          type: "string",
          minLength: 1,
          maxLength: ASK_QUESTION_MAX_CHARS,
          description: "Non-empty question (1..2000 chars; over-cap questions are rejected, never truncated).",
        },
      },
      required: ["task_id", "question"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_models",
    description:
      "Discover the live OpenCode model catalog (cached with bounded TTL; refresh:true bypasses) with safe fields only (slug/provider/id/name/family/review_family/paid/cost/context+output limits/variants/status/enabled/allowed; headers/settings/credentials never exposed), configured allowlist policy (configured/config_path/default_model/allowed_models/redacted routing_instructions, or setup_hint/config_error), and passively observed per-provider health distinguishing 429 cooldown from 401 auth errors. Filters to allowed_models by default; pass include_all:true for the full catalog annotated with allowed flags.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          default: false,
          description: "When true, bypass the cached catalog and query GET /api/model live.",
        },
        include_all: {
          type: "boolean",
          default: false,
          description:
            "When true, return the full live catalog annotated with per-model allowed flags instead of filtering to allowed_models.",
        },
      },
      additionalProperties: false,
    },
  },
];

export const EXPECTED_TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);
