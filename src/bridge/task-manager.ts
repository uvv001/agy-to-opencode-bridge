import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BlackboardError,
  readBlackboardSlice,
} from "./blackboard.ts";
import {
  CLIENT_MCP_ASK_CONTEXT_REF_MAX_CHARS,
  CLIENT_MCP_ASK_CONTEXT_REFS_MAX_ITEMS,
  CLIENT_MCP_ASK_OPTION_MAX_CHARS,
  CLIENT_MCP_ASK_OPTIONS_MAX_ITEMS,
  CLIENT_MCP_ASK_QUESTION_MAX_CHARS,
  CLIENT_MCP_CHECKPOINT_SUMMARY_MAX_CHARS,
  ClientMcpManager,
  createOpenCodeClientTransport,
  type ClientMcpSessionContext,
  type ClientMcpTransport,
} from "./client-mcp.ts";
import { CREDENTIAL_FIELD_RE, redactSecrets } from "./env.ts";
import {
  clampRetryAfterMs,
  classifyProviderIdleError,
  combineAbortSignals,
  deriveDriverCaps,
  DRIVER_CAPS_OPENAPI_TTL_MS,
  OPENAPI_FETCH_TIMEOUT_MS,
  extractLatestIdleError,
  isPathWithinDirectory,
  loadServiceInfo,
  OpenCodeClient,
  projectModelCatalog,
  type DriverCaps,
  type ProviderHealthClassification,
  shellJobDirectory,
  type FormField,
  type FormInfo,
  type ModelRef,
  type OpenCodeEvent,
  type PendingPermission,
  type SafeModel,
  type SessionMessage,
  type ShellJobInfo,
  type UsageTreeRollup,
} from "./opencode.ts";
import {
  applyWidenGlobs,
  ASK_DENIED_PERMISSION_ACTIONS,
  compileAskPermissions,
  compilePermissions,
  globMatches,
  normalizeGlobs,
  validateAllowedShellPrefixes,
  validateIsolation,
  validateWidenGlobs,
  type IsolationMode,
} from "./policy.ts";
import {
  CONFIGURE_SKILL_NAME,
  isCatalogModelAllowed,
  isModelAllowed,
  loadBridgeConfig,
  readWorkspaceRegistry,
  recordWorkspaceInRegistry,
  splitModelSlug,
  UNCONFIGURED_SETUP_HINT,
  type BridgeConfigLoadResult,
} from "./state-dir.ts";
import {
  DEFAULT_VERIFICATION_TIMEOUT_SECONDS,
  NON_USERNS_RESIDUAL_EXPOSURES,
  runVerificationGate,
  validateTaskMode,
  validateVerificationInput,
  VERIFY_ERROR_MAX_CHARS,
  type NormalizedVerification,
  type TaskMode,
  type VerificationInput,
  type VerificationReceipt,
} from "./verify.ts";
import {
  assertExpectedBranch,
  assertExpectedWorktreeDir,
  computeWorkspaceDelta,
  createSiblingWorktree,
  ensureAiExcluded,
  executeLandPlan,
  expectedBranch,
  inspectLandPlan,
  type LandStrategy,
  isPathInsideOrEqual,
  removeSiblingWorktree,
  resolveCanonicalMainCheckoutRoot,
  resolveCurrentHeadSha,
  resolveGitCommonDir,
  resolveRepoRoot,
  snapshotWorktreeDiff,
  assertArtifactPathSafeComponents,
  writeFileNoFollowSync,
  type WorktreeDiffSnapshot,
} from "./worktree.ts";

export const DEFAULT_MAX_WALL_SECONDS = 2700;
export const DEFAULT_MAX_IDLE_SECONDS = 900;
export const DEFAULT_MAX_COST_USD = 5.0;
export const DEFAULT_ESCALATION_TTL_SECONDS = 1800;
export const DEFAULT_MAX_ESCALATIONS = 2;
export const LIVE_STATUS_INTERVAL_MS = 60_000;
const RECONCILE_INTERVAL_MS = 3000;
const COMPLETION_SETTLE_MS = 1500;
const SUMMARY_MAX_CHARS = 600;
const POLL_MAX_TASK_IDS = 20;
const POLL_MAX_WAIT_MS = 45000;
const POLL_DEFAULT_WAIT_MS = 10000;
const STEER_MAX_CHARS = 1500;
const CONTINUE_MAX_CHARS = 4000;
/** M2-3 `opencode_ask` bounds (validated in TaskManager, mirrored in tools.ts schema). */
export const ASK_QUESTION_MAX_CHARS = 2000;
export const ASK_ANSWER_MAX_CHARS = 900;
export const ASK_DEADLINE_MS = 30_000;
const ASK_POLL_INTERVAL_MS = 250;
const ASK_FALLBACK_EXCERPT_MAX_CHARS = 4000;
const ASK_AUTO_FIX_TAIL_MAX_CHARS = 1500;
/** M2-3 live model catalog cache TTL (bounded; `refresh: true` bypasses). */
export const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
const PAGINATED_ARTIFACT_MAX_BYTES = 4 * 1024 * 1024;
/** Full MCP resource reads are capped raw at 1 MiB and post-JSON at 2 MiB so
 * the JSON-RPC response always stays safely below the 4 MiB UDS line limit. */
const FULL_ARTIFACT_MAX_RAW_BYTES = 1024 * 1024;
const FULL_ARTIFACT_MAX_JSON_BYTES = 2 * 1024 * 1024;
const FULL_ARTIFACT_TRUNCATION_NOTICE =
  "\n[truncated for MCP resource read; use opencode_read_artifact for pagination]\n";
const WAKE_ON_VALUES = new Set([
  "completed",
  "needs_permission",
  "needs_input",
  "failed",
  "budget_exceeded",
]);
const CHECKPOINT_WAKE_ON_RE = /^checkpoint:[a-z0-9][a-z0-9._-]{0,63}$/;
const CHECKPOINT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TICKET_ANSWER_MAX_CHARS = 4000;
/** NB8: bound wake_on input arrays before dedupe to avoid unbounded work/persisted arrays. */
export const WAKE_ON_MAX_ITEMS = 32;

export type WakeOnState =
  | "completed"
  | "needs_permission"
  | "needs_input"
  | "failed"
  | "budget_exceeded"
  | `checkpoint:${string}`;

export function isValidWakeOnValue(value: unknown): value is WakeOnState {
  if (typeof value !== "string") return false;
  if (WAKE_ON_VALUES.has(value)) return true;
  return CHECKPOINT_WAKE_ON_RE.test(value);
}

export type TaskStatus =
  | "running"
  | "needs_permission"
  | "needs_input"
  | "completed"
  | "failed"
  | "budget_exceeded"
  | "cancelled"
  | "rejected";

const WAKE_STATUSES = new Set<TaskStatus>([
  "needs_permission",
  "needs_input",
  "completed",
  "failed",
  "budget_exceeded",
  "cancelled",
  "rejected",
]);

const TERMINAL_STATUSES = new Set<TaskStatus>([
  "completed",
  "failed",
  "budget_exceeded",
  "cancelled",
  "rejected",
]);

export interface TaskBudgetsInput {
  auto_fix_attempts?: 0 | 1;
}

export interface StartTaskInput {
  goal: string;
  /** M2-3 opt-in bounded auto-fix on failed verification (default 0; only 0|1). */
  auto_fix_attempts?: 0 | 1;
  /** M2-3 nested budgets form (`budgets.auto_fix_attempts`); flat field wins on conflict-free merge, conflicts reject. */
  budgets?: TaskBudgetsInput;
  workspace?: string;
  isolation?: IsolationMode;
  model?: string;
  base_ref?: string;
  invariants?: string[];
  context_files?: string[];
  forbidden_globs?: string[];
  allow_manifests?: boolean;
  allow_shell?: boolean;
  allowed_shell_prefixes?: string[];
  max_wall_seconds?: number | null;
  max_idle_seconds?: number | null;
  max_cost_usd?: number | null;
  escalation_ttl_seconds?: number;
  max_escalations?: number | null;
  detached?: boolean;
  wake_on?: string[];
  task_id?: string;
  mode?: TaskMode;
  verification?: VerificationInput;
  owner_conversation_id?: string;
  git_common_dir?: string;
}

export interface TaskManagerOptions {
  maxParallel?: number;
  keepMonitorAlive?: boolean;
  onStateChange?: () => void;
  /** Daemon state dir holding workspaces.json (multi-workspace restore). */
  stateDir?: string;
  /** Injected driver capabilities (tests) or an async probe override. */
  driverCaps?: DriverCaps | (() => Promise<DriverCaps>);
  /** Live-status snapshot interval (default 60000 ms; <=0 disables the timer). */
  liveStatusIntervalMs?: number;
  /** Bounded timeout for the OpenAPI capability probe (default 5000 ms). */
  driverCapsProbeTimeoutMs?: number;
  /** Optional reverse-WS client-mcp transport override (tests); null disables Tier A. */
  clientMcpTransport?: ClientMcpTransport | null;
  /** Optional reconnect base delay override for tests. */
  clientMcpReconnectBaseMs?: number;
  /** Optional reconnect max delay override for tests. */
  clientMcpReconnectMaxMs?: number;
  /** Optional max attach attempts before degradation for tests. */
  clientMcpMaxReconnectAttempts?: number;
  /** Optional attach timeout for tests. */
  clientMcpAttachTimeoutMs?: number;
  /** Cold-empty model catalog retry delay (default 1200 ms; tests may use ~0). */
  coldEmptyRetryMs?: number;
}

export interface TaskInfoSnapshot {
  task_id: string;
  status: TaskStatus;
  workspacePath: string;
  repoRoot: string;
  gitCommonDir: string | null;
  conversationId: string;
  owner_conversation_id: string;
  branch?: string;
  landed: boolean;
  pending_escalation_id?: string;
  pending_escalation_count: number;
  updated_at: string;
  session_id: string;
  isolation: IsolationMode;
  cleaned_up: boolean;
  cleaned_up_at?: string;
  allowed_shell_prefixes?: string[];
  landed_at?: string;
  landed_strategy?: string;
  landed_commit_sha?: string;
  branch_deleted?: boolean;
  detached: boolean;
  escalation_count: number;
  max_escalations: number | null;
  auto_fix_attempts: 0 | 1;
  auto_fix_attempts_used: number;
  conservative_mode?: boolean;
  caps_degraded?: string[];
}

export type { LandStrategy };

export interface LandTaskInput {
  strategy?: LandStrategy;
  dry_run?: boolean;
  commit_message?: string;
}

export interface RespondTaskInput {
  decision?: "once" | "always" | "reject";
  message?: string;
  answer?: Record<string, unknown> | string;
  cancel_message?: string;
  steer_message?: string;
  silent?: boolean;
  /** Optional keyed escalation selector (`kind:sessionId:id`, `kind:id`, or raw id). Defaults to the head escalation. */
  escalation_id?: string;
  widen_globs?: string[];
}

export interface PendingPermissionEscalation {
  kind: "permission";
  id: string;
  session_id: string;
  action: string;
  resources: string[];
  save?: string[];
  created_at: string;
  expires_at: string;
}

export interface PendingFormEscalation {
  kind: "form";
  id: string;
  session_id: string;
  title?: string;
  metadata?: Record<string, unknown>;
  fields: FormField[];
  created_at: string;
  expires_at: string;
}

export interface PendingTicketEscalation {
  kind: "ticket";
  id: string;
  session_id: string;
  question: string;
  options?: string[];
  context_refs?: string[];
  created_at: string;
  expires_at: string;
  untrusted: true;
}

export type PendingEscalation =
  | PendingPermissionEscalation
  | PendingFormEscalation
  | PendingTicketEscalation;

export interface TaskCheckpoint {
  name: string;
  summary: string;
  ts: string;
  untrusted: true;
}

export interface TaskReceipt {
  task_id: string;
  status: TaskStatus;
  session_id: string;
  isolation: IsolationMode;
  model: string;
  summary: string;
  error?: string;
  budget_breach_reason?: string;
  mode?: TaskMode;
  rejected_reason?: string;
  cleaned_up?: boolean;
  verification?: VerificationReceipt;
  git?: {
    branch: string;
    base_sha: string;
    head_sha: string;
    changed_files: string[];
    diff_stat: string;
    committed: boolean;
  };
  usage: UsageTreeRollup;
  artifacts: {
    task_dir: string;
    receipt_path?: string;
    events_path: string;
    patch_path?: string;
    output_path?: string;
  };
  started_at: string;
  completed_at: string;
  duration_ms: number;
  allowed_shell_prefixes?: string[];
  landed?: boolean;
  landed_at?: string;
  landed_strategy?: string;
  landed_commit_sha?: string;
  detached?: boolean;
  conservative_mode?: boolean;
  caps_degraded?: string[];
  escalation_count?: number;
  max_escalations?: number | null;
  auto_fix_attempts?: 0 | 1;
  auto_fix_attempts_used?: number;
  budgets?: { auto_fix_attempts: 0 | 1; auto_fix_attempts_used: number };
  widen_globs_applied?: string[];
  checkpoints?: TaskCheckpoint[];
  tickets?: Array<{
    ticket_id: string;
    status: "pending" | "answered" | "expired" | "cancelled" | "rejected";
    session_id: string;
    expires_at: string;
    resolved_at?: string;
  }>;
}

interface PersistedTaskState {
  task_id: string;
  status: TaskStatus;
  goal: string;
  workspace_root: string;
  repo_root: string;
  working_dir: string;
  isolation: IsolationMode;
  model_slug: string;
  model: ModelRef;
  session_id: string;
  session_ids: string[];
  branch?: string;
  base_sha?: string;
  head_sha?: string;
  last_seen_sha?: string;
  changed_files?: string[];
  diff_stat?: string;
  committed?: boolean;
  patch_path?: string;
  output_path?: string;
  pending_escalation?: PendingEscalation;
  pending_escalations?: PendingEscalation[];
  seen_active_or_outcome?: boolean;
  last_summary?: string;
  error?: string;
  budget_breach_reason?: string;
  mode?: TaskMode;
  verification?: NormalizedVerification;
  verification_result?: VerificationReceipt;
  rejected_reason?: string;
  max_wall_seconds: number | null;
  max_idle_seconds: number | null;
  max_cost_usd: number | null;
  escalation_ttl_seconds: number;
  wake_on?: WakeOnState[];
  started_at_ms: number;
  completed_at_ms?: number;
  last_activity_ms: number;
  idle_paused_since_ms?: number;
  running_shells_count: number;
  usage?: UsageTreeRollup;
  owner_conversation_id?: string;
  git_common_dir?: string;
  landed?: boolean;
  landed_at?: string;
  landed_strategy?: string;
  landed_commit_sha?: string;
  allowed_shell_prefixes?: string[];
  cleaned_up?: boolean;
  cleaned_up_at?: string;
  artifact_root?: string;
  detached?: boolean;
  conservative_mode?: boolean;
  caps_degraded?: string[];
  contract_delivery?: string;
  escalation_count?: number;
  seen_escalation_keys?: string[];
  max_escalations?: number | null;
  auto_fix_attempts?: 0 | 1;
  auto_fix_attempts_used?: number;
  forbidden_globs?: string[];
  widen_globs_applied?: string[];
  allow_manifests?: boolean;
  branch_deleted?: boolean;
  checkpoints?: TaskCheckpoint[];
  tickets?: Array<{
    ticket_id: string;
    status: "pending" | "answered" | "expired" | "cancelled" | "rejected";
    session_id: string;
    expires_at: string;
    resolved_at?: string;
  }>;
}

interface RuntimeTask {
  state: PersistedTaskState;
  waiters: Array<(payload: Record<string, unknown>) => void>;
  escalations: Map<string, PendingEscalation>;
  escalationTimers: Map<string, NodeJS.Timeout>;
  resolvingEscalations: Set<string>;
  lockRunning: boolean;
  lockWaiters: Array<() => Promise<void>>;
  finalizing: boolean;
  verifying: boolean;
  cleanedUp: boolean;
  verifyAbortController?: AbortController;
  verifyAbortReason?: "cancelled" | "budget" | "shutdown";
  verifyAbortBudgetReason?: string;
  pendingBudgetBreachReason?: string;
  cancelRequestedCommitWorktree?: boolean;
  finalizationPromise?: Promise<void>;
  pendingCheckpointWake?: TaskCheckpoint;
  ticketTransitioned?: boolean;
  clientMcpLeaseLocation?: string;
  /** M2-3: auto-fix continuation instruction scheduled after failed verification (consumed outside the task lock). */
  pendingAutoFixInstruction?: string;
  /** Set synchronously by cancel/cleanup so a pending auto-fix dispatch cannot revive a cancelled task. */
  cancelRequested?: boolean;
}

export function escalationKey(esc: Pick<PendingEscalation, "kind" | "session_id" | "id">): string {
  return `${esc.kind}:${esc.session_id}:${esc.id}`;
}

/** Strict validation for `max_escalations` (undefined => default 2, null => unbounded). */
export function validateMaxEscalations(value: unknown): number | null {
  if (value === undefined) return DEFAULT_MAX_ESCALATIONS;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1000) {
    throw new Error(`max_escalations must be an integer between 0 and 1000, or null for unbounded (got ${JSON.stringify(value)})`);
  }
  return value;
}

/** Strict validation for `auto_fix_attempts` (undefined => default 0; only 0|1 signed integers). */
export function validateAutoFixAttempts(value: unknown): 0 | 1 {
  if (value === undefined) return 0;
  if (value !== 0 && value !== 1) {
    throw new Error(
      `auto_fix_attempts must be 0 or 1 (got ${JSON.stringify(value)})`,
    );
  }
  return value as 0 | 1;
}

/**
 * Resolves the effective `auto_fix_attempts` from flat and/or nested
 * `budgets.auto_fix_attempts` inputs. Conflicting flat/nested values reject.
 */
export function resolveAutoFixAttempts(input: {
  auto_fix_attempts?: unknown;
  budgets?: unknown;
}): 0 | 1 {
  let nested: unknown = undefined;
  if (input.budgets !== undefined) {
    if (!input.budgets || typeof input.budgets !== "object" || Array.isArray(input.budgets)) {
      throw new Error("budgets must be an object when supplied");
    }
    for (const key of Object.keys(input.budgets as Record<string, unknown>)) {
      if (key !== "auto_fix_attempts") {
        throw new Error(`budgets.${key} is not a supported budget key (unknown key)`);
      }
    }
    nested = (input.budgets as { auto_fix_attempts?: unknown }).auto_fix_attempts;
  }
  const flat = input.auto_fix_attempts;
  if (flat !== undefined && nested !== undefined) {
    const f = validateAutoFixAttempts(flat);
    const n = validateAutoFixAttempts(nested);
    if (f !== n) {
      throw new Error(
        `conflicting auto_fix_attempts values: flat=${f} budgets.auto_fix_attempts=${n}; supply only one`,
      );
    }
    return f;
  }
  if (flat !== undefined) return validateAutoFixAttempts(flat);
  return validateAutoFixAttempts(nested);
}

/** Deterministic `opencode_ask` answer cap: redacted text hard-truncated to <=900 chars with `[truncated]` marker. */
export function capAskAnswer(text: string): { answer: string; truncated: boolean } {
  const marker = "[truncated]";
  if (text.length <= ASK_ANSWER_MAX_CHARS) return { answer: text, truncated: false };
  const head = text.slice(0, ASK_ANSWER_MAX_CHARS - marker.length - 1).trimEnd();
  return { answer: `${head} ${marker}`, truncated: true };
}

export interface ProviderHealthEntry {
  provider: string;
  status: "ok" | "cooldown" | "auth_error" | "unknown";
  kind?: ProviderHealthKindSafe;
  http_status?: number;
  retry_after_ms?: number;
  cooldown_until?: string;
  last_seen_at?: string;
  last_error?: string;
  workspace?: string;
}
type ProviderHealthKindSafe = "free_limit" | "quota" | "auth" | "other";

function makeRuntimeTask(state: PersistedTaskState): RuntimeTask {
  state.detached ??= false;
  if (state.auto_fix_attempts === undefined) state.auto_fix_attempts = 0;
  state.auto_fix_attempts_used ??= 0;
  if (state.max_escalations === undefined) state.max_escalations = DEFAULT_MAX_ESCALATIONS;
  state.escalation_count ??= 0;
  state.seen_escalation_keys ??= [];
  state.forbidden_globs ??= normalizeGlobs();
  return {
    state,
    waiters: [],
    escalations: new Map(),
    escalationTimers: new Map(),
    resolvingEscalations: new Set(),
    lockRunning: false,
    lockWaiters: [],
    finalizing: false,
    verifying: false,
    cleanedUp: Boolean(state.cleaned_up),
  };
}

export function parseModelSlug(
  slug?: unknown,
  defaultModel?: unknown,
): { slug: string; model: ModelRef } {
  if (slug !== undefined && slug !== null && typeof slug !== "string") {
    throw new Error(
      `Invalid model slug: expected a string (got ${typeof slug}); expected provider/model[#variant]`,
    );
  }
  if (
    defaultModel !== undefined &&
    defaultModel !== null &&
    typeof defaultModel !== "string"
  ) {
    throw new Error(
      `Invalid default_model: expected a string (got ${typeof defaultModel}); expected provider/model[#variant]`,
    );
  }
  const rawSlug = typeof slug === "string" ? slug : "";
  const rawDefault = typeof defaultModel === "string" ? defaultModel : "";
  const effective = rawSlug.length > 0 ? rawSlug : rawDefault.length > 0 ? rawDefault : "";
  if (!effective) {
    throw new Error(
      `No OpenCode model specified and no default_model configured. Pass "model" (discover slugs via opencode_models), set OPENCODE_OFFLOAD_DEFAULT_MODEL, or activate the "${CONFIGURE_SKILL_NAME}" skill to configure ~/.config/opencode-offload/config.json.`,
    );
  }
  const parts = splitModelSlug(effective);
  if (!parts) {
    throw new Error(
      `Invalid model slug "${redactSecrets(effective, { replaceHome: true })}"; expected provider/model[#variant]`,
    );
  }
  return {
    slug: parts.base + (parts.variant !== null ? `#${parts.variant}` : ""),
    model: {
      providerID: parts.provider,
      id: parts.id,
      ...(parts.variant !== null ? { variant: parts.variant } : {}),
    },
  };
}

function generateTaskId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `oc-${stamp}-${rand}`;
}

function assertSafeTaskId(taskId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(taskId) || taskId.includes("..")) {
    throw new Error(`Invalid task_id "${taskId}"`);
  }
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

/** NB10: keep worker-reported checkpoint summaries on one safe markdown line. */
function sanitizeLiveStatusInline(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

function validateSteerText(text: unknown): string {
  if (typeof text !== "string") {
    throw new Error("text must be a string");
  }
  if (text.length > STEER_MAX_CHARS) {
    throw new Error(
      `text exceeds the ${STEER_MAX_CHARS} character limit; over-cap steering messages are rejected, not truncated`,
    );
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("text must not be empty or whitespace-only");
  }
  return trimmed;
}

function validateContinueInstruction(instruction: unknown): string {
  if (typeof instruction !== "string") {
    throw new Error("instruction must be a string");
  }
  if (instruction.length > CONTINUE_MAX_CHARS) {
    throw new Error(
      `instruction exceeds the ${CONTINUE_MAX_CHARS} character limit; over-cap instructions are rejected, not truncated`,
    );
  }
  const trimmed = instruction.trim();
  if (!trimmed) {
    throw new Error("instruction must not be empty or whitespace-only");
  }
  return trimmed;
}

function validateWakeOn(wakeOn: unknown): WakeOnState[] | undefined {
  if (wakeOn === undefined) {
    return undefined;
  }
  if (!Array.isArray(wakeOn)) {
    throw new Error("wake_on must be an array");
  }
  if (wakeOn.length > WAKE_ON_MAX_ITEMS) {
    throw new Error(`wake_on must contain at most ${WAKE_ON_MAX_ITEMS} entries (got ${wakeOn.length})`);
  }
  const seen = new Set<WakeOnState>();
  const out: WakeOnState[] = [];
  for (const value of wakeOn) {
    if (!isValidWakeOnValue(value)) {
      throw new Error(
        `Invalid wake_on value "${String(value)}"; expected one of completed, needs_permission, needs_input, failed, budget_exceeded, or checkpoint:<name> matching ^checkpoint:[a-z0-9][a-z0-9._-]{0,63}$`,
      );
    }
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function requireBoundedString(
  value: unknown,
  label: string,
  opts: { min?: number; max: number; trimCheck?: boolean } = { max: 1000 },
): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  if (opts.trimCheck !== false && !value.trim()) {
    throw new Error(`${label} must not be empty or whitespace-only`);
  }
  if (value.length > opts.max) {
    throw new Error(`${label} exceeds ${opts.max} characters; over-cap values are rejected, not truncated`);
  }
  return value;
}

/**
 * NB9: redact first, then enforce the same strict over-cap rejection on the
 * redacted text (redaction can expand short secrets, e.g. "x" -> "[REDACTED]").
 */
function requireBoundedRedactedString(
  value: unknown,
  label: string,
  opts: { max: number; trimCheck?: boolean } = { max: 1000 },
): string {
  const raw = requireBoundedString(value, label, opts);
  const redacted = redactSecrets(raw) as string;
  if (redacted.length > opts.max) {
    throw new Error(
      `${label} exceeds ${opts.max} characters after redaction; over-cap values are rejected, not truncated`,
    );
  }
  if (opts.trimCheck !== false && !redacted.trim()) {
    throw new Error(`${label} must not be empty or whitespace-only`);
  }
  return redacted;
}

function redactBoundedOptionalStringArray(
  items: string[] | undefined,
  label: string,
  maxItemChars: number,
): string[] | undefined {
  if (!items) return undefined;
  return items.map((item) => {
    const redacted = redactSecrets(item) as string;
    if (redacted.length > maxItemChars) {
      throw new Error(
        `${label} entry exceeds ${maxItemChars} characters after redaction; over-cap values are rejected`,
      );
    }
    return redacted;
  });
}

function requireBoundedOptionalStringArray(
  value: unknown,
  label: string,
  maxItems: number,
  maxItemChars: number,
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of strings`);
  }
  if (value.length > maxItems) {
    throw new Error(`${label} accepts at most ${maxItems} items`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`${label} entries must be strings`);
    }
    if (item.length > maxItemChars) {
      throw new Error(`${label} entry exceeds ${maxItemChars} characters; over-cap values are rejected`);
    }
    out.push(item);
  }
  return out;
}

/** Full, untruncated text of the last assistant message (for `output.md`). */
export function extractLastAssistantText(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.type !== "assistant" || !Array.isArray(msg.content)) {
      continue;
    }
    const texts: string[] = [];
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        texts.push(part.text.trim());
      }
    }
    if (texts.length > 0) {
      return texts.join("\n\n");
    }
  }
  return "";
}

function extractLastAssistantSummary(messages: SessionMessage[]): string {
  return truncateText(extractLastAssistantText(messages), SUMMARY_MAX_CHARS);
}

function isSecretBearingForm(form: FormInfo): boolean {
  if (typeof form.title === "string" && CREDENTIAL_FIELD_RE.test(form.title)) {
    return true;
  }
  if (!Array.isArray(form.fields)) {
    return false;
  }
  for (const field of form.fields) {
    const candidates: Array<string | undefined> = [
      field.key,
      field.title,
      field.label,
      field.description,
      // Field type itself (e.g. "password") is a strong credential signal.
      field.type,
    ];
    for (const item of candidates) {
      if (typeof item === "string" && CREDENTIAL_FIELD_RE.test(item)) {
        return true;
      }
    }
    if (Array.isArray(field.options)) {
      for (const option of field.options) {
        const optionCandidates = [option?.label, option?.value, option?.description];
        for (const item of optionCandidates) {
          if (typeof item === "string" && CREDENTIAL_FIELD_RE.test(item)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function compileContractText(params: {
  taskId: string;
  goal: string;
  isolation: IsolationMode;
  workingDir: string;
  branch?: string;
  invariants: string[];
  contextFiles: string[];
  forbiddenGlobs: string[];
  allowManifests: boolean;
  allowShell: boolean;
  allowedShellPrefixes?: string[];
  mode?: TaskMode;
  verification?: NormalizedVerification;
}): string {
  const lines: string[] = [
    `# Offloaded Task Contract (${params.taskId})`,
    `Goal: ${params.goal}`,
    `Isolation: ${params.isolation}`,
    ...(params.mode ? [`Mode: ${params.mode}`] : []),
    `Working Directory: ${params.workingDir}`,
  ];
  if (params.branch) {
    lines.push(`Branch: ${params.branch}`);
  }
  if (params.invariants.length > 0) {
    lines.push("Invariants:");
    for (const inv of params.invariants) {
      lines.push(`- ${inv}`);
    }
  }
  if (params.contextFiles.length > 0) {
    lines.push("Context Files (read these directly as needed):");
    for (const file of params.contextFiles) {
      lines.push(`- ${file}`);
    }
  }
  lines.push("Scope & Policy Guardrails:");
  lines.push(`- Forbidden globs (never read or write): ${params.forbiddenGlobs.join(", ")}`);
  lines.push(`- Manifest edits require approval: ${params.allowManifests ? "no" : "yes"}`);
  lines.push(`- Shell commands require approval: ${params.allowShell ? "no (destructive guarded)" : "yes"}`);
  if (!params.allowShell && params.allowedShellPrefixes && params.allowedShellPrefixes.length > 0) {
    lines.push(
      `- Pre-authorized shell prefixes (exact + space-wildcard only, hardened): ${params.allowedShellPrefixes.join(", ")}`,
    );
    lines.push(
      "- Commands matching a pre-authorized prefix still escalate on shell metacharacters, chaining, redirection, expansion, code-exec flags, destructive patterns, or forbidden globs. Literal `*` and `?` in trailing arguments cannot be escaped in the wildcard matcher (documented residual).",
    );
  }
  if (params.verification && params.verification.commands.length > 0) {
    lines.push(
      "Bridge-executed verification commands (executed by the bridge on completion; worker self-reports are never trusted):",
    );
    params.verification.commands.forEach((command, index) => {
      lines.push(`- [${index}] ${command.argv.join(" ")}`);
    });
    lines.push(`- Per-command timeout: ${params.verification.timeout_seconds}s`);
  }
  lines.push("- Never create, modify, or stage files under .ai/ inside git commits.");
  lines.push(
    "- Never fabricate file paths, symbol names, command outputs, or test results; report only directly observed facts.",
  );
  lines.push(
    "- Always end your final turn with a concise text summary of completed work and verification results after your last tool call.",
  );
  return lines.join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/**
 * Pure file-read (zero git subprocess) sync derivation of the git common dir
 * for `ws`, walking up ancestors. Used to scope provider_health consistently
 * across a repo's main checkout, subdirectories, and linked worktrees.
 */
function deriveGitCommonDirSync(ws: string): string | null {
  // Fail closed: never walk up ancestors of a nonexistent/non-directory
  // workspace (a deleted nested repo must not inherit its parent's scope).
  try {
    if (!fs.statSync(path.resolve(ws)).isDirectory()) return null;
  } catch {
    return null;
  }
  let dir = canonicalPath(ws);
  for (let i = 0; i < 32; i += 1) {
    const gitPath = path.join(dir, ".git");
    try {
      const st = fs.lstatSync(gitPath);
      if (st.isDirectory()) {
        const cdFile = path.join(gitPath, "commondir");
        try {
          const r = fs.readFileSync(cdFile, "utf8").trim();
          if (r) return canonicalPath(path.isAbsolute(r) ? r : path.resolve(gitPath, r));
        } catch {
          // no commondir file: the .git dir itself is the common dir
        }
        return canonicalPath(gitPath);
      }
      if (st.isFile()) {
        const txt = fs.readFileSync(gitPath, "utf8");
        const m = txt.match(/^gitdir:\s*(.+)$/m);
        if (m) {
          const gdRaw = m[1].trim();
          const gd = path.isAbsolute(gdRaw) ? gdRaw : path.resolve(dir, gdRaw);
          const cdFile = path.join(gd, "commondir");
          try {
            const r = fs.readFileSync(cdFile, "utf8").trim();
            if (r) return canonicalPath(path.isAbsolute(r) ? r : path.resolve(gd, r));
          } catch {
            // fall through to gd itself
          }
          return canonicalPath(gd);
        }
      }
    } catch {
      // no .git here: keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Typed provider-health authority scope for a workspace: `git:<commonDir>`
 * when git membership is positively derivable (or a recorded common dir is
 * supplied), else `dir:<canonicalDir>`. Subdirectories/worktrees of one repo
 * therefore share one scope while distinct repos/folders stay isolated.
 */
function providerHealthScopeKey(workspace?: string, recordedGitCommonDir?: string | null): string | undefined {
  if (recordedGitCommonDir) return `git:${canonicalPath(recordedGitCommonDir)}`;
  if (typeof workspace !== "string" || !workspace.trim()) return undefined;
  const common = deriveGitCommonDirSync(workspace);
  return common ? `git:${common}` : `dir:${canonicalPath(workspace)}`;
}

/**
 * Immutable pinned provider-health scope for a persisted task, captured from
 * its recorded authority only: `git:<canonical(git_common_dir)>` when present,
 * otherwise explicitly `dir:<canonical(workspace_root)>`. NEVER re-probes git
 * for an explicitly non-git task (a deleted nested repo must not inherit a
 * parent repo's scope on read).
 */
function pinnedProviderHealthScopeForState(
  s: Pick<PersistedTaskState, "git_common_dir" | "workspace_root" | "repo_root">,
): string | undefined {
  if (s.git_common_dir) return `git:${canonicalPath(s.git_common_dir)}`;
  const dir = s.workspace_root || s.repo_root;
  if (typeof dir === "string" && dir.trim()) return `dir:${canonicalPath(dir)}`;
  return undefined;
}

function isInstructionEntriesUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: unknown; statusCode?: unknown; code?: unknown } | null)
    ?.status ?? (err as { statusCode?: unknown } | null)?.statusCode ?? (err as { code?: unknown } | null)?.code;
  if (status === 404 || status === 405 || status === 501) return true;
  return (
    /\b(?:404|405|501)\b/.test(msg) ||
    /not\s+found|unsupported|unknown\s+(?:method|route)|no\s+such\s+route/i.test(msg)
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
    timer.unref();
    if (signal) {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      onAbort = () => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Races a promise against a hard timeout (works even if the callee ignores AbortSignal). */
export async function raceWithTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const bounded = Math.max(1, Math.floor(ms));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${bounded}ms (ask deadline)`)), bounded);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Structured provider idle-error gate for persisted-task health scans. */
export function isStructuredProviderIdleError(text: unknown): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("idle error:") ||
    /provider\.[a-z0-9_-]+/.test(lower) ||
    /status=(401|429)\b/.test(lower)
  );
}

export class TaskManager {
  private readonly defaultWorkspace: string | null;
  private readonly client: OpenCodeClient;
  private readonly tasks = new Map<string, RuntimeTask>();
  private monitorAbort: AbortController | null = null;
  private monitorConnectedPromise: Promise<void> | null = null;
  private resolveMonitorConnected: (() => void) | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private loadedFromDisk = false;
  private readonly maxParallel: number;
  private readonly keepMonitorAlive: boolean;
  private readonly onStateChange?: () => void;
  private readonly stateDir?: string;
  /** Synchronous pre-await slot reservations for in-flight startTask calls. */
  private readonly pendingStartTaskIds = new Set<string>();
  /** Repo-scoped landing serialization (B1): one landing per repo at a time. */
  private readonly repoLandLocks = new Map<string, Promise<void>>();
  /** Active long-poll cleanup callbacks, resolved immediately on shutdown. */
  private readonly activePollCleanups = new Set<() => void>();
  private readonly driverCapsOverride?: DriverCaps | (() => Promise<DriverCaps>);
  private capsCache: { caps: DriverCaps; expiresAtMs: number; serviceIdentity: string } | null = null;
  private capsProbePromise: Promise<DriverCaps> | null = null;
  /** M2-3 live model catalog cache (bounded TTL; SafeModel projections only). */
  private modelCatalogCache: { atMs: number; models: SafeModel[] } | null = null;
  private modelCatalogPromise: Promise<SafeModel[]> | null = null;
  /** Shared catalog fetch is aborted only on daemon shutdown, never by a caller. */
  private readonly modelCatalogAbort = new AbortController();
  /** Explicit ref-count of in-flight non-task ops (ask/continue) for recycle safety. */
  private activeOperationCount = 0;
  /** M2-3 passively observed per-provider health (from idle errors; never credentials).
   * Keyed by `<pinnedScope>\0<provider>` (or bare provider when unscoped);
   * `scope` is the immutable record-time scope, never recomputed on read and
   * never emitted in public provider_health output. */
  private providerHealth = new Map<string, { scope?: string; entry: ProviderHealthEntry }>();
  private readonly driverCapsProbeTimeoutMs: number;
  private readonly coldEmptyRetryMs: number;
  private readonly liveStatusIntervalMs: number;
  private liveStatusTimer: NodeJS.Timeout | null = null;
  private readonly clientMcp: ClientMcpManager | null = null;

  private async repoLockKeyFor(state: Pick<PersistedTaskState, "repo_root" | "git_common_dir">): Promise<string> {
    let raw: string | undefined = state.git_common_dir;
    if (!raw && state.repo_root) {
      raw = (await resolveGitCommonDir(state.repo_root).catch(() => null)) ?? undefined;
    }
    const target = raw || state.repo_root;
    try {
      return fs.realpathSync(path.resolve(target));
    } catch {
      return path.resolve(target);
    }
  }

  private withRepoLandLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLandLocks.get(repoKey) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.repoLandLocks.set(repoKey, settled);
    // Avoid unbounded map growth: drop the entry once it is the tail and settled.
    void settled.then(() => {
      if (this.repoLandLocks.get(repoKey) === settled) {
        this.repoLandLocks.delete(repoKey);
      }
    });
    return run;
  }

  constructor(
    defaultWorkspace: string | null = null,
    client = new OpenCodeClient(),
    options: TaskManagerOptions = {},
  ) {
    this.defaultWorkspace =
      typeof defaultWorkspace === "string" && defaultWorkspace.trim()
        ? path.resolve(defaultWorkspace)
        : null;
    this.client = client;
    this.maxParallel =
      typeof options.maxParallel === "number" && options.maxParallel > 0
        ? Math.floor(options.maxParallel)
        : 3;
    this.keepMonitorAlive = Boolean(options.keepMonitorAlive);
    this.onStateChange = options.onStateChange;
    this.stateDir = options.stateDir ? path.resolve(options.stateDir) : undefined;
    this.driverCapsOverride = options.driverCaps;
    this.driverCapsProbeTimeoutMs =
      typeof options.driverCapsProbeTimeoutMs === "number" &&
      Number.isFinite(options.driverCapsProbeTimeoutMs) &&
      options.driverCapsProbeTimeoutMs > 0
        ? options.driverCapsProbeTimeoutMs
        : OPENAPI_FETCH_TIMEOUT_MS;
    this.coldEmptyRetryMs =
      typeof options.coldEmptyRetryMs === "number" &&
      Number.isFinite(options.coldEmptyRetryMs) &&
      options.coldEmptyRetryMs >= 0
        ? Math.floor(options.coldEmptyRetryMs)
        : 1200;
    this.liveStatusIntervalMs =
      typeof options.liveStatusIntervalMs === "number"
        ? options.liveStatusIntervalMs
        : LIVE_STATUS_INTERVAL_MS;
    const transport =
      options.clientMcpTransport === null
        ? null
        : (options.clientMcpTransport ?? createOpenCodeClientTransport(this.client));
    if (transport) {
      this.clientMcp = new ClientMcpManager({
        transport,
        probe: async (force = false) => {
          try {
            const caps = await this.getBaseDriverCaps(force);
            return Boolean(caps.reverseMcp);
          } catch {
            return false;
          }
        },
        resolveSessionContext: (sessionId, location) =>
          this.resolveClientMcpSessionContext(sessionId, location),
        callTool: (context, name, args) => this.handleClientMcpTool(context, name, args),
        onStateChange: () => this.notifyStateChange(),
        onDegradedChange: () => {
          this.applyClientMcpDegradationToTasks();
        },
        onConnectionChange: () => {
          // Reconcile after re-attach so restored tasks/tickets cannot stall.
          void Promise.resolve().then(() => this.reconcileAllTasks()).catch(() => undefined);
        },
        ...(options.clientMcpAttachTimeoutMs !== undefined
          ? { attachTimeoutMs: options.clientMcpAttachTimeoutMs }
          : {}),
        ...(options.clientMcpReconnectBaseMs !== undefined
          ? { reconnectBaseMs: options.clientMcpReconnectBaseMs }
          : {}),
        ...(options.clientMcpReconnectMaxMs !== undefined
          ? { reconnectMaxMs: options.clientMcpReconnectMaxMs }
          : {}),
        ...(options.clientMcpMaxReconnectAttempts !== undefined
          ? { maxReconnectAttempts: options.clientMcpMaxReconnectAttempts }
          : {}),
      });
    }
  }

  getClientMcpManager(): ClientMcpManager | null {
    return this.clientMcp;
  }

  private async acquireClientMcpLease(taskId: string, location: string): Promise<boolean> {
    if (!this.clientMcp) return false;
    try {
      const res = await this.clientMcp.acquire(location, taskId);
      return res.held;
    } catch {
      return false;
    }
  }

  private releaseClientMcpLease(task: RuntimeTask): void {
    if (!this.clientMcp) return;
    const location = task.clientMcpLeaseLocation;
    if (!location) return;
    task.clientMcpLeaseLocation = undefined;
    try {
      this.clientMcp.release(location, task.state.task_id);
    } catch {
      // release must never break task finalization
    }
  }

  private async resolveClientMcpSessionContext(
    sessionId: string,
    location: string,
  ): Promise<ClientMcpSessionContext | null> {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      return null;
    }
    this.loadPersistedTasksIfNeeded();
    const locationKey = canonicalPath(location);
    let task = this.findTaskBySessionId(sessionId);
    let sessionInfo: { id?: string; parentID?: string; location?: { directory?: string } } | null = null;
    let fetchedRequested = false;
    const getSessionFn = (this.client as Partial<OpenCodeClient>).getSession;
    const fetchSession = async (
      sid: string,
    ): Promise<{ id?: string; parentID?: string; location?: { directory?: string } } | null> => {
      if (typeof getSessionFn !== "function") return null;
      try {
        return (await getSessionFn.call(this.client, sid)) as {
          id?: string;
          parentID?: string;
          location?: { directory?: string };
        };
      } catch {
        return null;
      }
    };
    const requestedInfo = await fetchSession(sessionId);
    fetchedRequested = requestedInfo !== null;
    const ancestorChain: Array<{ id?: string; parentID?: string; location?: { directory?: string } }> = [];
    if (!task && requestedInfo) {
      let cursor: string | undefined =
        typeof requestedInfo.parentID === "string" ? requestedInfo.parentID : undefined;
      const seen = new Set<string>([sessionId]);
      for (let depth = 0; cursor && depth < 10 && !seen.has(cursor); depth += 1) {
        seen.add(cursor);
        const info = await fetchSession(cursor);
        if (!info?.id) break;
        ancestorChain.push(info);
        const found = this.findTaskBySessionId(info.id);
        if (found) {
          task = found;
          sessionInfo = info;
          break;
        }
        cursor = typeof info.parentID === "string" ? info.parentID : undefined;
      }
    }
    if (!task) {
      return null;
    }
    if (TERMINAL_STATUSES.has(task.state.status)) {
      return null;
    }
    const expectedLocation = canonicalPath(task.state.working_dir);
    if (expectedLocation !== locationKey) {
      return null;
    }
    // Reject a session whose OpenCode-reported location disagrees with the
    // owning task's location (cross-workspace fail-closed). NB7: if getSession
    // omits location.directory (for the requested child or the parent session
    // used for routing), fail closed instead of skipping the location check.
    if (!fetchedRequested || !requestedInfo) {
      return null;
    }
    const requestedDir = requestedInfo.location?.directory;
    if (typeof requestedDir !== "string" || !requestedDir.trim()) {
      return null;
    }
    if (canonicalPath(requestedDir) !== expectedLocation) {
      return null;
    }
    if (sessionInfo) {
      const parentDir = sessionInfo.location?.directory;
      if (typeof parentDir !== "string" || !parentDir.trim()) {
        return null;
      }
      if (canonicalPath(parentDir) !== expectedLocation) {
        return null;
      }
    }
    // NB5: every intermediate ancestor in a multi-hop child chain must also
    // positively report the owning task's Location (fail-closed).
    for (const ancestor of ancestorChain) {
      const ancestorDir = ancestor.location?.directory;
      if (typeof ancestorDir !== "string" || !ancestorDir.trim()) {
        return null;
      }
      if (canonicalPath(ancestorDir) !== expectedLocation) {
        return null;
      }
    }
    const ownedTask = task;
    if (!ownedTask.state.session_ids.includes(sessionId)) {
      await this.withTaskLock(ownedTask, async () => {
        if (!ownedTask.state.session_ids.includes(sessionId)) {
          ownedTask.state.session_ids.push(sessionId);
          this.persistState(ownedTask);
          this.appendEventLog(ownedTask, "child_session.discovered", {
            child_session_id: sessionId,
            via: "client_mcp",
          });
        }
      });
    }
    return {
      session_id: sessionId,
      task_id: ownedTask.state.task_id,
      location: locationKey,
    };
  }

  private async handleClientMcpTool(
    context: ClientMcpSessionContext,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    this.loadPersistedTasksIfNeeded();
    const task = this.tasks.get(context.task_id);
    if (!task) {
      throw new Error(`Unknown task_id "${context.task_id}" for client-mcp call`);
    }
    if (TERMINAL_STATUSES.has(task.state.status)) {
      throw new Error(`Task "${context.task_id}" is no longer active`);
    }
    if (canonicalPath(task.state.working_dir) !== canonicalPath(context.location)) {
      throw new Error("Cross-workspace client-mcp call rejected fail-closed");
    }
    if (name === "bridge_read_blackboard") {
      const offset = args.offset === undefined ? 0 : args.offset;
      const limit = args.limit === undefined ? 8000 : args.limit;
      try {
        return await readBlackboardSlice(task.state.working_dir, args.key as string, {
          offset: offset as number,
          limit: limit as number,
        });
      } catch (err) {
        if (err instanceof BlackboardError) {
          throw new Error(err.message);
        }
        throw err;
      }
    }
    if (name === "bridge_report_checkpoint") {
      return this.withTaskLock(task, async () => this.clientMcpReportCheckpoint(task, args));
    }
    if (name === "bridge_ask_orchestrator") {
      return this.withTaskLock(task, async () =>
        this.clientMcpAskOrchestrator(task, context, args),
      );
    }
    throw new Error(`Unknown agy-bridge tool "${name}"`);
  }

  private clientMcpReportCheckpoint(
    task: RuntimeTask,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    if (TERMINAL_STATUSES.has(task.state.status)) {
      throw new Error(`Task "${task.state.task_id}" is no longer active`);
    }
    const name = requireBoundedString(args.name, "name", { max: 64, trimCheck: true });
    if (!CHECKPOINT_NAME_RE.test(name)) {
      throw new Error(
        'Invalid checkpoint name; expected ^[a-z0-9][a-z0-9._-]{0,63}$',
      );
    }
    const summary = requireBoundedRedactedString(args.summary, "summary", {
      max: CLIENT_MCP_CHECKPOINT_SUMMARY_MAX_CHARS,
      trimCheck: true,
    });
    const entry: TaskCheckpoint = {
      name,
      summary,
      ts: new Date().toISOString(),
      untrusted: true,
    };
    const list = task.state.checkpoints ?? (task.state.checkpoints = []);
    list.push(entry);
    if (list.length > 100) list.splice(0, list.length - 100);
    const wakeOn = task.state.wake_on ?? [];
    const woke = wakeOn.includes(`checkpoint:${name}` as WakeOnState);
    if (woke) {
      task.pendingCheckpointWake = { ...entry };
    }
    this.persistState(task);
    this.appendEventLog(task, "checkpoint.reported", {
      checkpoint_name: name,
      summary,
      woke,
      untrusted: true,
    });
    if (woke) {
      this.notifyWaitersForCheckpoint(task);
    }
    return { recorded: true, woke };
  }

  private async clientMcpAskOrchestrator(
    task: RuntimeTask,
    context: ClientMcpSessionContext,
    args: Record<string, unknown>,
  ): Promise<{
    ticket_id: string;
    status: "pending" | "rejected";
    expires_at: string;
    reason?: string;
  }> {
    if (TERMINAL_STATUSES.has(task.state.status) || task.finalizing || task.verifying) {
      throw new Error(`Task "${task.state.task_id}" is not active for ask tickets`);
    }
    const question = requireBoundedRedactedString(args.question, "question", {
      max: CLIENT_MCP_ASK_QUESTION_MAX_CHARS,
      trimCheck: true,
    });
    const rawOptions = requireBoundedOptionalStringArray(
      args.options,
      "options",
      CLIENT_MCP_ASK_OPTIONS_MAX_ITEMS,
      CLIENT_MCP_ASK_OPTION_MAX_CHARS,
    );
    const rawContextRefs = requireBoundedOptionalStringArray(
      args.context_refs,
      "context_refs",
      CLIENT_MCP_ASK_CONTEXT_REFS_MAX_ITEMS,
      CLIENT_MCP_ASK_CONTEXT_REF_MAX_CHARS,
    );
    const now = Date.now();
    const ttlSeconds =
      typeof task.state.escalation_ttl_seconds === "number" &&
      Number.isFinite(task.state.escalation_ttl_seconds) &&
      task.state.escalation_ttl_seconds > 0
        ? task.state.escalation_ttl_seconds
        : DEFAULT_ESCALATION_TTL_SECONDS;
    const ticketId = `tkt_${crypto.randomBytes(8).toString("hex")}`;
    const options = redactBoundedOptionalStringArray(
      rawOptions,
      "options",
      CLIENT_MCP_ASK_OPTION_MAX_CHARS,
    );
    const contextRefs = redactBoundedOptionalStringArray(
      rawContextRefs,
      "context_refs",
      CLIENT_MCP_ASK_CONTEXT_REF_MAX_CHARS,
    );
    const esc: PendingTicketEscalation = {
      kind: "ticket",
      id: ticketId,
      session_id: context.session_id,
      question,
      ...(options ? { options } : {}),
      ...(contextRefs ? { context_refs: contextRefs } : {}),
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlSeconds * 1000).toISOString(),
      untrusted: true,
    };
    if (!this.enqueueEscalation(task, esc)) {
      throw new Error("Unable to enqueue ask ticket");
    }
    this.recordTicketCreated(task, esc);
    task.state.status = this.statusForHead(task);
    this.pauseIdleTimer(task, now);
    task.state.last_activity_ms = now;
    this.persistState(task);
    const key = escalationKey(esc);
    this.appendEventLog(task, "ticket.created", {
      ticket_id: ticketId,
      session_id: context.session_id,
      question,
      ...(options ? { options } : {}),
      ...(contextRefs ? { context_refs: contextRefs } : {}),
      expires_at: esc.expires_at,
      escalation_key: key,
      untrusted: true,
      blocking_ignored: args.blocking === true,
      pending_escalation_count: task.escalations.size,
      escalation_count: task.state.escalation_count,
      max_escalations: task.state.max_escalations,
    });
    const breach = this.escalationBudgetBreach(task);
    if (breach) {
      // B6: synchronously reject the breached ticket and mark the breach under
      // the current task lock, then queue the serialized abort/finalize work on
      // the same task lock. Never await interrupt/finalize here (keeps the MCP
      // call <10ms) and never release the lock while abortForBudget mutates the
      // task concurrently with another caller.
      this.removeEscalation(task, key);
      this.markTicketResolved(task, ticketId, "rejected");
      task.pendingBudgetBreachReason = breach;
      task.state.budget_breach_reason = breach;
      task.state.status = task.escalations.size > 0 ? this.statusForHead(task) : "running";
      this.persistState(task);
      this.appendEventLog(task, "budget.escalation_exceeded", {
        reason: breach,
        escalation_count: task.state.escalation_count,
        max_escalations: task.state.max_escalations,
      });
      this.appendEventLog(task, "ticket.rejected", {
        ticket_id: ticketId,
        escalation_key: key,
        reason: breach,
        escalation_count: task.state.escalation_count,
        max_escalations: task.state.max_escalations,
      });
      void this.withTaskLockNext(task, () => this.abortForBudget(task, breach)).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[opencode-offload] escalation budget abort error: ${redactSecrets(msg)}\n`);
      });
      return {
        ticket_id: ticketId,
        status: "rejected",
        reason: breach,
        expires_at: esc.expires_at,
      };
    }
    this.notifyWaiters(task);
    return {
      ticket_id: ticketId,
      status: "pending",
      expires_at: esc.expires_at,
    };
  }

  private serviceIdentity(): { version: string; identity: string } {
    try {
      const info = loadServiceInfo();
      return {
        version: info.version || "unknown",
        identity: `${info.url}\u0000${info.pid}\u0000${info.version}`,
      };
    } catch {
      return { version: "unknown", identity: "unavailable" };
    }
  }

  private invalidateDriverCapsCache(): void {
    this.capsCache = null;
  }

  /**
   * Southbound capability probe with a bounded-TTL cache keyed by service
   * identity (url + pid + version). Cached hits never block; a cold/failed or
   * timed-out probe degrades only affected southbound features. Northbound
   * Wake Rung R1 is never degraded by this probe.
   */
  async getDriverCaps(force = false): Promise<DriverCaps> {
    const caps = await this.getBaseDriverCaps(force);
    return this.applyClientMcpDegradation(caps);
  }

  /* --------------------- M2-3 provider health (passive) --------------------- */

  /**
   * Records passively observed provider health from a redacted idle-error
   * diagnostic. 429 free-limit/quota => cooldown (with `retry_after_ms` /
   * `cooldown_until`); 401 auth => auth_error. Never reads or supplies
   * provider credentials (ToS R1).
   */
  private providerHealthKey(provider: string, workspace?: string, pinnedScope?: string): string {
    const scope = pinnedScope ?? providerHealthScopeKey(workspace);
    return scope ? `${scope}\0${provider}` : provider;
  }

  private providerHealthScopeForRecord(workspace?: string, pinnedScope?: string): string | undefined {
    return pinnedScope ?? providerHealthScopeKey(workspace);
  }

  private expireProviderHealthEntry(entry: ProviderHealthEntry, nowMs: number): ProviderHealthEntry {
    if (entry.status !== "cooldown" || !entry.cooldown_until) return entry;
    const until = Date.parse(entry.cooldown_until);
    if (Number.isNaN(until) || nowMs < until) return entry;
    const { cooldown_until: _cu, retry_after_ms: _ra, ...rest } = entry;
    return { ...rest, status: "ok" };
  }

  private buildProviderHealthEntry(
    provider: string,
    cls: ProviderHealthClassification,
    diagnostic: string | undefined,
    nowMs: number,
    workspace?: string,
  ): ProviderHealthEntry {
    const retry = clampRetryAfterMs(cls.retry_after_ms);
    let cooldownUntil: string | undefined;
    if (retry !== null && (cls.kind === "free_limit" || cls.kind === "quota")) {
      try {
        cooldownUntil = new Date(nowMs + retry).toISOString();
      } catch {
        cooldownUntil = undefined;
      }
      if (cooldownUntil && Number.isNaN(Date.parse(cooldownUntil))) cooldownUntil = undefined;
    }
    return {
      provider: provider.trim(),
      status: cls.kind === "auth" ? "auth_error" : cls.kind === "free_limit" || cls.kind === "quota" ? "cooldown" : "unknown",
      kind: cls.kind,
      ...(cls.status !== null ? { http_status: cls.status } : {}),
      ...(retry !== null ? { retry_after_ms: retry } : {}),
      ...(cooldownUntil ? { cooldown_until: cooldownUntil } : {}),
      last_seen_at: new Date(nowMs).toISOString(),
      ...(diagnostic ? { last_error: redactSecrets(String(diagnostic)).slice(0, 300) } : {}),
      ...(workspace ? { workspace: canonicalPath(workspace) } : {}),
    };
  }

  recordProviderHealth(
    provider: string,
    classification: ProviderHealthClassification | string,
    diagnostic?: string,
    nowMs = Date.now(),
    workspace?: string,
    pinnedScope?: string,
  ): ProviderHealthEntry | null {
    if (!provider || !provider.trim()) return null;
    const cls: ProviderHealthClassification | null =
      typeof classification === "string" ? classifyProviderIdleError(classification) : classification;
    if (!cls) return null;
    const providerName = provider.trim();
    // Pin the immutable scope at record time; reads never recompute it.
    const scope = this.providerHealthScopeForRecord(workspace, pinnedScope);
    const key = this.providerHealthKey(providerName, workspace, scope);
    const existing = this.providerHealth.get(key)?.entry;
    // Newer observations supersede older ones; stale (earlier) observations never overwrite.
    if (existing?.last_seen_at) {
      const existingMs = Date.parse(existing.last_seen_at);
      if (!Number.isNaN(existingMs) && existingMs > nowMs) return { ...existing };
    }
    const clampedCls: ProviderHealthClassification = {
      ...cls,
      retry_after_ms: clampRetryAfterMs(cls.retry_after_ms),
    };
    const entry = this.buildProviderHealthEntry(providerName, clampedCls, diagnostic, nowMs, workspace);
    this.providerHealth.set(key, { scope, entry });
    return entry;
  }

  /** Clears provider health to healthy after a successful call/session on that provider. */
  recordProviderSuccess(provider: string, workspace?: string, nowMs = Date.now(), pinnedScope?: string): ProviderHealthEntry | null {
    if (!provider || !provider.trim()) return null;
    const providerName = provider.trim();
    const scope = this.providerHealthScopeForRecord(workspace, pinnedScope);
    const key = this.providerHealthKey(providerName, workspace, scope);
    const existing = this.providerHealth.get(key)?.entry;
    if (existing?.last_seen_at) {
      const existingMs = Date.parse(existing.last_seen_at);
      if (!Number.isNaN(existingMs) && existingMs > nowMs) return { ...existing };
    }
    const entry: ProviderHealthEntry = {
      provider: providerName,
      status: "ok",
      last_seen_at: new Date(nowMs).toISOString(),
      ...(workspace ? { workspace: canonicalPath(workspace) } : {}),
    };
    this.providerHealth.set(key, { scope, entry });
    // Also clear any unscoped/shared entry for the same provider when no workspace was given is covered by key;
    // when workspace-scoped, clear matching provider entries in other scopes only if they are older? No: keep isolation.
    return entry;
  }

  /**
   * Merged provider health: live observations plus a scan of persisted task
   * idle errors. Cooldowns expire dynamically at `cooldown_until`; newer task
   * observations supersede older ones. When `workspace` is given, only entries
   * for that workspace are returned (cross-workspace `last_error` never leaks);
   * unscoped in-memory entries are included only when workspace is omitted.
   */
  getProviderHealth(workspace?: string, nowMs = Date.now()): Record<string, ProviderHealthEntry> {
    const out: Record<string, ProviderHealthEntry> = {};
    const outSeenMs = new Map<string, number>();
    const callerKey = providerHealthScopeKey(workspace);
    const consider = (entry: ProviderHealthEntry) => {
      const expired = this.expireProviderHealthEntry(entry, nowMs);
      const seenMs = expired.last_seen_at ? Date.parse(expired.last_seen_at) : NaN;
      const prevMs = outSeenMs.get(expired.provider);
      if (prevMs !== undefined && !Number.isNaN(seenMs) && !Number.isNaN(prevMs) && seenMs < prevMs) {
        return;
      }
      // NEVER emit raw host workspace paths in public provider_health output.
      const { workspace: _ws, ...publicEntry } = expired;
      out[expired.provider] = { ...publicEntry };
      outSeenMs.set(expired.provider, Number.isNaN(seenMs) ? -Infinity : seenMs);
    };
    for (const [mapKey, stored] of this.providerHealth.entries()) {
      if (callerKey) {
        // Scoped caller: ONLY entries whose immutable pinned scope (recorded
        // at record time, keyed <pinnedScope>\0<provider>) positively matches
        // this workspace authority. NEVER recompute scope from entry.workspace
        // on read (a deleted nested repo would otherwise inherit its parent).
        if (!stored.scope || stored.scope !== callerKey) continue;
      }
      const entry = stored.entry;
      const expired = this.expireProviderHealthEntry(entry, nowMs);
      // Persist expiry back under the SAME mapKey/pinned scope so a stuck
      // cooldown is cleared, not recomputed forever.
      if (expired !== entry) {
        if (this.providerHealth.get(mapKey)?.entry === entry) {
          this.providerHealth.set(mapKey, { scope: stored.scope, entry: expired });
        }
      }
      consider(expired);
    }
    // Persisted scan in chronological order so a newer completed task on the
    // same provider supersedes/recovers an older 401/429 error. Only
    // structured provider idle errors may poison health (a failing test named
    // authentication.test.mjs / quota.test.mjs must not).
    const persisted = [...this.tasks.values()].sort((a, b) => {
      const aMs = a.state.completed_at_ms ?? a.state.last_activity_ms ?? 0;
      const bMs = b.state.completed_at_ms ?? b.state.last_activity_ms ?? 0;
      return aMs - bMs;
    });
    for (const task of persisted) {
      const s = task.state;
      const provider = s.model?.providerID;
      if (!provider) continue;
      const taskWorkspace = s.workspace_root ? canonicalPath(s.workspace_root) : undefined;
      // Pinned scope from the task's recorded authority ONLY: git: when
      // git_common_dir is present, else explicitly dir: for non-git tasks.
      // NEVER re-probe git here (a deleted workspace would walk up into an
      // unrelated parent repo and leak health across repos).
      const taskScope = pinnedProviderHealthScopeForState(s);
      if (callerKey && taskScope !== callerKey) continue;
      const seenMs = s.completed_at_ms ?? s.last_activity_ms ?? nowMs;
      if (s.status === "completed") {
        consider({
          provider: provider.trim(),
          status: "ok",
          last_seen_at: new Date(seenMs).toISOString(),
          ...(taskWorkspace ? { workspace: taskWorkspace } : {}),
        });
        continue;
      }
      if (!s.error || !isStructuredProviderIdleError(s.error)) continue;
      const cls = classifyProviderIdleError(s.error);
      if (!cls) continue;
      const entry = this.buildProviderHealthEntry(provider, cls, s.error, seenMs, taskWorkspace);
      consider(entry);
    }
    return out;
  }

  /* ------------------------- M2-3 model catalog ------------------------- */

  /**
   * Fail-closed policy re-check used before any prompt/session mutation:
   * corrupt config or a model outside allowed_models throws a redacted error.
   */
  private assertTaskModelAllowed(
    modelSlug: string,
    preloaded?: BridgeConfigLoadResult,
  ): void {
    const loaded = preloaded ?? loadBridgeConfig(this.stateDir);
    if (loaded.status === "error") {
      throw new Error(
        `Refusing task operation: invalid bridge config at ${loaded.configPathLabel} (${redactSecrets(loaded.error, { replaceHome: true })}). Fix ~/.config/opencode-offload/config.json or activate the "${CONFIGURE_SKILL_NAME}" skill.`,
      );
    }
    if (
      loaded.allowedModels.length > 0 &&
      !isModelAllowed(modelSlug, loaded.allowedModels)
    ) {
      throw new Error(
        redactSecrets(
          `Model "${modelSlug}" is not allowed by allowed_models in ${loaded.configPathLabel} (allowed: ${loaded.allowedModels.join(", ")}). Choose an allowed model or activate the "${CONFIGURE_SKILL_NAME}" skill to update ~/.config/opencode-offload/config.json.`,
          { replaceHome: true },
        ),
      );
    }
  }

  private buildCatalogPayload(
    rawModels: SafeModel[],
    includeAll: boolean,
    extras: Record<string, unknown>,
  ): Record<string, unknown> {
    // Reload config on EVERY return so edits to config.json take effect
    // immediately even with a warm model-catalog cache (no refresh required).
    const loaded = loadBridgeConfig(this.stateDir);
    if (loaded.status === "error") {
      return {
        models: includeAll
          ? rawModels.map((m) => ({ ...m, allowed: false }))
          : [],
        filtered_by_allowlist: false,
        total_catalog_count: rawModels.length,
        configured: false,
        config_path: loaded.configPathLabel,
        default_model: null,
        allowed_models: [],
        routing_instructions: null,
        config_error: redactSecrets(loaded.error, { replaceHome: true }),
        ...extras,
      };
    }
    const allowedModels = loaded.allowedModels;
    const annotated = rawModels.map((m) => ({
      ...m,
      allowed:
        allowedModels.length === 0 ? true : isCatalogModelAllowed(m.slug, allowedModels),
    }));
    const meta: Record<string, unknown> = {
      configured: loaded.configured,
      config_path: loaded.configPathLabel,
      default_model: loaded.defaultModel,
      allowed_models: allowedModels,
      routing_instructions:
        loaded.routingInstructions !== null
          ? redactSecrets(loaded.routingInstructions, { replaceHome: true })
          : null,
      ...(!loaded.configured ? { setup_hint: UNCONFIGURED_SETUP_HINT } : {}),
    };
    if (allowedModels.length > 0 && !includeAll) {
      return {
        models: annotated.filter((m) => m.allowed),
        filtered_by_allowlist: true,
        total_catalog_count: rawModels.length,
        ...meta,
        ...extras,
      };
    }
    return {
      models: annotated,
      total_catalog_count: rawModels.length,
      ...meta,
      ...extras,
    };
  }

  /**
   * Live `GET /api/model` catalog with a bounded-TTL cache (bypassed by
   * `refresh: true`). Only safe projected fields are exposed; on transient
   * fetch failure with a warm cache, falls back to the cache marked
   * `cached: true` with an explicit `error`.
   */
  async listModels(
    opts: {
      refresh?: boolean;
      include_all?: boolean;
      workspace?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<Record<string, unknown>> {
    const includeAll = opts.include_all === true;
    const makeAbortError = (): Error => {
      const err = new Error("opencode_models aborted by caller");
      err.name = "AbortError";
      return err;
    };
    // Pre-aborted callers must never create the shared fetch promise or
    // invoke the upstream driver (zero upstream calls, no orphan promise
    // that could later reject unhandled).
    if (opts.signal?.aborted) {
      throw makeAbortError();
    }
    await this.loadPersistedTasksIfNeeded();
    const now = Date.now();
    const refresh = opts.refresh === true;
    if (refresh) {
      // Prune expired cooldowns cleanly so refresh never resurrects stale state.
      for (const [k, stored] of [...this.providerHealth.entries()]) {
        const expired = this.expireProviderHealthEntry(stored.entry, now);
        if (expired !== stored.entry) this.providerHealth.set(k, { scope: stored.scope, entry: expired });
      }
    }
    if (
      !refresh &&
      this.modelCatalogCache &&
      this.modelCatalogCache.models.length > 0 &&
      now - this.modelCatalogCache.atMs < MODEL_CATALOG_TTL_MS
    ) {
      return this.buildCatalogPayload(this.modelCatalogCache.models, includeAll, {
        cached: true,
        fetched_at: new Date(this.modelCatalogCache.atMs).toISOString(),
        cache_ttl_ms: MODEL_CATALOG_TTL_MS,
        provider_health: this.getProviderHealth(opts.workspace),
      });
    }
    if (opts.signal?.aborted) {
      throw makeAbortError();
    }
    if (!this.modelCatalogPromise) {
      // Shared fetch + cold-empty retry run independently of any individual
      // caller's signal (aborted only on daemon shutdown), so one caller
      // aborting during the retry sleep never poisons concurrent callers.
      const sharedSignal = this.modelCatalogAbort.signal;
      this.modelCatalogPromise = (async (): Promise<SafeModel[]> => {
        const listModelsFn = (this.client as Partial<OpenCodeClient>).listModels;
        if (typeof listModelsFn !== "function") {
          throw new Error("opencode_models unsupported: driver client cannot list models");
        }
        let models = projectModelCatalog(await listModelsFn.call(this.client, { signal: sharedSignal }));
        // Cold-empty wart: a live 200 with [] right after idle must never be
        // cached. Wait briefly (shared-signal abortable) and retry once.
        if (models.length === 0 && !sharedSignal.aborted) {
          await new Promise<void>((resolve) => {
            if (this.coldEmptyRetryMs <= 0) return resolve();
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              // Remove the shared-signal listener on the normal path so
              // repeated cold-empty fetches never accumulate listeners.
              sharedSignal.removeEventListener("abort", onAbort);
              resolve();
            }, this.coldEmptyRetryMs);
            // Keep timer ref'd while a cold-empty retry is actively awaited so
            // standalone Node callers do not exit(0) mid-await; tm.shutdown()
            // clears this timer immediately via sharedSignal abort.
            sharedSignal.addEventListener("abort", onAbort, { once: true });
          });
          if (!sharedSignal.aborted) {
            models = projectModelCatalog(await listModelsFn.call(this.client, { signal: sharedSignal }));
          }
        }
        return models;
      })().finally(() => {
        this.modelCatalogPromise = null;
      });
      // Suppress unhandled rejection even if every caller aborts while the
      // daemon-owned fetch/retry is still running and it later rejects.
      this.modelCatalogPromise.catch(() => {});
    }
    const callerSignal = opts.signal;
    let onAbort: (() => void) | undefined;
    let models: SafeModel[];
    try {
      models = await new Promise<SafeModel[]>((resolve, reject) => {
        if (callerSignal) {
          if (callerSignal.aborted) {
            reject(makeAbortError());
            return;
          }
          onAbort = () => reject(makeAbortError());
          callerSignal.addEventListener("abort", onAbort, { once: true });
        }
        this.modelCatalogPromise!.then(resolve, reject);
      });
    } catch (err) {
      // Only a genuine caller abort is rethrown as AbortError; an upstream
      // driver AbortError (callerSignal not aborted) falls through to the
      // warm-cache / structured-error reporting below.
      if (callerSignal?.aborted) {
        throw makeAbortError();
      }
      const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (this.modelCatalogCache && this.modelCatalogCache.models.length > 0) {
        return this.buildCatalogPayload(this.modelCatalogCache.models, includeAll, {
          cached: true,
          fetched_at: new Date(this.modelCatalogCache.atMs).toISOString(),
          cache_ttl_ms: MODEL_CATALOG_TTL_MS,
          provider_health: this.getProviderHealth(opts.workspace),
          error: message,
        });
      }
      return this.buildCatalogPayload([], includeAll, {
        cached: false,
        fetched_at: null,
        cache_ttl_ms: MODEL_CATALOG_TTL_MS,
        provider_health: this.getProviderHealth(opts.workspace),
        error: message,
      });
    } finally {
      if (callerSignal && onAbort) {
        callerSignal.removeEventListener("abort", onAbort);
      }
    }
    try {
      void models;
      const fetchedAt = Date.now();
      if (models.length === 0) {
        // Never poison the cache with an empty catalog.
        if (this.modelCatalogCache && this.modelCatalogCache.models.length > 0) {
          return this.buildCatalogPayload(this.modelCatalogCache.models, includeAll, {
            cached: true,
            fetched_at: new Date(this.modelCatalogCache.atMs).toISOString(),
            cache_ttl_ms: MODEL_CATALOG_TTL_MS,
            provider_health: this.getProviderHealth(opts.workspace),
          });
        }
        return this.buildCatalogPayload([], includeAll, {
          cached: false,
          fetched_at: new Date(fetchedAt).toISOString(),
          cache_ttl_ms: MODEL_CATALOG_TTL_MS,
          provider_health: this.getProviderHealth(opts.workspace),
        });
      }
      this.modelCatalogCache = { atMs: fetchedAt, models };
      return this.buildCatalogPayload(models, includeAll, {
        cached: false,
        fetched_at: new Date(fetchedAt).toISOString(),
        cache_ttl_ms: MODEL_CATALOG_TTL_MS,
        provider_health: this.getProviderHealth(opts.workspace),
      });
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (this.modelCatalogCache && this.modelCatalogCache.models.length > 0) {
        return this.buildCatalogPayload(this.modelCatalogCache.models, includeAll, {
          cached: true,
          fetched_at: new Date(this.modelCatalogCache.atMs).toISOString(),
          cache_ttl_ms: MODEL_CATALOG_TTL_MS,
          provider_health: this.getProviderHealth(opts.workspace),
          error: message,
        });
      }
      return this.buildCatalogPayload([], includeAll, {
        cached: false,
        fetched_at: null,
        cache_ttl_ms: MODEL_CATALOG_TTL_MS,
        provider_health: this.getProviderHealth(opts.workspace),
        error: message,
      });
    }
  }

  /* --------------------------- M2-3 opencode_ask --------------------------- */

  private askAssistantTexts(messages: SessionMessage[]): Array<{ id: string; text: string }> {
    const out: Array<{ id: string; text: string }> = [];
    for (const msg of messages) {
      if (!msg || msg.type !== "assistant" || !Array.isArray(msg.content)) continue;
      const texts = msg.content
        .filter((p) => p?.type === "text" && typeof p.text === "string" && p.text.trim())
        .map((p) => p.text!.trim());
      if (texts.length > 0) out.push({ id: typeof msg.id === "string" ? msg.id : "", text: texts.join("\n\n") });
    }
    return out;
  }

  private async askCleanupDisposable(
    sessionId: string,
    opts: { deadlineAbsMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    // NEVER pass the caller signal (or the ask deadline) into cleanup: each
    // step gets its own independent bounded timeout so interrupt -> archive ->
    // delete ALWAYS runs even after caller abort or deadline expiry. The
    // `signal`/`deadlineAbsMs` opts are accepted for call-site compatibility
    // but deliberately ignored here.
    void opts;
    const interruptMs = 3000;
    try {
      await raceWithTimeout(
        this.client.interrupt(sessionId, { signal: AbortSignal.timeout(interruptMs) } as never),
        interruptMs,
        "interrupt",
      );
    } catch {
      // best-effort: proceed regardless so the disposable is never leaked
    }
    const archiveMs = 2000;
    const archiveFn = (this.client as Partial<OpenCodeClient>).archiveSession;
    if (typeof archiveFn === "function") {
      try {
        await raceWithTimeout(
          (archiveFn as (id: string, o?: { signal?: AbortSignal }) => Promise<void>).call(
            this.client, sessionId,
            { signal: AbortSignal.timeout(archiveMs) },
          ),
          archiveMs,
          "archiveSession",
        );
      } catch { /* best-effort */ }
    }
    const deleteMs = 2000;
    try {
      await raceWithTimeout(
        this.client.deleteSession(sessionId, {
          signal: AbortSignal.timeout(deleteMs),
        } as never),
        deleteMs,
        "deleteSession",
      );
    } catch { /* best-effort */ }
  }

  private buildAskFallbackExcerpt(task: RuntimeTask): string {
    const s = task.state;
    const parts: string[] = [];
    parts.push(`Goal: ${s.goal ?? ""}`);
    if (s.last_summary) parts.push(`Summary: ${s.last_summary}`);
    if (s.error) parts.push(`Error: ${s.error}`);
    try {
      const output = this.readArtifactFull(s.task_id, "output");
      if (output) parts.push(`Output excerpt:\n${output}`);
    } catch {
      // Output artifact may not exist yet for running tasks; goal/summary suffice.
    }
    const redacted = redactSecrets(parts.join("\n\n")) as string;
    return redacted.length > ASK_FALLBACK_EXCERPT_MAX_CHARS
      ? `${redacted.slice(0, ASK_FALLBACK_EXCERPT_MAX_CHARS - 12).trimEnd()} [truncated]`
      : redacted;
  }

  /**
   * Waits for a NEW assistant reply on a disposable ask session. Messages are
   * newest-first (desc): the newest fresh message is index 0. Escalation is
   * checked BEFORE returning text as ok. Bounded by absolute deadline.
   */
  private async askWaitForAnswer(
    sessionId: string,
    baselineIds: Set<string>,
    baselineLatestText: string,
    deadlineAbsMs: number,
    opts: { baselineIdleError?: string; baselineIdleIds?: Set<string>; baselineCaptured?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ text?: string; timeout?: boolean; error?: string }> {
    if (opts.signal?.aborted) return { timeout: true };
    // Backward compat: a small value is a duration (legacy signature), a large value is an absolute deadline.
    const deadlineAbsMsNorm = deadlineAbsMs > 1e11 ? deadlineAbsMs : Date.now() + Math.max(1, Math.floor(deadlineAbsMs));
    const baselineCaptured = opts.baselineCaptured ?? baselineIds.size > 0;
    const hasBaselineIds = baselineIds.size > 0;
    const remaining = () => deadlineAbsMsNorm - Date.now();
    const sig = (boundMs?: number) => {
      const ms = Math.max(1, Math.min(remaining(), boundMs ?? remaining()));
      return combineAbortSignals([opts.signal, AbortSignal.timeout(ms)]);
    };
    const latestIdle = (messages: SessionMessage[]): { id: string; text: string } | undefined => {
      for (const msg of messages) {
        if (!msg || msg.type !== "idle") continue;
        const text = extractLatestIdleError([msg]);
        if (!text) continue;
        return { id: typeof msg.id === "string" ? msg.id : "", text };
      }
      return undefined;
    };
    const pollSleep = async (): Promise<boolean> => {
      if (remaining() <= 0) return false;
      if (opts.signal?.aborted) return false;
      await sleep(Math.min(ASK_POLL_INTERVAL_MS, Math.max(5, remaining())));
      return true;
    };
    for (;;) {
      if (opts.signal?.aborted) return { timeout: true };
      if (remaining() <= 0) return { timeout: true };
      // Fetch messages BEFORE listActive so active state is verified AFTER
      // observing any new text (an intermediate preamble emitted right before
      // a readonly tool call must not return as ok while still active).
      let recent: SessionMessage[];
      try {
        recent = await raceWithTimeout(
          this.client.listRecentMessagesDesc(sessionId, 50, undefined, { signal: sig() } as never),
          Math.max(1, remaining()),
          "listRecentMessagesDesc",
        );
      } catch {
        if (opts.signal?.aborted) return { timeout: true };
        if (!(await pollSleep())) return { timeout: true };
        continue;
      }
      if (opts.signal?.aborted) return { timeout: true };
      if (remaining() <= 0) return { timeout: true };
      const texts = this.askAssistantTexts(recent);
      let newText: string | undefined;
      {
        const fresh = texts.filter((t) => t.id && !baselineIds.has(t.id));
        if (fresh.length > 0) newText = fresh[0]!.text;
        else if (!hasBaselineIds && texts.length > 0 && texts[0]!.text !== baselineLatestText) newText = texts[0]!.text;
        else if (baselineCaptured && !hasBaselineIds && texts.length > 0 && texts[0]!.text !== baselineLatestText) newText = texts[0]!.text;
      }
      // Pending escalations/forms: NEVER treat a throw as "none pending".
      let pendingEscalation = false;
      let pendingUnknown = false;
      try {
        const [perms, forms] = await Promise.all([
          raceWithTimeout(this.client.listPendingPermissions(sessionId, { signal: sig() } as never), Math.max(1, remaining()), "listPendingPermissions"),
          raceWithTimeout(this.client.listPendingForms(sessionId, { signal: sig() } as never), Math.max(1, remaining()), "listPendingForms"),
        ]);
        pendingEscalation = (perms?.length ?? 0) > 0 || (forms?.length ?? 0) > 0;
      } catch {
        pendingUnknown = true;
      }
      // Any detected escalation immediately errors (no recentOk/active gating).
      if (pendingEscalation) {
        return { error: "ask session raised a pending permission/form escalation despite readonly denies" };
      }
      if (pendingUnknown) {
        if (!(await pollSleep())) return { timeout: true };
        continue;
      }
      // Active check AFTER messages: a throw is unknown, never false.
      let active = false;
      try {
        const activeMap = await raceWithTimeout(
          this.client.listActive({ signal: sig() } as never),
          Math.max(1, remaining()),
          "listActive",
        );
        active = Object.prototype.hasOwnProperty.call(activeMap ?? {}, sessionId);
      } catch {
        if (opts.signal?.aborted) return { timeout: true };
        if (!(await pollSleep())) return { timeout: true };
        continue;
      }
      if (opts.signal?.aborted) return { timeout: true };
      if (remaining() <= 0) return { timeout: true };
      if (active) {
        if (!(await pollSleep())) return { timeout: true };
        continue;
      }
      // Settled (!active, active positively verified): fresh idle errors fail
      // fast by MESSAGE ID, so a new idle error with identical text (e.g. a
      // repeated 401) cannot spin to the deadline.
      const idle = latestIdle(recent);
      if (idle) {
        const baselineIdleIds = opts.baselineIdleIds;
        const isFreshIdle = idle.id
          ? !(baselineIdleIds ? baselineIdleIds.has(idle.id) : baselineIds.has(idle.id))
          : idle.text !== opts.baselineIdleError;
        if (isFreshIdle) return { error: idle.text };
      }
      if (newText) {
        return { text: newText };
      }
      if (!(await pollSleep())) return { timeout: true };
    }
  }

  async askQuestion(
    taskId: string,
    question: string,
    opts: { deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.trackActiveOperation(() => this.askQuestionInner(taskId, question, opts));
  }

  private async askQuestionInner(
    taskId: string,
    question: string,
    opts: { deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    assertSafeTaskId(taskId);
    if (typeof question !== "string" || !question.trim()) {
      throw new Error("question is required and must not be empty");
    }
    // Redact outbound question BEFORE bounded-length validation and prompt injection.
    const redactedQuestion = redactSecrets(question) as string;
    if (!redactedQuestion.trim()) {
      throw new Error("question is required and must not be empty");
    }
    if (redactedQuestion.length > ASK_QUESTION_MAX_CHARS) {
      throw new Error(
        `question exceeds the ${ASK_QUESTION_MAX_CHARS} character limit; over-cap questions are rejected, not truncated`,
      );
    }
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    const s = task.state;
    if (!s.session_id) {
      throw new Error(`Task "${taskId}" has no OpenCode session to ask`);
    }
    this.assertTaskModelAllowed(s.model_slug);
    const timeoutMs = Math.min(
      ASK_DEADLINE_MS,
      Math.max(1, Math.floor(opts.deadlineMs ?? ASK_DEADLINE_MS)),
    );
    const deadlineAbsMs = Date.now() + timeoutMs;
    const remainingMs = () => deadlineAbsMs - Date.now();
    const callerSignal = opts.signal;
    const sigFor = (boundMs?: number) => {
      const rem = remainingMs();
      const ms = Math.max(1, Math.min(rem, boundMs ?? rem));
      return combineAbortSignals([callerSignal, AbortSignal.timeout(ms)]) ?? AbortSignal.timeout(ms);
    };
    const bounded = async <T>(label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const rem = remainingMs();
      if (rem <= 0 || callerSignal?.aborted) throw new Error(`${label} timed out before start (ask deadline)`);
      return raceWithTimeout(fn(sigFor(rem)), Math.max(1, rem), label);
    };
    const permissions = compileAskPermissions(s.forbidden_globs ?? normalizeGlobs());
    const promptText = [
      "Answer the orchestrator's question concisely (at most 200 words) using the context already in this conversation.",
      "You are in a read-only Q&A fork: do not edit/write files, run shell commands, spawn subagents, or call bridge/Code Mode tools. Reply with the answer only.",
      `Question: ${redactedQuestion.trim()}`,
    ].join("\n\n");

    const settleOnDisposable = async (
      disposableId: string,
      mode: "fork" | "fresh-readonly-fallback",
      prompt: string,
    ): Promise<Record<string, unknown>> => {
      const errResult = (message: string, status: "error" | "timeout" = "error"): Record<string, unknown> => ({
        task_id: taskId,
        mode,
        opencode_ask_mode: mode,
        status,
        answer: "",
        truncated: false,
        ...(status === "timeout" ? { timed_out: true } : {}),
        untrusted: true,
        error: redactSecrets(message).slice(0, 300),
        ask_session_id: disposableId,
      });
      // Fail-closed baseline: retry once; never treat failure as empty for forks.
      let baseline: SessionMessage[] | null = null;
      let baselineError: string | undefined;
      for (let attempt = 0; attempt < 2 && baseline === null; attempt++) {
        try {
          baseline = await bounded("baseline listRecentMessagesDesc", (signal) =>
            this.client.listRecentMessagesDesc(disposableId, 50, undefined, { signal } as never),
          );
        } catch (err) {
          baselineError = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
          baseline = null;
          if (remainingMs() <= 0) break;
        }
      }
      if (baseline === null) {
        return errResult(
          remainingMs() <= 0
            ? `opencode_ask timed out after ${timeoutMs}ms`
            : `baseline capture failed before prompt (fail closed): ${baselineError ?? "unknown"}`,
          remainingMs() <= 0 ? "timeout" : "error",
        );
      }
      const baselineIds = new Set(baseline.map((m) => (typeof m.id === "string" ? m.id : "")).filter(Boolean));
      const baselineTexts = this.askAssistantTexts(baseline);
      const baselineLatestText = baselineTexts.length > 0 ? baselineTexts[0]!.text : "";
      const baselineIdleError = extractLatestIdleError(baseline);
      const baselineIdleIds = new Set(
        baseline.filter((m) => m?.type === "idle" && typeof m.id === "string" && m.id).map((m) => m.id as string),
      );
      try {
        await bounded("prompt", (signal) => this.client.prompt(disposableId, prompt, "steer", { signal } as never));
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
        this.recordProviderHealth(s.model?.providerID ?? "", message, message, Date.now(), s.workspace_root, pinnedProviderHealthScopeForState(s));
        return errResult(remainingMs() <= 0 ? `opencode_ask timed out after ${timeoutMs}ms` : message, remainingMs() <= 0 ? "timeout" : "error");
      }
      const outcome = await this.askWaitForAnswer(disposableId, baselineIds, baselineLatestText, deadlineAbsMs, {
        baselineIdleError,
        baselineIdleIds,
        baselineCaptured: true,
        signal: callerSignal,
      });
      if (outcome.timeout) {
        return errResult(`opencode_ask timed out after ${timeoutMs}ms`, "timeout");
      }
      if (outcome.error || !outcome.text) {
        const message = redactSecrets(outcome.error ?? "ask session produced no answer").slice(0, 300);
        this.recordProviderHealth(s.model?.providerID ?? "", message, message, Date.now(), s.workspace_root, pinnedProviderHealthScopeForState(s));
        return errResult(message);
      }
      this.recordProviderSuccess(s.model?.providerID ?? "", s.workspace_root, Date.now(), pinnedProviderHealthScopeForState(s));
      const redacted = redactSecrets(outcome.text.trim()) as string;
      const capped = capAskAnswer(redacted);
      return {
        task_id: taskId,
        mode,
        opencode_ask_mode: mode,
        status: "ok",
        answer: capped.answer,
        truncated: capped.truncated,
        untrusted: true,
        ask_session_id: disposableId,
      };
    };

    let caps: DriverCaps | null = null;
    try {
      caps = await bounded("getDriverCaps", async () => this.getDriverCaps());
    } catch {
      caps = null;
    }
    const forkSupported =
      Boolean(caps?.fork) &&
      Boolean(caps?.sessionPatchPermissions) &&
      typeof (this.client as Partial<OpenCodeClient>).forkSession === "function";

    let forkReason: string | undefined;
    if (forkSupported && remainingMs() > 0) {
      let forkId: string | undefined;
      try {
        const forked = await bounded("forkSession", (signal) =>
          this.client.forkSession(s.session_id, { signal } as never),
        );
        forkId = forked.id;
      } catch (err) {
        forkReason = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200);
      }
      if (forkId) {
        try {
          await bounded("patchSessionPermissions", (signal) =>
            this.client.patchSessionPermissions(forkId!, permissions, { signal } as never),
          );
        } catch (err) {
          const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
          await this.askCleanupDisposable(forkId, { deadlineAbsMs }).catch(() => undefined);
          return {
            task_id: taskId,
            mode: "fork",
            opencode_ask_mode: "fork",
            status: remainingMs() <= 0 ? "timeout" : "error",
            ...(remainingMs() <= 0 ? { timed_out: true } : {}),
            answer: "",
            truncated: false,
            untrusted: true,
            error: `fork permission patch failed before prompt (fail closed): ${message}`,
            ask_session_id: forkId,
          };
        }
        try {
          return await settleOnDisposable(forkId, "fork", promptText);
        } finally {
          await this.askCleanupDisposable(forkId, { deadlineAbsMs }).catch(() => undefined);
        }
      }
    }
    if (remainingMs() <= 0 || callerSignal?.aborted) {
      return {
        task_id: taskId,
        mode: "fork",
        opencode_ask_mode: "fork",
        status: "timeout",
        answer: "",
        truncated: false,
        timed_out: true,
        untrusted: true,
        error: `opencode_ask timed out after ${timeoutMs}ms${forkReason ? ` (fork: ${forkReason})` : ""}`,
      };
    }

    // Caller abort during forkSession must never create a fallback session.
    if (callerSignal?.aborted) {
      return {
        task_id: taskId,
        mode: "fork",
        opencode_ask_mode: "fork",
        status: "timeout",
        answer: "",
        truncated: false,
        timed_out: true,
        untrusted: true,
        error: `opencode_ask timed out after ${timeoutMs}ms (caller aborted)`,
      };
    }
    const excerpt = this.buildAskFallbackExcerpt(task);
    const fallbackPrompt = [
      "Answer the orchestrator's question concisely (at most 200 words) using only the excerpt below.",
      "You are in a read-only Q&A session: do not edit/write files, run shell commands, spawn subagents, or call bridge/Code Mode tools. Reply with the answer only.",
      `Excerpt:\n${excerpt}`,
      `Question: ${redactedQuestion.trim()}`,
      ...(forkReason ? [`(fork unavailable: ${forkReason})`] : []),
    ].join("\n\n");
    let freshId: string | undefined;
    let createdSession: Awaited<ReturnType<OpenCodeClient["createSession"]>> | undefined;
    try {
      const created = await bounded("createSession", (signal) =>
        this.client.createSession({
          directory: s.working_dir,
          title: `offload-ask:${taskId}`,
          agent: "build",
          model: s.model,
          permissions,
          taskId,
        }, { signal } as never),
      );
      createdSession = created;
      freshId = created.id;
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
      return {
        task_id: taskId,
        mode: "fresh-readonly-fallback",
        opencode_ask_mode: "fresh-readonly-fallback",
        status: remainingMs() <= 0 ? "timeout" : "error",
        ...(remainingMs() <= 0 ? { timed_out: true } : {}),
        answer: "",
        truncated: false,
        untrusted: true,
        error: `fresh-readonly fallback session failed${forkReason ? ` (fork: ${forkReason})` : ""}: ${message}`,
      };
    }
    const freshFailClosed = async (message: string): Promise<Record<string, unknown>> => {
      await this.askCleanupDisposable(freshId!, { deadlineAbsMs }).catch(() => undefined);
      const timedOut = remainingMs() <= 0 || Boolean(callerSignal?.aborted);
      return {
        task_id: taskId,
        mode: "fresh-readonly-fallback",
        opencode_ask_mode: "fresh-readonly-fallback",
        status: timedOut ? "timeout" : "error",
        ...(timedOut ? { timed_out: true } : {}),
        answer: "",
        truncated: false,
        untrusted: true,
        error: message,
        ask_session_id: freshId,
      };
    };
    if (caps?.sessionPatchPermissions) {
      try {
        await bounded("patchSessionPermissions", (signal) =>
          this.client.patchSessionPermissions(freshId!, permissions, { signal } as never),
        );
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
        return freshFailClosed(
          remainingMs() <= 0 || callerSignal?.aborted
            ? `opencode_ask timed out after ${timeoutMs}ms`
            : `fallback permission patch failed before prompt (fail closed): ${message}`,
        );
      }
    } else {
      // sessionPatchPermissions unsupported: the create-time permissions on
      // the returned session must already deny every ask-denied action
      // (last-match on resource "*"); verify instead of patching/failing.
      if (remainingMs() <= 0 || callerSignal?.aborted) {
        return freshFailClosed(`opencode_ask timed out after ${timeoutMs}ms`);
      }
      const createdPerms = Array.isArray(createdSession?.permissions) ? createdSession.permissions : [];
      const effectiveEffect = (action: string): string | undefined => {
        let effect: string | undefined;
        for (const r of createdPerms as Array<{ action?: unknown; resource?: unknown; effect?: unknown }>) {
          const a = typeof r?.action === "string" ? r.action : "";
          const res = typeof r?.resource === "string" ? r.resource : "";
          if ((a === action || a === "*") && (res === "*" || globMatches(res, "*"))) {
            effect = typeof r.effect === "string" ? r.effect : undefined;
          }
        }
        return effect;
      };
      const unverified = ASK_DENIED_PERMISSION_ACTIONS.filter((action) => effectiveEffect(action) !== "deny");
      if (createdPerms.length === 0 || unverified.length > 0) {
        return freshFailClosed(
          `fallback session permissions could not be verified (fail closed): createSession permissions do not deny: ${unverified.join(", ") || "none present"}`,
        );
      }
    }
    try {
      return await settleOnDisposable(freshId, "fresh-readonly-fallback", fallbackPrompt);
    } finally {
      await this.askCleanupDisposable(freshId, { deadlineAbsMs }).catch(() => undefined);
    }
  }

  private applyClientMcpDegradation(caps: DriverCaps): DriverCaps {
    if (!this.clientMcp?.isDegraded()) {
      return caps;
    }
    if (caps.caps_degraded.includes("client_mcp")) {
      return { ...caps, conservative_mode: true };
    }
    return {
      ...caps,
      conservative_mode: true,
      caps_degraded: [...caps.caps_degraded, "client_mcp"],
    };
  }

  /**
   * B4/NB11: sync a single task's `caps_degraded` from its own Location's
   * degradation state (never another Location's transient failure).
   */
  /** Synchronous best-known base-probe support (cached/override caps). */
  private baseReverseMcpSupported(): boolean {
    if (this.driverCapsOverride && typeof this.driverCapsOverride !== "function") {
      return Boolean(this.driverCapsOverride.reverseMcp);
    }
    return Boolean(this.capsCache?.caps.reverseMcp);
  }

  private locationActivelyAttached(location: string): boolean {
    return this.clientMcp?.getLocationSnapshot(location)?.attached === true;
  }

  private applyClientMcpDegradationToTask(task: RuntimeTask): boolean {
    if (!this.clientMcp) return false;
    // B1: terminal tasks keep their persisted degradation forever; never
    // mutate historical state.json/live-status.md for later tasks.
    if (TERMINAL_STATUSES.has(task.state.status)) return false;
    const location = task.clientMcpLeaseLocation ?? task.state.working_dir;
    const degraded = this.clientMcp.isLocationDegraded(location);
    const s = task.state;
    const current = s.caps_degraded ?? [];
    const has = current.includes("client_mcp");
    if (degraded && !has) {
      s.caps_degraded = [...current, "client_mcp"];
      s.conservative_mode = true;
      return true;
    }
    // B1: clear only on positive evidence (base probe supports reverseMcp
    // AND the Location is actively attached), never merely because the
    // connection entry is absent after a lease release/restart.
    if (
      !degraded &&
      has &&
      this.baseReverseMcpSupported() &&
      this.locationActivelyAttached(location)
    ) {
      const next = current.filter((reason) => reason !== "client_mcp");
      s.caps_degraded = next;
      if (next.length === 0) {
        s.conservative_mode = false;
      }
      return true;
    }
    return false;
  }

  private applyClientMcpDegradationToTasks(): void {
    for (const task of this.tasks.values()) {
      if (!this.applyClientMcpDegradationToTask(task)) {
        continue;
      }
      try {
        this.persistState(task);
      } catch {
        // best effort status propagation
      }
    }
  }

  private effectiveCapsForState(s: PersistedTaskState): {
    conservative_mode?: boolean;
    caps_degraded?: string[];
  } {
    const hasPersisted = s.conservative_mode !== undefined || s.caps_degraded !== undefined;
    // B1: terminal tasks return persisted caps unchanged forever.
    if (TERMINAL_STATUSES.has(s.status)) {
      if (!hasPersisted) return {};
      return {
        conservative_mode: Boolean(s.conservative_mode),
        caps_degraded: [...(s.caps_degraded ?? [])],
      };
    }
    const clientMcpDegraded = Boolean(
      this.clientMcp?.isLocationDegraded(s.working_dir),
    );
    const persisted = [...(s.caps_degraded ?? [])];
    const persistedClientMcp = persisted.includes("client_mcp");
    // B1: only positive evidence (base probe + actively attached) clears a
    // persisted client_mcp degradation on non-terminal tasks.
    const mayClearClientMcp =
      !clientMcpDegraded &&
      this.baseReverseMcpSupported() &&
      this.locationActivelyAttached(s.working_dir);
    let degraded = persisted;
    if (clientMcpDegraded) {
      if (!degraded.includes("client_mcp")) {
        degraded = [...degraded, "client_mcp"];
      }
    } else if (persistedClientMcp && mayClearClientMcp) {
      degraded = degraded.filter((reason) => reason !== "client_mcp");
    }
    if (!hasPersisted && degraded.length === 0) {
      return {};
    }
    let conservative = Boolean(s.conservative_mode) || clientMcpDegraded;
    if (!clientMcpDegraded && persistedClientMcp && degraded.length === 0) {
      conservative = false;
    }
    return {
      conservative_mode: conservative,
      caps_degraded: degraded,
    };
  }

  private async getBaseDriverCaps(force = false): Promise<DriverCaps> {
    if (this.driverCapsOverride) {
      return typeof this.driverCapsOverride === "function"
        ? this.driverCapsOverride()
        : this.driverCapsOverride;
    }
    const { version, identity } = this.serviceIdentity();
    if (
      !force &&
      this.capsCache &&
      this.capsCache.expiresAtMs > Date.now() &&
      this.capsCache.serviceIdentity === identity
    ) {
      return this.capsCache.caps;
    }
    if (this.capsProbePromise) {
      return this.capsProbePromise;
    }
    const probe = (async (): Promise<DriverCaps> => {
      let caps: DriverCaps;
      let probeFailed = false;
      const fetchProbe = (this.client as Partial<OpenCodeClient>).fetchOpenApiProbe;
      const fetchPaths = (this.client as Partial<OpenCodeClient>).fetchOpenApiPaths;
      if (typeof fetchProbe === "function") {
        try {
          const probeResult = await withTimeout(
            fetchProbe.call(this.client),
            this.driverCapsProbeTimeoutMs,
          );
          probeFailed = probeResult === null || probeResult === undefined;
          caps = deriveDriverCaps(version, probeResult ?? null);
        } catch {
          probeFailed = true;
          caps = deriveDriverCaps(version, null);
        }
      } else if (typeof fetchPaths === "function") {
        try {
          const paths = await withTimeout(
            fetchPaths.call(this.client),
            this.driverCapsProbeTimeoutMs,
          );
          probeFailed = paths === null || paths === undefined;
          caps = deriveDriverCaps(version, paths ?? null);
        } catch {
          probeFailed = true;
          caps = deriveDriverCaps(version, null);
        }
      } else {
        // Legacy/fake clients without a probe method: assume the full
        // stable path set for in-range versions (preserves pre-probe behavior).
        const fullPaths = new Set([
          "/api/worktree",
          "/api/session/{sessionID}/diff",
          "/api/session/{sessionID}/synthetic",
          "/api/experimental/session/{sessionID}/instructions/entries/{key}",
          "/api/experimental/client-mcp",
          "/api/experimental/client-mcp/token",
          "/api/session/{sessionID}/prompt",
          "/api/session/{sessionID}/fork",
          "/api/session/{sessionID}/revert",
          "/api/session/{sessionID}",
        ]);
        caps = deriveDriverCaps(version === "unknown" ? "2.5.1" : version, fullPaths);
        if (version === "unknown") {
          caps.caps_degraded = [...new Set(["version_out_of_range", ...caps.caps_degraded])];
          caps.conservative_mode = true;
        }
      }
      // B2: never negative-cache a failed probe for the full TTL; a transient
      // /openapi.json outage must not defeat client-mcp reconnect backoff.
      if (!probeFailed) {
        this.capsCache = {
          caps,
          expiresAtMs: Date.now() + DRIVER_CAPS_OPENAPI_TTL_MS,
          serviceIdentity: identity,
        };
      }
      return caps;
    })();
    this.capsProbePromise = probe;
    try {
      return await probe;
    } finally {
      if (this.capsProbePromise === probe) this.capsProbePromise = null;
    }
  }

  private startLiveStatusTimer(): void {
    if (this.liveStatusTimer || this.liveStatusIntervalMs <= 0) return;
    this.liveStatusTimer = setInterval(() => {
      for (const task of this.tasks.values()) {
        if (!TERMINAL_STATUSES.has(task.state.status)) {
          this.writeLiveStatusSnapshot(task);
        }
      }
    }, this.liveStatusIntervalMs);
    this.liveStatusTimer.unref();
  }

  /** Atomically write the redacted live-status.md snapshot for a task. */
  writeLiveStatusSnapshot(task: RuntimeTask): void {
    try {
      const s = task.state;
      const artifactRoot = this.artifactRootForState(s);
      // BLOCKER 2: never resurrect a deleted workspace/artifact root.
      if (!this.isArtifactRootPresent(artifactRoot)) return;
      // BLOCKER 1: reject symlinked components BEFORE mkdir.
      assertArtifactPathSafeComponents(artifactRoot, s.task_id);
      const dir = this.getTaskDir(s.workspace_root, s.task_id);
      fs.mkdirSync(dir, { recursive: true });
      const lines = [
        `# Live status — ${s.task_id}`,
        ``,
        `- status: ${s.status}`,
        `- task_id: ${s.task_id}`,
        `- session_id: ${s.session_id}`,
        `- isolation: ${s.isolation}`,
        `- model: ${s.model_slug}`,
        `- detached: ${Boolean(s.detached)}`,
        `- branch: ${s.branch ?? ""}`,
        `- pending_escalation_count: ${task.escalations.size}`,
        `- escalation_count: ${s.escalation_count ?? 0}`,
        `- max_escalations: ${s.max_escalations === null ? "null (unbounded)" : String((s.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : s.max_escalations))}`,
        `- conservative_mode: ${Boolean(s.conservative_mode)}`,
        `- caps_degraded: ${s.caps_degraded && s.caps_degraded.length > 0 ? s.caps_degraded.join(", ") : "none"}`,
        `- working_dir: ${s.working_dir}`,
        `- updated_at: ${new Date().toISOString()}`,
        ...(s.checkpoints && s.checkpoints.length > 0
          ? [
              ``,
              `## Checkpoints (worker-reported, untrusted data)`,
              ``,
              ...s.checkpoints
                .slice(-10)
                .map(
                  (c) =>
                    `- [${c.ts}] ${c.name}: ${truncateText(sanitizeLiveStatusInline(c.summary), 300)}`,
                ),
            ]
          : []),
        ...(s.tickets && s.tickets.length > 0
          ? [
              ``,
              `## Tickets`,
              ``,
              ...s.tickets.slice(-10).map((t) => `- ${t.ticket_id}: ${t.status} (session ${t.session_id}, expires ${t.expires_at})`),
            ]
          : []),
        ...(s.last_summary ? [``, `## Summary`, ``, truncateText(s.last_summary, 1200)] : []),
        ...(s.error ? [``, `## Error`, ``, truncateText(s.error, 600)] : []),
        ...(s.budget_breach_reason ? [``, `## Budget`, ``, truncateText(s.budget_breach_reason, 300)] : []),
      ];
      const content = `${redactSecrets(lines.join("\n"))}\n`;
      const target = path.join(dir, "live-status.md");
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) return;
      const tmp = `${target}.tmp.${process.pid}.${crypto.randomUUID()}`;
      let renamed = false;
      try {
        const flags =
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_WRONLY |
          (fs.constants.O_NOFOLLOW ?? 0);
        const fd = fs.openSync(tmp, flags, 0o600);
        try {
          fs.writeSync(fd, content, undefined, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        try {
          fs.chmodSync(tmp, 0o600);
        } catch {
          // best effort
        }
        fs.renameSync(tmp, target);
        renamed = true;
        try {
          fs.chmodSync(target, 0o600);
        } catch {
          // best effort
        }
      } finally {
        if (!renamed) {
          try {
            fs.rmSync(tmp, { force: true });
          } catch {
            // best effort temp cleanup
          }
        }
      }
    } catch {
      // live-status.md is a UX surface; never break task operations
    }
  }

  /** Writes a live-status snapshot now; returns whether the file exists. */
  writeLiveStatusNow(taskId: string): boolean {
    this.loadPersistedTasksIfNeeded();
    const task = this.tasks.get(taskId);
    if (!task) return false;
    this.writeLiveStatusSnapshot(task);
    try {
      return fs.existsSync(
        path.join(this.getTaskDir(task.state.workspace_root, taskId), "live-status.md"),
      );
    } catch {
      return false;
    }
  }

  getMaxParallel(): number {
    return this.maxParallel;
  }

  activeCount(): number {
    let n = 0;
    for (const task of this.tasks.values()) {
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        n += 1;
      }
    }
    return n;
  }

  /**
   * Atomic idle snapshot for daemon upgrade recycling: idle only when no
   * non-terminal task exists, none is verifying/finalizing, and no task has
   * pending escalations.
   */
  idleSnapshotForRecycle(): {
    idle: boolean;
    active_count: number;
    verifying_count: number;
    finalizing_count: number;
    pending_escalation_count: number;
    pending_start_count: number;
    active_operation_count: number;
    needs_permission_count: number;
  } {
    this.loadPersistedTasksIfNeeded();
    let active = 0;
    let verifying = 0;
    let finalizing = 0;
    let pendingEscalations = 0;
    let needsPermission = 0;
    for (const task of this.tasks.values()) {
      if (!TERMINAL_STATUSES.has(task.state.status)) active += 1;
      if (task.state.status === "needs_permission") needsPermission += 1;
      if (task.verifying) verifying += 1;
      if (task.finalizing) finalizing += 1;
      pendingEscalations +=
        task.escalations.size > 0
          ? task.escalations.size
          : task.state.pending_escalation
            ? 1
            : Array.isArray(task.state.pending_escalations)
              ? task.state.pending_escalations.length
              : 0;
    }
    const pendingStart = this.pendingStartTaskIds.size;
    const activeOps = this.activeOperationCount;
    return {
      idle:
        active === 0 &&
        verifying === 0 &&
        finalizing === 0 &&
        pendingEscalations === 0 &&
        pendingStart === 0 &&
        activeOps === 0,
      active_count: active,
      verifying_count: verifying,
      finalizing_count: finalizing,
      pending_escalation_count: pendingEscalations,
      pending_start_count: pendingStart,
      active_operation_count: activeOps,
      needs_permission_count: needsPermission,
    };
  }

  /** Track an in-flight operation so recycle never kills it mid-flight. */
  private async trackActiveOperation<T>(fn: () => Promise<T>): Promise<T> {
    this.activeOperationCount += 1;
    try {
      return await fn();
    } finally {
      this.activeOperationCount -= 1;
    }
  }

  private notifyStateChange(): void {
    try {
      this.onStateChange?.();
    } catch {
      // status.json writing must never break task operations
    }
  }

  private loadTaskFromWorkspaceRoot(workspaceRoot: string, taskId: string): boolean {
    if (this.tasks.has(taskId)) {
      return true;
    }
    try {
      assertSafeTaskId(taskId);
    } catch {
      return false;
    }
    let statePath: string;
    try {
      statePath = path.join(this.getTaskDir(workspaceRoot, taskId), "state.json");
    } catch {
      return false;
    }
    if (!fs.existsSync(statePath)) {
      return false;
    }
    try {
      if (fs.lstatSync(statePath).isSymbolicLink()) {
        return false;
      }
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as PersistedTaskState;
      if (!parsed?.task_id || parsed.task_id !== taskId) {
        return false;
      }
      const runtime = makeRuntimeTask(parsed);
      this.tasks.set(parsed.task_id, runtime);
      this.restorePersistedEscalations(runtime);
      return true;
    } catch {
      return false;
    }
  }

  /** Ensure a task is loaded (memory, default workspace, hint workspace/repo). */
  async ensureTaskLoaded(taskId: string, workspaceHint?: string): Promise<boolean> {
    this.loadPersistedTasksIfNeeded();
    if (this.tasks.has(taskId)) {
      return true;
    }
    if (workspaceHint) {
      if (this.loadTaskFromWorkspaceRoot(workspaceHint, taskId)) {
        return true;
      }
      try {
        const repoRoot = await resolveRepoRoot(workspaceHint);
        if (this.loadTaskFromWorkspaceRoot(repoRoot, taskId)) {
          return true;
        }
      } catch {
        // not a git workspace; fall through
      }
    }
    if (workspaceHint) {
      try {
        const canonical = await resolveCanonicalMainCheckoutRoot(workspaceHint);
        if (canonical !== path.resolve(workspaceHint) && this.loadTaskFromWorkspaceRoot(canonical, taskId)) {
          return true;
        }
      } catch {
        // fall through
      }
    }
    // Scan known workspace roots already in memory.
    for (const task of [...this.tasks.values()]) {
      if (this.loadTaskFromWorkspaceRoot(task.state.workspace_root, taskId)) {
        return true;
      }
      if (this.loadTaskFromWorkspaceRoot(task.state.repo_root, taskId)) {
        return true;
      }
      if (task.state.artifact_root && this.loadTaskFromWorkspaceRoot(task.state.artifact_root, taskId)) {
        return true;
      }
    }
    return this.tasks.has(taskId);
  }

  getTaskInfoSync(taskId: string): TaskInfoSnapshot | null {
    const task = this.tasks.get(taskId);
    if (!task) {
      return null;
    }
    return this.infoForTask(task);
  }

  async getTaskInfo(taskId: string, workspaceHint?: string): Promise<TaskInfoSnapshot | null> {
    await this.ensureTaskLoaded(taskId, workspaceHint);
    return this.getTaskInfoSync(taskId);
  }

  private infoForTask(task: RuntimeTask): TaskInfoSnapshot {
    const s = task.state;
    const head = this.headEscalation(task) ?? s.pending_escalation;
    const updatedMs = s.completed_at_ms ?? s.last_activity_ms ?? s.started_at_ms ?? Date.now();
    return {
      task_id: s.task_id,
      status: s.status,
      workspacePath: s.workspace_root,
      repoRoot: s.repo_root,
      gitCommonDir: s.git_common_dir ?? null,
      conversationId: s.owner_conversation_id ?? "",
      owner_conversation_id: s.owner_conversation_id ?? "",
      ...(s.branch ? { branch: s.isolation === "worktree" ? expectedBranch(s.task_id) : s.branch } : {}),
      landed: Boolean(s.landed),
      ...(head ? { pending_escalation_id: escalationKey(head) } : {}),
      pending_escalation_count:
        task.escalations.size > 0 ? task.escalations.size : s.pending_escalation ? 1 : 0,
      updated_at: new Date(updatedMs).toISOString(),
      session_id: s.session_id,
      isolation: s.isolation,
      cleaned_up: Boolean(s.cleaned_up || task.cleanedUp),
      ...(s.cleaned_up_at ? { cleaned_up_at: s.cleaned_up_at } : {}),
      ...(s.allowed_shell_prefixes && s.allowed_shell_prefixes.length > 0
        ? { allowed_shell_prefixes: [...s.allowed_shell_prefixes] }
        : {}),
      ...(s.landed_at ? { landed_at: s.landed_at } : {}),
      ...(s.landed_strategy ? { landed_strategy: s.landed_strategy } : {}),
      ...(s.landed_commit_sha ? { landed_commit_sha: s.landed_commit_sha } : {}),
      ...(s.branch_deleted ? { branch_deleted: true } : {}),
      detached: Boolean(s.detached),
      escalation_count: s.escalation_count ?? 0,
      max_escalations: (s.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : s.max_escalations),
      auto_fix_attempts: (s.auto_fix_attempts === 1 ? 1 : 0) as 0 | 1,
      auto_fix_attempts_used: s.auto_fix_attempts_used ?? 0,
      ...(() => {
        const caps = this.effectiveCapsForState(s);
        return {
          ...(caps.conservative_mode !== undefined
            ? { conservative_mode: caps.conservative_mode }
            : {}),
          ...(caps.caps_degraded ? { caps_degraded: caps.caps_degraded } : {}),
        };
      })(),
    };
  }

  listTaskInfos(): TaskInfoSnapshot[] {
    this.loadPersistedTasksIfNeeded();
    return [...this.tasks.values()].map((t) => this.infoForTask(t));
  }

  /**
   * Audited takeover: reconcile live, rebind owner_conversation_id, persist
   * and record a task.attached event. Caller (daemon) enforces workspace auth.
   */
  async attachTask(
    taskId: string,
    callerConversationId?: string,
    workspaceHint?: string,
  ): Promise<Record<string, unknown>> {
    if (typeof callerConversationId !== "string" || !callerConversationId.trim()) {
      throw new Error(
        `opencode_attach requires a non-empty caller conversation id; refusing to attach task "${taskId}" without an identity (ownership is never cleared).`,
      );
    }
    await this.ensureTaskLoaded(taskId, workspaceHint);
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    if (!TERMINAL_STATUSES.has(task.state.status)) {
      await this.ensureMonitorConnected().catch(() => undefined);
      await this.reconcileTask(task).catch(() => undefined);
    }
    return this.withTaskLock(task, async () => {
      const previous = task.state.owner_conversation_id ?? "";
      const nextOwner = callerConversationId.trim();
      const attachedAt = new Date().toISOString();
      task.state.owner_conversation_id = nextOwner;
      this.persistState(task);
      this.appendEventLog(task, "task.attached", {
        event: "task.attached",
        previous_owner_conversation_id: previous,
        owner_conversation_id: nextOwner,
        attached_at: attachedAt,
      });
      const payload = this.buildWakePayload(task);
      payload.attached = true;
      payload.previous_owner_conversation_id = previous;
      payload.attached_at = attachedAt;
      return payload;
    });
  }

  /**
   * `opencode_land`: dry-run preview (default) or explicit execution.
   * Always re-inspects fresh inside the task lock; never trusts an
   * earlier dry-run. Caller (daemon) enforces workspace/owner auth.
   */
  async landTask(
    taskId: string,
    input: LandTaskInput = {},
    workspaceHint?: string,
  ): Promise<Record<string, unknown>> {
    assertSafeTaskId(taskId);
    const strategy: LandStrategy = input.strategy ?? "merge";
    if (strategy !== "ff" && strategy !== "squash" && strategy !== "merge" && strategy !== "cherry-pick") {
      throw new Error(`Invalid land strategy "${String(strategy)}"; expected ff|squash|merge|cherry-pick`);
    }
    // M1: fail-closed — only an explicit boolean false executes; any other
    // value (undefined, "false", 0, null) is a dry run.
    const dryRun = input.dry_run !== false;
    let commitMessage: string | undefined;
    if (input.commit_message !== undefined) {
      if (typeof input.commit_message !== "string") {
        throw new Error("commit_message must be a string");
      }
      if (input.commit_message.length > 1000) {
        throw new Error("commit_message exceeds 1000 characters");
      }
      commitMessage = input.commit_message.trim() || undefined;
    }
    await this.ensureTaskLoaded(taskId, workspaceHint);
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    // B1: repo lock OUTSIDE task lock (strict repo -> task ordering) for
    // mutating landings, so concurrent landings into the same repo serialize
    // their fresh inspect + execute + persist.
    const repoKey = await this.repoLockKeyFor(task.state);
    const runLand = () =>
      this.withTaskLock(task, async () => {
      const s = task.state;
      const branch = assertExpectedBranch(taskId, s.branch);
      if (!s.git_common_dir && s.isolation !== "worktree") {
        // Non-git workspaces (and any non-worktree task without a git common
        // dir) can never be landed.
        throw new Error(
          `opencode_land refuses task "${taskId}": this is a non-git workspace (or non-worktree task, isolation=${s.isolation}); landing requires a git worktree task. Use a git repository with isolation "worktree" to land changes.`,
        );
      }
      if (s.isolation !== "worktree") {
        throw new Error(
          `opencode_land refuses task "${taskId}": only worktree tasks can be landed (isolation=${s.isolation})`,
        );
      }
      if (!s.git_common_dir) {
        throw new Error(
          `opencode_land refuses task "${taskId}": this is a non-git workspace; landing requires a git repository. Initialize git in the workspace or use a git repository with isolation "worktree".`,
        );
      }
      let repoRoot = path.resolve(s.repo_root);
      try {
        repoRoot = fs.realpathSync(repoRoot);
      } catch {
        repoRoot = path.resolve(s.repo_root);
      }
      // Fresh inspection at execution time (also for dry_run: true).
      const plan = await inspectLandPlan({
        repoRoot,
        taskId,
        strategy,
        baseSha: s.base_sha,
        landed: Boolean(s.landed),
        status: s.status,
      });
      if (s.verification_result && !s.verification_result.passed) {
        plan.can_land = false;
        plan.refusal_reasons = [
          `task ${taskId} verification failed (sandbox=${s.verification_result.sandbox}); landing refused`,
          ...plan.refusal_reasons,
        ];
      } else if (s.verification && s.verification.commands.length > 0 && !s.verification_result) {
        plan.can_land = false;
        plan.refusal_reasons = [
          `task ${taskId} requires verification but has no verification result; landing refused`,
          ...plan.refusal_reasons,
        ];
      }
      if (dryRun) {
        return {
          ...plan,
          dry_run: true,
          landed: Boolean(s.landed),
        } as Record<string, unknown>;
      }
      if (!plan.can_land) {
        throw new Error(
          `opencode_land refused for task "${taskId}" (strategy=${strategy}): ${plan.refusal_reasons.join("; ")}`,
        );
      }
      const { landed_commit_sha } = await executeLandPlan({
        repoRoot,
        taskId,
        strategy,
        plan,
        commitMessage,
      });
      const landedAt = new Date().toISOString();
      s.landed = true;
      s.landed_at = landedAt;
      s.landed_strategy = strategy;
      s.landed_commit_sha = landed_commit_sha;
      this.persistState(task);
      this.appendEventLog(task, "task.landed", {
        event: "task.landed",
        strategy,
        landed_commit_sha,
        branch,
        main_branch: plan.main_branch,
      });
      this.notifyStateChange();
      return {
        ...plan,
        dry_run: false,
        landed: true,
        landed_at: landedAt,
        landed_strategy: strategy,
        landed_commit_sha,
        branch,
        main_branch: plan.main_branch,
      } as Record<string, unknown>;
      });
    return dryRun ? runLand() : this.withRepoLandLock(repoKey, runLand);
  }

  private getTasksRoot(workspaceRoot: string): string {
    return path.join(workspaceRoot, ".ai", "opencode-offload", "tasks");
  }

  /** Effective artifact anchor for a task (canonical main checkout / folder). */
  private artifactRootForState(s: Pick<PersistedTaskState, "artifact_root" | "workspace_root">): string {
    return s.artifact_root || s.workspace_root;
  }

  /** True only when the artifact root itself exists on disk as a directory. */
  private isArtifactRootPresent(artifactRoot: string): boolean {
    try {
      return fs.statSync(artifactRoot).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Reject symlinked artifact components and confirm every existing
   * component's realpath stays exactly inside
   * `<realpath(artifactRoot)>/.ai/opencode-offload/tasks/<taskId>` (and any
   * target files within it). The artifact root itself must exist as a
   * directory unless `requireArtifactRoot` is false (read-only path
   * derivation for a deleted root). Only existing components are checked
   * beyond the root (creation paths stay usable), but callers must invoke
   * this BEFORE `mkdirSync(..., { recursive: true })`.
   */
  private assertTaskPathSafe(
    workspaceRoot: string,
    taskId: string,
    opts: { requireArtifactRoot?: boolean } = {},
  ): void {
    assertSafeTaskId(taskId);
    assertArtifactPathSafeComponents(workspaceRoot, taskId, [
      "state.json",
      "live-status.md",
      "events.jsonl",
      "output.md",
      "receipt.json",
      "changes.patch",
    ], { requireRoot: opts.requireArtifactRoot !== false });
  }

  private getTaskDir(workspaceRoot: string, taskId: string): string {
    assertSafeTaskId(taskId);
    // Anchor artifacts under the canonical main-checkout root when known
    // (readonly tasks launched from a sibling worktree write to the main
    // checkout's .ai/, leaving zero residue in the sibling).
    const known = this.tasks.get(taskId);
    const effective = known?.state.artifact_root || workspaceRoot;
    // Deleted artifact root: derive the path without asserting existence so
    // in-memory/read/finalization paths stay clean. Every WRITE caller must
    // separately skip when the root is gone (BLOCKER 2) — this derivation
    // never creates anything by itself.
    if (this.isArtifactRootPresent(effective)) {
      this.assertTaskPathSafe(effective, taskId);
    }
    return path.join(this.getTasksRoot(effective), taskId);
  }

  /** True if a task directory or state/receipt file already exists on disk for `taskId`. */
  private hasPersistedTaskOnDisk(workspaceRoot: string, taskId: string): boolean {
    try {
      assertSafeTaskId(taskId);
      const taskDir = path.join(this.getTasksRoot(workspaceRoot), taskId);
      if (!fs.existsSync(taskDir)) {
        return false;
      }
      return (
        fs.existsSync(path.join(taskDir, "state.json")) ||
        fs.existsSync(path.join(taskDir, "receipt.json")) ||
        fs.existsSync(path.join(taskDir, "events.jsonl"))
      );
    } catch {
      return false;
    }
  }

  private loadPersistedTasksIfNeeded(): void {
    if (this.loadedFromDisk) {
      return;
    }
    this.loadedFromDisk = true;
    // Scan EVERY registered workspace (workspaces.json) plus the default
    // workspace when one was explicitly configured, so a daemon restart
    // restores tasks from non-default workspaces and re-arms/expires their
    // escalation TTL timers. With no defaultWorkspace (shared daemon) ONLY
    // the pruned registry plus in-memory tasks are scanned — never
    // process.cwd() or stateDir.
    const roots = new Set<string>();
    if (this.defaultWorkspace) {
      roots.add(path.resolve(this.defaultWorkspace));
    }
    if (this.stateDir) {
      for (const ws of readWorkspaceRegistry(this.stateDir)) {
        roots.add(path.resolve(ws));
      }
    }
    // Also consider roots of tasks already in memory (direct TaskManager use).
    for (const task of [...this.tasks.values()]) {
      roots.add(path.resolve(task.state.workspace_root));
      roots.add(path.resolve(task.state.repo_root));
      if (task.state.artifact_root) roots.add(path.resolve(task.state.artifact_root));
    }
    for (const workspaceRoot of roots) {
      let root: string;
      try {
        root = this.getTasksRoot(workspaceRoot);
      } catch {
        continue;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        try {
          assertSafeTaskId(entry.name);
        } catch {
          continue;
        }
        const statePath = path.join(root, entry.name, "state.json");
        if (!fs.existsSync(statePath)) {
          continue;
        }
        try {
          // Reject symlinked task dirs during restore as well.
          this.assertTaskPathSafe(workspaceRoot, entry.name);
          if (fs.lstatSync(statePath).isSymbolicLink()) {
            continue;
          }
          const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as PersistedTaskState;
          if (!parsed?.task_id || parsed.task_id !== entry.name || this.tasks.has(parsed.task_id)) {
            continue;
          }
          assertSafeTaskId(parsed.task_id);
          const runtime = makeRuntimeTask(parsed);
          this.tasks.set(parsed.task_id, runtime);
          // Restore the keyed escalation queue (migrating legacy single-slot
          // state) and re-arm TTLs / expire overdue escalations on startup.
          this.restorePersistedEscalations(runtime);
        } catch {
          // Skip corrupt / symlinked persisted state file.
        }
      }
    }
  }

  /** Strictly derived task-artifact paths (never trust persisted paths). */
  private expectedArtifactPaths(
    workspaceRoot: string,
    taskId: string,
  ): Record<"patch" | "receipt" | "events" | "output", string> {
    const taskDir = this.getTaskDir(workspaceRoot, taskId);
    return {
      patch: path.join(taskDir, "changes.patch"),
      receipt: path.join(taskDir, "receipt.json"),
      events: path.join(taskDir, "events.jsonl"),
      output: path.join(taskDir, "output.md"),
    };
  }

  private deriveVerifyLogPath(
    workspaceRoot: string,
    taskId: string,
    index: number,
  ): string {
    if (!Number.isInteger(index) || index < 0 || index > 63) {
      throw new Error(`Invalid verify artifact index ${String(index)}; expected integer 0..63`);
    }
    const taskDir = this.getTaskDir(workspaceRoot, taskId);
    return path.join(taskDir, `verify-${index}.log`);
  }

  /**
   * Resolves an artifact path purely from taskId + workspaceRoot and, when the
   * file exists, verifies its realpath stays inside the derived task dir
   * (defeats symlink escapes). Persisted `state.patch_path` is never trusted.
   */
  private resolveExpectedArtifactPath(
    workspaceRoot: string,
    taskId: string,
    kind: "patch" | "receipt" | "events" | "output" | "verify" | "live_status",
    index = 0,
  ): string {
    const derived =
      kind === "verify"
        ? this.deriveVerifyLogPath(workspaceRoot, taskId, index)
        : kind === "live_status"
          ? path.join(this.getTaskDir(workspaceRoot, taskId), "live-status.md")
          : this.expectedArtifactPaths(workspaceRoot, taskId)[kind];
    if (fs.existsSync(derived)) {
      const taskDir = this.getTaskDir(workspaceRoot, taskId);
      const realTaskDir = fs.existsSync(taskDir) ? fs.realpathSync(taskDir) : taskDir;
      const realDerived = fs.realpathSync(derived);
      const expectedRealDerived = path.join(realTaskDir, path.basename(derived));
      if (realDerived !== expectedRealDerived || !isPathInsideOrEqual(realDerived, realTaskDir)) {
        throw new Error(
          `Refusing artifact "${kind}" for task "${taskId}"; realpath "${realDerived}" escapes or aliases expected artifact path "${expectedRealDerived}"`,
        );
      }
    }
    return derived;
  }

  private validatedWorktreeDir(state: PersistedTaskState): string {
    return assertExpectedWorktreeDir(state.repo_root, state.task_id, state.working_dir);
  }

  private validatedBranch(state: PersistedTaskState): string {
    return assertExpectedBranch(state.task_id, state.branch);
  }

  /** Per-task async mutex: serializes reconcile/respond/cancel/finalize. */
  private withTaskLock<T>(task: RuntimeTask, fn: () => Promise<T>): Promise<T> {
    return this.enqueueTaskLock(task, fn, false);
  }

  /**
   * B6: enqueue work ahead of already-waiting callers (used to serialize the
   * breach abortForBudget immediately after the current locked callback).
   */
  private withTaskLockNext<T>(task: RuntimeTask, fn: () => Promise<T>): Promise<T> {
    return this.enqueueTaskLock(task, fn, true);
  }

  private enqueueTaskLock<T>(
    task: RuntimeTask,
    fn: () => Promise<T>,
    front: boolean,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = async (): Promise<void> => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      };
      if (!task.lockRunning) {
        task.lockRunning = true;
        void run().finally(() => this.drainTaskLock(task));
      } else if (front) {
        task.lockWaiters.unshift(run);
      } else {
        task.lockWaiters.push(run);
      }
    });
  }

  private drainTaskLock(task: RuntimeTask): void {
    const next = task.lockWaiters.shift();
    if (!next) {
      task.lockRunning = false;
      return;
    }
    void next().finally(() => this.drainTaskLock(task));
  }

  private sortedEscalations(task: RuntimeTask): PendingEscalation[] {
    return [...task.escalations.values()].sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
    );
  }

  private headEscalation(task: RuntimeTask): PendingEscalation | undefined {
    return this.sortedEscalations(task)[0];
  }

  private syncEscalationState(task: RuntimeTask): void {
    const list = this.sortedEscalations(task);
    task.state.pending_escalations = list.length > 0 ? list : undefined;
    task.state.pending_escalation = list[0];
  }

  private statusForHead(task: RuntimeTask): TaskStatus {
    const head = this.headEscalation(task);
    if (!head) {
      return "running";
    }
    return head.kind === "permission" ? "needs_permission" : "needs_input";
  }

  private clearEscalationTimerFor(task: RuntimeTask, key: string): void {
    const timer = task.escalationTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      task.escalationTimers.delete(key);
    }
  }

  private armEscalationTimer(task: RuntimeTask, esc: PendingEscalation, delayMs?: number): void {
    const key = escalationKey(esc);
    this.clearEscalationTimerFor(task, key);
    const expiresAtMs = Date.parse(esc.expires_at);
    const remaining = delayMs ?? (Number.isFinite(expiresAtMs) ? expiresAtMs - Date.now() : 0);
    const timer = setTimeout(() => {
      void this.withTaskLock(task, () => this.expireEscalationByKey(task, key)).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[opencode-offload] escalation expiry error: ${redactSecrets(msg)}\n`);
      });
    }, Math.max(0, remaining));
    timer.unref();
    task.escalationTimers.set(key, timer);
  }

  /** Enqueues an escalation (keyed, deduped) with its own TTL timer. Assumes lock held (or startup). */
  private enqueueEscalation(task: RuntimeTask, esc: PendingEscalation): boolean {
    const key = escalationKey(esc);
    if (task.escalations.has(key) || task.resolvingEscalations.has(key)) {
      return false;
    }
    task.escalations.set(key, esc);
    this.syncEscalationState(task);
    // Persisted, deduplicated escalation budget counting (M2-1): each
    // distinct escalation key counts exactly once across restarts.
    const seen = task.state.seen_escalation_keys ?? (task.state.seen_escalation_keys = []);
    if (!seen.includes(key)) {
      seen.push(key);
      if (seen.length > 1000) seen.splice(0, seen.length - 1000);
      task.state.escalation_count = (task.state.escalation_count ?? 0) + 1;
    }
    this.armEscalationTimer(task, esc);
    return true;
  }

  private escalationBudgetBreach(task: RuntimeTask): string | null {
    const max = (task.state.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : task.state.max_escalations);
    if (max === null) return null;
    const count = task.state.escalation_count ?? 0;
    return count > max ? `max_escalations (${max}) exceeded (observed ${count})` : null;
  }

  private recordTicketCreated(task: RuntimeTask, esc: PendingTicketEscalation): void {
    const list = task.state.tickets ?? (task.state.tickets = []);
    list.push({
      ticket_id: esc.id,
      status: "pending",
      session_id: esc.session_id,
      expires_at: esc.expires_at,
    });
    if (list.length > 100) list.splice(0, list.length - 100);
  }

  private markTicketResolved(
    task: RuntimeTask,
    ticketId: string,
    status: "answered" | "expired" | "cancelled" | "rejected",
  ): void {
    const list = task.state.tickets;
    if (!Array.isArray(list)) return;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.ticket_id === ticketId) {
        list[i] = {
          ...list[i],
          status,
          resolved_at: new Date().toISOString(),
        };
        return;
      }
    }
  }

  /** Removes one escalation from the queue. Assumes lock held (or startup). */
  private removeEscalation(task: RuntimeTask, key: string): PendingEscalation | undefined {
    this.clearEscalationTimerFor(task, key);
    const removed = task.escalations.get(key);
    task.escalations.delete(key);
    this.syncEscalationState(task);
    return removed;
  }

  /**
   * Drops every queued escalation that is no longer present on the server
   * (`serverEscalationKeys`) and not currently resolving, clearing its TTL
   * timer via `removeEscalation`. NOT gated on `serverEscalationKeys.size`:
   * a stale key must be pruned even while other escalations remain live.
   * Whenever the queue becomes empty while waiting (`needs_permission` /
   * `needs_input`), reset status to `running` and resume the idle timer.
   * Assumes lock held (or startup). Returns whether anything was pruned.
   */
  private pruneStaleEscalations(task: RuntimeTask, serverEscalationKeys: Set<string>): boolean {
    let clearedAny = false;
    for (const key of [...task.escalations.keys()]) {
      const esc = task.escalations.get(key);
      // Ask-tickets are bridge-local escalations (never listed by OpenCode REST)
      // and settle only via explicit reply or TTL expiry.
      if (esc?.kind === "ticket") {
        continue;
      }
      if (!serverEscalationKeys.has(key) && !task.resolvingEscalations.has(key)) {
        this.removeEscalation(task, key);
        clearedAny = true;
      }
    }
    if (
      task.escalations.size === 0 &&
      (task.state.status === "needs_permission" || task.state.status === "needs_input")
    ) {
      task.state.status = "running";
      this.resumeIdleTimer(task);
      task.state.last_activity_ms = Date.now();
    } else if (
      task.escalations.size > 0 &&
      (task.state.status === "running" ||
        task.state.status === "needs_permission" ||
        task.state.status === "needs_input")
    ) {
      task.state.status = this.statusForHead(task);
      if (this.isTaskInWakeState(task)) {
        this.notifyWaiters(task);
      }
    }
    if (clearedAny) {
      this.persistState(task);
    }
    return clearedAny;
  }

  private findEscalation(
    task: RuntimeTask,
    escalationId?: string,
  ): { key: string; esc: PendingEscalation } | undefined {
    const list = this.sortedEscalations(task);
    if (!escalationId) {
      const head = list[0];
      return head ? { key: escalationKey(head), esc: head } : undefined;
    }
    for (const esc of list) {
      if (
        escalationId === escalationKey(esc) ||
        escalationId === esc.id ||
        escalationId === `${esc.kind}:${esc.id}` ||
        escalationId === `${esc.kind}:${esc.session_id}:${esc.id}`
      ) {
        return { key: escalationKey(esc), esc };
      }
    }
    return undefined;
  }

  private restorePersistedEscalations(task: RuntimeTask): void {
    const persisted: PendingEscalation[] = [];
    if (Array.isArray(task.state.pending_escalations)) {
      persisted.push(...task.state.pending_escalations);
    }
    if (
      task.state.pending_escalation &&
      !persisted.some((esc) => escalationKey(esc) === escalationKey(task.state.pending_escalation!))
    ) {
      persisted.push(task.state.pending_escalation);
    }
    if (TERMINAL_STATUSES.has(task.state.status)) {
      task.escalations.clear();
      this.syncEscalationState(task);
      task.state.pending_escalation = undefined;
      task.state.pending_escalations = undefined;
      return;
    }
    const now = Date.now();
    const hadCounting =
      (task.state.seen_escalation_keys?.length ?? 0) > 0 || (task.state.escalation_count ?? 0) > 0;
    for (const esc of persisted) {
      if (!esc?.id || !esc?.session_id || !esc?.kind) {
        continue;
      }
      const key = escalationKey(esc);
      task.escalations.set(key, esc);
      // Register restored keys as seen without double-counting; legacy
      // states without counters seed the count from the restored set.
      const seen = task.state.seen_escalation_keys ?? (task.state.seen_escalation_keys = []);
      if (!seen.includes(key)) seen.push(key);
      if (!hadCounting) task.state.escalation_count = seen.length;
      const expiresAtMs = Date.parse(esc.expires_at);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
        // Already past expiry on startup: expire immediately (next tick via
        // the serialized queue so the server reply/cancel still happens).
        const timer = setTimeout(() => {
          void this.withTaskLock(task, () => this.expireEscalationByKey(task, key)).catch(
            () => undefined,
          );
        }, 0);
        timer.unref();
        task.escalationTimers.set(key, timer);
      } else {
        this.armEscalationTimer(task, esc, expiresAtMs - now);
      }
    }
    this.syncEscalationState(task);
    if (task.escalations.size > 0) {
      task.state.status = this.statusForHead(task);
      this.pauseIdleTimer(task, now);
    }
  }

  private persistState(task: RuntimeTask): void {
    if (task.cleanedUp && !task.state.cleaned_up) {
      task.state.cleaned_up = true;
      if (!task.state.cleaned_up_at) {
        task.state.cleaned_up_at = new Date().toISOString();
      }
    }
    const artifactRoot = this.artifactRootForState(task.state);
    // BLOCKER 2: a deleted artifact root is NEVER recreated. In-memory
    // state transitions still complete (and the daemon status file, which
    // lives in the state dir, still updates); only disk writes under the
    // deleted root are skipped.
    if (!this.isArtifactRootPresent(artifactRoot)) {
      this.notifyStateChange();
      return;
    }
    // BLOCKER 1: validate every existing component BEFORE mkdir.
    assertArtifactPathSafeComponents(artifactRoot, task.state.task_id);
    const dir = path.join(this.getTasksRoot(artifactRoot), task.state.task_id);
    fs.mkdirSync(dir, { recursive: true });
    // Re-validate after creation (defeats a raced symlink swap).
    this.assertTaskPathSafe(artifactRoot, task.state.task_id);
    const statePath = path.join(dir, "state.json");
    if (fs.existsSync(statePath) && fs.lstatSync(statePath).isSymbolicLink()) {
      throw new Error(`Refusing symlinked state file "${statePath}" for task "${task.state.task_id}"`);
    }
    const tmpPath = `${statePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    const tmpFd = fs.openSync(
      tmpPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      try {
        fs.writeSync(tmpFd, `${JSON.stringify(redactSecrets(task.state), null, 2)}\n`, undefined, "utf8");
      } finally {
        fs.closeSync(tmpFd);
      }
      fs.renameSync(tmpPath, statePath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Temp file may already be gone (e.g. rename partially succeeded).
      }
      throw err;
    }
    this.notifyStateChange();
    this.writeLiveStatusSnapshot(task);
  }

  private appendEventLog(task: RuntimeTask, kind: string, detail?: Record<string, unknown>): void {
    const artifactRoot = this.artifactRootForState(task.state);
    // BLOCKER 2: silently skip when the artifact root is gone.
    if (!this.isArtifactRootPresent(artifactRoot)) return;
    // BLOCKER 1: validate components (incl. events.jsonl) BEFORE mkdir/append.
    assertArtifactPathSafeComponents(artifactRoot, task.state.task_id, ["events.jsonl"]);
    const dir = path.join(this.getTasksRoot(artifactRoot), task.state.task_id);
    fs.mkdirSync(dir, { recursive: true });
    assertArtifactPathSafeComponents(artifactRoot, task.state.task_id, ["events.jsonl"]);
    const logPath = path.join(dir, "events.jsonl");
    const record = redactSecrets({
      ts: new Date().toISOString(),
      kind,
      status: task.state.status,
      ...(detail ?? {}),
    });
    const fd = fs.openSync(
      logPath,
      fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      fs.writeSync(fd, `${JSON.stringify(record)}\n`, undefined, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  private buildCompactGitSummary(s: PersistedTaskState): {
    branch: string;
    base_sha: string;
    head_sha: string;
    changed_files: string[];
    diff_stat: string;
    committed: boolean;
  } {
    const rawFiles = s.changed_files ?? [];
    const changedFiles =
      rawFiles.length > 8 ? [...rawFiles.slice(0, 8), `+${rawFiles.length - 8} more`] : [...rawFiles];
    const rawStat = (s.diff_stat ?? "").trim();
    let diffStat = rawStat;
    if (diffStat.length > 140) {
      const lines = diffStat.split(/\r?\n/).filter(Boolean);
      const tailLine = lines[lines.length - 1] ?? diffStat;
      diffStat = truncateText(tailLine, 140);
    }
    return {
      branch: s.isolation === "worktree" ? expectedBranch(s.task_id) : (s.branch ?? ""),
      base_sha: s.base_sha ?? "",
      head_sha: s.head_sha ?? "",
      changed_files: changedFiles,
      diff_stat: diffStat,
      committed:
        s.committed ?? Boolean(s.head_sha && s.base_sha && s.head_sha !== s.base_sha),
    };
  }

  /**
   * Enforces the §7.2 / §5.1 compact-receipt serialized token budget (<= 600
   * est. tokens, ~2400 chars) on terminal receipts and wake payloads by
   * progressively trimming inline tails/diff_stat/summary while full artifacts
   * remain intact on disk (`output.md`, `changes.patch`, `verify-<n>.log`).
   */
  private enforceCompactPayloadBudget<T extends Record<string, unknown>>(
    payload: T,
    maxEstTokens = 600,
  ): T {
    const maxChars = maxEstTokens * 4;
    const estLen = () => JSON.stringify(payload).length;
    if (estLen() <= maxChars) {
      return payload;
    }
    // 1. Tighten inline verification command tails (full logs live in verify-<n>.log).
    const ver = payload.verification as VerificationReceipt | undefined;
    if (ver && Array.isArray(ver.commands) && ver.commands.length > 0) {
      const clonedCommands = ver.commands.map((c) => ({ ...c }));
      (payload as Record<string, unknown>).verification = { ...ver, commands: clonedCommands };
      for (const cap of [60, 24, 0]) {
        if (estLen() <= maxChars) return payload;
        for (const c of clonedCommands) {
          c.tail = cap === 0 ? "" : truncateText(c.tail ?? "", cap);
        }
      }
    }
    // 2. Tighten inline diff_stat (full diff lives in changes.patch).
    const gitObj = payload.git as Record<string, unknown> | undefined;
    if (gitObj && typeof gitObj.diff_stat === "string" && estLen() > maxChars) {
      const clonedGit = { ...gitObj };
      (payload as Record<string, unknown>).git = clonedGit;
      clonedGit.diff_stat = truncateText(String(clonedGit.diff_stat), 60);
      if (estLen() > maxChars) {
        clonedGit.diff_stat = "";
      }
    }
    // 3. Drop the redundant `conversation_id` copy on wake payloads when
    //    still over cap (the same value remains as `owner_conversation_id`;
    //    artifact paths stay intact).
    if (estLen() > maxChars && "working_dir" in payload && "workspace_path" in payload) {
      delete (payload as Record<string, unknown>).conversation_id;
    }
    // 4. Trim inline checkpoints/tickets (full records remain on disk in
    //    state.json) so up to 20 entries cannot blow the <=600-token budget.
    if (Array.isArray(payload.checkpoints) && payload.checkpoints.length > 0 && estLen() > maxChars) {
      const allCheckpoints = (payload.checkpoints as Array<Record<string, unknown>>).map((c) => ({ ...c }));
      for (const keep of [10, 5, 2, 0]) {
        if (estLen() <= maxChars) break;
        (payload as Record<string, unknown>).checkpoints =
          keep === 0
            ? []
            : allCheckpoints
                .slice(-keep)
                .map((c) => ({ ...c, summary: truncateText(String(c.summary ?? ""), 60) }));
      }
    }
    if (Array.isArray(payload.tickets) && payload.tickets.length > 0 && estLen() > maxChars) {
      const allTickets = (payload.tickets as Array<Record<string, unknown>>).map((t) => ({ ...t }));
      for (const keep of [10, 5, 2, 0]) {
        if (estLen() <= maxChars) break;
        (payload as Record<string, unknown>).tickets =
          keep === 0 ? [] : allTickets.slice(-keep).map((t) => ({ ...t }));
      }
    }
    // 5. Trim inline summary proportionally (full text lives in output.md).
    if (typeof payload.summary === "string" && estLen() > maxChars) {
      const over = estLen() - maxChars;
      const target = Math.max(40, payload.summary.length - over - 12);
      (payload as Record<string, unknown>).summary = truncateText(payload.summary, target);
    }
    return payload;
  }

  private buildWakePayload(task: RuntimeTask): Record<string, unknown> {
    const s = task.state;
    const base: Record<string, unknown> = {
      task_id: s.task_id,
      status: s.status,
      session_id: s.session_id,
      isolation: s.isolation,
      model: s.model_slug,
      working_dir: s.working_dir,
      ...(s.mode ? { mode: s.mode } : {}),
    };

    const escalations = this.sortedEscalations(task);
    const head = escalations[0] ?? s.pending_escalation;
    if (head) {
      base.escalation = head;
      base.pending_escalation = head;
    }
    base.pending_escalation_count = escalations.length > 0 ? escalations.length : s.pending_escalation ? 1 : 0;
    if (escalations.length > 0) {
      base.pending_escalations = escalations;
    }
    if (s.branch) {
      const compactGit = this.buildCompactGitSummary(s);
      base.git = {
        branch: compactGit.branch,
        base_sha: s.base_sha,
        ...(s.head_sha ? { head_sha: s.head_sha } : {}),
        ...(s.changed_files ? { changed_files: compactGit.changed_files } : {}),
        ...(compactGit.diff_stat ? { diff_stat: compactGit.diff_stat } : {}),
        committed: compactGit.committed,
      };
    }
    if (s.usage) {
      base.usage = s.usage;
    }
    if (s.last_summary) {
      base.summary = s.last_summary;
    }
    if (s.error) {
      base.error = s.error;
    }
    if (s.budget_breach_reason) {
      base.budget_breach_reason = s.budget_breach_reason;
    }
    if (s.rejected_reason) {
      base.rejected_reason = s.rejected_reason;
    }
    if (s.verification_result) {
      base.verification = s.verification_result;
    }
    if (task.pendingCheckpointWake) {
      base.checkpoint = { ...task.pendingCheckpointWake };
    }
    base.owner_conversation_id = s.owner_conversation_id ?? "";
    base.conversation_id = s.owner_conversation_id ?? "";
    base.workspace_path = s.workspace_root;
    base.repo_root = s.repo_root;
    if (s.git_common_dir) {
      base.git_common_dir = s.git_common_dir;
    }
    base.landed = Boolean(s.landed);
    if (s.allowed_shell_prefixes && s.allowed_shell_prefixes.length > 0) {
      base.allowed_shell_prefixes = [...s.allowed_shell_prefixes];
    }
    if (s.landed_at) {
      base.landed_at = s.landed_at;
    }
    if (s.landed_strategy) {
      base.landed_strategy = s.landed_strategy;
    }
    if (s.landed_commit_sha) {
      base.landed_commit_sha = s.landed_commit_sha;
    }
    base.cleaned_up = Boolean(s.cleaned_up || task.cleanedUp);
    if (s.cleaned_up_at) {
      base.cleaned_up_at = s.cleaned_up_at;
    }
    base.detached = Boolean(s.detached);
    base.escalation_count = s.escalation_count ?? 0;
    base.max_escalations = (s.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : s.max_escalations);
    base.auto_fix_attempts = s.auto_fix_attempts === 1 ? 1 : 0;
    base.auto_fix_attempts_used = s.auto_fix_attempts_used ?? 0;
    base.budgets = {
      auto_fix_attempts: s.auto_fix_attempts === 1 ? 1 : 0,
      auto_fix_attempts_used: s.auto_fix_attempts_used ?? 0,
    };
    const effectiveCaps = this.effectiveCapsForState(s);
    if (effectiveCaps.conservative_mode !== undefined) {
      base.conservative_mode = effectiveCaps.conservative_mode;
      base.caps_degraded = effectiveCaps.caps_degraded ? [...effectiveCaps.caps_degraded] : [];
    }
    if (s.checkpoints && s.checkpoints.length > 0) {
      base.checkpoints = s.checkpoints.slice(-20).map((c) => ({ ...c }));
    }
    if (s.widen_globs_applied && s.widen_globs_applied.length > 0) {
      base.widen_globs_applied = [...s.widen_globs_applied];
    }
    const taskDir = this.getTaskDir(s.workspace_root, s.task_id);
    const derivedArtifacts = this.expectedArtifactPaths(s.workspace_root, s.task_id);
    base.artifacts = {
      task_dir: taskDir,
      events_path: derivedArtifacts.events,
      // Never trust persisted state.patch_path; always surface the derived path.
      ...(s.isolation === "worktree" &&
      s.status !== "rejected" &&
      (TERMINAL_STATUSES.has(s.status) || fs.existsSync(derivedArtifacts.patch))
        ? { patch_path: derivedArtifacts.patch }
        : {}),
    };
    const redacted = redactSecrets(base);
    return TERMINAL_STATUSES.has(s.status)
      ? this.enforceCompactPayloadBudget(redacted, 600)
      : redacted;
  }

  /**
   * Whether `task` is currently in a wake state for await/poll/notify.
   * When `wake_on` is non-empty, non-terminal wake statuses only match when
   * listed; terminal statuses always match to avoid deadlocking waiters.
   */
  private isTaskInWakeState(task: RuntimeTask): boolean {
    if (task.pendingCheckpointWake) {
      return true;
    }
    const s = task.state;
    if (!WAKE_STATUSES.has(s.status)) {
      return false;
    }
    if (s.wake_on && s.wake_on.length > 0) {
      return s.wake_on.includes(s.status as WakeOnState) || TERMINAL_STATUSES.has(s.status);
    }
    return true;
  }

  private takeWakePayload(task: RuntimeTask): Record<string, unknown> {
    const payload = this.buildWakePayload(task);
    task.pendingCheckpointWake = undefined;
    return payload;
  }

  private notifyWaiters(task: RuntimeTask): void {
    if (!this.isTaskInWakeState(task) || task.waiters.length === 0) {
      return;
    }
    if (!WAKE_STATUSES.has(task.state.status) && !task.pendingCheckpointWake) {
      return;
    }
    const payload = this.buildWakePayload(task);
    const pending = task.waiters.splice(0, task.waiters.length);
    for (const resolve of pending) {
      resolve(payload);
    }
  }

  private notifyWaitersForCheckpoint(task: RuntimeTask): void {
    if (task.waiters.length === 0) {
      return;
    }
    const payload = this.buildWakePayload(task);
    const pending = task.waiters.splice(0, task.waiters.length);
    for (const resolve of pending) {
      resolve(payload);
    }
  }

  private clearEscalationTimer(task: RuntimeTask): void {
    for (const timer of task.escalationTimers.values()) {
      clearTimeout(timer);
    }
    task.escalationTimers.clear();
  }

  private clearAllEscalations(task: RuntimeTask): void {
    this.clearEscalationTimer(task);
    task.escalations.clear();
    task.resolvingEscalations.clear();
    this.syncEscalationState(task);
  }

  private pauseIdleTimer(task: RuntimeTask, now = Date.now()): boolean {
    if (task.state.idle_paused_since_ms === undefined) {
      task.state.idle_paused_since_ms = now;
      return true;
    }
    return false;
  }

  private resumeIdleTimer(task: RuntimeTask, now = Date.now()): boolean {
    if (task.state.idle_paused_since_ms !== undefined) {
      const pausedDuration = Math.max(0, now - task.state.idle_paused_since_ms);
      task.state.last_activity_ms += pausedDuration;
      task.state.idle_paused_since_ms = undefined;
      return true;
    }
    return false;
  }

  private hasNonTerminalTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        return true;
      }
    }
    return false;
  }

  private stopMonitorIfIdle(): void {
    if (this.keepMonitorAlive) {
      return;
    }
    if (this.hasNonTerminalTasks()) {
      return;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.liveStatusTimer) {
      clearInterval(this.liveStatusTimer);
      this.liveStatusTimer = null;
    }
    if (this.monitorAbort) {
      this.monitorAbort.abort();
      this.monitorAbort = null;
    }
    this.monitorConnectedPromise = null;
    this.resolveMonitorConnected = null;
  }

  /** Resume SSE + reconcile monitoring for restored non-terminal tasks (daemon boot). */
  async resumeNonTerminalMonitoring(): Promise<void> {
    this.loadPersistedTasksIfNeeded();
    if (!this.hasNonTerminalTasks()) {
      return;
    }
    if (this.clientMcp) {
      for (const task of [...this.tasks.values()]) {
        if (TERMINAL_STATUSES.has(task.state.status) || task.clientMcpLeaseLocation) {
          continue;
        }
        const location = task.state.working_dir;
        const held = await this.acquireClientMcpLease(task.state.task_id, location);
        if (held) {
          task.clientMcpLeaseLocation = location;
        }
      }
    }
    await this.ensureMonitorConnected();
    await this.reconcileAllTasks();
  }

  private async ensureMonitorConnected(): Promise<void> {
    this.startLiveStatusTimer();
    if (!this.monitorAbort) {
      this.monitorAbort = new AbortController();
      this.monitorConnectedPromise = new Promise<void>((resolve) => {
        this.resolveMonitorConnected = resolve;
      });
      void this.runEventLoop(this.monitorAbort.signal);
    }
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(() => {
        void this.reconcileAllTasks();
      }, RECONCILE_INTERVAL_MS);
      this.reconcileTimer.unref();
    }
    if (this.monitorConnectedPromise) {
      await Promise.race([this.monitorConnectedPromise, sleep(5_000)]);
    }
  }

  private findTaskBySessionId(sessionId: string): RuntimeTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.state.session_ids.includes(sessionId)) {
        return task;
      }
    }
    return undefined;
  }

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    for await (const ev of this.client.openEventStream(signal, () => {
      void this.reconcileAllTasks();
    })) {
      if (signal.aborted) {
        return;
      }
      if (ev.type === "server.connected") {
        this.resolveMonitorConnected?.();
        this.resolveMonitorConnected = null;
        continue;
      }
      await this.handleSseEvent(ev).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[opencode-offload] SSE handler error: ${redactSecrets(msg)}\n`);
      });
    }
  }

  private async handleSseEvent(ev: OpenCodeEvent): Promise<void> {
    const data = ev.data ?? {};
    const eventSessionId =
      typeof data.sessionID === "string"
        ? data.sessionID
        : typeof data.id === "string" && ev.type.startsWith("session.")
          ? data.id
          : undefined;

    if (ev.type === "session.created") {
      const parentID = typeof data.parentID === "string" ? data.parentID : undefined;
      const createdId = typeof data.id === "string" ? data.id : undefined;
      if (parentID && createdId) {
        const parentTask = this.findTaskBySessionId(parentID);
        if (parentTask) {
          await this.withTaskLock(parentTask, async () => {
            if (TERMINAL_STATUSES.has(parentTask.state.status)) {
              return;
            }
            if (!parentTask.state.session_ids.includes(createdId)) {
              parentTask.state.session_ids.push(createdId);
              this.persistState(parentTask);
              this.appendEventLog(parentTask, "child_session.created", {
                child_session_id: createdId,
                parent_id: parentID,
              });
            }
          });
        }
      }
      return;
    }

    if (ev.type === "form.created") {
      const form = data.form as FormInfo | undefined;
      if (!form?.id || !form?.sessionID) {
        return;
      }
      const task = this.findTaskBySessionId(form.sessionID);
      if (!task || TERMINAL_STATUSES.has(task.state.status)) {
        return;
      }
      await this.withTaskLock(task, async () => {
        if (TERMINAL_STATUSES.has(task.state.status)) {
          return;
        }
        await this.handleFormRequest(task, form);
      });
      return;
    }

    if (ev.type === "permission.asked") {
      const perm = data as unknown as PendingPermission;
      if (!perm?.id || !perm?.sessionID) {
        return;
      }
      const task = this.findTaskBySessionId(perm.sessionID);
      if (!task || TERMINAL_STATUSES.has(task.state.status)) {
        return;
      }
      await this.withTaskLock(task, async () => {
        if (TERMINAL_STATUSES.has(task.state.status)) {
          return;
        }
        await this.handlePermissionRequest(task, perm);
      });
      return;
    }

    if (ev.type === "permission.replied") {
      const sid = typeof data.sessionID === "string" ? data.sessionID : undefined;
      const reqId = typeof data.requestID === "string" ? data.requestID : undefined;
      const task = sid ? this.findTaskBySessionId(sid) : undefined;
      if (task && reqId) {
        await this.withTaskLock(task, async () => {
          const found = [...task.escalations.values()].find(
            (esc) => esc.kind === "permission" && esc.id === reqId && esc.session_id === sid,
          );
          if (found) {
            const key = escalationKey(found);
            task.resolvingEscalations.delete(key);
            this.removeEscalation(task, key);
            if (task.escalations.size === 0) {
              if (task.state.status === "needs_permission") {
                task.state.status = "running";
              }
              this.resumeIdleTimer(task);
            } else {
              task.state.status = this.statusForHead(task);
            }
            task.state.last_activity_ms = Date.now();
            this.persistState(task);
            this.appendEventLog(task, "permission.replied", { request_id: reqId });
            if (task.escalations.size > 0 && this.isTaskInWakeState(task)) {
              this.notifyWaiters(task);
            }
          }
        });
      }
      return;
    }

    if (ev.type === "form.replied" || ev.type === "form.cancelled") {
      const sid = typeof data.sessionID === "string" ? data.sessionID : undefined;
      const formId = typeof data.id === "string" ? data.id : undefined;
      const task = sid ? this.findTaskBySessionId(sid) : undefined;
      if (task && formId) {
        await this.withTaskLock(task, async () => {
          const found = [...task.escalations.values()].find(
            (esc) => esc.kind === "form" && esc.id === formId && esc.session_id === sid,
          );
          if (found) {
            const key = escalationKey(found);
            task.resolvingEscalations.delete(key);
            this.removeEscalation(task, key);
            if (task.escalations.size === 0) {
              if (task.state.status === "needs_input") {
                task.state.status = "running";
              }
              this.resumeIdleTimer(task);
            } else {
              task.state.status = this.statusForHead(task);
            }
            task.state.last_activity_ms = Date.now();
            this.persistState(task);
            this.appendEventLog(task, ev.type, { form_id: formId });
            if (task.escalations.size > 0 && this.isTaskInWakeState(task)) {
              this.notifyWaiters(task);
            }
          }
        });
      }
      return;
    }

    if (!eventSessionId) {
      return;
    }
    const task = this.findTaskBySessionId(eventSessionId);
    if (!task || TERMINAL_STATUSES.has(task.state.status)) {
      return;
    }

    task.state.last_activity_ms = Date.now();
    if (ev.type.startsWith("session.execution.")) {
      task.state.seen_active_or_outcome = true;
    }

    if (
      eventSessionId === task.state.session_id &&
      (ev.type === "session.execution.succeeded" ||
        ev.type === "session.execution.failed" ||
        ev.type === "session.execution.interrupted")
    ) {
      this.appendEventLog(task, ev.type, { session_id: eventSessionId });
      void this.verifyAndCompleteIfIdle(task).catch(() => undefined);
    }
  }

  private async handlePermissionRequest(
    task: RuntimeTask,
    perm: PendingPermission,
  ): Promise<void> {
    if (TERMINAL_STATUSES.has(task.state.status)) return;
    const key = `permission:${perm.sessionID}:${perm.id}`;
    if (task.escalations.has(key) || task.resolvingEscalations.has(key)) {
      return;
    }
    const now = Date.now();
    const ttlMs = task.state.escalation_ttl_seconds * 1000;
    const escalation: PendingPermissionEscalation = {
      kind: "permission",
      id: perm.id,
      session_id: perm.sessionID,
      action: perm.action,
      resources: Array.isArray(perm.resources) ? perm.resources : [],
      ...(Array.isArray(perm.save) ? { save: perm.save } : {}),
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString(),
    };

    if (!this.enqueueEscalation(task, escalation)) {
      return;
    }
    task.state.status = this.statusForHead(task);
    this.pauseIdleTimer(task, now);
    this.persistState(task);
    this.appendEventLog(task, "permission.asked", {
      request_id: perm.id,
      session_id: perm.sessionID,
      action: perm.action,
      resources: escalation.resources,
      escalation_key: key,
      pending_escalation_count: task.escalations.size,
      escalation_count: task.state.escalation_count,
      max_escalations: task.state.max_escalations,
    });

    const breach = this.escalationBudgetBreach(task);
    if (breach) {
      this.appendEventLog(task, "budget.escalation_exceeded", {
        reason: breach,
        escalation_count: task.state.escalation_count,
        max_escalations: task.state.max_escalations,
      });
      await this.abortForBudget(task, breach);
      return;
    }
    this.notifyWaiters(task);
  }

  private async handleFormRequest(task: RuntimeTask, form: FormInfo): Promise<void> {
    if (TERMINAL_STATUSES.has(task.state.status)) return;
    if (isSecretBearingForm(form)) {
      this.appendEventLog(task, "form.secret_blocked", {
        form_id: form.id,
        session_id: form.sessionID,
        title: form.title,
      });
      await this.client
        .cancelForm(
          form.sessionID,
          form.id,
          "Bridge security policy blocked a credential/secret-bearing form prompt; proceed without requesting secrets.",
        )
        .catch(() => undefined);
      return;
    }

    const key = `form:${form.sessionID}:${form.id}`;
    if (task.escalations.has(key) || task.resolvingEscalations.has(key)) {
      return;
    }

    const now = Date.now();
    const ttlMs = task.state.escalation_ttl_seconds * 1000;
    const escalation: PendingFormEscalation = {
      kind: "form",
      id: form.id,
      session_id: form.sessionID,
      title: form.title,
      metadata: form.metadata,
      fields: Array.isArray(form.fields) ? form.fields : [],
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString(),
    };

    if (!this.enqueueEscalation(task, escalation)) {
      return;
    }
    task.state.status = this.statusForHead(task);
    this.pauseIdleTimer(task, now);
    this.persistState(task);
    this.appendEventLog(task, "form.created", {
      form_id: form.id,
      session_id: form.sessionID,
      title: form.title,
      escalation_key: key,
      pending_escalation_count: task.escalations.size,
      escalation_count: task.state.escalation_count,
      max_escalations: task.state.max_escalations,
    });

    const breach = this.escalationBudgetBreach(task);
    if (breach) {
      this.appendEventLog(task, "budget.escalation_exceeded", {
        reason: breach,
        escalation_count: task.state.escalation_count,
        max_escalations: task.state.max_escalations,
      });
      await this.abortForBudget(task, breach);
      return;
    }
    this.notifyWaiters(task);
  }

  private async expireEscalationByKey(task: RuntimeTask, key: string): Promise<void> {
    if (TERMINAL_STATUSES.has(task.state.status) || task.resolvingEscalations.has(key)) {
      return;
    }
    const esc = task.escalations.get(key);
    if (!esc) {
      return;
    }
    // Synchronously remove + clear this escalation's timer before any await
    // so a concurrent respond/reconcile cannot double-expire it.
    task.resolvingEscalations.add(key);
    this.removeEscalation(task, key);
    if (esc.kind === "ticket") {
      this.markTicketResolved(task, esc.id, "expired");
    }
    if (task.escalations.size === 0) {
      task.state.status = "running";
      this.resumeIdleTimer(task);
    } else {
      task.state.status = this.statusForHead(task);
    }
    task.state.last_activity_ms = Date.now();
    this.persistState(task);
    this.appendEventLog(task, "escalation.ttl_expired", { escalation_kind: esc.kind, id: esc.id, escalation_key: key });
    if (task.escalations.size > 0 && this.isTaskInWakeState(task)) {
      this.notifyWaiters(task);
    }

    let ticketExpired = false;
    try {
      if (esc.kind === "permission") {
        await this.client
          .replyPermission(
            esc.session_id,
            esc.id,
            "reject",
            "Escalation timed out waiting for orchestrator response; continue safely without this action or summarize.",
          )
          .catch(() => undefined);
      } else if (esc.kind === "form") {
        await this.client
          .cancelForm(
            esc.session_id,
            esc.id,
            "Escalation timed out waiting for orchestrator input; make reasonable assumptions and continue.",
          )
          .catch(() => undefined);
      } else {
        ticketExpired = true;
        this.appendEventLog(task, "ticket.expired", {
          ticket_id: esc.id,
          session_id: esc.session_id,
          escalation_key: key,
          expires_at: esc.expires_at,
        });
        const expiryText =
          `[orchestrator ticket ${esc.id} expired at ${esc.expires_at}] ` +
          `No orchestrator reply arrived before the ticket TTL. Proceed using your best reasonable assumption and state it in your final summary; do not block.`;
        try {
          const delivered = await this.deliverTicketTransition(task, esc.session_id, expiryText);
          this.appendEventLog(task, "ticket.expiry_delivered", {
            ticket_id: esc.id,
            escalation_key: key,
            delivered_as: delivered,
          });
        } catch (err) {
          this.appendEventLog(task, "ticket.expiry_delivery_failed", {
            ticket_id: esc.id,
            escalation_key: key,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }
    } finally {
      task.resolvingEscalations.delete(key);
      if (ticketExpired && !TERMINAL_STATUSES.has(task.state.status)) {
        // Explicit completion-gate re-entry after a TTL ticket transition so
        // the task cannot stall in a post-expiry running state.
        setTimeout(() => {
          void this.reconcileTask(task).catch(() => undefined);
        }, 0);
      }
    }
  }

  /**
   * Delivers a ticket answer or TTL expiry into the asking session. Fast path
   * uses `steer` when the asking session is active; idle sessions receive a
   * `queue` prompt (never a silent synthetic `{resume:false}`).
   */
  private async deliverTicketTransition(
    task: RuntimeTask,
    sessionId: string,
    text: string,
  ): Promise<"steer" | "queue"> {
    let isActive = false;
    try {
      const activeMap = await this.client.listActive();
      isActive = Object.prototype.hasOwnProperty.call(activeMap, sessionId);
    } catch {
      isActive = false;
    }
    const deliveredAs: "steer" | "queue" = isActive ? "steer" : "queue";
    const previousSeen = task.state.seen_active_or_outcome;
    if (deliveredAs === "queue") {
      task.state.seen_active_or_outcome = false;
    }
    try {
      await this.client.prompt(sessionId, text, deliveredAs);
    } catch (err) {
      if (deliveredAs === "queue") {
        task.state.seen_active_or_outcome = previousSeen;
      }
      throw err;
    }
    task.state.last_activity_ms = Date.now();
    this.persistState(task);
    return deliveredAs;
  }

  private async expirePendingEscalation(task: RuntimeTask): Promise<void> {
    const head = this.headEscalation(task) ?? task.state.pending_escalation;
    if (!head) {
      return;
    }
    await this.expireEscalationByKey(task, escalationKey(head));
  }

  private async reconcileAllTasks(): Promise<void> {
    for (const task of this.tasks.values()) {
      if (TERMINAL_STATUSES.has(task.state.status)) {
        continue;
      }
      await this.reconcileTask(task).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[opencode-offload] reconcile error: ${redactSecrets(msg)}\n`);
      });
    }
    this.stopMonitorIfIdle();
  }

  /** Filters shells to those attributable to this task (directory/session/time). */
  private filterShellsForTask(task: RuntimeTask, shells: ShellJobInfo[]): ShellJobInfo[] {
    const tree = new Set(task.state.session_ids);
    return shells.filter((job) => {
      if (job.status !== "running") {
        return false;
      }
      const jobDir = shellJobDirectory(job);
      if (jobDir && !isPathWithinDirectory(jobDir, task.state.working_dir)) {
        return false;
      }
      const owner =
        (typeof job.sessionID === "string" ? job.sessionID : undefined) ??
        (typeof job.sessionId === "string" ? job.sessionId : undefined) ??
        (typeof job.metadata?.sessionID === "string" ? job.metadata.sessionID : undefined) ??
        (typeof job.metadata?.sessionId === "string" ? job.metadata.sessionId : undefined);
      if (owner) {
        return tree.has(owner);
      }
      if (
        task.state.isolation === "readonly" &&
        typeof job.time?.started === "number" &&
        job.time.started < task.state.started_at_ms - 2_000
      ) {
        return false;
      }
      return true;
    });
  }

  private async fetchRelevantRunningShells(task: RuntimeTask): Promise<ShellJobInfo[]> {
    const raw = await this.client.listRunningShells(task.state.working_dir, {
      sessionIds: task.state.session_ids,
      startedAtMs: task.state.started_at_ms,
      readonly: task.state.isolation === "readonly",
    });
    return this.filterShellsForTask(task, raw);
  }

  /** Local (no-REST) wall/idle budget check used at the very start of reconcile. */
  private checkLocalBudgets(task: RuntimeTask, now: number): string | null {
    const escBreach = this.escalationBudgetBreach(task);
    if (escBreach) return escBreach;
    const s = task.state;
    if (s.max_wall_seconds !== null && now - s.started_at_ms > s.max_wall_seconds * 1000) {
      return `max_wall_seconds (${s.max_wall_seconds}s) exceeded`;
    }
    if (
      s.max_idle_seconds !== null &&
      s.status === "running" &&
      s.idle_paused_since_ms === undefined &&
      task.escalations.size === 0 &&
      now - s.last_activity_ms > s.max_idle_seconds * 1000
    ) {
      return `max_idle_seconds (${s.max_idle_seconds}s) exceeded`;
    }
    return null;
  }

  private async reconcileTask(task: RuntimeTask): Promise<void> {
    // If bridge verification is currently running outside the lock, enforce
    // wall budget and escalation budget breaches by aborting the in-flight
    // verification controller and waiting for finalization OUTSIDE the task
    // lock (never inside it).
    if (task.verifyAbortController && !task.verifyAbortController.signal.aborted) {
      const s = task.state;
      const wallBreach =
        s.max_wall_seconds !== null && Date.now() - s.started_at_ms > s.max_wall_seconds * 1000
          ? `max_wall_seconds (${s.max_wall_seconds}s) exceeded`
          : null;
      const breach = wallBreach ?? this.escalationBudgetBreach(task);
      if (breach) {
        await this.withTaskLock(task, async () => {
          if (!TERMINAL_STATUSES.has(task.state.status) && !task.pendingBudgetBreachReason) {
            await this.abortForBudget(task, breach);
          }
        });
        const pending = task.finalizationPromise;
        if (pending) {
          await pending.catch(() => undefined);
        }
        return;
      }
    }
    const shouldVerifyCompletion = await this.withTaskLock(task, () =>
      this.reconcileTaskInternal(task),
    );
    if (shouldVerifyCompletion) {
      await this.verifyAndCompleteIfIdle(task);
    }
  }

  private async reconcileTaskInternal(task: RuntimeTask): Promise<boolean> {
    if (TERMINAL_STATUSES.has(task.state.status) || task.finalizing) {
      return false;
    }

    // 0. Budget first, BEFORE any OpenCode REST calls, so a wall/idle breach
    // finalizes locally even when OpenCode is down/throwing.
    const localBreach = this.checkLocalBudgets(task, Date.now());
    if (localBreach) {
      await this.abortForBudget(task, localBreach);
      return false;
    }

    // 0b. Expire escalations already past expires_at (e.g. persisted across a
    // restart) immediately, before any discovery that would resurrect them.
    {
      const nowMs = Date.now();
      for (const esc of this.sortedEscalations(task)) {
        const expiresAtMs = Date.parse(esc.expires_at);
        if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) {
          await this.expireEscalationByKey(task, escalationKey(esc));
        }
      }
      if (TERMINAL_STATUSES.has(task.state.status)) {
        return false;
      }
    }

    // 1. Discover any newly spawned child sessions
    const children = await this.client.listChildSessions(task.state.session_id);
    let sessionListChanged = false;
    for (const child of children) {
      if (!task.state.session_ids.includes(child.id)) {
        task.state.session_ids.push(child.id);
        sessionListChanged = true;
      }
    }
    if (sessionListChanged) {
      this.persistState(task);
    }

    // 2. Check pending permissions & forms across full session tree.
    // Enqueue ALL of them into the keyed queue (never clobber the head).
    const serverEscalationKeys = new Set<string>();
    for (const sid of task.state.session_ids) {
      const [perms, forms] = await Promise.all([
        this.client.listPendingPermissions(sid),
        this.client.listPendingForms(sid),
      ]);
      for (const perm of perms) {
        serverEscalationKeys.add(`permission:${perm.sessionID}:${perm.id}`);
        await this.handlePermissionRequest(task, perm);
      }
      for (const form of forms) {
        serverEscalationKeys.add(`form:${form.sessionID}:${form.id}`);
        await this.handleFormRequest(task, form);
      }
    }
    if (task.escalations.size > 0 && (task.state.status === "needs_permission" || task.state.status === "needs_input" || task.state.status === "running")) {
      // Head escalation drives wake status; if the queue is non-empty we are waiting.
      if (serverEscalationKeys.size > 0 || task.state.status !== "running") {
        task.state.status = this.statusForHead(task);
      }
    }

    // Clear stale escalations resolved outside our handler (no longer on the
    // server and not currently being resolved by respond/expire). Prune
    // every stale key individually — never gate on
    // `serverEscalationKeys.size === 0`, or a stale head would linger
    // whenever another escalation is still live on the server.
    this.pruneStaleEscalations(task, serverEscalationKeys);

    if (
      task.escalations.size > 0 &&
      (task.state.status === "needs_permission" || task.state.status === "needs_input")
    ) {
      return false;
    }

    // 3. Check active sessions & running shells
    const [activeMap, runningShells] = await Promise.all([
      this.client.listActive(),
      this.fetchRelevantRunningShells(task),
    ]);
    const anyTreeSessionActive = task.state.session_ids.some((sid) => sid in activeMap);
    if (anyTreeSessionActive && !task.state.seen_active_or_outcome) {
      task.state.seen_active_or_outcome = true;
      this.persistState(task);
    }
    task.state.running_shells_count = runningShells.length;

    const now = Date.now();
    if (runningShells.length > 0) {
      task.state.last_activity_ms = now;
      if (this.pauseIdleTimer(task, now)) {
        this.persistState(task);
      }
    } else if (task.state.status === "running") {
      if (this.resumeIdleTimer(task, now)) {
        this.persistState(task);
      }
    }

    // 4. Budget checks (cost requires REST; wall/idle already checked locally)
    const breach = await this.checkBudgets(task, now);
    if (breach) {
      await this.abortForBudget(task, breach);
      return false;
    }

    // 5. Verified completion gate if tree appears idle. Require the
    // seen-active-or-outcome latch: never complete a task merely because
    // 2s elapsed with no root outcome (startup false-complete race).
    if (!anyTreeSessionActive && runningShells.length === 0 && task.state.status === "running") {
      const rootInfo = await this.client.getSession(task.state.session_id);
      if (rootInfo.outcome && !task.state.seen_active_or_outcome) {
        task.state.seen_active_or_outcome = true;
        this.persistState(task);
      }
      if (task.state.seen_active_or_outcome) {
        return true;
      }
    }
    return false;
  }

  private async checkBudgets(task: RuntimeTask, now: number): Promise<string | null> {
    const s = task.state;
    if (s.max_wall_seconds !== null && now - s.started_at_ms > s.max_wall_seconds * 1000) {
      return `max_wall_seconds (${s.max_wall_seconds}s) exceeded`;
    }
    if (
      s.max_idle_seconds !== null &&
      s.status === "running" &&
      s.idle_paused_since_ms === undefined &&
      now - s.last_activity_ms > s.max_idle_seconds * 1000
    ) {
      return `max_idle_seconds (${s.max_idle_seconds}s) exceeded`;
    }
    if (s.max_cost_usd !== null) {
      const usage = await this.client.computeUsageTree(s.session_id);
      s.usage = usage;
      if (usage.cost_usd_tree > s.max_cost_usd) {
        return `max_cost_usd ($${s.max_cost_usd}) exceeded (observed $${usage.cost_usd_tree})`;
      }
    }
    return null;
  }

  private async interruptAndClearEscalations(task: RuntimeTask, reason: string): Promise<void> {
    const queued = this.sortedEscalations(task);
    this.clearAllEscalations(task);
    for (const esc of queued) {
      // Best-effort reply/cancel for escalations we surfaced but the server
      // listing below might no longer return.
      if (esc.kind === "permission") {
        await this.client.replyPermission(esc.session_id, esc.id, "reject", reason).catch(() => undefined);
      } else if (esc.kind === "form") {
        await this.client.cancelForm(esc.session_id, esc.id, reason).catch(() => undefined);
      } else {
        this.markTicketResolved(task, esc.id, "cancelled");
        this.appendEventLog(task, "ticket.cancelled", {
          ticket_id: esc.id,
          session_id: esc.session_id,
          reason,
        });
      }
    }
    for (const sid of task.state.session_ids) {
      await this.client.interrupt(sid).catch(() => undefined);
      const [perms, forms] = await Promise.all([
        this.client.listPendingPermissions(sid).catch(() => []),
        this.client.listPendingForms(sid).catch(() => []),
      ]);
      for (const perm of perms) {
        await this.client.replyPermission(sid, perm.id, "reject", reason).catch(() => undefined);
      }
      for (const form of forms) {
        await this.client.cancelForm(sid, form.id, reason).catch(() => undefined);
      }
    }
  }

  private async finalizeTerminalTask(
    task: RuntimeTask,
    targetStatus: TaskStatus,
    extra: {
      error?: string;
      budgetBreachReason?: string;
      commitWorktree?: boolean;
      verificationResult?: VerificationReceipt;
      alreadyFinalizing?: boolean;
    } = {},
  ): Promise<void> {
    // Synchronous finalizing guard: set before any await and re-check
    // terminal state, so overlapping interval/SSE/budget/cancel callers can
    // never double-finalize or overwrite a receipt.
    if (TERMINAL_STATUSES.has(task.state.status)) {
      return;
    }
    if (task.finalizing && !extra.alreadyFinalizing) {
      return;
    }
    task.finalizing = true;
    const s = task.state;
    try {
    this.clearAllEscalations(task);

    // M1-4: Bridge-executed allowlisted argv[] verification gate. The gate
    // itself runs OUTSIDE withTaskLock (see verifyAndCompleteIfIdle) and passes
    // its precomputed receipt here; a failed gate withholds the checkpoint
    // commit while still allowing changes.patch capture.
    let finalStatus: TaskStatus = targetStatus;
    let finalError = extra.error;
    let commitWorktree = extra.commitWorktree ?? true;
    if (s.verification && s.verification.commands.length > 0) {
      if (targetStatus === "completed") {
        if (!extra.verificationResult) {
          throw new Error(
            "Internal error: verification gate must run outside the task lock before completing",
          );
        }
        const verificationResult = extra.verificationResult;
        s.verification_result = verificationResult;
        if (!verificationResult.passed) {
          finalStatus = "failed";
          commitWorktree = false;
          const firstFailed = verificationResult.commands.find((c) => !c.passed);
          const detail = firstFailed
            ? `${firstFailed.cmd} exited=${firstFailed.exit_code ?? "null"}${
                firstFailed.signal ? ` signal=${firstFailed.signal}` : ""
              }${firstFailed.timed_out ? " timed_out=true" : ""}`
            : verificationResult.sandbox_reason ?? "no verification command passed";
          finalError = redactSecrets(
            `Verification failed (sandbox=${verificationResult.sandbox}): ${detail}`,
          );
        } else {
          commitWorktree = true;
        }
      } else if (extra.verificationResult) {
        s.verification_result = extra.verificationResult;
      }
    }

    // Invariant: NEVER commit a verification-failing worktree, regardless of targetStatus.
    {
      const effectiveVerification = extra.verificationResult ?? s.verification_result;
      if (effectiveVerification && effectiveVerification.passed === false) {
        commitWorktree = false;
        s.verification_result = effectiveVerification;
        if (!finalError) {
          const firstFailed = effectiveVerification.commands.find((c) => !c.passed);
          const detail = firstFailed
            ? `${firstFailed.cmd} exited=${firstFailed.exit_code ?? "null"}${firstFailed.signal ? ` signal=${firstFailed.signal}` : ""}${firstFailed.timed_out ? " timed_out=true" : ""}`
            : effectiveVerification.sandbox_reason ?? "verification did not pass";
          finalError = redactSecrets(
            `Verification failed (sandbox=${effectiveVerification.sandbox}): ${detail}`,
          );
        }
      }
    }
    let budgetBreachReason = extra.budgetBreachReason ?? task.pendingBudgetBreachReason;
    if (finalStatus === "completed" && budgetBreachReason) {
      finalStatus = "budget_exceeded";
      const effectiveVerification2 = extra.verificationResult ?? s.verification_result;
      commitWorktree = effectiveVerification2 && effectiveVerification2.passed === false ? false : true;
    }
    {
      const effectiveVerification3 = extra.verificationResult ?? s.verification_result;
      if (effectiveVerification3 && effectiveVerification3.passed === false) commitWorktree = false;
    }

    if (s.isolation === "worktree" && s.base_sha) {
      // BLOCKER 2: never snapshot (mkdir/write changes.patch) under a deleted
      // artifact root; in-memory finalization still completes cleanly.
      if (!this.isArtifactRootPresent(this.artifactRootForState(s))) {
        // skip diff snapshot entirely
      } else try {
        const validatedDir = this.validatedWorktreeDir(s);
        this.validatedBranch(s);
        if (fs.existsSync(validatedDir)) {
          const diff = await snapshotWorktreeDiff(
            validatedDir,
            s.repo_root,
            s.task_id,
            s.base_sha,
            commitWorktree,
            s.artifact_root ?? s.repo_root,
          );
          s.head_sha = diff.headSha;
          s.last_seen_sha = diff.headSha;
          s.changed_files = diff.changedFiles;
          s.diff_stat = diff.diffStat;
          s.committed = diff.committed;
          // Always the derived patch path, never a persisted arbitrary path.
          s.patch_path = this.expectedArtifactPaths(s.workspace_root, s.task_id).patch;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        s.error = s.error ? `${s.error}; diff snapshot error: ${msg}` : `diff snapshot error: ${msg}`;
      }
    }
    if (s.isolation === "readonly") {
      try {
        const headSha = await resolveCurrentHeadSha(s.working_dir);
        if (headSha) {
          s.last_seen_sha = headSha;
        }
      } catch {
        // Best-effort HEAD tracking for readonly tasks.
      }
    } else if (!s.last_seen_sha || s.last_seen_sha !== s.head_sha) {
      try {
        const headSha = await resolveCurrentHeadSha(this.validatedWorktreeDir(s));
        if (headSha) {
          s.last_seen_sha = headSha;
        }
      } catch {
        // Best-effort HEAD tracking for worktree tasks.
      }
    }

    try {
      s.usage = await this.client.computeUsageTree(s.session_id);
    } catch {
      s.usage = s.usage ?? {
        tokens_tree: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 },
        cost_usd_tree: 0,
        session_count: s.session_ids.length,
      };
    }

    let fullOutput = "";
    try {
      // O1: ascending listing truncates at the first 50 messages; read the
      // most recent page descending and reverse to chronological order so
      // output.md/receipt.summary capture the true final assistant text.
      const desc = await this.client.listRecentMessagesDesc(s.session_id, 50, "assistant");
      const messages = [...desc].reverse();
      fullOutput = extractLastAssistantText(messages);
      if (!fullOutput && desc.length === 0) {
        const asc = await this.client.listMessagesAsc(s.session_id);
        fullOutput = extractLastAssistantText(asc);
      }
      s.last_summary = truncateText(fullOutput, SUMMARY_MAX_CHARS);
    } catch {
      s.last_summary = s.last_summary ?? "";
      fullOutput = s.last_summary;
    }

    if (finalStatus === "completed") {
      const lateBreach = extra.budgetBreachReason ?? task.pendingBudgetBreachReason;
      if (lateBreach) {
        finalStatus = "budget_exceeded";
        budgetBreachReason = lateBreach;
        const effV = extra.verificationResult ?? s.verification_result;
        commitWorktree = effV && effV.passed === false ? false : true;
      }
    }
    {
      const effV2 = extra.verificationResult ?? s.verification_result;
      if (effV2 && effV2.passed === false) {
        commitWorktree = false;
        s.verification_result = effV2;
      }
    }
    s.status = finalStatus;
    s.completed_at_ms = Date.now();
    if (finalStatus === "completed") {
      this.recordProviderSuccess(s.model?.providerID ?? "", s.workspace_root, Date.now(), pinnedProviderHealthScopeForState(s));
    }
    if (finalError) {
      s.error = truncateText(redactSecrets(finalError), VERIFY_ERROR_MAX_CHARS);
    } else if (s.error) {
      s.error = truncateText(redactSecrets(s.error), VERIFY_ERROR_MAX_CHARS);
    }
    if (budgetBreachReason) {
      s.budget_breach_reason = budgetBreachReason;
    }

    const taskDir = this.getTaskDir(s.workspace_root, s.task_id);
    const derived = this.expectedArtifactPaths(s.workspace_root, s.task_id);
    const receiptPath = derived.receipt;
    const outputPath = derived.output;
    s.output_path = outputPath;
    if (s.isolation === "worktree") {
      s.patch_path = derived.patch;
    }
    const receipt: TaskReceipt = {
      task_id: s.task_id,
      status: s.status,
      session_id: s.session_id,
      isolation: s.isolation,
      model: s.model_slug,
      summary: s.last_summary ?? "",
      ...(s.error ? { error: s.error } : {}),
      ...(s.budget_breach_reason ? { budget_breach_reason: s.budget_breach_reason } : {}),
      ...(s.mode ? { mode: s.mode } : {}),
      ...(s.verification_result ? { verification: s.verification_result } : {}),
      ...(s.branch ? { git: this.buildCompactGitSummary(s) } : {}),
      usage: s.usage,
      artifacts: {
        task_dir: taskDir,
        events_path: derived.events,
        ...(s.isolation === "worktree" && fs.existsSync(derived.patch) ? { patch_path: derived.patch } : {}),
      },
      started_at: new Date(s.started_at_ms).toISOString(),
      completed_at: new Date(s.completed_at_ms).toISOString(),
      duration_ms: s.completed_at_ms - s.started_at_ms,
      ...(s.detached ? { detached: true } : {}),
      ...(() => {
        const caps = this.effectiveCapsForState(s);
        return caps.conservative_mode !== undefined
          ? {
              conservative_mode: caps.conservative_mode,
              caps_degraded: [...(caps.caps_degraded ?? [])],
            }
          : {};
      })(),
      escalation_count: s.escalation_count ?? 0,
      max_escalations: (s.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : s.max_escalations),
      auto_fix_attempts: s.auto_fix_attempts === 1 ? 1 : 0,
      auto_fix_attempts_used: s.auto_fix_attempts_used ?? 0,
      budgets: {
        auto_fix_attempts: s.auto_fix_attempts === 1 ? 1 : 0,
        auto_fix_attempts_used: s.auto_fix_attempts_used ?? 0,
      },
      ...(s.checkpoints && s.checkpoints.length > 0
        ? { checkpoints: s.checkpoints.slice(-20).map((c) => ({ ...c })) }
        : {}),
      ...(s.tickets && s.tickets.length > 0
        ? { tickets: s.tickets.slice(-20).map((t) => ({ ...t })) }
        : {}),
      ...(s.widen_globs_applied && s.widen_globs_applied.length > 0
        ? { widen_globs_applied: [...s.widen_globs_applied] }
        : {}),
      ...(s.allowed_shell_prefixes && s.allowed_shell_prefixes.length > 0
        ? { allowed_shell_prefixes: [...s.allowed_shell_prefixes] }
        : {}),
      ...(s.landed
        ? {
            landed: true,
            ...(s.landed_at ? { landed_at: s.landed_at } : {}),
            ...(s.landed_strategy ? { landed_strategy: s.landed_strategy } : {}),
            ...(s.landed_commit_sha ? { landed_commit_sha: s.landed_commit_sha } : {}),
          }
        : {}),
    };
    this.enforceCompactPayloadBudget(receipt as unknown as Record<string, unknown>, 600);

    // BLOCKER 1+2: validate components BEFORE mkdir, never write through a
    // symlinked output/receipt, and never resurrect a deleted artifact root.
    // persistState/appendEventLog below apply the same skip independently.
    if (this.isArtifactRootPresent(this.artifactRootForState(s))) {
      assertArtifactPathSafeComponents(this.artifactRootForState(s), s.task_id, ["output.md", "receipt.json"]);
      fs.mkdirSync(taskDir, { recursive: true });
      assertArtifactPathSafeComponents(this.artifactRootForState(s), s.task_id, ["output.md", "receipt.json"]);
      // Full untruncated final assistant output artifact (summary stays <=600 in receipt/state).
      const redactedOutput = redactSecrets(fullOutput);
      writeFileNoFollowSync(outputPath, redactedOutput.length > 0 && !redactedOutput.endsWith("\n") ? `${redactedOutput}\n` : redactedOutput);
      writeFileNoFollowSync(receiptPath, `${JSON.stringify(redactSecrets(receipt), null, 2)}\n`);
    }
    this.persistState(task);
    this.appendEventLog(task, `task.${finalStatus}`, {
      duration_ms: receipt.duration_ms,
      tokens_total: s.usage.tokens_tree.total,
      cost_usd_tree: s.usage.cost_usd_tree,
      ...(s.verification_result
        ? {
            verification_passed: s.verification_result.passed,
            verification_sandbox: s.verification_result.sandbox,
          }
        : {}),
    });
    this.notifyWaiters(task);
    this.stopMonitorIfIdle();
    } finally {
      // B5/NB12: always release the client-mcp lease in finally once terminal
      // status is committed, even if receipt/event persistence throws.
      if (TERMINAL_STATUSES.has(task.state.status)) {
        this.releaseClientMcpLease(task);
      }
      // TERMINAL_STATUSES permanently guards against double-finalization once a
      // terminal status is written, so the in-flight flag never outlives this call.
      task.finalizing = false;
    }
  }

  private async abortForBudget(task: RuntimeTask, reason: string): Promise<void> {
    if (TERMINAL_STATUSES.has(task.state.status)) {
      return;
    }
    if (task.finalizing) {
      // Unlocked verification gate (or in-flight finalization): never drop a
      // budget/escalation breach or let Phase 3b finalize as completed. Record
      // the breach, abort active verification, and let the finalizer observe it.
      task.pendingBudgetBreachReason = reason;
      task.state.budget_breach_reason = reason;
      if (task.verifyAbortController && !task.verifyAbortController.signal.aborted) {
        task.verifyAbortReason = "budget";
        task.verifyAbortBudgetReason = reason;
        task.verifyAbortController.abort();
      }
      this.clearAllEscalations(task);
      if (task.state.status === "needs_permission" || task.state.status === "needs_input") {
        task.state.status = "running";
      }
      this.persistState(task);
      await this.interruptAndClearEscalations(task, `Budget exceeded: ${reason}`).catch(
        () => undefined,
      );
      return;
    }
    await this.interruptAndClearEscalations(task, `Budget exceeded: ${reason}`);
    await this.finalizeTerminalTask(task, "budget_exceeded", {
      budgetBreachReason: reason,
      commitWorktree: true,
    });
  }

  private async discoverChildSessions(task: RuntimeTask): Promise<boolean> {
    const children = await this.client.listChildSessions(task.state.session_id);
    let changed = false;
    for (const child of children) {
      if (!task.state.session_ids.includes(child.id)) {
        task.state.session_ids.push(child.id);
        changed = true;
      }
    }
    return changed;
  }

  private async isTreeCompletelyIdle(task: RuntimeTask): Promise<{
    idle: boolean;
    hasEscalation: boolean;
  }> {
    // Re-list children after fetching /api/session/active until the
    // discovered session set stabilizes, closing the child-discovery race
    // where a subagent spawns between the two calls.
    let activeMap: Record<string, unknown> = {};
    let runningShells: ShellJobInfo[] = [];
    let stable = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const before = new Set(task.state.session_ids);
      await this.discoverChildSessions(task);
      [activeMap, runningShells] = await Promise.all([
        this.client.listActive(),
        this.fetchRelevantRunningShells(task),
      ]);
      const changedAfterActive = await this.discoverChildSessions(task);
      stable =
        !changedAfterActive &&
        before.size === task.state.session_ids.length &&
        [...before].every((sid) => task.state.session_ids.includes(sid));
      if (stable) {
        break;
      }
      // Set grew during active fetch: loop and re-fetch active with new set.
    }
    if (!stable) {
      // Child-session discovery never stabilized within the 5-iteration
      // cap: `activeMap`/`runningShells` come from a pass whose session
      // set has already grown stale. Report not-idle immediately instead
      // of falling through and evaluating that stale snapshot.
      return { idle: false, hasEscalation: false };
    }

    if (task.state.session_ids.some((sid) => sid in activeMap)) {
      if (!task.state.seen_active_or_outcome) {
        task.state.seen_active_or_outcome = true;
        this.persistState(task);
      }
      return { idle: false, hasEscalation: false };
    }
    task.state.running_shells_count = runningShells.length;
    if (runningShells.length > 0) {
      return { idle: false, hasEscalation: false };
    }

    const serverEscalationKeys = new Set<string>();
    for (const sid of task.state.session_ids) {
      const [perms, forms] = await Promise.all([
        this.client.listPendingPermissions(sid),
        this.client.listPendingForms(sid),
      ]);
      for (const perm of perms) {
        serverEscalationKeys.add(`permission:${perm.sessionID}:${perm.id}`);
        await this.handlePermissionRequest(task, perm);
      }
      for (const form of forms) {
        serverEscalationKeys.add(`form:${form.sessionID}:${form.id}`);
        await this.handleFormRequest(task, form);
      }
    }
    // Same stale pruning as reconcile: drop every queued key absent from
    // the server listing (and not currently resolving), even when other
    // escalations are still live; if the queue empties out while waiting,
    // `pruneStaleEscalations` resets status to `running` + resumes idle.
    this.pruneStaleEscalations(task, serverEscalationKeys);
    if (task.escalations.size > 0) {
      return { idle: false, hasEscalation: true };
    }

    return { idle: true, hasEscalation: task.escalations.size > 0 };
  }

  /** M2-3: budget-headroom check gating the single opt-in auto-fix continuation. */
  private async autoFixBudgetBreach(task: RuntimeTask): Promise<string | null> {
    const s = task.state;
    const now = Date.now();
    if (s.max_wall_seconds !== null && now - s.started_at_ms > s.max_wall_seconds * 1000) {
      return `max_wall_seconds (${s.max_wall_seconds}s) exceeded`;
    }
    if (
      s.max_idle_seconds !== null &&
      s.status === "running" &&
      s.idle_paused_since_ms === undefined &&
      now - s.last_activity_ms > s.max_idle_seconds * 1000
    ) {
      return `max_idle_seconds (${s.max_idle_seconds}s) exceeded`;
    }
    const escBreach = this.escalationBudgetBreach(task);
    if (escBreach) return escBreach;
    if (s.max_cost_usd !== null) {
      try {
        const usage = await this.client.computeUsageTree(s.session_id);
        s.usage = usage;
        const costBreached =
          s.max_cost_usd === 0 ? usage.cost_usd_tree > 0 : usage.cost_usd_tree >= s.max_cost_usd;
        if (costBreached) {
          return `max_cost_usd ($${s.max_cost_usd}) exceeded (observed $${usage.cost_usd_tree})`;
        }
      } catch {
        // Fail closed: no valid usage check => refuse auto-fix retry.
        return `max_cost_usd ($${s.max_cost_usd}) cannot be verified (usage check failed; fail closed)`;
      }
    }
    return null;
  }

  /** M2-3: builds the bounded auto-fix continuation instruction from failed verification tails (redacted). */
  private buildAutoFixInstruction(result: VerificationReceipt): string {
    const lines: string[] = [
      "Bridge verification failed. Fix the failures below and complete the original goal; do not merely restate results.",
      "Verification failure tail (redacted, untrusted tool output):",
    ];
    let budget = ASK_AUTO_FIX_TAIL_MAX_CHARS;
    for (const cmd of result.commands) {
      if (cmd.passed) continue;
      const tail = redactSecrets(cmd.tail ?? "").slice(0, Math.max(0, budget));
      budget -= tail.length;
      lines.push(
        `- [${cmd.index}] ${cmd.cmd} exit=${cmd.exit_code ?? "null"}${cmd.signal ? ` signal=${cmd.signal}` : ""}${cmd.timed_out ? " timed_out=true" : ""}\n${tail}`,
      );
      if (budget <= 0) break;
    }
    if (result.commands.every((c) => c.passed)) {
      lines.push(`- ${result.sandbox_reason ?? "verification did not pass"}`);
    }
    const text = redactSecrets(lines.join("\n")) as string;
    return text.length > CONTINUE_MAX_CHARS ? text.slice(0, CONTINUE_MAX_CHARS) : text;
  }

  private async verifyAndCompleteIfIdle(task: RuntimeTask): Promise<void> {
    // Phase 1 (locked): confirm initial idle state and claim `task.verifying`.
    const phase1Ok = await this.withTaskLock(task, async () => {
      if (
        task.verifying ||
        task.finalizing ||
        TERMINAL_STATUSES.has(task.state.status) ||
        task.state.status !== "running"
      ) {
        return false;
      }
      task.verifying = true;
      try {
        const firstCheck = await this.isTreeCompletelyIdle(task);
        if (!firstCheck.idle || firstCheck.hasEscalation) {
          task.verifying = false;
          return false;
        }
        return true;
      } catch (err) {
        task.verifying = false;
        throw err;
      }
    });
    if (!phase1Ok) {
      return;
    }

    // Settle sleep runs OUTSIDE withTaskLock so concurrent cancel/respond/reconcile
    // calls are never blocked.
    await sleep(COMPLETION_SETTLE_MS);

    // Phase 2 (locked): re-verify idle, inspect root outcome, and either
    // finalize immediately (no verification gate) or claim `task.finalizing`
    // and return the unlocked verification gate plan.
    interface VerifyGatePlan {
      taskDir: string;
      worktree: string;
      repoRoot: string;
      readonlyWorktree: boolean;
      verification: NormalizedVerification;
      overallTimeoutMs: number;
      controller: AbortController;
      resolveFinalization: () => void;
    }
    let gatePlan: VerifyGatePlan | null = null;
    try {
      gatePlan = await this.withTaskLock(task, async (): Promise<VerifyGatePlan | null> => {
        if (
          !task.verifying ||
          task.finalizing ||
          TERMINAL_STATUSES.has(task.state.status) ||
          task.state.status !== "running"
        ) {
          return null;
        }
        const secondCheck = await this.isTreeCompletelyIdle(task);
        if (!secondCheck.idle || secondCheck.hasEscalation) {
          return null;
        }

        const rootInfo = await this.client.getSession(task.state.session_id);
        if (rootInfo.outcome && !task.state.seen_active_or_outcome) {
          task.state.seen_active_or_outcome = true;
          this.persistState(task);
        }
        // Startup false-complete guard: never finalize with neither observed
        // activity nor a root outcome.
        if (!task.state.seen_active_or_outcome) {
          return null;
        }
        const terminalStatus: TaskStatus =
          rootInfo.outcome === "failed" || rootInfo.outcome === "interrupted" ? "failed" : "completed";

        let outcomeError: string | undefined;
        if (terminalStatus === "failed") {
          outcomeError = `OpenCode session ended with outcome="${rootInfo.outcome}"`;
          try {
            const recent = await this.client.listRecentMessagesDesc(task.state.session_id, 5);
            const idleError = extractLatestIdleError(recent);
            if (idleError) {
              outcomeError = `${outcomeError}; ${idleError}`;
              this.recordProviderHealth(task.state.model?.providerID ?? "", idleError, idleError, Date.now(), task.state.workspace_root, pinnedProviderHealthScopeForState(task.state));
            }
          } catch {
            // Idle-error diagnostics are best-effort; never mask the outcome.
          }
        }

        // Re-verify idle immediately before finalizing or claiming verification.
        const finalCheck = await this.isTreeCompletelyIdle(task);
        if (!finalCheck.idle || finalCheck.hasEscalation) {
          return null;
        }
        if (
          !task.verifying ||
          TERMINAL_STATUSES.has(task.state.status) ||
          task.state.status !== "running" ||
          task.finalizing
        ) {
          return null;
        }

        const s = task.state;
        const needsVerification =
          terminalStatus === "completed" &&
          Boolean(s.verification && s.verification.commands.length > 0);
        if (!needsVerification) {
          await this.finalizeTerminalTask(task, terminalStatus, {
            ...(outcomeError ? { error: outcomeError } : {}),
            commitWorktree: true,
          });
          return null;
        }

        const verification = s.verification!;
        const timeoutSeconds = verification.timeout_seconds ?? DEFAULT_VERIFICATION_TIMEOUT_SECONDS;
        let overallTimeoutMs = timeoutSeconds * 1000;
        if (s.max_wall_seconds !== null) {
          const remainingWallMs = s.max_wall_seconds * 1000 - (Date.now() - s.started_at_ms);
          if (remainingWallMs <= 0) {
            await this.finalizeTerminalTask(task, "budget_exceeded", {
              budgetBreachReason: `max_wall_seconds (${s.max_wall_seconds}s) exceeded`,
              commitWorktree: true,
            });
            return null;
          }
          overallTimeoutMs = Math.min(overallTimeoutMs, remainingWallMs);
        }

        const worktree =
          s.isolation === "worktree" ? this.validatedWorktreeDir(s) : path.resolve(s.working_dir);
        const taskDir = this.getTaskDir(s.workspace_root, s.task_id);
        // BLOCKER 2: never mkdir under a deleted artifact root (the verify
        // log writer applies the same skip); getTaskDir above already
        // validated existing components before any mkdir here.
        if (this.isArtifactRootPresent(this.artifactRootForState(s))) {
          fs.mkdirSync(taskDir, { recursive: true });
        }
        const controller = new AbortController();
        let resolveFinalization!: () => void;
        const finalizationPromise = new Promise<void>((res) => {
          resolveFinalization = res;
        });

        task.finalizing = true;
        task.verifyAbortController = controller;
        task.verifyAbortReason = undefined;
        task.verifyAbortBudgetReason = undefined;
        task.pendingBudgetBreachReason = undefined;
        task.cancelRequestedCommitWorktree = undefined;
        task.finalizationPromise = finalizationPromise;
        this.appendEventLog(task, "verification.started", {
          command_count: verification.commands.length,
          timeout_seconds: timeoutSeconds,
        });
        this.writeLiveStatusSnapshot(task);

        return {
          taskDir,
          worktree,
          repoRoot: s.repo_root,
          readonlyWorktree: s.isolation === "readonly",
          verification,
          overallTimeoutMs,
          controller,
          resolveFinalization,
        };
      });
    } finally {
      if (!gatePlan) {
        task.verifying = false;
      }
    }

    if (!gatePlan) {
      return;
    }

    // Phase 3a (unlocked): run bridge verification gate with abort signal & bounded deadline.
    let verificationResult: VerificationReceipt;
    try {
      try {
        verificationResult = await runVerificationGate({
          taskId: task.state.task_id,
          taskDir: gatePlan.taskDir,
          worktree: gatePlan.worktree,
          repoRoot: gatePlan.repoRoot,
          readonlyWorktree: gatePlan.readonlyWorktree,
          verification: gatePlan.verification,
          signal: gatePlan.controller.signal,
          overallTimeoutMs: gatePlan.overallTimeoutMs,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        verificationResult = {
          passed: false,
          sandbox: "non-userns-fallback",
          sandbox_reason: redactSecrets(msg).slice(0, 200),
          residual_exposures: [...NON_USERNS_RESIDUAL_EXPOSURES],
          timeout_seconds:
            gatePlan.verification.timeout_seconds ?? DEFAULT_VERIFICATION_TIMEOUT_SECONDS,
          duration_ms: 0,
          commands: [],
        };
      }

      // Phase 3b (locked): commit/withhold and persist terminal receipt.
      await this.withTaskLock(task, async () => {
        const abortReason = task.verifyAbortReason;
        const pendingBreach = task.pendingBudgetBreachReason;
        if (abortReason === "shutdown") {
          task.finalizing = false;
          return;
        }
        this.appendEventLog(
          task,
          verificationResult.passed ? "verification.completed" : "verification.failed",
          {
            passed: verificationResult.passed,
            sandbox: verificationResult.sandbox,
            duration_ms: verificationResult.duration_ms,
            command_count: verificationResult.commands.length,
            ...(abortReason ? { abort_reason: abortReason } : {}),
          },
        );
        if (abortReason === "cancelled") {
          await this.finalizeTerminalTask(task, "cancelled", {
            alreadyFinalizing: true,
            verificationResult,
            commitWorktree: task.cancelRequestedCommitWorktree ?? false,
          });
        } else if (abortReason === "budget" || pendingBreach) {
          await this.finalizeTerminalTask(task, "budget_exceeded", {
            alreadyFinalizing: true,
            verificationResult,
            budgetBreachReason:
              task.verifyAbortBudgetReason ??
              pendingBreach ??
              `max_wall_seconds (${task.state.max_wall_seconds ?? 0}s) exceeded`,
            commitWorktree: false,
          });
        } else if (
          !verificationResult.passed &&
          task.state.auto_fix_attempts === 1 &&
          (task.state.auto_fix_attempts_used ?? 0) < 1
        ) {
          // M2-3 opt-in auto-fix (at most once): dispatch exactly one bounded
          // continuation ATOMICALLY inside this locked Phase 3b callback —
          // no unlock, no public continueTask re-acquisition, and no
          // verifying=false/finalizing=false window before the prompt.
          const breach =
            pendingBreach ??
            (abortReason === "budget"
              ? (task.verifyAbortBudgetReason ?? `max_wall_seconds (${task.state.max_wall_seconds ?? 0}s) exceeded`)
              : undefined) ??
            (await this.autoFixBudgetBreach(task));
          if (breach) {
            await this.finalizeTerminalTask(task, "budget_exceeded", {
              alreadyFinalizing: true,
              verificationResult,
              budgetBreachReason: breach,
              commitWorktree: false,
            });
          } else if (task.cancelRequested || abortReason === "cancelled") {
            await this.finalizeTerminalTask(task, "cancelled", {
              alreadyFinalizing: true,
              verificationResult,
              commitWorktree: false,
            });
          } else {
            task.state.auto_fix_attempts_used = (task.state.auto_fix_attempts_used ?? 0) + 1;
            task.state.verification_result = verificationResult;
            const instruction = this.buildAutoFixInstruction(verificationResult);
            task.pendingAutoFixInstruction = undefined;
            this.appendEventLog(task, "verification.auto_fix_scheduled", {
              auto_fix_attempts: 1,
              auto_fix_attempts_used: task.state.auto_fix_attempts_used,
              sandbox: verificationResult.sandbox,
            });
            this.persistState(task);
            this.writeLiveStatusSnapshot(task);
            try {
              await this.continueTaskLocked(
                task,
                validateContinueInstruction(instruction),
                undefined,
                { fromAutoFixDispatch: true },
                false,
                task.state.auto_fix_attempts === 1 ? 1 : 0,
              );
              // Success: task is running again (verification_result cleared
              // for the new turn by the helper). Budget fail-closed inside
              // the helper finalizes budget_exceeded itself and returns.
            } catch (err) {
              const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
              process.stderr.write(`[opencode-offload] auto-fix continuation failed: ${msg}\n`);
              if (TERMINAL_STATUSES.has(task.state.status)) {
                // Helper already finalized (e.g. budget fail-closed).
              } else if (task.cancelRequested || task.verifyAbortReason === "cancelled") {
                // Rollback already restored the failed verification_result;
                // re-pin it so cancel can never commit this worktree.
                task.state.verification_result = verificationResult;
                await this.finalizeTerminalTask(task, "cancelled", {
                  alreadyFinalizing: true,
                  verificationResult,
                  commitWorktree: false,
                });
              } else {
                await this.finalizeTerminalTask(task, "failed", {
                  alreadyFinalizing: true,
                  error: `auto-fix continuation failed: ${msg}`,
                  verificationResult,
                  commitWorktree: false,
                });
              }
            }
          }
        } else {
          await this.finalizeTerminalTask(task, "completed", {
            alreadyFinalizing: true,
            verificationResult,
            commitWorktree: true,
          });
        }
      });
      // Auto-fix continuation (if any) was dispatched atomically inside the
      // Phase 3b lock above via continueTaskLocked; there is deliberately no
      // unlocked dispatch window here.
    } finally {
      task.verifyAbortController = undefined;
      task.verifyAbortReason = undefined;
      task.verifyAbortBudgetReason = undefined;
      if (TERMINAL_STATUSES.has(task.state.status)) {
        task.pendingBudgetBreachReason = undefined;
      }
      task.cancelRequestedCommitWorktree = undefined;
      task.finalizationPromise = undefined;
      task.verifying = false;
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        task.finalizing = false;
      }
      gatePlan.resolveFinalization();
    }
  }

  async startTask(input: StartTaskInput): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    // M6: strict runtime isolation validation (rejects "Readonly", trailing
    // spaces, non-string types, etc.).
    validateIsolation(input.isolation);
    // M8: full allow_shell and scoped prefixes are mutually exclusive.
    if (
      input.allow_shell === true &&
      Array.isArray(input.allowed_shell_prefixes) &&
      input.allowed_shell_prefixes.length > 0
    ) {
      throw new Error(
        "cannot specify both allow_shell: true and allowed_shell_prefixes; choose either full allow_shell or scoped allowed_shell_prefixes",
      );
    }
    if (input.detached !== undefined && typeof input.detached !== "boolean") {
      throw new Error("detached must be a boolean when supplied");
    }
    const validatedWakeOn = validateWakeOn(input.wake_on);
    const maxEscalations = validateMaxEscalations(input.max_escalations);
    const autoFixAttempts = resolveAutoFixAttempts(input);
    const goal = input.goal?.trim();
    if (!goal) {
      throw new Error("goal is required");
    }

    // Policy enforcement happens BEFORE task-slot reservation or any
    // worktree/session/artifact side effects. A corrupt or symlinked
    // config.json fails closed; allowed_models is hard-enforced.
    const loadedConfig = loadBridgeConfig(this.stateDir);
    if (loadedConfig.status === "error") {
      this.assertTaskModelAllowed("", loadedConfig);
    }
    const { slug: modelSlug, model } = parseModelSlug(
      input.model,
      loadedConfig.status === "ok" ? loadedConfig.defaultModel : null,
    );
    this.assertTaskModelAllowed(modelSlug, loadedConfig);

    const taskId = input.task_id?.trim() || generateTaskId();
    assertSafeTaskId(taskId);
    // B1 TOCTOU fix: synchronous slot reservation BEFORE any await. The
    // duplicate-id and max_parallel checks + reservation happen atomically
    // in this tick, so concurrent startTask calls cannot both pass.
    if (this.tasks.has(taskId) || this.pendingStartTaskIds.has(taskId)) {
      throw new Error(`Task ${taskId} already exists`);
    }
    const active = this.activeCount();
    if (active + this.pendingStartTaskIds.size >= this.maxParallel) {
      throw new Error(
        `max_parallel exceeded: ${active + this.pendingStartTaskIds.size} active task(s) already running (max_parallel=${this.maxParallel}); wait for a task to reach a terminal state or raise OFFLOAD_MAX_PARALLEL`,
      );
    }
    this.pendingStartTaskIds.add(taskId);
    try {

    const isolation: IsolationMode = input.isolation ?? "worktree";
    const requestedWorkspace =
      typeof input.workspace === "string" && input.workspace.trim()
        ? input.workspace.trim()
        : this.defaultWorkspace;
    if (!requestedWorkspace) {
      throw new Error(
        "workspace is required: refusing to start a task without an explicit workspace (no default workspace is configured)",
      );
    }
    const workspaceRoot = path.resolve(requestedWorkspace);
    // Validate the workspace exists and is a directory (fail closed).
    {
      let st: fs.Stats;
      try {
        st = fs.statSync(workspaceRoot);
      } catch {
        throw new Error(`workspace does not exist: ${workspaceRoot}; refusing to start task`);
      }
      if (!st.isDirectory()) {
        throw new Error(`workspace is not a directory: ${workspaceRoot}; refusing to start task`);
      }
    }
    const canonicalDir = (p: string): string => {
      try {
        return fs.realpathSync(path.resolve(p));
      } catch {
        return path.resolve(p);
      }
    };
    // Probe git membership safely: a non-git folder must never throw here.
    let probedRepoRoot: string | null = null;
    try {
      probedRepoRoot = await resolveRepoRoot(workspaceRoot);
    } catch {
      probedRepoRoot = null;
    }
    const probedGitCommonDir = probedRepoRoot
      ? await resolveGitCommonDir(probedRepoRoot).catch(() => null)
      : await resolveGitCommonDir(workspaceRoot).catch(() => null);
    const isGitRepo = Boolean(probedRepoRoot && probedGitCommonDir);
    if (!isGitRepo && isolation !== "readonly") {
      // Fail fast BEFORE any .offload/.ai/session/registry side effects.
      throw new Error(
        `isolation "${isolation}" requires a git repository, but workspace "${workspaceRoot}" is not a git repository (no .git ancestor found). Use isolation "readonly" for non-git folders, or initialize git in the workspace.`,
      );
    }
    const repoRoot = isGitRepo ? (probedRepoRoot as string) : canonicalDir(workspaceRoot);
    // B3 on-disk task_id collision guard: inspect BOTH workspaceRoot and
    // repoRoot before preflight rejection or any repo side effects so an
    // existing task in an unregistered workspace (or with corrupt state.json)
    // can never be clobbered.
    this.loadTaskFromWorkspaceRoot(workspaceRoot, taskId);
    this.loadTaskFromWorkspaceRoot(repoRoot, taskId);
    if (
      this.tasks.has(taskId) ||
      this.hasPersistedTaskOnDisk(workspaceRoot, taskId) ||
      this.hasPersistedTaskOnDisk(repoRoot, taskId)
    ) {
      throw new Error(`Task ${taskId} already exists`);
    }
    // ALWAYS derive gitCommonDir from the resolved repoRoot; a daemon-supplied
    // git_common_dir must match it exactly (fail closed on mismatch) so
    // git_common_dir can never disagree with repo_root. Non-git workspaces
    // have gitCommonDir === null and must never receive/set one.
    const derivedGitCommonDir = isGitRepo ? probedGitCommonDir : null;
    if (input.git_common_dir !== undefined) {
      if (
        typeof input.git_common_dir !== "string" ||
        !derivedGitCommonDir ||
        canonicalDir(input.git_common_dir) !== canonicalDir(derivedGitCommonDir)
      ) {
        throw new Error(
          `git_common_dir mismatch: input "${String(input.git_common_dir)}" does not match repo_root-derived git common dir "${derivedGitCommonDir ?? ""}"; refusing to start task`,
        );
      }
    }
    const gitCommonDir: string | null = derivedGitCommonDir;
    const canonicalRoot = isGitRepo
      ? await resolveCanonicalMainCheckoutRoot(repoRoot).catch(() => repoRoot)
      : canonicalDir(workspaceRoot);
    if (
      this.hasPersistedTaskOnDisk(canonicalRoot, taskId) &&
      !this.tasks.has(taskId)
    ) {
      // A task anchored under the canonical main checkout already exists.
      this.loadTaskFromWorkspaceRoot(canonicalRoot, taskId);
      if (this.tasks.has(taskId)) {
        throw new Error(`Task ${taskId} already exists`);
      }
    }
    // BLOCKER 1 pre-flight: the artifact root must exist and EVERY existing
    // component of <root>/.ai/opencode-offload/tasks[/<taskId>] (plus target
    // files) must be a plain path inside the root. This runs BEFORE any
    // worktree creation, ClientMcp lease, session creation, registry write,
    // or mkdir, so a symlinked `.ai` can never create directories outside
    // the workspace and leaks zero sessions/leases/worktrees/tasks.
    assertArtifactPathSafeComponents(canonicalRoot, taskId, [
      "state.json",
      "live-status.md",
      "events.jsonl",
      "output.md",
      "receipt.json",
      "changes.patch",
    ]);

    // Always UNION custom globs with the defaults; never replace them.
    const forbiddenGlobs = normalizeGlobs(input.forbidden_globs);
    const allowManifests = Boolean(input.allow_manifests);
    const allowShell = Boolean(input.allow_shell);
    const allowedShellPrefixes = validateAllowedShellPrefixes(
      input.allowed_shell_prefixes ?? [],
      isolation,
    );
    if (allowShell && allowedShellPrefixes.length > 0) {
      throw new Error(
        "cannot specify both allow_shell: true and allowed_shell_prefixes; choose either full allow_shell or scoped allowed_shell_prefixes",
      );
    }

    const permissions = compilePermissions({
      isolation,
      forbiddenGlobs,
      allowManifests,
      allowShell,
      allowedShellPrefixes,
    });

    // M1-4 preflight: strict fail-closed verification validation. A failure
    // rejects the task BEFORE any worktree or OpenCode session is created.
    let mode: TaskMode | undefined;
    let normalizedVerification: NormalizedVerification | undefined;
    {
      let validation:
        | ReturnType<typeof validateVerificationInput>
        | undefined;
      try {
        mode = validateTaskMode(input.mode);
        validation = validateVerificationInput(input.verification, { mode });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        validation = { ok: false, reason: msg };
      }
      if (!validation.ok) {
        const now = Date.now();
        const rejectedReason = redactSecrets(validation.reason);
        const rejectedState: PersistedTaskState = {
          task_id: taskId,
          status: "rejected",
          goal,
          workspace_root: workspaceRoot,
          repo_root: repoRoot,
          working_dir: workspaceRoot,
          isolation,
          model_slug: modelSlug,
          model,
          session_id: "",
          session_ids: [],
          max_wall_seconds:
            input.max_wall_seconds === undefined ? DEFAULT_MAX_WALL_SECONDS : input.max_wall_seconds,
          max_idle_seconds:
            input.max_idle_seconds === undefined ? DEFAULT_MAX_IDLE_SECONDS : input.max_idle_seconds,
          max_cost_usd: input.max_cost_usd === undefined ? DEFAULT_MAX_COST_USD : input.max_cost_usd,
          escalation_ttl_seconds: input.escalation_ttl_seconds ?? DEFAULT_ESCALATION_TTL_SECONDS,
          started_at_ms: now,
          completed_at_ms: now,
          last_activity_ms: now,
          running_shells_count: 0,
          ...(input.owner_conversation_id
            ? { owner_conversation_id: input.owner_conversation_id }
            : {}),
          ...(gitCommonDir ? { git_common_dir: gitCommonDir } : {}),
          allowed_shell_prefixes: allowedShellPrefixes,
          landed: false,
          cleaned_up: true,
          cleaned_up_at: new Date(now).toISOString(),
          rejected_reason: rejectedReason,
          ...(mode ? { mode } : {}),
          artifact_root: canonicalRoot,
          detached: Boolean(input.detached),
          ...(validatedWakeOn && validatedWakeOn.length > 0
            ? { wake_on: [...validatedWakeOn] }
            : {}),
          max_escalations: maxEscalations,
          auto_fix_attempts: autoFixAttempts,
          auto_fix_attempts_used: 0,
          escalation_count: 0,
          seen_escalation_keys: [],
          forbidden_globs: forbiddenGlobs,
          allow_manifests: allowManifests,
        };
        const rejectedTask = makeRuntimeTask(rejectedState);
        this.tasks.set(taskId, rejectedTask);
        this.pendingStartTaskIds.delete(taskId);
        if (isGitRepo) await ensureAiExcluded(repoRoot);
        if (this.stateDir) {
          try {
            recordWorkspaceInRegistry(this.stateDir, repoRoot);
            recordWorkspaceInRegistry(this.stateDir, workspaceRoot);
            recordWorkspaceInRegistry(this.stateDir, canonicalRoot);
          } catch {
            // Best-effort registry update; never fail preflight rejection.
          }
        }
        this.persistState(rejectedTask);
        const rejectedTaskDir = this.getTaskDir(workspaceRoot, taskId);
        const rejectedDerived = this.expectedArtifactPaths(workspaceRoot, taskId);
        const zeroUsage: UsageTreeRollup = {
          tokens_tree: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
            total: 0,
          },
          cost_usd_tree: 0,
          session_count: 0,
        };
        const rejectedReceipt: TaskReceipt = {
          task_id: taskId,
          status: "rejected",
          session_id: "",
          isolation,
          model: modelSlug,
          summary: truncateText(`Task rejected during preflight: ${rejectedReason}`, SUMMARY_MAX_CHARS),
          rejected_reason: rejectedReason,
          cleaned_up: true,
          ...(mode ? { mode } : {}),
          usage: zeroUsage,
          artifacts: {
            task_dir: rejectedTaskDir,
            events_path: rejectedDerived.events,
          },
          ...(input.detached ? { detached: true } : {}),
          escalation_count: 0,
          max_escalations: maxEscalations,
          auto_fix_attempts: autoFixAttempts,
          auto_fix_attempts_used: 0,
          started_at: new Date(now).toISOString(),
          completed_at: new Date(now).toISOString(),
          duration_ms: 0,
          ...(allowedShellPrefixes.length > 0
            ? { allowed_shell_prefixes: [...allowedShellPrefixes] }
            : {}),
        };
        // Pre-flight above already validated components before this mkdir;
        // persistState (called above) re-validated after its own mkdir.
        fs.mkdirSync(rejectedTaskDir, { recursive: true });
        assertArtifactPathSafeComponents(canonicalRoot, taskId, ["receipt.json"]);
        writeFileNoFollowSync(
          rejectedDerived.receipt,
          `${JSON.stringify(redactSecrets(rejectedReceipt), null, 2)}\n`,
        );
        this.appendEventLog(rejectedTask, "task.rejected", {
          rejected_reason: rejectedReason,
          mode: mode ?? null,
          isolation,
        });
        this.notifyStateChange();
        this.stopMonitorIfIdle();
        return this.buildWakePayload(rejectedTask);
      }
      normalizedVerification = validation.normalized;
    }

    if (isGitRepo) await ensureAiExcluded(repoRoot);

    let workingDir = isGitRepo ? workspaceRoot : canonicalDir(workspaceRoot);
    let branch: string | undefined;
    let baseSha: string | undefined;

    if (isolation === "worktree") {
      const wt = await createSiblingWorktree(repoRoot, taskId, input.base_ref || "HEAD");
      workingDir = wt.worktreeDir;
      branch = wt.branch;
      baseSha = wt.baseSha;
    }

    let readonlyHeadSha: string | null = null;
    if (isolation === "readonly") {
      readonlyHeadSha = await resolveCurrentHeadSha(workingDir).catch(() => null);
    }

    // M2-2: acquire the per-Location ref-counted reverse-WS lease before the
    // session is created/prompted so agy-bridge MCP instructions are present.
    let clientMcpLeaseLocation: string | undefined;
    if (this.clientMcp) {
      const held = await this.acquireClientMcpLease(taskId, workingDir);
      if (held) {
        clientMcpLeaseLocation = workingDir;
      }
    }

    let session;
    let driverCaps: DriverCaps | null = null;
    let contractDelivery = "prompt_prepend";
    let firstPromptText = goal;
    try {
      session = await this.client.createSession({
        directory: workingDir,
        title: `offload:${taskId}`,
        agent: "build",
        model,
        permissions,
        taskId,
      });

      const contractText = compileContractText({
        taskId,
        goal,
        isolation,
        workingDir,
        branch,
        invariants: input.invariants ?? [],
        contextFiles: input.context_files ?? [],
        forbiddenGlobs,
        allowManifests,
        allowShell,
        allowedShellPrefixes,
        ...(mode ? { mode } : {}),
        ...(normalizedVerification ? { verification: normalizedVerification } : {}),
      });
      driverCaps = await this.getBaseDriverCaps().catch(() => null);
      if (driverCaps?.instructionEntries && typeof this.client.setContractInstruction === "function") {
        try {
          await this.client.setContractInstruction(session.id, "task.contract", contractText);
          contractDelivery = "instruction_entries";
        } catch (err) {
          if (!isInstructionEntriesUnsupportedError(err)) {
            throw err;
          }
          // OpenAPI advertised instruction entries but the server rejected the
          // call (e.g. 404): invalidate cached caps and fall back cleanly to
          // prompt-prepended contract delivery instead of failing the task.
          this.invalidateDriverCapsCache();
          driverCaps = {
            ...driverCaps,
            instructionEntries: false,
            conservative_mode: true,
            caps_degraded: [...new Set([...driverCaps.caps_degraded, "instruction_entries"])],
          };
          contractDelivery = "prompt_prepend";
          firstPromptText = `${contractText}\n\n${goal}`;
        }
      } else if (
        driverCaps?.silentInject &&
        typeof this.client.injectSynthetic === "function"
      ) {
        try {
          await this.client.injectSynthetic(session.id, contractText, "task.contract");
          contractDelivery = "synthetic";
        } catch {
          contractDelivery = "prompt_prepend";
          firstPromptText = `${contractText}\n\n${goal}`;
        }
      } else {
        contractDelivery = "prompt_prepend";
        firstPromptText = `${contractText}\n\n${goal}`;
      }
    } catch (err) {
      // Interrupt/delete any leaked session created before the failure.
      if (session?.id) {
        await this.client.interrupt(session.id).catch(() => undefined);
        await this.client.deleteSession(session.id).catch(() => undefined);
      }
      if (clientMcpLeaseLocation && this.clientMcp) {
        this.clientMcp.release(clientMcpLeaseLocation, taskId);
      }
      if (isolation === "worktree") {
        await removeSiblingWorktree(repoRoot, workingDir, branch, true).catch(() => undefined);
      }
      this.stopMonitorIfIdle();
      throw err;
    }

    const now = Date.now();
    const state: PersistedTaskState = {
      task_id: taskId,
      status: "running",
      goal,
      workspace_root: workspaceRoot,
      repo_root: repoRoot,
      working_dir: workingDir,
      isolation,
      model_slug: modelSlug,
      model,
      session_id: session.id,
      session_ids: [session.id],
      ...(branch ? { branch } : {}),
      ...(baseSha ? { base_sha: baseSha } : {}),
      ...(baseSha
        ? { last_seen_sha: baseSha }
        : readonlyHeadSha
          ? { last_seen_sha: readonlyHeadSha }
          : {}),
      max_wall_seconds:
        input.max_wall_seconds === undefined ? DEFAULT_MAX_WALL_SECONDS : input.max_wall_seconds,
      max_idle_seconds:
        input.max_idle_seconds === undefined ? DEFAULT_MAX_IDLE_SECONDS : input.max_idle_seconds,
      max_cost_usd: input.max_cost_usd === undefined ? DEFAULT_MAX_COST_USD : input.max_cost_usd,
      escalation_ttl_seconds: input.escalation_ttl_seconds ?? DEFAULT_ESCALATION_TTL_SECONDS,
      started_at_ms: now,
      last_activity_ms: now,
      running_shells_count: 0,
      ...(input.owner_conversation_id ? { owner_conversation_id: input.owner_conversation_id } : {}),
      ...(gitCommonDir ? { git_common_dir: gitCommonDir } : {}),
      allowed_shell_prefixes: allowedShellPrefixes,
      landed: false,
      ...(mode ? { mode } : {}),
      ...(normalizedVerification ? { verification: normalizedVerification } : {}),
      artifact_root: canonicalRoot,
      detached: Boolean(input.detached),
      ...(validatedWakeOn && validatedWakeOn.length > 0
        ? { wake_on: [...validatedWakeOn] }
        : {}),
      max_escalations: maxEscalations,
      auto_fix_attempts: autoFixAttempts,
      auto_fix_attempts_used: 0,
      escalation_count: 0,
      seen_escalation_keys: [],
      forbidden_globs: forbiddenGlobs,
      allow_manifests: allowManifests,
      ...(driverCaps
        ? {
            conservative_mode: driverCaps.conservative_mode,
            caps_degraded: [...driverCaps.caps_degraded],
            contract_delivery: contractDelivery,
          }
        : { contract_delivery: contractDelivery }),
    };

    const task: RuntimeTask = makeRuntimeTask(state);
    if (clientMcpLeaseLocation) {
      task.clientMcpLeaseLocation = clientMcpLeaseLocation;
    }
    // Merge this Location's client-mcp degradation into the new task state
    // (never global degradation from another Location).
    this.applyClientMcpDegradationToTask(task);
    this.tasks.set(taskId, task);
    // Slot now owned by the live task entry; release the pending reservation.
    this.pendingStartTaskIds.delete(taskId);
    // BLOCKER 1 rollback: the ENTIRE post-session-creation setup (persist,
    // registry, event log, live status via persist, monitor, initial
    // prompt, wake payload) is atomic. Any throw cleans up the session,
    // the ClientMcp lease, the sibling worktree (if any), the persisted
    // task dir, and the in-memory task entry — zero leaks.
    try {
      this.persistState(task);
      // Persist workspace roots for multi-workspace restore on daemon restart.
      if (this.stateDir) {
        try {
          recordWorkspaceInRegistry(this.stateDir, repoRoot);
        } catch {
          // best effort; in-memory task still works
        }
        try {
          recordWorkspaceInRegistry(this.stateDir, workspaceRoot);
        } catch {
          // best effort
        }
        try {
          recordWorkspaceInRegistry(this.stateDir, canonicalRoot);
        } catch {
          // best effort
        }
      }
      this.appendEventLog(task, "task.started", {
        session_id: session.id,
        isolation,
        model: modelSlug,
        working_dir: workingDir,
        detached: Boolean(input.detached),
        contract_delivery: contractDelivery,
        ...(driverCaps
          ? { conservative_mode: driverCaps.conservative_mode, caps_degraded: [...driverCaps.caps_degraded] }
          : {}),
        ...(branch ? { branch } : {}),
      });

      await this.ensureMonitorConnected();
      await this.client.prompt(session.id, firstPromptText, "steer");
      return this.buildWakePayload(task);
    } catch (err) {
      try {
        this.clearAllEscalations(task);
      } catch {
        // best-effort escalation cleanup during rollback
      }
      if (session) {
        await this.client.interrupt(session.id).catch(() => undefined);
        await this.client.deleteSession(session.id).catch(() => undefined);
      }
      if (clientMcpLeaseLocation && this.clientMcp) {
        task.clientMcpLeaseLocation = undefined;
        try {
          this.clientMcp.release(clientMcpLeaseLocation, taskId);
        } catch {
          // best-effort lease release during rollback
        }
      }
      this.tasks.delete(taskId);
      try {
        // Only remove the persisted task dir when its components are still
        // provably inside the artifact root (never rm through a symlink).
        assertArtifactPathSafeComponents(canonicalRoot, taskId);
        fs.rmSync(path.join(this.getTasksRoot(canonicalRoot), taskId), {
          recursive: true,
          force: true,
        });
      } catch {
        // Best-effort persisted-state removal.
      }
      this.notifyStateChange();
      if (isolation === "worktree") {
        await removeSiblingWorktree(repoRoot, workingDir, branch, true).catch(() => undefined);
      }
      this.stopMonitorIfIdle();
      throw err;
    }
    } finally {
      this.pendingStartTaskIds.delete(taskId);
    }
  }

  async awaitTask(
    taskId: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }

    if (this.isTaskInWakeState(task)) {
      return this.takeWakePayload(task);
    }

    await this.ensureMonitorConnected();
    await this.reconcileTask(task).catch(() => undefined);
    if (this.isTaskInWakeState(task)) {
      return this.takeWakePayload(task);
    }

    if (signal?.aborted) {
      return this.buildWakePayload(task);
    }
    return new Promise<Record<string, unknown>>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        const idx = task.waiters.indexOf(wrappedResolve);
        if (idx !== -1) {
          task.waiters.splice(idx, 1);
        }
        if (timer) {
          clearTimeout(timer);
        }
        // Resolve with current payload; the daemon discards writes to a
        // closed socket. The task, its TTL timers and SSE are untouched.
        resolve(this.buildWakePayload(task));
      };
      const wrappedResolve = (payload: Record<string, unknown>) => {
        if (timer) {
          clearTimeout(timer);
        }
        signal?.removeEventListener("abort", onAbort);
        if (payload.checkpoint) {
          task.pendingCheckpointWake = undefined;
        }
        resolve(payload);
      };
      task.waiters.push(wrappedResolve);
      signal?.addEventListener("abort", onAbort, { once: true });

      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          const idx = task.waiters.indexOf(wrappedResolve);
          if (idx !== -1) {
            task.waiters.splice(idx, 1);
          }
          signal?.removeEventListener("abort", onAbort);
          resolve(this.buildWakePayload(task));
        }, timeoutMs);
        timer.unref();
      }
    });
  }

  private compactTaskSummary(task: RuntimeTask): Record<string, unknown> {
    const s = task.state;
    const info = this.infoForTask(task);
    return {
      task_id: s.task_id,
      status: s.status,
      isolation: s.isolation,
      pending_escalation_count: info.pending_escalation_count,
      detached: Boolean(s.detached),
      escalation_count: s.escalation_count ?? 0,
      max_escalations: (s.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : s.max_escalations),
      updated_at: info.updated_at,
      ...(s.branch
        ? { branch: s.isolation === "worktree" ? expectedBranch(s.task_id) : s.branch }
        : {}),
    };
  }

  /**
   * Bounded long-poll across 1..20 task IDs. Reconciles non-terminal tasks,
   * returns immediately with the wake payload if any requested task is
   * already in a wake state, otherwise waits for the first wake or `waitMs`
   * (strictly bounded to 1..45000 ms) with zero leaked waiters.
   */
  async pollTasks(
    taskIds: string[],
    waitMs: number = POLL_DEFAULT_WAIT_MS,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    if (!Array.isArray(taskIds) || taskIds.length < 1) {
      throw new Error("opencode_poll requires 1..20 task IDs (task_id and/or task_ids)");
    }
    if (taskIds.length > POLL_MAX_TASK_IDS) {
      throw new Error(`opencode_poll accepts at most ${POLL_MAX_TASK_IDS} task IDs`);
    }
    if (
      typeof waitMs !== "number" ||
      !Number.isFinite(waitMs) ||
      !Number.isInteger(waitMs) ||
      waitMs < 1 ||
      waitMs > POLL_MAX_WAIT_MS
    ) {
      throw new Error(
        `wait_ms must be an integer between 1 and ${POLL_MAX_WAIT_MS} (inclusive)`,
      );
    }
    const ids: string[] = [];
    for (const raw of taskIds) {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("task_id/task_ids entries must be non-empty strings");
      }
      const id = raw.trim();
      assertSafeTaskId(id);
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }
    if (ids.length < 1 || ids.length > POLL_MAX_TASK_IDS) {
      throw new Error(`opencode_poll requires 1..${POLL_MAX_TASK_IDS} task IDs`);
    }
    const start = Date.now();
    const deadline = start + waitMs;
    const remainingMs = (): number => Math.max(1, deadline - Date.now());
    const tasks: RuntimeTask[] = [];
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (!task) {
        throw new Error(`Unknown task_id "${id}"`);
      }
      tasks.push(task);
    }

    const nonTerminal = tasks.filter((task) => !TERMINAL_STATUSES.has(task.state.status));
    if (nonTerminal.length > 0 && Date.now() < deadline) {
      await withTimeout(this.ensureMonitorConnected().catch(() => undefined), remainingMs(), signal);
      for (const task of nonTerminal) {
        if (Date.now() >= deadline || signal?.aborted) {
          break;
        }
        if (!TERMINAL_STATUSES.has(task.state.status)) {
          await withTimeout(this.reconcileTask(task).catch(() => undefined), remainingMs(), signal);
        }
      }
    }

    const summaries = (): Array<Record<string, unknown>> =>
      tasks.map((task) => this.compactTaskSummary(task));
    const findWake = (): RuntimeTask | undefined =>
      tasks.find((task) => this.isTaskInWakeState(task));

    const immediate = findWake();
    if (immediate) {
      return {
        timed_out: false,
        elapsed_ms: Date.now() - start,
        woken_task_id: immediate.state.task_id,
        task: this.takeWakePayload(immediate),
        tasks: summaries(),
      };
    }
    if (signal?.aborted) {
      return {
        timed_out: true,
        elapsed_ms: Date.now() - start,
        tasks: summaries(),
      };
    }

    return await new Promise<Record<string, unknown>>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanups: Array<() => void> = [];

      const onAbort = () => {
        finish(undefined);
      };

      const finish = (woken?: RuntimeTask, wokenPayload?: Record<string, unknown>) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
        for (const cleanup of cleanups.splice(0, cleanups.length)) {
          cleanup();
        }
        const elapsed = Date.now() - start;
        if (woken) {
          const payload = wokenPayload ?? this.takeWakePayload(woken);
          if (wokenPayload?.checkpoint) {
            woken.pendingCheckpointWake = undefined;
          }
          resolve({
            timed_out: false,
            elapsed_ms: elapsed,
            woken_task_id: woken.state.task_id,
            task: payload,
            tasks: summaries(),
          });
        } else {
          resolve({
            timed_out: true,
            elapsed_ms: elapsed,
            tasks: summaries(),
          });
        }
      };

      const onShutdown = () => finish(undefined);
      this.activePollCleanups.add(onShutdown);
      cleanups.push(() => {
        this.activePollCleanups.delete(onShutdown);
      });
      for (const task of tasks) {
        const waiter = (payload: Record<string, unknown>) => {
          finish(task, payload);
        };
        task.waiters.push(waiter);
        cleanups.push(() => {
          const idx = task.waiters.indexOf(waiter);
          if (idx !== -1) {
            task.waiters.splice(idx, 1);
          }
        });
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      // Catch a wake state that appeared while registering waiters.
      const wokenNow = findWake();
      if (wokenNow) {
        finish(wokenNow);
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(undefined);
        return;
      }
      timer = setTimeout(() => finish(undefined), remaining);
      timer.unref();
    });
  }

  /** Standalone mid-turn course correction (`opencode_steer`). */
  async steerTask(taskId: string, text: string): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    assertSafeTaskId(taskId);
    const trimmed = validateSteerText(text);
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    this.assertTaskModelAllowed(task.state.model_slug);
    return this.withTaskLock(task, async () => {
      const s = task.state;
      if (s.status === "rejected" || !s.session_id) {
        throw new Error(
          `Task "${taskId}" was rejected during preflight (no OpenCode session) and cannot be steered`,
        );
      }
      if (TERMINAL_STATUSES.has(s.status)) {
        throw new Error(
          `Task "${taskId}" is in terminal status "${s.status}" and cannot be steered; use opencode_continue to revive it`,
        );
      }
      if (task.finalizing || task.verifying) {
        throw new Error(
          `Task "${taskId}" is currently finalizing/verifying and cannot be steered`,
        );
      }
      let isActive = false;
      try {
        const activeMap = await this.client.listActive();
        isActive = Object.prototype.hasOwnProperty.call(activeMap, s.session_id);
      } catch {
        isActive = false;
      }
      const delivered_as: "steer" | "queue" = isActive ? "steer" : "queue";
      const previousSeenActiveOrOutcome = s.seen_active_or_outcome;
      if (delivered_as === "queue") {
        s.seen_active_or_outcome = false;
      }
      try {
        await this.client.prompt(s.session_id, trimmed, delivered_as);
      } catch (err) {
        if (delivered_as === "queue") {
          s.seen_active_or_outcome = previousSeenActiveOrOutcome;
        }
        throw err;
      }
      s.last_activity_ms = Date.now();
      this.persistState(task);
      this.appendEventLog(task, "task.steered", { delivered_as });
      return {
        ...this.buildWakePayload(task),
        delivered_as,
      };
    });
  }

  /** Revive a terminal/running task with a bounded workspace delta notice (`opencode_continue`). */
  async continueTask(
    taskId: string,
    instruction: string,
    wakeOn?: string[],
    opts: { auto_fix_attempts?: 0 | 1; budgets?: TaskBudgetsInput; fromAutoFixDispatch?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    assertSafeTaskId(taskId);
    const trimmed = validateContinueInstruction(instruction);
    const validatedWakeOn = validateWakeOn(wakeOn);
    const hasAutoFixOpt =
      opts.auto_fix_attempts !== undefined ||
      (opts.budgets != null &&
        (opts.budgets as { auto_fix_attempts?: unknown }).auto_fix_attempts !== undefined);
    const continueAutoFixAttempts = resolveAutoFixAttempts(opts);
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    return this.withTaskLock(task, () =>
      this.continueTaskLocked(task, trimmed, validatedWakeOn, opts, hasAutoFixOpt, continueAutoFixAttempts),
    );
  }

  /**
   * Locked continuation body. Public `continueTask` acquires the per-task
   * lock and delegates here; the Phase 3b auto-fix dispatch calls this
   * directly while ALREADY holding the lock (and `finalizing=true`), so no
   * unlocked verifying/finalizing window is ever exposed.
   */
  private async continueTaskLocked(
    task: RuntimeTask,
    trimmed: string,
    validatedWakeOn: WakeOnState[] | undefined,
    opts: { auto_fix_attempts?: 0 | 1; budgets?: TaskBudgetsInput; fromAutoFixDispatch?: boolean },
    hasAutoFixOpt: boolean,
    continueAutoFixAttempts: 0 | 1,
  ): Promise<Record<string, unknown>> {
    // Continue is also policy-enforced fail-closed: corrupt config or a
    // now-disallowed model must never dispatch a continuation prompt.
    this.assertTaskModelAllowed(task.state.model_slug);
    return this.trackActiveOperation(() =>
      this.continueTaskLockedInner(task, trimmed, validatedWakeOn, opts, hasAutoFixOpt, continueAutoFixAttempts),
    );
  }

  private async continueTaskLockedInner(
    task: RuntimeTask,
    trimmed: string,
    validatedWakeOn: WakeOnState[] | undefined,
    opts: { auto_fix_attempts?: 0 | 1; budgets?: TaskBudgetsInput; fromAutoFixDispatch?: boolean },
    hasAutoFixOpt: boolean,
    continueAutoFixAttempts: 0 | 1,
  ): Promise<Record<string, unknown>> {
      const s = task.state;
      const taskId = s.task_id;
      if (opts.fromAutoFixDispatch && (task.cancelRequested || task.verifyAbortReason === "cancelled" || task.cleanedUp || s.cleaned_up)) {
        throw new Error(`Task "${taskId}" was cancelled before auto-fix dispatch; refusing to dispatch continuation`);
      }
      if (!opts.fromAutoFixDispatch) {
        task.cancelRequested = false;
      }
      if (s.status === "rejected" || !s.session_id) {
        throw new Error(
          `Task "${taskId}" was rejected during preflight (no OpenCode session) and cannot be continued`,
        );
      }
      if (!opts.fromAutoFixDispatch && (task.finalizing || task.verifying)) {
        throw new Error(
          `Task "${taskId}" is currently finalizing/verifying and cannot be continued`,
        );
      }
      if (
        s.status === "needs_permission" ||
        s.status === "needs_input" ||
        task.escalations.size > 0 ||
        Boolean(s.pending_escalation)
      ) {
        throw new Error(
          `Task "${taskId}" has pending escalation(s) and cannot be continued; resolve pending escalations first with opencode_respond or opencode_reply_await`,
        );
      }
      if (task.cleanedUp || s.cleaned_up) {
        throw new Error(
          `Task "${taskId}" has been cleaned up and cannot be continued`,
        );
      }
      if (s.landed === true) {
        throw new Error(
          `Task "${taskId}" has already been landed and cannot be continued; start a fresh task from HEAD instead`,
        );
      }
      if (opts.fromAutoFixDispatch) {
        // Atomic re-check at dispatch time: a budget breach recorded during
        // verification, or wall/idle/escalation/cost budget now elapsed,
        // fails closed into budget_exceeded WITHOUT resetting the epoch,
        // clearing breach fields, or committing the failing worktree.
        const pendingBreach =
          task.pendingBudgetBreachReason ??
          s.budget_breach_reason ??
          (task.verifyAbortReason === "budget"
            ? (task.verifyAbortBudgetReason ?? `max_wall_seconds (${s.max_wall_seconds ?? 0}s) exceeded`)
            : undefined);
        const breach = pendingBreach ?? (await this.autoFixBudgetBreach(task));
        if (breach) {
          await this.finalizeTerminalTask(task, "budget_exceeded", {
            alreadyFinalizing: true,
            verificationResult: s.verification_result,
            budgetBreachReason: breach,
            commitWorktree: false,
          });
          return this.buildWakePayload(task);
        }
      }
      if (
        s.max_cost_usd !== null &&
        s.usage &&
        (s.max_cost_usd === 0 ? s.usage.cost_usd_tree > 0 : s.usage.cost_usd_tree >= s.max_cost_usd)
      ) {
        throw new Error(
          `Task "${taskId}" cannot be continued: max_cost_usd ($${s.max_cost_usd}) budget is already exhausted (observed $${s.usage.cost_usd_tree}); cannot revive without raising budget`,
        );
      }
      if (s.isolation === "worktree") {
        const validatedDir = this.validatedWorktreeDir(s);
        let exists = false;
        try {
          exists = fs.statSync(validatedDir).isDirectory();
        } catch {
          exists = false;
        }
        if (!exists) {
          throw new Error(
            `Task "${taskId}" worktree directory no longer exists on disk (${validatedDir}); cannot continue`,
          );
        }
      }
      if (s.isolation === "readonly") {
        let exists = false;
        try {
          exists = fs.statSync(s.working_dir).isDirectory();
        } catch {
          exists = false;
        }
        if (!exists) {
          throw new Error(
            `Task "${taskId}" working directory no longer exists on disk (${s.working_dir}); cannot continue`,
          );
        }
      }

      const wasTerminal = TERMINAL_STATUSES.has(s.status);
      if (wasTerminal) {
        const active = this.activeCount();
        if (active + this.pendingStartTaskIds.size >= this.maxParallel) {
          throw new Error(
            `max_parallel exceeded: ${active + this.pendingStartTaskIds.size} active task(s) already running (max_parallel=${this.maxParallel}); wait for a task to reach a terminal state or raise OFFLOAD_MAX_PARALLEL`,
          );
        }
      }

      let newlyAcquiredLeaseLocation: string | undefined;
      if (this.clientMcp && !task.clientMcpLeaseLocation) {
        const held = await this.acquireClientMcpLease(taskId, s.working_dir);
        if (held) {
          task.clientMcpLeaseLocation = s.working_dir;
          newlyAcquiredLeaseLocation = s.working_dir;
        }
      }

      try {
      const previousSha = s.last_seen_sha;
      const isGitTask = Boolean(s.git_common_dir || s.base_sha);
      const delta = isGitTask
        ? await computeWorkspaceDelta(
            s.working_dir,
            s.repo_root,
            previousSha,
            s.base_sha,
          ).catch(() => ({
            currentSha: s.head_sha ?? previousSha ?? "",
            previousSha,
            baseSha: s.base_sha,
            text: "",
            lines: 0,
            truncated: false,
            changed: false,
          }))
        : {
            currentSha: "",
            previousSha,
            baseSha: s.base_sha,
            text: "",
            lines: 0,
            truncated: false,
            changed: false,
          };
      const currentSha = delta.currentSha || s.head_sha || previousSha || "";
      const deltaNotice = delta.changed && delta.text ? delta.text : "";
      const deltaInjected = deltaNotice.length > 0;
      const deltaLines = deltaInjected ? delta.lines : 0;

      const now = Date.now();
      const wallBudgetElapsed =
        s.max_wall_seconds !== null &&
        now - s.started_at_ms > s.max_wall_seconds * 1000;
      // Internal auto-fix dispatch NEVER resets the epoch (wall breach was
      // already handled fail-closed above) and never clears breach fields.
      const resetEpoch = !opts.fromAutoFixDispatch && (wasTerminal || wallBudgetElapsed);
      const prev = {
        status: s.status,
        completed_at_ms: s.completed_at_ms,
        error: s.error,
        budget_breach_reason: s.budget_breach_reason,
        verification_result: s.verification_result,
        committed: s.committed,
        seen_active_or_outcome: s.seen_active_or_outcome,
        idle_paused_since_ms: s.idle_paused_since_ms,
        started_at_ms: s.started_at_ms,
        last_activity_ms: s.last_activity_ms,
        wake_on: s.wake_on,
        finalizing: task.finalizing,
        pendingBudgetBreachReason: task.pendingBudgetBreachReason,
        last_seen_sha: s.last_seen_sha,
        auto_fix_attempts: s.auto_fix_attempts,
      };

      s.status = "running";
      s.completed_at_ms = undefined;
      s.error = undefined;
      if (!opts.fromAutoFixDispatch) {
        s.budget_breach_reason = undefined;
      }
      s.verification_result = undefined;
      s.committed = false;
      s.seen_active_or_outcome = false;
      s.idle_paused_since_ms = undefined;
      task.pendingCheckpointWake = undefined;
      // Preserve wake_on across internal auto-fix dispatch (validatedWakeOn
      // is undefined there); only an explicit continue updates it.
      s.wake_on = opts.fromAutoFixDispatch
        ? s.wake_on
        : validatedWakeOn && validatedWakeOn.length > 0
          ? [...validatedWakeOn]
          : undefined;
      if (hasAutoFixOpt) {
        s.auto_fix_attempts = continueAutoFixAttempts;
      }
      if (resetEpoch) {
        s.started_at_ms = now;
      }
      task.finalizing = false;
      if (opts.fromAutoFixDispatch) {
        // Direct locked transition running (no unlocked window): the caller
        // (Phase 3b) is still holding the per-task lock at this point.
        task.verifying = false;
      }
      if (!opts.fromAutoFixDispatch) {
        task.pendingBudgetBreachReason = undefined;
      }
      s.last_activity_ms = now;

      let delivery: "steer" | "queue" = "queue";
      try {
        if (deltaInjected) {
          await this.client.injectSynthetic(s.session_id, deltaNotice, "workspace-delta");
        }
        try {
          const activeMap = await this.client.listActive();
          delivery = Object.prototype.hasOwnProperty.call(activeMap, s.session_id)
            ? "steer"
            : "queue";
        } catch {
          delivery = "queue";
        }
        await this.ensureMonitorConnected();
        // Right before prompt: a cancel racing the dispatch must roll back
        // (below) so the failed verification_result is restored and
        // cancelTask can never commit a verification-failing worktree.
        if (
          opts.fromAutoFixDispatch &&
          (task.cancelRequested || task.verifyAbortReason === "cancelled" || task.cleanedUp || s.cleaned_up)
        ) {
          throw new Error(`Task "${taskId}" was cancelled before auto-fix prompt; refusing to dispatch continuation`);
        }
        await this.client.prompt(s.session_id, trimmed, delivery);
        if (
          opts.fromAutoFixDispatch &&
          (task.cancelRequested || task.verifyAbortReason === "cancelled" || task.cleanedUp || s.cleaned_up)
        ) {
          throw new Error(`Task "${taskId}" was cancelled during auto-fix prompt; rolling back continuation`);
        }
      } catch (err) {
        s.status = prev.status;
        s.completed_at_ms = prev.completed_at_ms;
        s.error = prev.error;
        s.budget_breach_reason = prev.budget_breach_reason;
        s.verification_result = prev.verification_result;
        s.committed = prev.committed;
        s.seen_active_or_outcome = prev.seen_active_or_outcome;
        s.idle_paused_since_ms = prev.idle_paused_since_ms;
        s.started_at_ms = prev.started_at_ms;
        s.last_activity_ms = prev.last_activity_ms;
        s.wake_on = prev.wake_on;
        task.finalizing = prev.finalizing;
        task.pendingBudgetBreachReason = prev.pendingBudgetBreachReason;
        s.last_seen_sha = prev.last_seen_sha;
        s.auto_fix_attempts = prev.auto_fix_attempts;
        try {
          this.persistState(task);
        } catch {
          // best-effort rollback persistence
        }
        throw err;
      }

      if (currentSha) {
        s.last_seen_sha = currentSha;
      }
      s.last_activity_ms = Date.now();
      this.persistState(task);
      this.appendEventLog(task, "task.continued", {
        delta_injected: deltaInjected,
        delta_lines: deltaLines,
        previous_sha: previousSha ?? null,
        current_sha: currentSha || null,
        delivered_as: delivery,
        ...(s.wake_on && s.wake_on.length > 0 ? { wake_on: [...s.wake_on] } : {}),
      });
      return {
        ...this.buildWakePayload(task),
        continued: true,
        delta_injected: deltaInjected,
        delta_lines: deltaLines,
        previous_sha: previousSha ?? null,
        current_sha: currentSha || null,
        ...(s.wake_on && s.wake_on.length > 0 ? { wake_on: [...s.wake_on] } : {}),
      };
      } catch (err) {
        // B5: if continueTask throws before the task is running, release any
        // lease newly acquired by this call so the WS refcount cannot leak.
        if (
          newlyAcquiredLeaseLocation &&
          task.clientMcpLeaseLocation === newlyAcquiredLeaseLocation
        ) {
          task.clientMcpLeaseLocation = undefined;
          try {
            this.clientMcp?.release(newlyAcquiredLeaseLocation, taskId);
          } catch {
            // release must never mask the continue failure
          }
        }
        throw err;
      }
  }

  async respondTask(taskId: string, input: RespondTaskInput): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    const result = await this.withTaskLock(task, () => this.respondTaskInternal(task, input));
    if (task.ticketTransitioned) {
      task.ticketTransitioned = false;
      // Explicit reconcile/completion-gate re-entry after every ticket
      // transition so answering/expiring a ticket can never stall the task.
      await this.reconcileTask(task).catch(() => undefined);
      if (typeof result === "object" && result && "status" in result) {
        result.status = task.state.status;
      }
    }
    return result;
  }

  private widenGlobsUnsupportedRefusal(
    task: RuntimeTask,
    unsupportedReason: string,
    detail: string,
  ): Record<string, unknown> {
    const payload = this.buildWakePayload(task);
    payload.widen_globs_applied = [];
    payload.refused = true;
    payload.widen_globs_refused = true;
    payload.unsupported_reason = unsupportedReason;
    payload.reason = detail;
    return payload;
  }

  private async respondTaskInternal(
    task: RuntimeTask,
    input: RespondTaskInput,
  ): Promise<Record<string, unknown>> {
    const taskId = task.state.task_id;
    if (task.state.status === "rejected" || !task.state.session_id) {
      throw new Error(
        `Task "${taskId}" was rejected during preflight (no OpenCode session) and cannot be responded to or steered`,
      );
    }
    if (task.finalizing) {
      throw new Error(
        `Task "${taskId}" is currently finalizing/verifying and cannot accept responses or steering`,
      );
    }
    if (input.escalation_id && !this.findEscalation(task, input.escalation_id)) {
      throw new Error(`Unknown escalation_id "${input.escalation_id}" for task "${taskId}"`);
    }
    const found = this.findEscalation(task, input.escalation_id);
    const esc = found?.esc;
    // Only a pure native blocking permission reject or native form cancel
    // bypasses the allowlist re-check. Any steer text or widen_globs keeps the
    // respond fail-closed against a revoked model / corrupt config.
    const hasSteer =
      typeof input.steer_message === "string" && input.steer_message.trim().length > 0;
    const isNativeRejectOrCancel =
      !hasSteer &&
      input.widen_globs === undefined &&
      ((esc?.kind === "permission" && input.decision === "reject") ||
        (esc?.kind === "form" &&
          Boolean(input.cancel_message) &&
          input.answer === undefined));
    if (!isNativeRejectOrCancel) {
      this.assertTaskModelAllowed(task.state.model_slug);
    }
    let widenApplied: string[] | undefined;
    if (input.widen_globs !== undefined && !esc) {
      throw new Error(`widen_globs is only valid when approving a pending permission on task "${taskId}"`);
    }

    let ticketResolved: { ticket_id: string; delivered_as: "steer" | "queue" } | undefined;
    if (esc && found) {
      const key = found.key;
      // Validate + compute the reply payload first (synchronous, no await).
      let answerObj: Record<string, unknown> | undefined;
      let ticketReplyText: string | undefined;
      if (esc.kind === "permission") {
        if (!input.decision) {
          throw new Error(`Task ${taskId} is waiting for permission; provide decision ("once" | "always" | "reject")`);
        }
      } else if (esc.kind === "form") {
        if (input.cancel_message && input.answer === undefined) {
          // cancel path below
        } else if (input.answer !== undefined) {
          if (typeof input.answer === "string") {
            const firstKey = esc.fields?.[0]?.key ?? "q0";
            answerObj = { [firstKey]: input.answer };
          } else {
            answerObj = input.answer;
          }
        } else {
          throw new Error(`Task ${taskId} is waiting for form input; provide answer or cancel_message`);
        }
      } else {
        // Ask-ticket escalation: requires an explicit orchestrator `answer`
        // (or cancel_message) selector-targeted via escalation_id or head.
        let answerText: string | undefined;
        if (input.answer !== undefined) {
          if (typeof input.answer === "string") {
            answerText = input.answer;
          } else if (input.answer && typeof input.answer === "object") {
            const obj = input.answer as Record<string, unknown>;
            answerText =
              typeof obj.answer === "string" ? obj.answer : JSON.stringify(obj);
          } else {
            throw new Error("ticket answer must be a string or object");
          }
          if (typeof answerText !== "string" || !answerText.trim()) {
            throw new Error("ticket answer must not be empty or whitespace-only");
          }
          if (answerText.length > TICKET_ANSWER_MAX_CHARS) {
            throw new Error(
              `ticket answer exceeds ${TICKET_ANSWER_MAX_CHARS} characters; over-cap answers are rejected, not truncated`,
            );
          }
          const redactedAnswer = redactSecrets(answerText.trim()) as string;
          if (redactedAnswer.length > TICKET_ANSWER_MAX_CHARS) {
            throw new Error(
              `ticket answer exceeds ${TICKET_ANSWER_MAX_CHARS} characters after redaction; over-cap answers are rejected`,
            );
          }
          ticketReplyText = `[orchestrator reply to ticket ${esc.id}] ${redactedAnswer}`;
        } else if (input.cancel_message !== undefined) {
          if (typeof input.cancel_message !== "string" || !input.cancel_message.trim()) {
            throw new Error("cancel_message must be a non-empty string");
          }
          if (input.cancel_message.length > TICKET_ANSWER_MAX_CHARS) {
            throw new Error(
              `cancel_message exceeds ${TICKET_ANSWER_MAX_CHARS} characters; over-cap messages are rejected`,
            );
          }
          const redactedCancel = redactSecrets(input.cancel_message.trim()) as string;
          if (redactedCancel.length > TICKET_ANSWER_MAX_CHARS) {
            throw new Error(
              `cancel_message exceeds ${TICKET_ANSWER_MAX_CHARS} characters after redaction; over-cap messages are rejected`,
            );
          }
          ticketReplyText = `[orchestrator closed ticket ${esc.id}] ${redactedCancel}`;
        } else {
          throw new Error(
            `Task ${taskId} has a pending ask ticket; provide answer (string/object) or cancel_message`,
          );
        }
      }

      // M2-1 safe widen_globs: runs BEFORE the escalation is resolved so any
      // failure leaves it queued (fail closed). Reads the live persisted
      // session ruleset, narrowly appends approved edit/write allows, and
      // re-asserts forbidden denies last via PATCH.
      if (input.widen_globs !== undefined) {
        if (esc.kind !== "permission") {
          throw new Error("widen_globs is only valid when approving a pending permission");
        }
        if (!input.decision || input.decision === "reject") {
          throw new Error("widen_globs is only valid with an approval decision (once/always)");
        }
        const forbidden = task.state.forbidden_globs ?? normalizeGlobs();
        const allowManifests = Boolean(task.state.allow_manifests);
        const validated = validateWidenGlobs(input.widen_globs, forbidden, task.state.isolation, {
          allowManifests,
        });
        const caps = await this.getDriverCaps().catch(() => null);
        if (
          !caps ||
          !caps.sessionPatchPermissions ||
          typeof this.client.patchSessionPermissions !== "function"
        ) {
          return this.widenGlobsUnsupportedRefusal(
            task,
            "session_patch_permissions_unavailable",
            "widen_globs unsupported: session permission patching is unavailable on this driver",
          );
        }
        let liveRules: Awaited<ReturnType<OpenCodeClient["getSession"]>>["permissions"];
        try {
          const session = await this.client.getSession(esc.session_id);
          liveRules = session.permissions;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.widenGlobsUnsupportedRefusal(
            task,
            "live_session_permissions_unavailable",
            `widen_globs unsupported: unable to fetch live session permissions: ${redactSecrets(msg)}`,
          );
        }
        if (!liveRules || liveRules.length === 0) {
          return this.widenGlobsUnsupportedRefusal(
            task,
            "live_session_permissions_unavailable",
            "widen_globs unsupported: live session permissions are unavailable",
          );
        }
        const newRules = applyWidenGlobs(liveRules, validated, forbidden, { allowManifests });
        await this.client.patchSessionPermissions(esc.session_id, newRules);
        widenApplied = validated;
        task.state.widen_globs_applied = [
          ...new Set([...(task.state.widen_globs_applied ?? []), ...validated]),
        ];
        this.appendEventLog(task, "permission.widened", {
          request_id: esc.id,
          session_id: esc.session_id,
          widen_globs: validated,
          escalation_key: key,
        });
      }

      // TTL-race fix: synchronously clear this escalation's timer, mark it
      // resolving, and remove it from the queue BEFORE awaiting the server.
      task.resolvingEscalations.add(key);
      this.removeEscalation(task, key);
      // NB1: ticket resolution is recorded only after deliverTicketTransition
      // succeeds below, so a failed delivery that re-queues the escalation
      // never leaves the ticket marked answered/cancelled.
      if (task.escalations.size === 0) {
        task.state.status = "running";
        this.resumeIdleTimer(task);
      } else {
        task.state.status = this.statusForHead(task);
      }
      task.state.last_activity_ms = Date.now();
      this.persistState(task);

      try {
        if (esc.kind === "permission") {
          await this.client.replyPermission(esc.session_id, esc.id, input.decision!, input.message);
          this.appendEventLog(task, "permission.responded", {
            request_id: esc.id,
            decision: input.decision,
            escalation_key: key,
          });
        } else if (esc.kind === "form") {
          if (input.cancel_message && input.answer === undefined) {
            await this.client.cancelForm(esc.session_id, esc.id, input.cancel_message);
            this.appendEventLog(task, "form.cancelled_by_orchestrator", { form_id: esc.id, escalation_key: key });
          } else {
            await this.client.replyForm(esc.session_id, esc.id, answerObj ?? {});
            this.appendEventLog(task, "form.replied_by_orchestrator", { form_id: esc.id, escalation_key: key });
          }
        } else {
          const delivered = await this.deliverTicketTransition(
            task,
            esc.session_id,
            ticketReplyText ?? `[orchestrator reply to ticket ${esc.id}]`,
          );
          this.markTicketResolved(
            task,
            esc.id,
            input.answer !== undefined ? "answered" : "cancelled",
          );
          ticketResolved = { ticket_id: esc.id, delivered_as: delivered };
          task.ticketTransitioned = true;
          this.appendEventLog(task, "ticket.answered", {
            ticket_id: esc.id,
            escalation_key: key,
            delivered_as: delivered,
            ...(input.cancel_message !== undefined && input.answer === undefined
              ? { cancelled: true }
              : {}),
          });
        }
      } catch (err) {
        task.resolvingEscalations.delete(key);
        if (!TERMINAL_STATUSES.has(task.state.status)) {
          this.enqueueEscalation(task, esc);
          task.state.status = this.statusForHead(task);
          this.pauseIdleTimer(task);
          this.persistState(task);
        }
        throw err;
      } finally {
        task.resolvingEscalations.delete(key);
      }
      task.state.last_activity_ms = Date.now();
      this.persistState(task);
    }

    if (input.steer_message?.trim()) {
      const text = input.steer_message.trim();
      if (input.silent) {
        await this.client.injectSynthetic(task.state.session_id, text, "orchestrator-context");
        this.appendEventLog(task, "task.synthetic_injected", {});
      } else {
        // Revive latch reset BEFORE sending the prompt: clear the stale
        // seen-active/outcome latch (and any in-flight verify flag) left
        // over from the previous turn, so reconcile/verify cannot
        // immediately re-finalize on the previous root outcome before
        // this new turn has begun / produced its own activity or outcome.
        const prevStatus = task.state.status;
        const prevCompletedAtMs = task.state.completed_at_ms;
        const prevFinalizing = task.finalizing;
        const prevSeenActiveOrOutcome = task.state.seen_active_or_outcome;
        const prevVerifying = task.verifying;
        const wasTerminal = TERMINAL_STATUSES.has(prevStatus);
        task.state.seen_active_or_outcome = false;
        task.verifying = false;
        // Flip terminal -> running BEFORE awaiting prompt: fast SSE events
        // emitted before `POST /prompt` returns must not be dropped by
        // `handleSseEvent`'s terminal-status guard.
        if (wasTerminal) {
          task.state.status = "running";
          task.state.completed_at_ms = undefined;
          task.finalizing = false;
        }
        try {
          await this.ensureMonitorConnected();
          await this.client.prompt(task.state.session_id, text, "steer");
        } catch (err) {
          // Roll back the pre-prompt revive flip (and latch reset) so a
          // failed prompt leaves the task in its previous terminal state.
          if (wasTerminal) {
            task.state.status = prevStatus;
            task.state.completed_at_ms = prevCompletedAtMs;
            task.finalizing = prevFinalizing;
          }
          task.state.seen_active_or_outcome = prevSeenActiveOrOutcome;
          task.verifying = prevVerifying;
          throw err;
        }
        task.state.last_activity_ms = Date.now();
        this.persistState(task);
        this.appendEventLog(task, "task.steered", {});
      }
    }

    const payload = this.buildWakePayload(task);
    if (widenApplied) payload.widen_globs_applied = [...widenApplied];
    if (ticketResolved) payload.ticket_resolved = ticketResolved;
    return payload;
  }

  async getStatus(
    taskId?: string,
    onlyTaskIds?: Set<string>,
  ): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    if (taskId) {
      const task = this.tasks.get(taskId);
      if (!task) {
        throw new Error(`Unknown task_id "${taskId}"`);
      }
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        await this.reconcileTask(task).catch(() => undefined);
      }
      return this.buildWakePayload(task);
    }

    const items: Array<Record<string, unknown>> = [];
    for (const task of this.tasks.values()) {
      // M10: when caller supplies an authorized id set, tasks outside it are
      // skipped BEFORE any REST reconciliation runs.
      if (onlyTaskIds && !onlyTaskIds.has(task.state.task_id)) {
        continue;
      }
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        await this.reconcileTask(task).catch(() => undefined);
      }
      items.push({
        task_id: task.state.task_id,
        status: task.state.status,
        isolation: task.state.isolation,
        model: task.state.model_slug,
        session_id: task.state.session_id,
        workspace_path: task.state.workspace_root,
        repo_root: task.state.repo_root,
        ...(task.state.git_common_dir ? { git_common_dir: task.state.git_common_dir } : {}),
        owner_conversation_id: task.state.owner_conversation_id ?? "",
        conversation_id: task.state.owner_conversation_id ?? "",
        pending_escalation_count: this.infoForTask(task).pending_escalation_count,
        ...(this.infoForTask(task).pending_escalation_id
          ? { pending_escalation_id: this.infoForTask(task).pending_escalation_id }
          : {}),
        detached: Boolean(task.state.detached),
        escalation_count: task.state.escalation_count ?? 0,
        max_escalations: (task.state.max_escalations === undefined ? DEFAULT_MAX_ESCALATIONS : task.state.max_escalations),
        ...(() => {
          const caps = this.effectiveCapsForState(task.state);
          return caps.conservative_mode !== undefined
            ? {
                conservative_mode: Boolean(caps.conservative_mode),
                caps_degraded: [...(caps.caps_degraded ?? [])],
              }
            : {};
        })(),
        landed: Boolean(task.state.landed),
        ...(task.state.branch_deleted ? { branch_deleted: true } : {}),
        cleaned_up: Boolean(task.state.cleaned_up || task.cleanedUp),
        ...(task.state.cleaned_up_at ? { cleaned_up_at: task.state.cleaned_up_at } : {}),
        ...(task.state.branch ? { branch: task.state.branch } : {}),
        started_at: new Date(task.state.started_at_ms).toISOString(),
      });
    }
    return { tasks: items, count: items.length };
  }

  private async removeValidatedWorktree(
    task: RuntimeTask,
    deleteBranch: boolean,
  ): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
    const validatedDir = this.validatedWorktreeDir(task.state);
    const validatedBranch = this.validatedBranch(task.state);
    return removeSiblingWorktree(task.state.repo_root, validatedDir, validatedBranch, deleteBranch);
  }

  async cancelTask(taskId: string, cleanupWorktree = false): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    // If verification/finalization is running outside the task lock, signal
    // cancellation and wait for it to finish OUTSIDE withTaskLock to avoid
    // deadlocking or mutating the worktree underneath the running gate.
    task.cancelRequested = true;
    task.pendingAutoFixInstruction = undefined;
    if (task.verifyAbortController) {
      task.verifyAbortReason = "cancelled";
      task.cancelRequestedCommitWorktree = !cleanupWorktree;
      task.verifyAbortController.abort();
    }
    if (task.finalizationPromise) {
      await task.finalizationPromise.catch(() => undefined);
    }
    return this.withTaskLock(task, async () => {
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        await this.interruptAndClearEscalations(task, "Task cancelled by orchestrator");
        await this.finalizeTerminalTask(task, "cancelled", {
          commitWorktree: !cleanupWorktree,
        });
      }

      if (cleanupWorktree && task.state.isolation === "worktree" && task.state.status !== "rejected") {
        await this.removeValidatedWorktree(task, false);
      }

      return this.buildWakePayload(task);
    });
  }

  async cleanupTask(
    taskId: string,
    deleteBranch = false,
  ): Promise<Record<string, unknown>> {
    this.loadPersistedTasksIfNeeded();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task_id "${taskId}"`);
    }
    task.cancelRequested = true;
    task.pendingAutoFixInstruction = undefined;
    if (task.verifyAbortController) {
      task.verifyAbortReason = "cancelled";
      task.cancelRequestedCommitWorktree = false;
      task.verifyAbortController.abort();
    }
    if (task.finalizationPromise) {
      await task.finalizationPromise.catch(() => undefined);
    }

    return this.withTaskLock(task, async () => {
      if (!TERMINAL_STATUSES.has(task.state.status)) {
        await this.interruptAndClearEscalations(task, "Task cleaned up by orchestrator");
        await this.finalizeTerminalTask(task, "cancelled", { commitWorktree: false });
      }

      let worktreeRemoved = false;
      let branchDeleted = false;
      if (task.state.isolation === "worktree" && task.state.status !== "rejected") {
        const res = await this.removeValidatedWorktree(task, deleteBranch);
        worktreeRemoved = res.worktreeRemoved;
        branchDeleted = res.branchDeleted;
        if (branchDeleted) task.state.branch_deleted = true;
      }

      for (const sid of task.state.session_ids) {
        await this.client.deleteSession(sid).catch(() => undefined);
      }
      task.cleanedUp = true;
      task.state.cleaned_up = true;
      task.state.cleaned_up_at = new Date().toISOString();
      this.persistState(task);
      this.appendEventLog(task, "task.cleaned_up", {
        worktree_removed: worktreeRemoved,
        branch_deleted: branchDeleted,
      });
      this.stopMonitorIfIdle();

      return {
        task_id: taskId,
        cleaned_up: true,
        worktree_removed: worktreeRemoved,
        branch_deleted: branchDeleted,
        ...(task.state.branch
          ? { branch: task.state.isolation === "worktree" ? expectedBranch(task.state.task_id) : task.state.branch }
          : {}),
      };
    });
  }

  private readArtifactRawBounded(
    taskId: string,
    kind: "patch" | "receipt" | "events" | "output" | "verify" | "live_status",
    safeIndex: number,
    maxBytes = PAGINATED_ARTIFACT_MAX_BYTES,
  ): { targetPath: string; rawText: string; truncated: boolean } {
    const task = this.tasks.get(taskId);
    if (!task && !this.defaultWorkspace) {
      throw new Error(
        `Artifact "${kind}" not found for task "${taskId}": unknown task and no default workspace is configured`,
      );
    }
    const workspaceRoot = task ? task.state.workspace_root : (this.defaultWorkspace as string);
    // Always the derived artifact path; persisted paths are never trusted.
    const targetPath = this.resolveExpectedArtifactPath(workspaceRoot, taskId, kind, safeIndex);
    if (!targetPath || !fs.existsSync(targetPath)) {
      throw new Error(
        kind === "verify"
          ? `Artifact "verify" (index ${safeIndex}) not found for task "${taskId}"`
          : `Artifact "${kind}" not found for task "${taskId}"`,
      );
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(targetPath, flags);
    let raw = "";
    let exceedsMax = false;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error(
          `Refusing to read artifact "${kind}" for task "${taskId}": "${targetPath}" is not a regular file`,
        );
      }
      exceedsMax = stat.size > maxBytes;
      const readLen = Math.min(stat.size, maxBytes);
      const buf = Buffer.alloc(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, totalRead);
        if (n <= 0) {
          break;
        }
        totalRead += n;
      }
      raw = buf.subarray(0, totalRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    return { targetPath, rawText: raw, truncated: exceedsMax };
  }

  readArtifact(
    taskId: string,
    kind: "patch" | "receipt" | "events" | "output" | "verify" | "live_status",
    offset = 0,
    limit = 8000,
    index = 0,
  ): Record<string, unknown> {
    this.loadPersistedTasksIfNeeded();
    assertSafeTaskId(taskId);
    const safeIndex = kind === "verify" ? index : 0;
    if (kind === "verify" && (!Number.isInteger(safeIndex) || safeIndex < 0 || safeIndex > 63)) {
      throw new Error(`Invalid verify artifact index ${String(index)}; expected integer 0..63`);
    }
    const { targetPath, rawText, truncated } = this.readArtifactRawBounded(
      taskId,
      kind,
      safeIndex,
    );
    const rawWithNotice = truncated ? `${rawText}\n[truncated at 4 MiB]\n` : rawText;
    // Redact ONCE over the full raw text before slicing so a secret can never
    // straddle the requested slice boundary and leak as a partial token.
    const redacted = redactSecrets(rawWithNotice);
    const safeOffset = Math.max(0, Math.min(redacted.length, Math.floor(offset)));
    const safeLimit = Math.max(1, Math.min(64_000, Math.floor(limit)));
    const slice = redacted.slice(safeOffset, safeOffset + safeLimit);
    const nextOffset = safeOffset + slice.length;

    return {
      task_id: taskId,
      kind,
      ...(kind === "verify" ? { index: safeIndex } : {}),
      path: targetPath,
      offset: safeOffset,
      limit: safeLimit,
      total_length: redacted.length,
      truncated: nextOffset < redacted.length,
      next_offset: nextOffset < redacted.length ? nextOffset : null,
      content: slice,
    };
  }

  /**
   * Full artifact text for MCP resource reads, redacted once over the whole
   * content. Bounded so the JSON-RPC response can never exceed the 4 MiB UDS
   * line limit: raw read capped at 1 MiB, and the post-JSON.stringify UTF-8
   * byte length of the returned text capped at 2 MiB.
   */
  readArtifactFull(
    taskId: string,
    kind: "patch" | "receipt" | "events" | "output" | "verify" | "live_status",
    index = 0,
  ): string {
    this.loadPersistedTasksIfNeeded();
    assertSafeTaskId(taskId);
    const safeIndex = kind === "verify" ? index : 0;
    if (kind === "verify" && (!Number.isInteger(safeIndex) || safeIndex < 0 || safeIndex > 63)) {
      throw new Error(`Invalid verify artifact index ${String(index)}; expected integer 0..63`);
    }
    const { rawText, truncated } = this.readArtifactRawBounded(
      taskId,
      kind,
      safeIndex,
      FULL_ARTIFACT_MAX_RAW_BYTES,
    );
    let text = redactSecrets(rawText);
    const notice = FULL_ARTIFACT_TRUNCATION_NOTICE;
    const jsonByteLength = (value: string): number =>
      Buffer.byteLength(JSON.stringify(value), "utf8");
    const candidate = truncated ? `${text}${notice}` : text;
    if (jsonByteLength(candidate) <= FULL_ARTIFACT_MAX_JSON_BYTES) {
      return candidate;
    }
    // Trim to the largest prefix whose text + truncation notice stays within
    // the post-JSON UTF-8 byte cap.
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonByteLength(`${text.slice(0, mid)}${notice}`) <= FULL_ARTIFACT_MAX_JSON_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    text = `${text.slice(0, lo)}${notice}`;
    return text;
  }

  /** Lists existing derived artifact resources for a task (for MCP resources/list). */
  listArtifactResources(
    taskId: string,
  ): Array<{
    kind: "receipt" | "patch" | "events" | "output" | "transcript" | "verify";
    index?: number;
  }> {
    this.loadPersistedTasksIfNeeded();
    assertSafeTaskId(taskId);
    const task = this.tasks.get(taskId);
    if (!task) {
      return [];
    }
    const workspaceRoot = task.state.workspace_root;
    const exists = (kind: "receipt" | "patch" | "events" | "output" | "verify", index = 0): boolean => {
      try {
        const targetPath = this.resolveExpectedArtifactPath(workspaceRoot, taskId, kind, index);
        return fs.existsSync(targetPath);
      } catch {
        return false;
      }
    };
    const out: Array<{
      kind: "receipt" | "patch" | "events" | "output" | "transcript" | "verify";
      index?: number;
    }> = [];
    if (exists("receipt")) out.push({ kind: "receipt" });
    if (exists("patch")) out.push({ kind: "patch" });
    if (exists("events")) out.push({ kind: "events" });
    if (exists("output")) {
      out.push({ kind: "output" });
      out.push({ kind: "transcript" });
    }
    const verifyIndices = new Set<number>();
    try {
      const taskDir = this.getTaskDir(workspaceRoot, taskId);
      for (const entry of fs.readdirSync(taskDir)) {
        const match = /^verify-(\d+)\.log$/.exec(entry);
        if (!match) {
          continue;
        }
        const index = Number.parseInt(match[1] ?? "", 10);
        if (!Number.isInteger(index) || index < 0 || index > 63) {
          continue;
        }
        if (exists("verify", index)) {
          verifyIndices.add(index);
        }
      }
    } catch {
      // Task dir unreadable/unsafe: no verify artifacts emitted.
    }
    for (const index of [...verifyIndices].sort((a, b) => a - b)) {
      out.push({ kind: "verify", index });
    }
    return out;
  }

  async shutdown(): Promise<void> {
    try {
      this.modelCatalogAbort.abort();
    } catch {
      // best effort
    }
    if (this.liveStatusTimer) {
      clearInterval(this.liveStatusTimer);
      this.liveStatusTimer = null;
    }
    for (const cleanup of [...this.activePollCleanups]) {
      try {
        cleanup();
      } catch {
        // best-effort poll settlement
      }
    }
    this.activePollCleanups.clear();
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.monitorAbort) {
      this.monitorAbort.abort();
      this.monitorAbort = null;
    }
    const pendingFinalizations: Array<Promise<void>> = [];
    for (const task of this.tasks.values()) {
      this.clearEscalationTimer(task);
      if (task.verifyAbortController) {
        task.verifyAbortReason = "shutdown";
        task.verifyAbortController.abort();
      }
      if (task.finalizationPromise) {
        pendingFinalizations.push(task.finalizationPromise.catch(() => undefined));
      }
    }
    if (pendingFinalizations.length > 0) {
      await Promise.allSettled(pendingFinalizations);
    }
    await this.clientMcp?.shutdown().catch(() => undefined);
    await this.client.close();
  }
}
