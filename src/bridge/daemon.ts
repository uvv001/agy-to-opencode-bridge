import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  BlackboardError,
  readBlackboardFull,
  validateBlackboardKey,
} from "./blackboard.ts";
import { redactSecrets } from "./env.ts";
import { loadServiceInfo, OpenCodeClient } from "./opencode.ts";
import {
  ensureStateDir,
  loadBridgeConfig,
  readDaemonLock,
  readProcStartTime,
  releaseDaemonLock,
  pruneStatusPayload,
  pruneWorkspaceRegistry,
  removeStaleSocket,
  resolveBuildFingerprint,
  resolveDaemonVersion,
  resolveStateDir,
  socketPathFor,
  tryAcquireDaemonLock,
  UNCONFIGURED_SETUP_HINT,
  writeServiceFileAtomic,
  writeStatusFileAtomic,
  DAEMON_VERSION,
  type DaemonLockInfo,
} from "./state-dir.ts";
import type { ClientMcpTransport } from "./client-mcp.ts";
import {
  ASK_QUESTION_MAX_CHARS,
  isValidWakeOnValue,
  resolveAutoFixAttempts,
  TaskManager,
  WAKE_ON_MAX_ITEMS,
  type RespondTaskInput,
  type StartTaskInput,
  type TaskInfoSnapshot,
} from "./task-manager.ts";
import { validateIsolation } from "./policy.ts";
import {
  RESOURCE_TEMPLATES,
  POLL_MAX_WAIT_MS,
  STEER_MAX_CHARS,
  CONTINUE_MAX_CHARS,
} from "./tools.ts";
import { assertSafeTaskId, resolveGitCommonDir } from "./worktree.ts";

export interface RpcContext {
  callerWorkspace?: string;
  callerGitCommonDir?: string;
  callerConversationId?: string;
  signal?: AbortSignal;
}

/** Structured JSON-RPC error preserving a specific code through UDS -> stdio. */
export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

const MAX_RESOURCE_LIST_ITEMS = 250;

export interface ToolCallResultLike {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function parseMaxParallel(env: NodeJS.ProcessEnv): number {
  const raw = env.OFFLOAD_MAX_PARALLEL;
  if (typeof raw === "string" && raw.trim()) {
    const n = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(n) && n > 0) {
      return n;
    }
  }
  return 3;
}

function parseIdleExitMs(env: NodeJS.ProcessEnv): number {
  const raw = env.OPENCODE_OFFLOAD_IDLE_EXIT_MS;
  if (typeof raw === "string" && raw.trim()) {
    const n = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(n) && n >= 0) {
      return n;
    }
  }
  return 15 * 60 * 1000;
}

function safeStateDirLabel(stateDir: string): string {
  const home = os.homedir();
  if (home && stateDir.startsWith(home)) {
    return `~${stateDir.slice(home.length)}`;
  }
  return stateDir;
}

function canonical(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

function requireTaskId(args: Record<string, unknown>): string {
  if (typeof args.task_id !== "string" || !args.task_id.trim()) {
    throw new Error("task_id is required");
  }
  return args.task_id.trim();
}

function asStartInput(args: Record<string, unknown>): StartTaskInput {
  return args as unknown as StartTaskInput;
}

function asRespondInput(args: Record<string, unknown>): RespondTaskInput {
  return {
    decision: args.decision as RespondTaskInput["decision"],
    message: typeof args.message === "string" ? args.message : undefined,
    answer:
      typeof args.answer === "string" || (args.answer && typeof args.answer === "object")
        ? (args.answer as Record<string, unknown> | string)
        : undefined,
    cancel_message: typeof args.cancel_message === "string" ? args.cancel_message : undefined,
    steer_message: typeof args.steer_message === "string" ? args.steer_message : undefined,
    silent: Boolean(args.silent),
    escalation_id: typeof args.escalation_id === "string" ? args.escalation_id : undefined,
    widen_globs: Array.isArray(args.widen_globs)
      ? (args.widen_globs as string[])
      : args.widen_globs !== undefined
        ? (args.widen_globs as RespondTaskInput["widen_globs"])
        : undefined,
  };
}

const RESOURCE_URI_RE =
  /^opencode:\/\/tasks\/([A-Za-z0-9._-]+)\/(receipt|patch|events|output|transcript|verify\/((?:0|[1-9]\d*)))$/;
const BLACKBOARD_URI_PREFIX = "opencode://blackboard/";

function resourceMimeType(kind: string): string {
  switch (kind) {
    case "receipt":
      return "application/json";
    case "patch":
      return "text/x-diff";
    case "events":
      return "application/x-ndjson";
    case "output":
    case "transcript":
      return "text/markdown";
    case "verify":
      return "text/plain";
    default:
      return "text/plain";
  }
}

function parsePollArgs(args: Record<string, unknown>): { taskIds: string[]; waitMs: number } {
  const rawIds: unknown[] = [];
  if (args.task_id !== undefined) {
    rawIds.push(args.task_id);
  }
  if (args.task_ids !== undefined) {
    if (!Array.isArray(args.task_ids)) {
      throw new Error("task_ids must be an array of task ID strings");
    }
    rawIds.push(...args.task_ids);
  }
  if (rawIds.length === 0) {
    throw new Error("opencode_poll requires task_id or task_ids (1..20 task IDs)");
  }
  if (rawIds.length > 20) {
    throw new Error("opencode_poll accepts at most 20 task IDs");
  }
  const taskIds: string[] = [];
  for (const item of rawIds) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("task_id/task_ids entries must be non-empty strings");
    }
    const id = item.trim();
    try {
      assertSafeTaskId(id);
    } catch {
      throw new Error(`Invalid task_id "${id}"`);
    }
    if (!taskIds.includes(id)) {
      taskIds.push(id);
    }
  }
  if (taskIds.length < 1 || taskIds.length > 20) {
    throw new Error("opencode_poll requires 1..20 task IDs");
  }
  let waitMs = 10000;
  if (args.wait_ms !== undefined) {
    const value = args.wait_ms;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > POLL_MAX_WAIT_MS
    ) {
      throw new Error(
        `wait_ms must be an integer between 1 and ${POLL_MAX_WAIT_MS} (inclusive)`,
      );
    }
    waitMs = value;
  }
  return { taskIds, waitMs };
}

function parseSteerText(args: Record<string, unknown>): string {
  if (args.text === undefined) {
    throw new Error("text is required");
  }
  if (typeof args.text !== "string") {
    throw new Error("text must be a string");
  }
  if (args.text.length > STEER_MAX_CHARS) {
    throw new Error(
      `text exceeds the ${STEER_MAX_CHARS} character limit; over-cap steering messages are rejected, not truncated`,
    );
  }
  if (!args.text.trim()) {
    throw new Error("text must not be empty or whitespace-only");
  }
  return args.text;
}

function parseWakeOnArg(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error("wake_on must be an array");
  }
  if (raw.length > WAKE_ON_MAX_ITEMS) {
    throw new Error(
      `wake_on must contain at most ${WAKE_ON_MAX_ITEMS} entries (got ${raw.length})`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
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

function parseContinueArgs(args: Record<string, unknown>): {
  instruction: string;
  wakeOn?: string[];
  autoFixAttempts?: 0 | 1;
  budgets?: { auto_fix_attempts?: 0 | 1 };
} {
  if (args.instruction === undefined) {
    throw new Error("instruction is required");
  }
  if (typeof args.instruction !== "string") {
    throw new Error("instruction must be a string");
  }
  if (args.instruction.length > CONTINUE_MAX_CHARS) {
    throw new Error(
      `instruction exceeds the ${CONTINUE_MAX_CHARS} character limit; over-cap instructions are rejected, not truncated`,
    );
  }
  if (!args.instruction.trim()) {
    throw new Error("instruction must not be empty or whitespace-only");
  }
  const wakeOn = parseWakeOnArg(args.wake_on);
  const hasAutoFix =
    args.auto_fix_attempts !== undefined ||
    (args.budgets !== undefined &&
      typeof args.budgets === "object" &&
      args.budgets !== null &&
      (args.budgets as { auto_fix_attempts?: unknown }).auto_fix_attempts !== undefined);
  const autoFixAttempts = resolveAutoFixAttempts(args);
  return {
    instruction: args.instruction,
    ...(wakeOn ? { wakeOn } : {}),
    ...(hasAutoFix ? { autoFixAttempts } : {}),
    ...(args.budgets !== undefined
      ? { budgets: args.budgets as { auto_fix_attempts?: 0 | 1 } }
      : {}),
  };
}

function parseAskQuestion(args: Record<string, unknown>): string {
  if (args.question === undefined) {
    throw new Error("question is required");
  }
  if (typeof args.question !== "string") {
    throw new Error("question must be a string");
  }
  if (args.question.length > ASK_QUESTION_MAX_CHARS) {
    throw new Error(
      `question exceeds the ${ASK_QUESTION_MAX_CHARS} character limit; over-cap questions are rejected, not truncated`,
    );
  }
  if (!args.question.trim()) {
    throw new Error("question must not be empty or whitespace-only");
  }
  return args.question;
}

function asOkResult(payload: Record<string, unknown>): ToolCallResultLike {
  const safe = redactSecrets(payload);
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    structuredContent: safe,
  };
}

/** Typed workspace authority: `git:<canonicalGitCommonDir>` vs `dir:<canonicalDir>`. */
async function workspaceAuthorityKeyForPath(workspace: string): Promise<string | null> {
  if (typeof workspace !== "string" || !workspace.trim()) {
    return null;
  }
  const resolved = await resolveGitCommonDir(workspace);
  return resolved ? `git:${canonical(resolved)}` : `dir:${canonical(workspace)}`;
}

async function taskAuthorityKey(info: TaskInfoSnapshot): Promise<string | null> {
  if (info.gitCommonDir) {
    return `git:${canonical(info.gitCommonDir)}`;
  }
  const fromRepo = await resolveGitCommonDir(info.repoRoot);
  if (fromRepo) {
    return `git:${canonical(fromRepo)}`;
  }
  // Non-git task: repoRoot is the canonical folder itself (never a git dir).
  // Fall back to workspacePath only when repoRoot is absent/blank.
  const dirPath =
    typeof info.repoRoot === "string" && info.repoRoot.trim() ? info.repoRoot : info.workspacePath;
  return dirPath ? `dir:${canonical(dirPath)}` : null;
}

const MAX_UDS_LINE_BYTES = 4 * 1024 * 1024;

async function callerAuthorityKey(ctx: RpcContext): Promise<string | null> {
  // SERVER-SIDE derivation ONLY from callerWorkspace. A client-supplied
  // callerGitCommonDir is never trusted (see handleRpcLine / dispatch strip).
  if (typeof ctx.callerWorkspace !== "string" || !ctx.callerWorkspace.trim()) {
    return null;
  }
  return workspaceAuthorityKeyForPath(ctx.callerWorkspace);
}

async function authorizeWorkspace(
  info: TaskInfoSnapshot,
  ctx: RpcContext,
  op: string,
  precomputedCallerKey?: string | null,
): Promise<void> {
  const callerKey =
    precomputedCallerKey !== undefined ? precomputedCallerKey : await callerAuthorityKey(ctx);
  if (!callerKey) {
    throw new Error(
      `Cross-workspace access denied: operation "${op}" requires a caller workspace (callerWorkspace is required).`,
    );
  }
  const taskKey = await taskAuthorityKey(info);
  if (!taskKey || taskKey !== callerKey) {
    throw new Error(
      `Cross-workspace access denied: operation "${op}" on task "${info.task_id}" is not allowed from a different workspace (workspace authority mismatch). Tasks are strictly scoped to their owning workspace.`,
    );
  }
}

function authorizeOwner(info: TaskInfoSnapshot, ctx: RpcContext, op: string): void {
  const owner = info.owner_conversation_id ?? "";
  const caller = ctx.callerConversationId ?? "";
  if (owner && (!caller || caller !== owner)) {
    throw new Error(
      `Task "${info.task_id}" is owned by a different conversation; operation "${op}" requires ownership. Invoke opencode_attach({ task_id: "${info.task_id}" }) first to take over this task.`,
    );
  }
}

async function loadAndAuthorize(
  tm: TaskManager,
  taskId: string,
  ctx: RpcContext,
  op: string,
  mutating: boolean,
  precomputedCallerGit?: string | null,
): Promise<TaskInfoSnapshot> {
  const info = await tm.getTaskInfo(taskId, ctx.callerWorkspace);
  if (!info) {
    throw new Error(`Unknown task_id "${taskId}"`);
  }
  await authorizeWorkspace(info, ctx, op, precomputedCallerGit);
  if (mutating) {
    authorizeOwner(info, ctx, op);
  }
  return info;
}

export class BridgeDaemon {
  private readonly stateDir: string;
  private readonly sockPath: string;
  private readonly tm: TaskManager;
  private readonly maxParallel: number;
  private readonly idleExitMs: number;
  private server: net.Server | null = null;
  private connections = new Set<net.Socket>();
  private connAborts = new Map<net.Socket, AbortController>();
  private idleTimer: NodeJS.Timeout | null = null;
  private idleSince: number | null = null;
  private shuttingDown = false;
  private recycling = false;
  private inFlightRpcCount = 0;
  private shutdownPromise: Promise<void> | null = null;
  private exitScheduled = false;
  private readonly daemonLock: DaemonLockInfo | null;
  private readonly buildFingerprint: string;
  private readonly daemonVersion: string;

  constructor(opts: {
    stateDir?: string;
    defaultWorkspace?: string | null;
    client?: OpenCodeClient;
    lock?: DaemonLockInfo | null;
    clientMcpTransport?: ClientMcpTransport | null;
    clientMcpReconnectBaseMs?: number;
    clientMcpReconnectMaxMs?: number;
    clientMcpMaxReconnectAttempts?: number;
    clientMcpAttachTimeoutMs?: number;
    buildFingerprint?: string;
    daemonVersion?: string;
  } = {}) {
    this.daemonLock = opts.lock ?? null;
    this.buildFingerprint = resolveBuildFingerprint({ override: opts.buildFingerprint });
    this.daemonVersion = resolveDaemonVersion(opts.daemonVersion);
    this.stateDir = ensureStateDir(opts.stateDir ?? resolveStateDir());
    // Prune stale workspace registry entries on daemon load (0600 atomic).
    pruneWorkspaceRegistry(this.stateDir);
    this.sockPath = socketPathFor(this.stateDir);
    this.maxParallel = parseMaxParallel(process.env);
    this.idleExitMs = parseIdleExitMs(process.env);
    const defaultWorkspace: string | null = opts.defaultWorkspace ?? null;
    this.tm = new TaskManager(defaultWorkspace, opts.client ?? new OpenCodeClient(), {
      maxParallel: this.maxParallel,
      keepMonitorAlive: true,
      onStateChange: () => this.writeStatus(),
      stateDir: this.stateDir,
      ...(opts.clientMcpTransport !== undefined
        ? { clientMcpTransport: opts.clientMcpTransport }
        : {}),
      ...(opts.clientMcpReconnectBaseMs !== undefined
        ? { clientMcpReconnectBaseMs: opts.clientMcpReconnectBaseMs }
        : {}),
      ...(opts.clientMcpReconnectMaxMs !== undefined
        ? { clientMcpReconnectMaxMs: opts.clientMcpReconnectMaxMs }
        : {}),
      ...(opts.clientMcpMaxReconnectAttempts !== undefined
        ? { clientMcpMaxReconnectAttempts: opts.clientMcpMaxReconnectAttempts }
        : {}),
      ...(opts.clientMcpAttachTimeoutMs !== undefined
        ? { clientMcpAttachTimeoutMs: opts.clientMcpAttachTimeoutMs }
        : {}),
    });
  }

  getTaskManager(): TaskManager {
    return this.tm;
  }

  getBuildFingerprint(): string {
    return this.buildFingerprint;
  }

  getDaemonVersion(): string {
    return this.daemonVersion;
  }

  /** UDS-only internal handshake payload (never exposed over MCP stdio). */
  bridgeHandshake(): Record<string, unknown> {
    const snap = this.tm.idleSnapshotForRecycle();
    return {
      daemon_version: this.daemonVersion,
      version: this.daemonVersion,
      build_fingerprint: this.buildFingerprint,
      daemon_pid: process.pid,
      active_count: snap.active_count,
    };
  }

  /**
   * UDS-only idle recycle check. When truly idle the caller writes the
   * response, then schedules a clean shutdown+exit; otherwise refuses
   * without disrupting any work.
   */
  getInFlightRpcCount(): number {
    return this.inFlightRpcCount;
  }

  getRecycling(): boolean {
    return this.recycling || this.shuttingDown;
  }

  /** Single owner schedules process exit, only after shared shutdown resolves. */
  private scheduleExitAfterShutdown(): void {
    if (this.exitScheduled) {
      return;
    }
    this.exitScheduled = true;
    void this.shutdown().then(() => process.exit(0));
  }

  recycleIfIdle(): Record<string, unknown> {
    const snap = this.tm.idleSnapshotForRecycle();
    const counts = {
      active_count: snap.active_count,
      verifying_count: snap.verifying_count,
      finalizing_count: snap.finalizing_count,
      pending_escalation_count: snap.pending_escalation_count,
      pending_start_count: snap.pending_start_count,
      active_operation_count: snap.active_operation_count,
      needs_permission_count: snap.needs_permission_count,
      in_flight_count: this.inFlightRpcCount,
      build_fingerprint: this.buildFingerprint,
      daemon_version: this.daemonVersion,
    };
    if (this.recycling || this.shuttingDown) {
      return { recycled: true, already_shutting_down: true, ...counts };
    }
    if (!snap.idle || this.inFlightRpcCount > 0) {
      return { recycled: false, ...counts };
    }
    // Latch synchronously BEFORE the caller writes the response, so zero
    // new work can enter during teardown.
    this.recycling = true;
    return { recycled: true, ...counts };
  }

  getStateDir(): string {
    return this.stateDir;
  }

  private opencodeVersion(): string {
    try {
      return loadServiceInfo().version || "unknown";
    } catch {
      return "unknown";
    }
  }

  writeStatus(): void {
    try {
      const infos = this.tm.listTaskInfos();
      const payload: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
        daemon_pid: process.pid,
        daemon_version: this.daemonVersion,
        build_fingerprint: this.buildFingerprint,
        opencode_version: this.opencodeVersion(),
        tasks: infos.map((info) => ({
          task_id: info.task_id,
          workspacePath: info.workspacePath,
          gitCommonDir: info.gitCommonDir ?? null,
          conversationId: info.conversationId ?? "",
          status: info.status,
          pending_escalation_id: info.pending_escalation_id ?? null,
          pending_escalation_count: info.pending_escalation_count,
          branch: info.branch ?? null,
          landed: info.landed,
          ...(info.branch_deleted ? { branch_deleted: true } : {}),
          cleaned_up: info.cleaned_up,
          detached: Boolean(info.detached),
          escalation_count: info.escalation_count,
          max_escalations: info.max_escalations,
          ...(info.conservative_mode !== undefined
            ? { conservative_mode: info.conservative_mode, caps_degraded: info.caps_degraded ?? [] }
            : {}),
          ...(info.cleaned_up_at ? { cleaned_up_at: info.cleaned_up_at } : {}),
          updated_at: info.updated_at,
        })),
      };
      writeStatusFileAtomic(this.stateDir, pruneStatusPayload(payload));
      try {
        writeServiceFileAtomic(this.stateDir, {
          daemon_pid: process.pid,
          daemon_version: this.daemonVersion,
          version: this.daemonVersion,
          build_fingerprint: this.buildFingerprint,
          opencode_version: this.opencodeVersion(),
          active_count: this.tm.activeCount(),
          updated_at: payload.updated_at,
        });
      } catch {
        // service.json is a UX surface; never break task ops on write failure
      }
    } catch {
      // status.json is a UX surface; never break task ops on write failure
    }
  }

  async dispatchTool(
    name: string,
    rawArgs: Record<string, unknown>,
    ctx: RpcContext,
  ): Promise<ToolCallResultLike> {
    // Fail closed: every workspace/task RPC requires a caller workspace.
    if (typeof ctx.callerWorkspace !== "string" || !ctx.callerWorkspace.trim()) {
      throw new Error(
        `callerWorkspace is required for operation "${name}": refusing to dispatch without a caller workspace identity.`,
      );
    }
    // M8: never let raw tool args override ownership/authorization metadata.
    const args: Record<string, unknown> = { ...(rawArgs ?? {}) };
    delete args.owner_conversation_id;
    delete args.git_common_dir;
    delete args.callerGitCommonDir;
    delete args.caller_git_common_dir;
    delete args.callerWorkspace;
    delete args.callerConversationId;
    switch (name) {
      case "opencode_start":
      case "opencode_run": {
        const input = asStartInput({ ...args });
        if (args.wake_on !== undefined) {
          input.wake_on = parseWakeOnArg(args.wake_on);
        }
        // M6: strict isolation validation at the daemon boundary too.
        validateIsolation(input.isolation);
        // M2-3: strict auto_fix_attempts (flat or budgets.*) validation.
        resolveAutoFixAttempts(args);
        // M8: mutually exclusive shell policies.
        if (
          input.allow_shell === true &&
          Array.isArray(input.allowed_shell_prefixes) &&
          input.allowed_shell_prefixes.length > 0
        ) {
          throw new Error(
            "cannot specify both allow_shell: true and allowed_shell_prefixes; choose either full allow_shell or scoped allowed_shell_prefixes",
          );
        }
        if (input.workspace !== undefined && typeof input.workspace !== "string") {
          throw new Error(`Cross-workspace access denied: operation "${name}" workspace must be a string.`);
        }
        const targetWorkspace = (typeof input.workspace === "string" ? input.workspace.trim() : "") || ctx.callerWorkspace;
        // ALWAYS verify the target shares the caller's server-derived typed
        // workspace authority, even when args.workspace was explicitly passed.
        {
          const callerKey = await callerAuthorityKey(ctx);
          const targetKey = await workspaceAuthorityKeyForPath(targetWorkspace);
          if (!callerKey || !targetKey || callerKey !== targetKey) {
            throw new Error(
              `Cross-workspace access denied: operation "${name}" targets a different workspace (workspace authority mismatch) than the caller's workspace.`,
            );
          }
          if (targetKey.startsWith("git:")) {
            input.git_common_dir = targetKey.slice("git:".length);
          } else {
            delete input.git_common_dir;
          }
        }
        // ALWAYS unconditionally: never gate on `!input.workspace` because
        // `"   "` is truthy and would leak through to the default workspace.
        input.workspace = targetWorkspace;
        if (ctx.callerConversationId) {
          input.owner_conversation_id = ctx.callerConversationId;
        } else {
          delete input.owner_conversation_id;
        }
        const started = await this.tm.startTask(input);
        this.writeStatus();
        if (name === "opencode_start" || started.status === "rejected" || started.detached === true) {
          return asOkResult(started);
        }
        const wake = await this.tm.awaitTask(String(started.task_id), undefined, ctx.signal);
        return asOkResult(wake);
      }
      case "opencode_await": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, false);
        const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
        const wake = await this.tm.awaitTask(taskId, timeoutMs, ctx.signal);
        return asOkResult(wake);
      }
      case "opencode_respond": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, true);
        const updated = await this.tm.respondTask(taskId, asRespondInput(args));
        this.writeStatus();
        return asOkResult(updated);
      }
      case "opencode_reply_await": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, true);
        await this.tm.respondTask(taskId, asRespondInput(args));
        const wake = await this.tm.awaitTask(taskId, undefined, ctx.signal);
        return asOkResult(wake);
      }
      case "opencode_status": {
        if (args.task_id !== undefined && typeof args.task_id !== "string") {
          throw new Error("task_id must be a string");
        }
        const taskId =
          typeof args.task_id === "string" && args.task_id.trim() ? args.task_id.trim() : undefined;
        const capsNow = await this.tm.getDriverCaps().catch(() => null);
        const loadedConfig = loadBridgeConfig(this.stateDir);
        const meta: Record<string, unknown> = {
          daemon_pid: process.pid,
          daemon_version: this.daemonVersion,
          build_fingerprint: this.buildFingerprint,
          max_parallel: this.maxParallel,
          active_count: this.tm.activeCount(),
          configured: loadedConfig.status === "ok" ? loadedConfig.configured : false,
          default_model:
            loadedConfig.status === "ok" ? loadedConfig.defaultModel : null,
          config_path: loadedConfig.configPathLabel,
          allowed_models:
            loadedConfig.status === "ok" ? loadedConfig.allowedModels : [],
          routing_instructions:
            loadedConfig.status === "ok" && loadedConfig.routingInstructions !== null
              ? redactSecrets(loadedConfig.routingInstructions, { replaceHome: true })
              : null,
          ...(loadedConfig.status === "error"
            ? {
                config_error: redactSecrets(loadedConfig.error, { replaceHome: true }),
              }
            : !loadedConfig.configured
              ? { setup_hint: UNCONFIGURED_SETUP_HINT }
              : {}),
          state_dir: safeStateDirLabel(this.stateDir),
          ...(capsNow
            ? {
                conservative_mode: capsNow.conservative_mode,
                caps_degraded: capsNow.caps_degraded,
                opencode_version: capsNow.version,
              }
            : {}),
        };
        if (taskId) {
          await loadAndAuthorize(this.tm, taskId, ctx, name, false);
          const payload = await this.tm.getStatus(taskId);
          return asOkResult({ ...payload, ...meta });
        }
        // M10: filter to the caller's workspace BEFORE any REST
        // reconciliation, so workspace A never reconciles workspace B tasks.
        const infos = this.tm.listTaskInfos();
        const callerKey = await callerAuthorityKey(ctx);
        const allowedIds = new Set<string>();
        for (const info of infos) {
          const taskKey = await taskAuthorityKey(info);
          if (callerKey && taskKey && taskKey === callerKey) {
            allowedIds.add(info.task_id);
          }
        }
        const all = await this.tm.getStatus(undefined, allowedIds);
        const rawTasks = Array.isArray(all.tasks) ? (all.tasks as Array<Record<string, unknown>>) : [];
        const filtered = rawTasks.filter((item) => allowedIds.has(String(item.task_id)));
        return asOkResult({ tasks: filtered, count: filtered.length, ...meta });
      }
      case "opencode_cancel": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, true);
        const res = await this.tm.cancelTask(taskId, Boolean(args.cleanup_worktree));
        this.writeStatus();
        return asOkResult(res);
      }
      case "opencode_read_artifact": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, false);
        const kind = args.kind;
        if (
          kind !== "patch" &&
          kind !== "receipt" &&
          kind !== "events" &&
          kind !== "output" &&
          kind !== "verify" &&
          kind !== "live_status"
        ) {
          throw new Error("kind must be one of 'patch', 'receipt', 'events', 'output', 'verify', 'live_status'");
        }
        let index = 0;
        if (args.index !== undefined) {
          if (
            typeof args.index !== "number" ||
            !Number.isInteger(args.index) ||
            args.index < 0 ||
            args.index > 63
          ) {
            throw new Error("index must be an integer between 0 and 63");
          }
          index = args.index;
        }
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const limit = typeof args.limit === "number" ? args.limit : 8000;
        return asOkResult(this.tm.readArtifact(taskId, kind, offset, limit, index));
      }
      case "opencode_cleanup": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, true);
        const res = await this.tm.cleanupTask(taskId, Boolean(args.delete_branch));
        this.writeStatus();
        return asOkResult(res);
      }
      case "opencode_land": {
        const taskId = requireTaskId(args);
        // dry_run defaults to TRUE when omitted; only explicit false mutates.
        let dryRun = true;
        if (args.dry_run !== undefined) {
          if (typeof args.dry_run !== "boolean") {
            throw new Error("dry_run must be a boolean");
          }
          dryRun = args.dry_run;
        }
        const strategyRaw = args.strategy === undefined ? "merge" : args.strategy;
        if (
          strategyRaw !== "ff" &&
          strategyRaw !== "squash" &&
          strategyRaw !== "merge" &&
          strategyRaw !== "cherry-pick"
        ) {
          throw new Error(`Invalid strategy "${String(strategyRaw)}"; expected ff|squash|merge|cherry-pick`);
        }
        let commitMessage: string | undefined;
        if (args.commit_message !== undefined) {
          if (typeof args.commit_message !== "string") {
            throw new Error("commit_message must be a string");
          }
          if (args.commit_message.length > 1000) {
            throw new Error("commit_message exceeds 1000 characters");
          }
          commitMessage = args.commit_message;
        }
        // Always workspace-authorized; owner-authorized only when mutating.
        await loadAndAuthorize(this.tm, taskId, ctx, name, !dryRun);
        const receipt = await this.tm.landTask(
          taskId,
          { strategy: strategyRaw, dry_run: dryRun, commit_message: commitMessage },
          ctx.callerWorkspace,
        );
        this.writeStatus();
        return asOkResult(receipt);
      }
      case "opencode_attach": {
        const taskId = requireTaskId(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, false);
        const payload = await this.tm.attachTask(taskId, ctx.callerConversationId, ctx.callerWorkspace);
        this.writeStatus();
        return asOkResult(payload);
      }
      case "opencode_poll": {
        const { taskIds, waitMs } = parsePollArgs(args);
        // Derive the caller's typed authority ONCE per poll call instead of
        // re-running git for every task_id.
        const callerKey = await callerAuthorityKey(ctx);
        // Fail closed if ANY requested task_id is unknown or outside the
        // caller's workspace before registering any poll waiters.
        for (const taskId of taskIds) {
          await loadAndAuthorize(this.tm, taskId, ctx, name, false, callerKey);
        }
        const payload = await this.tm.pollTasks(taskIds, waitMs, ctx.signal);
        return asOkResult(payload);
      }
      case "opencode_steer": {
        const taskId = requireTaskId(args);
        try {
          assertSafeTaskId(taskId);
        } catch {
          throw new Error(`Invalid task_id "${taskId}"`);
        }
        const text = parseSteerText(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, true);
        const payload = await this.tm.steerTask(taskId, text);
        this.writeStatus();
        return asOkResult(payload);
      }
      case "opencode_continue": {
        const taskId = requireTaskId(args);
        try {
          assertSafeTaskId(taskId);
        } catch {
          throw new Error(`Invalid task_id "${taskId}"`);
        }
        const { instruction, wakeOn, autoFixAttempts, budgets } = parseContinueArgs(args);
        await loadAndAuthorize(this.tm, taskId, ctx, name, true);
        const payload = await this.tm.continueTask(taskId, instruction, wakeOn, {
          ...(autoFixAttempts !== undefined ? { auto_fix_attempts: autoFixAttempts } : {}),
          ...(budgets ? { budgets } : {}),
        });
        this.writeStatus();
        return asOkResult(payload);
      }
      case "opencode_ask": {
        const taskId = requireTaskId(args);
        try {
          assertSafeTaskId(taskId);
        } catch {
          throw new Error(`Invalid task_id "${taskId}"`);
        }
        const question = parseAskQuestion(args);
        // Workspace-authorized only: ask never mutates the primary session.
        await loadAndAuthorize(this.tm, taskId, ctx, name, false);
        const payload = await this.tm.askQuestion(taskId, question, { signal: ctx.signal });
        return asOkResult(payload);
      }
      case "opencode_models": {
        let refresh = false;
        if (args.refresh !== undefined) {
          if (typeof args.refresh !== "boolean") {
            throw new Error("refresh must be a boolean");
          }
          refresh = args.refresh;
        }
        let includeAll = false;
        if (args.include_all !== undefined) {
          if (typeof args.include_all !== "boolean") {
            throw new Error("include_all must be a boolean");
          }
          includeAll = args.include_all;
        }
        const payload = await this.tm.listModels({
          refresh,
          include_all: includeAll,
          workspace: ctx.callerWorkspace,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        return asOkResult(payload);
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async authorizedInfosForCaller(ctx: RpcContext, op: string): Promise<TaskInfoSnapshot[]> {
    if (typeof ctx.callerWorkspace !== "string" || !ctx.callerWorkspace.trim()) {
      throw new RpcError(
        -32001,
        `callerWorkspace is required for operation "${op}": refusing to dispatch without a caller workspace identity.`,
      );
    }
    const callerKey = await callerAuthorityKey(ctx);
    if (!callerKey) {
      throw new RpcError(
        -32001,
        `callerWorkspace is required for operation "${op}": unable to derive caller workspace authority.`,
      );
    }
    const infos = this.tm.listTaskInfos();
    const allowed: TaskInfoSnapshot[] = [];
    for (const info of infos) {
      const taskKey = await taskAuthorityKey(info);
      if (taskKey && taskKey === callerKey) {
        allowed.push(info);
      }
    }
    allowed.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
    return allowed;
  }

  private async handleResourcesList(ctx: RpcContext): Promise<Record<string, unknown>> {
    const infos = (await this.authorizedInfosForCaller(ctx, "resources/list")).slice(0, 50);
    const resources: Array<Record<string, unknown>> = [];
    outer: for (const info of infos) {
      if (resources.length >= MAX_RESOURCE_LIST_ITEMS) {
        break;
      }
      let artifacts: ReturnType<TaskManager["listArtifactResources"]> = [];
      try {
        artifacts = this.tm.listArtifactResources(info.task_id);
      } catch {
        continue;
      }
      for (const artifact of artifacts) {
        if (resources.length >= MAX_RESOURCE_LIST_ITEMS) {
          break outer;
        }
        const uri =
          artifact.kind === "verify"
            ? `opencode://tasks/${info.task_id}/verify/${artifact.index ?? 0}`
            : `opencode://tasks/${info.task_id}/${artifact.kind}`;
        const mimeType = resourceMimeType(artifact.kind);
        resources.push({
          uri,
          name:
            artifact.kind === "verify"
              ? `${info.task_id} verify/${artifact.index ?? 0}`
              : `${info.task_id} ${artifact.kind}`,
          description: `Derived ${artifact.kind} artifact for task ${info.task_id}`,
          mimeType,
        });
      }
    }
    return { resources };
  }

  private async handleResourcesRead(
    params: Record<string, unknown>,
    ctx: RpcContext,
  ): Promise<Record<string, unknown>> {
    if (typeof ctx.callerWorkspace !== "string" || !ctx.callerWorkspace.trim()) {
      throw new RpcError(
        -32001,
        `callerWorkspace is required for operation "resources/read": refusing to dispatch without a caller workspace identity.`,
      );
    }
    const uri = typeof params.uri === "string" ? params.uri : "";
    if (!uri) {
      throw new RpcError(-32602, "resources/read requires a string uri");
    }
    if (uri.startsWith(BLACKBOARD_URI_PREFIX)) {
      const rawKey = uri.slice(BLACKBOARD_URI_PREFIX.length);
      let key: string;
      try {
        key = validateBlackboardKey(rawKey);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new RpcError(-32602, message);
      }
      try {
        const { text } = await readBlackboardFull(ctx.callerWorkspace, key);
        return {
          contents: [
            {
              uri,
              mimeType: "text/markdown",
              text,
            },
          ],
        };
      } catch (err) {
        if (err instanceof BlackboardError) {
          if (err.code === "invalid_key") {
            throw new RpcError(-32602, err.message);
          }
          throw new RpcError(-32002, err.message);
        }
        throw err;
      }
    }
    const match = RESOURCE_URI_RE.exec(uri);
    if (!match) {
      throw new RpcError(
        -32602,
        `Invalid resource URI "${uri}": expected opencode://tasks/{task_id}/(receipt|patch|events|output|transcript|verify/{index}) or opencode://blackboard/{key}`,
      );
    }
    const taskId = match[1] ?? "";
    const spec = match[2] ?? "";
    try {
      assertSafeTaskId(taskId);
    } catch {
      throw new RpcError(-32602, `Invalid resource URI "${uri}": unsafe task_id`);
    }
    let kind: "receipt" | "patch" | "events" | "output" | "verify";
    let index = 0;
    if (spec === "transcript") {
      kind = "output";
    } else if (spec.startsWith("verify/")) {
      kind = "verify";
      const rawIndex = spec.slice("verify/".length);
      if (!/^(?:0|[1-9]\d*)$/.test(rawIndex)) {
        throw new RpcError(-32602, `Invalid verify resource index "${rawIndex}"; expected integer 0..63`);
      }
      index = Number.parseInt(rawIndex, 10);
      if (!Number.isInteger(index) || index < 0 || index > 63) {
        throw new RpcError(-32602, `Invalid verify resource index "${rawIndex}"; expected integer 0..63`);
      }
    } else if (spec === "receipt") {
      kind = "receipt";
    } else if (spec === "patch") {
      kind = "patch";
    } else if (spec === "events") {
      kind = "events";
    } else if (spec === "output") {
      kind = "output";
    } else {
      throw new RpcError(-32602, `Invalid resource URI "${uri}"`);
    }
    try {
      await loadAndAuthorize(this.tm, taskId, ctx, "resources/read", false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Unknown task_id/i.test(message)) {
        throw new RpcError(-32002, `Resource not found: ${message}`);
      }
      if (
        /Cross-workspace access denied|callerWorkspace|requires ownership|owned by a different conversation/i.test(
          message,
        )
      ) {
        throw new RpcError(-32001, message);
      }
      throw err;
    }
    let text: string;
    try {
      text = this.tm.readArtifactFull(taskId, kind, index);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(message)) {
        throw new RpcError(-32002, `Resource not found: ${message}`);
      }
      throw err;
    }
    return {
      contents: [
        {
          uri,
          mimeType: resourceMimeType(spec === "transcript" ? "transcript" : kind),
          text,
        },
      ],
    };
  }

  private resetIdleClock(): void {
    this.idleSince = Date.now();
  }

  private startIdleTimer(): void {
    if (this.idleTimer) {
      return;
    }
    this.resetIdleClock();
    this.idleTimer = setInterval(() => {
      if (this.shuttingDown || this.recycling) {
        return;
      }
      if (this.connections.size > 0 || this.tm.activeCount() > 0 || this.inFlightRpcCount > 0) {
        this.resetIdleClock();
        return;
      }
      if (this.idleExitMs <= 0) {
        return; // idle shutdown disabled
      }
      if (this.idleSince === null) {
        this.resetIdleClock();
        return;
      }
      if (Date.now() - this.idleSince >= this.idleExitMs) {
        this.scheduleExitAfterShutdown();
      }
    }, 1000);
    this.idleTimer.unref();
  }

  async listen(): Promise<void> {
    if (this.server) {
      return;
    }
    // A stale socket from a dead daemon (verified inside) must not block listen.
    removeStaleSocket(this.stateDir);
    const server = net.createServer((socket) => {
      socket.setTimeout(0);
      this.connections.add(socket);
      this.resetIdleClock();
      const abort = new AbortController();
      this.connAborts.set(socket, abort);
      // Bounded 4 MiB line framing (no unbounded readline buffering).
      let buffer = Buffer.alloc(0);
      let oversized = false;
      socket.on("data", (chunk: Buffer) => {
        if (oversized) {
          return;
        }
        buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
        for (;;) {
          const nl = buffer.indexOf(0x0a);
          if (nl === -1) {
            if (buffer.length > MAX_UDS_LINE_BYTES) {
              oversized = true;
              buffer = Buffer.alloc(0);
              try {
                socket.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message exceeds 4 MiB limit" } })}\n`,
                );
              } catch {
                // ignore
              }
              socket.destroy();
            }
            break;
          }
          const lineBuf = buffer.subarray(0, nl);
          buffer = Buffer.from(buffer.subarray(nl + 1));
          if (lineBuf.length > MAX_UDS_LINE_BYTES) {
            oversized = true;
            try {
              socket.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message exceeds 4 MiB limit" } })}\n`,
              );
            } catch {
              // ignore
            }
            socket.destroy();
            break;
          }
          const trimmed = lineBuf.toString("utf8").trim();
          if (!trimmed) {
            continue;
          }
          void this.handleRpcLine(socket, abort.signal, trimmed).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`[opencode-offload-daemon] rpc error: ${redactSecrets(msg)}\n`);
          });
        }
      });
      const cleanup = () => {
        // Removing this connection's waiters happens via abort; tasks,
        // TTL timers and the SSE stream are NEVER torn down here.
        abort.abort();
        this.connections.delete(socket);
        this.connAborts.delete(socket);
        this.resetIdleClock();
      };
      socket.on("close", cleanup);
      socket.on("error", cleanup);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.sockPath, () => resolve());
    });
    try {
      fs.chmodSync(this.sockPath, 0o600);
    } catch {
      // ignore
    }
    this.startIdleTimer();
    this.writeStatus();
    // Resume SSE + reconcile monitoring for any restored non-terminal tasks
    // so a restarted daemon drives them without any shim tool call.
    await this.tm.resumeNonTerminalMonitoring().catch(() => undefined);
  }

  private async handleRpcLine(socket: net.Socket, signal: AbortSignal, line: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg.id ?? null;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const ctx: RpcContext = {
      callerWorkspace:
        typeof msg.callerWorkspace === "string" ? (msg.callerWorkspace as string) : undefined,
      // NEVER trust a client-supplied callerGitCommonDir: ignored entirely;
      // the daemon derives it server-side from callerWorkspace.
      callerConversationId:
        typeof msg.callerConversationId === "string"
          ? ((msg.callerConversationId as string).trim() || undefined)
          : undefined,
      signal,
    };
    const write = (payload: Record<string, unknown>) => {
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(`${JSON.stringify(payload)}\n`);
        } catch {
          // disconnected shim: drop silently
        }
      }
    };
    try {
      const recyclingNow = this.recycling || this.shuttingDown;
      const isNonInternalDispatch =
        method === "tools/call" ||
        method === "resources/list" ||
        method === "resources/read" ||
        method === "resources/templates/list";
      if (
        recyclingNow &&
        (isNonInternalDispatch || method === "__bridge_handshake")
      ) {
        write({
          jsonrpc: "2.0",
          id,
          error: { code: -32099, message: "daemon_recycling" },
        });
        return;
      }
      if (method === "__bridge_handshake") {
        write({ jsonrpc: "2.0", id, result: this.bridgeHandshake() });
        return;
      }
      if (method === "__bridge_recycle_if_idle") {
        const result = this.recycleIfIdle();
        write({ jsonrpc: "2.0", id, result });
        if (result.recycled === true) {
          // Single exit owner: scheduled once, after shared shutdown resolves.
          setTimeout(() => this.scheduleExitAfterShutdown(), 25);
        }
        return;
      }
      if (method === "__shutdown") {
        // Gated: only isolated test daemons opt in via env. Never reachable
        // through the MCP shim (which never forwards this method).
        if (process.env.OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN !== "1") {
          write({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Method not found: __shutdown" },
          });
          return;
        }
        write({ jsonrpc: "2.0", id, result: { ok: true } });
        setTimeout(() => this.scheduleExitAfterShutdown(), 10);
        return;
      }
      if (method === "resources/templates/list") {
        write({
          jsonrpc: "2.0",
          id,
          result: { resourceTemplates: RESOURCE_TEMPLATES },
        });
        return;
      }
      if (method === "resources/list") {
        this.inFlightRpcCount += 1;
        try {
          const result = await this.handleResourcesList(ctx);
          write({ jsonrpc: "2.0", id, result });
        } finally {
          this.inFlightRpcCount -= 1;
        }
        return;
      }
      if (method === "resources/read") {
        this.inFlightRpcCount += 1;
        try {
          const result = await this.handleResourcesRead(params, ctx);
          write({ jsonrpc: "2.0", id, result });
        } finally {
          this.inFlightRpcCount -= 1;
        }
        return;
      }
      if (method === "tools/call") {
        const toolName = typeof params.name === "string" ? params.name : "";
        const toolArgs =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!toolName) {
          write({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: missing tool name" } });
          return;
        }
        this.inFlightRpcCount += 1;
        try {
          const result = await this.dispatchTool(toolName, toolArgs, ctx);
          write({ jsonrpc: "2.0", id, result });
        } finally {
          this.inFlightRpcCount -= 1;
        }
        return;
      }
      write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof RpcError ? err.code : -32000;
      write({
        jsonrpc: "2.0",
        id,
        error: { code, message: redactSecrets(message) as string },
      });
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    this.recycling = true;
    this.shutdownPromise = this.runShutdown();
    return this.shutdownPromise;
  }

  private async runShutdown(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    for (const abort of this.connAborts.values()) {
      abort.abort();
    }
    for (const socket of this.connections) {
      socket.destroy();
    }
    this.connections.clear();
    this.connAborts.clear();
    if (this.server) {
      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const done = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          resolve();
        };
        timer = setTimeout(done, 500);
        timer.unref?.();
        this.server?.close(done);
      });
      this.server = null;
    }
    await this.tm.shutdown().catch(() => undefined);
    // Verify lock ownership (pid AND procStartTime) before unlinking anything;
    // never unlink bridge.sock / daemon.lock unconditionally.
    const expectedLock: DaemonLockInfo = this.daemonLock ?? {
      pid: process.pid,
      procStartTime: readProcStartTime(process.pid),
      startedAt: "",
      version: DAEMON_VERSION,
    };
    const currentLock = readDaemonLock(this.stateDir);
    if (
      currentLock &&
      currentLock.pid === expectedLock.pid &&
      currentLock.procStartTime === expectedLock.procStartTime
    ) {
      removeStaleSocket(this.stateDir);
      releaseDaemonLock(this.stateDir, expectedLock);
    }
  }
}

/**
 * Acquire the lockfile election and start listening. Returns null when a
 * live daemon already holds the election (caller should connect instead).
 */
export async function startDaemon(
  opts: {
    stateDir?: string;
    defaultWorkspace?: string | null;
    buildFingerprint?: string;
    daemonVersion?: string;
  } = {},
): Promise<BridgeDaemon | null> {
  const stateDir = ensureStateDir(opts.stateDir ?? resolveStateDir());
  const lock = tryAcquireDaemonLock(stateDir, {
    buildFingerprint: opts.buildFingerprint,
    daemonVersion: opts.daemonVersion,
  });
  if (!lock) {
    return null;
  }
  const defaultWorkspace: string | null = opts.defaultWorkspace ?? null;
  let daemon: BridgeDaemon;
  try {
    daemon = new BridgeDaemon({
      stateDir,
      defaultWorkspace,
      lock,
      buildFingerprint: opts.buildFingerprint,
      daemonVersion: opts.daemonVersion,
    });
    await daemon.listen();
  } catch (err) {
    // M16: a constructor throw must never leak the acquired lockfile.
    releaseDaemonLock(stateDir, lock);
    throw err;
  }
  return daemon;
}
