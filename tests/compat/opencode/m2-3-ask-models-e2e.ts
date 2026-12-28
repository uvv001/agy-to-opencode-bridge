import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { BridgeDaemon } from "../../../src/bridge/daemon.ts";
import { registerKnownSecret, scrubbedEnv } from "../../../src/bridge/env.ts";
import {
  classifyProviderIdleError,
  deriveDriverCaps,
  normalizeReviewFamily,
  OpenCodeClient,
  projectModelCatalog,
  type SessionInfo,
  type SessionMessage,
} from "../../../src/bridge/opencode.ts";
import {
  ASK_DENIED_PERMISSION_ACTIONS,
  compileAskPermissions,
  compilePermissions,
  globMatches,
} from "../../../src/bridge/policy.ts";
import {
  ASK_ANSWER_MAX_CHARS,
  ASK_QUESTION_MAX_CHARS,
  capAskAnswer,
  resolveAutoFixAttempts,
  TaskManager,
  validateAutoFixAttempts } from "../../../src/bridge/task-manager.ts";
import { TOOL_DEFINITIONS } from "../../../src/bridge/tools.ts";
import { closeAgent, REPO_ROOT, writeSanitizedFixture } from "../lib/opencode-client.ts";
import { resolveCompatTestModel } from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);
const UNIT_ONLY = process.argv.includes("--unit-only") || process.env.M2_3_E2E_UNIT_ONLY === "1";
const RUN_SUFFIX = Date.now().toString(36).slice(-6);
const LIVE_MODEL = UNIT_ONLY ? "mock-provider/mock-model#low" : resolveCompatTestModel("M2_3_E2E_MODEL");

const TEMP_DIRS: string[] = [];
const REPO_DIRS: string[] = [];
const TM_TO_SHUTDOWN: TaskManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function siblingOffloadDir(repo: string): string {
  const resolved = path.resolve(repo);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.offload`);
}

function listOcTmpLeaks(): string[] {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("oc-") || /^\.oc-.*\.offload$/.test(name))
      .sort();
  } catch {
    return [];
  }
}

async function runGitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, env: scrubbedEnv(), encoding: "utf8" });
  return stdout;
}

async function makeTempRepo(prefix: string, files: Record<string, string>): Promise<string> {
  const dir = makeTempDir(prefix);
  REPO_DIRS.push(dir);
  await runGitIn(dir, ["init", "-q", "-b", "main"]);
  await runGitIn(dir, ["config", "user.email", "m23@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m23-test"]);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  await runGitIn(dir, ["add", "-A"]);
  await runGitIn(dir, ["commit", "-qm", "init"]);
  return dir;
}

function isolateUnitServiceEnv(): () => void {
  const previous = process.env.XDG_STATE_HOME;
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const previousConfigFile = process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  const isolated = makeTempDir("oc-m23-xdg-");
  const serviceDir = path.join(isolated, "opencode");
  fs.mkdirSync(serviceDir, { recursive: true });
  fs.writeFileSync(
    path.join(serviceDir, "service.json"),
    JSON.stringify({
      id: "oc-m23-unit",
      version: "2.6.5",
      url: "http://127.0.0.1:9",
      pid: 0,
      password: "m23-unit-isolated-password",
    }),
    "utf8",
  );
  const isolatedConfigHome = makeTempDir("oc-m23-xdg-config-");
  process.env.XDG_STATE_HOME = isolated;
  process.env.XDG_CONFIG_HOME = isolatedConfigHome;
  delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  return () => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    if (previousConfigFile === undefined) delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    else process.env.OPENCODE_OFFLOAD_CONFIG_FILE = previousConfigFile;
  };
}

const FULL_PATHS = new Set([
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

function msgText(m: SessionMessage): string {
  if (!Array.isArray(m.content)) return "";
  return m.content
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text!)
    .join("\n");
}

/* ------------------------------- fake client ------------------------------- */

interface FakeSession {
  id: string;
  directory: string;
  messages: SessionMessage[];
  permissions: unknown[];
}

class FakeClientM23 {
  events: string[] = [];
  prompts: Array<{ sessionId: string; text: string }> = [];
  sessions = new Map<string, FakeSession>();
  askSessionIds = new Set<string>();
  primaryPromptCount = 0;
  onPrimaryPrompt: ((count: number, directory: string, text: string) => void) | null = null;
  primaryAnswer = "primary reply MARKER-42";
  askAnswer = "ask answer";
  askAnswers: string[] | null = null;
  askHang = false;
  baselineFailCount = 0;
  hangMethods = new Set<string>();
  askPendingEscalation = false;
  usageError = false;
  usageErrorAfterCalls = -1;
  costSequence: number[] | null = null;
  usageCallCount = 0;
  failAskPatch = false;
  sessionPatchPermissionsCap = true;
  rejectAbortedSignal = false;
  onAskPrompt: (() => void) | null = null;
  onComputeUsage: ((idx: number) => void) | null = null;
  listActivePlan: string[] = [];
  listPendingPermissionsPlan: string[] = [];
  activeSessionIdForPlan = "";
  listRecentHook: ((call: number, session: FakeSession) => void) | null = null;
  listRecentCallCount = 0;
  askCreatePermissionsEmpty = false;
  forkError: Error | null = null;
  costUsd = 0;
  modelsRaw: unknown = null;
  modelsError: Error | null = null;
  modelsCallCount = 0;
  private counter = 0;
  private msgCounter = 0;

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  private guardSignal(opts?: { signal?: AbortSignal }): void {
    if (this.rejectAbortedSignal && opts?.signal?.aborted) {
      throw new Error("RPC refused: signal aborted (unit)");
    }
  }

  private async maybeHang(method: string): Promise<void> {
    if (this.hangMethods.has(method)) {
      await new Promise<void>(() => undefined);
    }
  }

  private pushMsg(session: FakeSession, type: string, text: string): void {
    this.msgCounter += 1;
    session.messages.push({
      id: `msg-${this.msgCounter}`,
      type,
      content: [{ type: "text", text }],
    } as SessionMessage);
  }

  async fetchOpenApiProbe(): Promise<{ paths: Set<string>; sessionPatchPermissions: boolean }> {
    return { paths: new Set(FULL_PATHS), sessionPatchPermissions: this.sessionPatchPermissionsCap };
  }

  async fetchOpenApiPaths(): Promise<Set<string>> {
    return new Set(FULL_PATHS);
  }

  async createSession(input: {
    directory: string;
    title: string;
    permissions: unknown[];
    taskId: string;
    model?: unknown;
  }, opts?: { signal?: AbortSignal }): Promise<SessionInfo> {
    this.guardSignal(opts);
    await this.maybeHang("createSession");
    const id = this.nextId("ses-fake");
    const isAsk = input.title.startsWith("offload-ask:");
    if (isAsk) this.askSessionIds.add(id);
    const perms = isAsk && this.askCreatePermissionsEmpty ? [] : input.permissions;
    this.sessions.set(id, { id, directory: input.directory, messages: [], permissions: perms });
    this.events.push(`create:${id}`);
    return this.sessionInfo(id);
  }

  private sessionInfo(id: string): SessionInfo {
    const s = this.sessions.get(id);
    return {
      id,
      projectID: "proj",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      permissions: (s?.permissions ?? []) as SessionInfo["permissions"],
      location: { directory: s?.directory ?? "/" },
    } as SessionInfo;
  }

  async setContractInstruction(): Promise<void> {}
  async injectSynthetic(): Promise<void> {}

  async prompt(sessionId: string, text: string, _delivery?: string, opts?: { signal?: AbortSignal }): Promise<void> {
    this.guardSignal(opts);
    this.events.push(`prompt:${sessionId}`);
    await this.maybeHang("prompt");
    this.prompts.push({ sessionId, text });
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown session ${sessionId}`);
    if (this.askSessionIds.has(sessionId)) {
      this.pushMsg(session, "user", text);
      if (!this.askHang) {
        const answers = this.askAnswers ?? [this.askAnswer];
        for (const a of answers) this.pushMsg(session, "assistant", a);
      }
      this.onAskPrompt?.();
      return;
    }
    this.primaryPromptCount += 1;
    this.pushMsg(session, "user", text);
    this.onPrimaryPrompt?.(this.primaryPromptCount, session.directory, text);
    this.pushMsg(session, "assistant", this.primaryAnswer);
  }

  async patchSessionPermissions(sessionId: string, permissions: unknown[], opts?: { signal?: AbortSignal }): Promise<void> {
    this.guardSignal(opts);
    this.events.push(`patch:${sessionId}`);
    await this.maybeHang("patchSessionPermissions");
    if (this.failAskPatch && this.askSessionIds.has(sessionId)) {
      throw new Error("patch refused (unit)");
    }
    const s = this.sessions.get(sessionId);
    if (s) s.permissions = permissions;
  }

  async forkSession(sessionId: string, opts?: { signal?: AbortSignal }): Promise<SessionInfo> {
    this.guardSignal(opts);
    this.events.push(`fork:${sessionId}`);
    await this.maybeHang("forkSession");
    if (this.forkError) throw this.forkError;
    const parent = this.sessions.get(sessionId);
    if (!parent) throw new Error("fork failed (404): session not found");
    const id = this.nextId("ses-fork");
    this.askSessionIds.add(id);
    this.sessions.set(id, {
      id,
      directory: parent.directory,
      messages: parent.messages.map((m) => ({ ...m, content: m.content ? [...m.content] : m.content })),
      permissions: [...parent.permissions],
    });
    return this.sessionInfo(id);
  }

  async archiveSession(sessionId: string, opts?: { signal?: AbortSignal }): Promise<void> {
    this.guardSignal(opts);
    this.events.push(`archive:${sessionId}`);
  }

  async interrupt(sessionId: string, opts?: { signal?: AbortSignal }): Promise<void> {
    this.guardSignal(opts);
    this.events.push(`interrupt:${sessionId}`);
    await this.maybeHang("interrupt");
  }

  async deleteSession(sessionId: string, opts?: { signal?: AbortSignal }): Promise<boolean> {
    this.guardSignal(opts);
    this.events.push(`delete:${sessionId}`);
    this.sessions.delete(sessionId);
    return true;
  }

  async listActive(opts?: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
    this.guardSignal(opts);
    if (this.listActivePlan.length > 0) {
      const step = this.listActivePlan.shift()!;
      if (step === "throw") throw new Error("listActive transient failure (unit)");
      if (step === "active") return { [this.activeSessionIdForPlan]: { id: this.activeSessionIdForPlan } };
      return {};
    }
    await this.maybeHang("listActive");
    return {};
  }

  async listRunningShells(): Promise<unknown[]> {
    return [];
  }

  async listChildSessions(): Promise<unknown[]> {
    return [];
  }

  async listPendingPermissions(sessionId?: string, opts?: { signal?: AbortSignal }): Promise<unknown[]> {
    this.guardSignal(opts);
    if (this.listPendingPermissionsPlan.length > 0) {
      const step = this.listPendingPermissionsPlan.shift()!;
      if (step === "throw") throw new Error("listPendingPermissions transient failure (unit)");
    }
    await this.maybeHang("listPendingPermissions");
    if (sessionId && this.askSessionIds.has(sessionId) && this.askPendingEscalation) {
      return [{ id: "perm-ask-1", sessionID: sessionId, action: "edit", resources: ["*"] }];
    }
    return [];
  }

  async listPendingForms(_sessionId?: string, opts?: { signal?: AbortSignal }): Promise<unknown[]> {
    this.guardSignal(opts);
    return [];
  }

  async replyPermission(): Promise<void> {}
  async replyForm(): Promise<void> {}
  async cancelForm(): Promise<void> {}

  async getSession(sessionId: string): Promise<SessionInfo> {
    return {
      ...this.sessionInfo(sessionId),
      outcome: "succeeded",
      permissions: (this.sessions.get(sessionId)?.permissions ??
        compilePermissions({ isolation: "worktree" })) as SessionInfo["permissions"],
    } as SessionInfo;
  }

  async listRecentMessagesDesc(sessionId: string, limit = 50, type?: string, opts?: { signal?: AbortSignal }): Promise<SessionMessage[]> {
    this.guardSignal(opts);
    if (this.askSessionIds.has(sessionId) && this.baselineFailCount > 0) {
      this.baselineFailCount -= 1;
      throw new Error("baseline listing failed (unit)");
    }
    await this.maybeHang("listRecentMessagesDesc");
    const s = this.sessions.get(sessionId);
    if (s) {
      this.listRecentCallCount += 1;
      this.listRecentHook?.(this.listRecentCallCount, s);
    }
    if (!s) return [];
    const desc = [...s.messages].reverse();
    const filtered = type ? desc.filter((m) => m.type === type) : desc;
    return filtered.slice(0, limit);
  }

  async listMessagesAsc(sessionId: string): Promise<SessionMessage[]> {
    const s = this.sessions.get(sessionId);
    return s ? [...s.messages] : [];
  }

  async computeUsageTree(): Promise<unknown> {
    if (this.usageError) throw new Error("usage tree unavailable (unit)");
    const idx = this.usageCallCount;
    this.usageCallCount += 1;
    this.onComputeUsage?.(idx);
    if (this.usageErrorAfterCalls >= 0 && idx >= this.usageErrorAfterCalls) {
      throw new Error("usage tree unavailable after N calls (unit)");
    }
    const cost = this.costSequence ? this.costSequence[Math.min(idx, this.costSequence.length - 1)]! : this.costUsd;
    return {
      tokens_tree: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 },
      cost_usd_tree: cost,
      session_count: 1,
    };
  }

  async listModels(): Promise<unknown> {
    this.modelsCallCount += 1;
    this.events.push("listModels");
    if (this.modelsError) throw this.modelsError;
    return this.modelsRaw;
  }

  async *openEventStream(signal: AbortSignal): AsyncGenerator<unknown> {
    yield { type: "server.connected", data: {} };
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  async close(): Promise<void> {}
}

function asClient(fake: FakeClientM23): OpenCodeClient {
  return fake as unknown as OpenCodeClient;
}

function makeTm(repo: string, fake: FakeClientM23): TaskManager {
  const tm = new TaskManager(repo, asClient(fake), { clientMcpTransport: null });
  TM_TO_SHUTDOWN.push(tm);
  return tm;
}

async function reconcile(tm: TaskManager, taskId: string): Promise<void> {
  const task = (tm as unknown as { tasks: Map<string, unknown> }).tasks.get(taskId);
  assert.ok(task, `task ${taskId} must be loaded for reconcile`);
  await (tm as unknown as { reconcileTask(t: unknown): Promise<void> }).reconcileTask(task);
}

function stateOf(tm: TaskManager, taskId: string): Record<string, any> {
  const task = (tm as unknown as { tasks: Map<string, any> }).tasks.get(taskId);
  assert.ok(task, `task ${taskId} loaded`);
  return task.state;
}

let taskCounter = 0;
function nextTaskId(): string {
  taskCounter += 1;
  return `oc-m23-${RUN_SUFFIX}-${taskCounter}`;
}

async function startVerifyTask(
  tm: TaskManager,
  repo: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const taskId = nextTaskId();
  await tm.startTask({
    goal: "make verify.test.mjs pass",
    workspace: repo,
    isolation: "worktree",
    mode: "implement",
    task_id: taskId,
    verification: { commands: [{ argv: ["node", "--test", "verify.test.mjs"] }], timeout_seconds: 60 },
    ...extra,
  } as any);
  return taskId;
}

async function reconcileUntilTerminal(tm: TaskManager, taskId: string): Promise<string> {
  for (let i = 0; i < 6; i += 1) {
    await reconcile(tm, taskId);
    const info = tm.getTaskInfoSync(taskId);
    const status = info?.status ?? "unknown";
    if (["completed", "failed", "budget_exceeded", "cancelled", "rejected"].includes(status)) {
      return status;
    }
    await sleep(50);
  }
  return tm.getTaskInfoSync(taskId)?.status ?? "unknown";
}

const VERIFY_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import fs from "node:fs";',
  'import test from "node:test";',
  'test("FAIL_MARKER absent", () => {',
  '  assert.equal(fs.existsSync("FAIL_MARKER.txt"), false, "FAIL_MARKER present - verification failing");',
  "});",
  "",
].join("\n");

/* ------------------------------ unit: policy ------------------------------ */

function effectiveEffect(rules: ReturnType<typeof compileAskPermissions>, action: string): string | undefined {
  // Last-match evaluation for candidate resource "*": only rules whose
  // resource glob matches "*" (i.e. the wildcard resource itself) count;
  // specific forbidden-glob denies (".env*" etc.) do not match "*".
  let effect: string | undefined;
  for (const r of rules) {
    const actionMatches = r.action === action || r.action === "*";
    const resourceMatches = r.resource === "*" || globMatches(r.resource, "*");
    if (actionMatches && resourceMatches) effect = r.effect;
  }
  return effect;
}

function unitAskPermissionMatrix(): void {
  const rules = compileAskPermissions();
  for (const denied of ASK_DENIED_PERMISSION_ACTIONS) {
    assert.equal(effectiveEffect(rules, denied), "deny", `ask permissions must last-match deny ${denied}`);
  }
  assert.equal(effectiveEffect(rules, "question"), "deny", "ask permissions must explicitly deny question");
  assert.ok(ASK_DENIED_PERMISSION_ACTIONS.includes("question" as any), "question must be in ask deny list");
  for (const action of ["edit", "write", "patch", "shell", "subagent", "execute"]) {
    assert.ok(ASK_DENIED_PERMISSION_ACTIONS.includes(action as any), `${action} in ask deny list`);
  }
  // Readonly inspection still allowed.
  assert.equal(effectiveEffect(rules, "read"), "allow");
  assert.equal(effectiveEffect(rules, "grep"), "allow");
  // Wildcard `*` deny is the last match for unlisted actions such as webfetch.
  assert.equal(effectiveEffect(rules, "webfetch"), "deny", "webfetch must default-deny via wildcard * rule");
  assert.equal(
    effectiveEffect(
      [
        { action: "*", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "deny" },
      ] as ReturnType<typeof compileAskPermissions>,
      "webfetch",
    ),
    "deny",
  );
  assert.equal(
    effectiveEffect(
      [
        { action: "webfetch", resource: "*", effect: "deny" },
        { action: "*", resource: "*", effect: "allow" },
      ] as ReturnType<typeof compileAskPermissions>,
      "webfetch",
    ),
    "allow",
    "later wildcard * rule must win (last-match)",
  );
  // normalizeReviewFamily token boundaries: substrings inside words must not misclassify.
  assert.equal(normalizeReviewFamily("", "prov", "amusement-park"), "other");
  assert.equal(normalizeReviewFamily("", "prov", "xglmfoo"), "other");
  assert.equal(normalizeReviewFamily("", "prov", "notgeminihere"), "other");
  // Base readonly allows subagent/execute; ask compile must override them last.
  const base = compilePermissions({ isolation: "readonly" });
  assert.ok(base.some((r) => r.action === "subagent" && r.effect === "allow"));
  assert.ok(base.some((r) => r.action === "execute" && r.effect === "allow"));
  console.log(JSON.stringify({ step: "m2-3-ask-permission-matrix", denied: [...ASK_DENIED_PERMISSION_ACTIONS] }));
}

/* ------------------------------ unit: models ------------------------------ */

const RAW_MODELS = {
  data: [
    {
      id: "muse-ember-1.1",
      modelID: "muse-ember-1.1",
      providerID: "opencode",
      family: "muse-ember",
      name: "Muse Ember 1.1",
      headers: { "x-opencode-org-id": "org-secret-m23-do-not-leak" },
      settings: { apiKey: "sk-m23-secret" },
      variants: [{ id: "low", settings: { reasoningEffort: "low" } }, { id: "high", settings: {} }],
      cost: [{ input: 0.07, output: 0.35, cache: { read: 0.002, write: 0 } }],
      limit: { context: 1048576, output: 270000 },
      status: "active",
      enabled: true,
    },
    {
      id: "gemini-2.5-pro",
      providerID: "google",
      family: "gemini",
      name: "Gemini 2.5 Pro",
      headers: { "x-opencode-org-id": "org-secret-m23-do-not-leak" },
      variants: [],
      cost: [{ input: 1, output: 4, cache: { read: 0.1, write: 0 } }],
      limit: { context: 1000000, output: 65536 },
      status: "active",
      enabled: true,
    },
    {
      id: "llama-free",
      providerID: "opencode",
      family: "llama",
      name: "Llama Free",
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      limit: { context: 128000, output: 8192 },
      status: "active",
      enabled: false,
    },
  ],
};

function unitModelProjection(): void {
  const models = projectModelCatalog(RAW_MODELS);
  assert.equal(models.length, 3);
  const json = JSON.stringify(models);
  assert.ok(!json.includes("x-opencode-org-id"), "org id header name must be stripped");
  assert.ok(!json.includes("org-secret-m23-do-not-leak"), "org id value must be stripped");
  assert.ok(!json.includes("sk-m23-secret"), "settings secrets must be stripped");
  assert.ok(!/"headers"/.test(json), "headers key must be stripped");
  assert.ok(!/"settings"/.test(json), "settings key must be stripped");
  const muse = models.find((m) => m.slug === "opencode/muse-ember-1.1")!;
  assert.equal(muse.provider, "opencode");
  assert.equal(muse.review_family, "muse");
  assert.equal(muse.paid, true);
  assert.deepEqual(muse.cost, { input: 0.07, output: 0.35, cache_read: 0.002 });
  assert.equal(muse.context_limit, 1048576);
  assert.equal(muse.output_limit, 270000);
  assert.deepEqual(muse.variants, ["low", "high"]);
  assert.equal(muse.enabled, true);
  const free = models.find((m) => m.id === "llama-free")!;
  assert.equal(free.paid, false);
  assert.equal(free.enabled, false);
  assert.equal(free.review_family, "other");

  const families: Array<[string, string]> = [
    ["gemini-2.5-pro", "gemini"],
    ["claude-opus-4", "claude"],
    ["gpt-5-codex", "openai"],
    ["deepseek-v4-flash", "deepseek"],
    ["kimi-k3-pro", "moonshot"],
    ["qwen3-max", "qwen"],
    ["glm-4.6", "glm"],
    ["grok-4", "xai"],
    ["muse-spark", "muse"],
    ["llama-4", "other"],
  ];
  for (const [id, expected] of families) {
    assert.equal(normalizeReviewFamily("", "prov", id), expected, `review_family for ${id}`);
  }
  assert.equal(normalizeReviewFamily("kimi-pro", "opencode", "kimi-k3"), "moonshot");
  assert.equal(normalizeReviewFamily("anthropic/claude", "prov", "x"), "claude");
  console.log(JSON.stringify({ step: "m2-3-model-projection", count: models.length }));
}

async function unitModelCacheAndHealth(): Promise<void> {
  const repo = await makeTempRepo("oc-m23models-", { "README.md": "models\n" });
  const fake = new FakeClientM23();
  fake.modelsRaw = RAW_MODELS;
  const tm = makeTm(repo, fake);

  const first = await tm.listModels();
  assert.equal(first.cached, false);
  assert.equal((first.models as unknown[]).length, 3);
  assert.equal(fake.modelsCallCount, 1);

  const second = await tm.listModels();
  assert.equal(second.cached, true, "second call within TTL must be cached");
  assert.equal(fake.modelsCallCount, 1, "cached call must not refetch");

  const refreshed = await tm.listModels({ refresh: true });
  assert.equal(refreshed.cached, false);
  assert.equal(fake.modelsCallCount, 2, "refresh:true must bypass cache");

  fake.modelsError = new Error("live catalog unreachable (unit)");
  const fallback = await tm.listModels({ refresh: true });
  assert.equal(fallback.cached, true, "transient failure must fall back to cache");
  assert.equal((fallback.models as unknown[]).length, 3);
  assert.ok(typeof fallback.error === "string" && (fallback.error as string).includes("unreachable"));

  // No-cache failure on a fresh manager: explicit empty + error, never a throw.
  const fake2 = new FakeClientM23();
  fake2.modelsError = new Error("down");
  const tm2 = makeTm(repo, fake2);
  const empty = await tm2.listModels();
  assert.deepEqual(empty.models, []);
  assert.ok(typeof empty.error === "string");

  // Provider health classification: 429 cooldown vs 401 auth.
  assert.deepEqual(
    classifyProviderIdleError("idle error: type=provider.free-limit status=429 retryAfterMs=3600000"),
    { kind: "free_limit", status: 429, retry_after_ms: 3600000 },
  );
  assert.equal(
    classifyProviderIdleError("idle error: type=provider.quota status=429 retryAfterMs=1000")?.kind,
    "quota",
  );
  assert.deepEqual(classifyProviderIdleError("idle error: type=provider.auth status=401"), {
    kind: "auth",
    status: 401,
    retry_after_ms: null,
  });
  assert.equal(
    classifyProviderIdleError("idle error: type=provider.free-limit status=429 retryAfterMs=999999999999")?.retry_after_ms,
    24 * 60 * 60 * 1000,
    "retryAfterMs must be clamped to 24h",
  );
  assert.equal(classifyProviderIdleError(""), null);
  assert.equal(classifyProviderIdleError("unrelated text"), null);

  const healthNow = Date.now();
  tm.recordProviderHealth("opencode", "idle error: type=provider.free-limit status=429 retryAfterMs=60000", undefined, healthNow);
  tm.recordProviderHealth("alt-provider", "idle error: type=provider.auth status=401 message=unauthorized");
  const health = tm.getProviderHealth();
  assert.equal(health["opencode"]?.status, "cooldown");
  assert.equal(health["opencode"]?.kind, "free_limit");
  assert.equal(health["opencode"]?.retry_after_ms, 60000);
  assert.equal(health["opencode"]?.cooldown_until, new Date(healthNow + 60000).toISOString());
  assert.equal(health["alt-provider"]?.status, "auth_error");
  assert.equal(health["alt-provider"]?.http_status, 401);
  const modelsHealth = (await tm.listModels()).provider_health as Record<string, any>;
  assert.equal(modelsHealth["opencode"]?.status, "cooldown");
  assert.equal(modelsHealth["alt-provider"]?.status, "auth_error");
  assert.ok(!JSON.stringify(modelsHealth).includes("org-secret"));
  console.log(JSON.stringify({ step: "m2-3-model-cache-health", providers: Object.keys(health) }));
}

/* --------------------------- unit: auto_fix ------------------------------- */

function unitAutoFixValidation(): void {
  assert.equal(validateAutoFixAttempts(undefined), 0);
  assert.equal(validateAutoFixAttempts(0), 0);
  assert.equal(validateAutoFixAttempts(1), 1);
  for (const bad of [2, -1, 0.5, "1", true, false, null, {}, [1]]) {
    assert.throws(() => validateAutoFixAttempts(bad), /auto_fix_attempts must be 0 or 1/);
  }
  assert.equal(resolveAutoFixAttempts({}), 0);
  assert.equal(resolveAutoFixAttempts({ auto_fix_attempts: 1 }), 1);
  assert.equal(resolveAutoFixAttempts({ budgets: { auto_fix_attempts: 1 } }), 1);
  assert.equal(resolveAutoFixAttempts({ auto_fix_attempts: 0, budgets: { auto_fix_attempts: 0 } }), 0);
  assert.throws(() => resolveAutoFixAttempts({ auto_fix_attempts: 1, budgets: { auto_fix_attempts: 0 } }), /conflicting/);
  assert.throws(() => resolveAutoFixAttempts({ budgets: 1 as any }), /budgets must be an object/);
  assert.throws(() => resolveAutoFixAttempts({ budgets: { auto_fix_attempts: 3 as any } }), /0 or 1/);

  const capped = capAskAnswer("x".repeat(2000));
  assert.equal(capped.truncated, true);
  assert.ok(capped.answer.length <= ASK_ANSWER_MAX_CHARS, `capped length ${capped.answer.length}`);
  assert.ok(capped.answer.endsWith("[truncated]"));
  assert.deepEqual(capAskAnswer("short"), { answer: "short", truncated: false });
  assert.equal(ASK_QUESTION_MAX_CHARS, 2000);
  console.log(JSON.stringify({ step: "m2-3-auto-fix-validation" }));
}

async function unitAutoFixDefaultZero(): Promise<void> {
  const repo = await makeTempRepo("oc-m23fix0-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo);
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "failed", `default 0 must end failed, got ${status}`);
  const s = stateOf(tm, taskId);
  assert.equal(s.auto_fix_attempts, 0);
  assert.equal(s.auto_fix_attempts_used ?? 0, 0);
  assert.equal(fake.primaryPromptCount, 1, "default 0 must not continue");
  assert.equal(s.verification_result?.passed, false);
  console.log(JSON.stringify({ step: "m2-3-auto-fix-default-zero", status }));
}

async function unitAutoFixOptInSucceeds(): Promise<void> {
  const repo = await makeTempRepo("oc-m23fix1-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  fake.onPrimaryPrompt = (count, directory) => {
    if (count >= 2) {
      fs.rmSync(path.join(directory, "FAIL_MARKER.txt"), { force: true });
    }
  };
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { budgets: { auto_fix_attempts: 1 } });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "completed", `opt-in 1 with fix must complete, got ${status}`);
  const s = stateOf(tm, taskId);
  assert.equal(s.auto_fix_attempts, 1);
  assert.equal(s.auto_fix_attempts_used, 1);
  assert.equal(fake.primaryPromptCount, 2, "exactly one continuation prompt");
  // The continuation prompt must carry the redacted verification failure tail.
  const contPrompt = fake.prompts.filter((p) => p.text.includes("verification failed"));
  assert.ok(contPrompt.length >= 1, "auto-fix prompt must include verification failure tail");
  assert.ok(
    contPrompt.some((p) => /FAIL_MARKER|verify\.test\.mjs exit=1/.test(p.text)),
    `tail must carry the failed verification detail: ${contPrompt[0]?.text.slice(0, 500)}`,
  );
  console.log(JSON.stringify({ step: "m2-3-auto-fix-opt-in-succeeds", status, used: s.auto_fix_attempts_used }));
}

async function unitAutoFixStopsAfterOne(): Promise<void> {
  const repo = await makeTempRepo("oc-m23fixstop-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23(); // never deletes marker: second verification also fails
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1 });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "failed", `second failure must end failed, got ${status}`);
  const s = stateOf(tm, taskId);
  assert.equal(s.auto_fix_attempts_used, 1, "exactly one auto-fix attempt used");
  assert.equal(fake.primaryPromptCount, 2, "must never loop more than once (initial + 1)");
  console.log(JSON.stringify({ step: "m2-3-auto-fix-stops-after-one", status, prompts: fake.primaryPromptCount }));
}

async function unitAutoFixBudgetExhausted(): Promise<void> {
  const repo = await makeTempRepo("oc-m23fixbudget-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  fake.costUsd = 10; // exceeds max_cost_usd=1 before any auto-fix can be scheduled
  fake.onPrimaryPrompt = (count, directory) => {
    if (count >= 2) fs.rmSync(path.join(directory, "FAIL_MARKER.txt"), { force: true });
  };
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1, max_cost_usd: 1 });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "budget_exceeded", `budget exhaustion must end budget_exceeded, got ${status}`);
  assert.equal(fake.primaryPromptCount, 1, "no continuation prompt when budget exhausted");
  console.log(JSON.stringify({ step: "m2-3-auto-fix-budget-exhausted", status }));
}

/* ------------------------------ unit: ask --------------------------------- */

async function unitAskForkFlow(): Promise<void> {
  const repo = await makeTempRepo("oc-m23ask-", { "README.md": "ask\n" });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const taskId = nextTaskId();
  await tm.startTask({
    goal: "reply with marker",
    workspace: repo,
    isolation: "readonly",
    task_id: taskId,
  });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "completed");
  const primaryId = stateOf(tm, taskId).session_id as string;
  const primaryBefore = (await fake.listMessagesAsc(primaryId)).map((m) => `${m.type}:${msgText(m)}`);

  // Happy fork path with over-cap answer -> deterministic <=900 truncation.
  fake.askAnswer = `The number is 42. ${"detail ".repeat(400)}`;
  fake.events.length = 0;
  const res = await tm.askQuestion(taskId, "What number did the worker reply with?");
  assert.equal(res.status, "ok", `ask must succeed: ${JSON.stringify(res)}`);
  assert.equal(res.mode, "fork");
  assert.equal(res.opencode_ask_mode, "fork");
  assert.equal(res.untrusted, true);
  assert.equal(res.truncated, true);
  const answer = res.answer as string;
  assert.ok(answer.length <= ASK_ANSWER_MAX_CHARS, `answer ${answer.length} <= ${ASK_ANSWER_MAX_CHARS}`);
  assert.ok(answer.endsWith("[truncated]"));
  assert.ok(answer.includes("42"));
  const forkId = res.ask_session_id as string;
  assert.ok(forkId && forkId !== primaryId);
  // PATCH before prompt, interrupt before archive before delete.
  const idxPatch = fake.events.indexOf(`patch:${forkId}`);
  const idxPrompt = fake.events.indexOf(`prompt:${forkId}`);
  const idxInterrupt = fake.events.indexOf(`interrupt:${forkId}`);
  const idxArchive = fake.events.indexOf(`archive:${forkId}`);
  const idxDelete = fake.events.indexOf(`delete:${forkId}`);
  assert.ok(idxPatch >= 0 && idxPrompt > idxPatch, `patch must precede prompt: ${fake.events.join(",")}`);
  assert.ok(idxInterrupt >= 0 && idxArchive > idxInterrupt && idxDelete > idxArchive, `cleanup order: ${fake.events.join(",")}`);
  // Primary never prompted by ask; history byte-identical.
  assert.ok(!fake.prompts.some((p, i, arr) => p.sessionId === primaryId && i >= 1), "ask must not prompt primary");
  const primaryAfter = (await fake.listMessagesAsc(primaryId)).map((m) => `${m.type}:${msgText(m)}`);
  assert.deepEqual(primaryAfter, primaryBefore, "primary history must be unchanged");

  // PATCH failure: fail closed, never prompt the unpatched fork.
  fake.failAskPatch = true;
  fake.events.length = 0;
  const promptsBefore = fake.prompts.length;
  const failed = await tm.askQuestion(taskId, "anything?");
  assert.equal(failed.status, "error");
  assert.match(String(failed.error), /patch failed|fail closed/);
  assert.ok(!fake.prompts.slice(promptsBefore).length, "must never prompt an unpatched fork");
  const failedForkId = failed.ask_session_id as string;
  const fIdxInterrupt = fake.events.indexOf(`interrupt:${failedForkId}`);
  const fIdxDelete = fake.events.indexOf(`delete:${failedForkId}`);
  assert.ok(fIdxInterrupt >= 0 && fIdxDelete > fIdxInterrupt, "cleanup interrupt before delete on patch failure");
  fake.failAskPatch = false;

  // Timeout: <= deadline, explicit timeout state, interrupt before archive/delete.
  fake.askHang = true;
  fake.events.length = 0;
  const timed = await tm.askQuestion(taskId, "hang?", { deadlineMs: 400 });
  assert.equal(timed.status, "timeout");
  assert.equal(timed.timed_out, true);
  const timedId = timed.ask_session_id as string;
  const tInterrupt = fake.events.indexOf(`interrupt:${timedId}`);
  const tArchive = fake.events.indexOf(`archive:${timedId}`);
  const tDelete = fake.events.indexOf(`delete:${timedId}`);
  assert.ok(tInterrupt >= 0 && tArchive > tInterrupt && tDelete > tArchive, `timeout cleanup order: ${fake.events.join(",")}`);
  fake.askHang = false;

  // Fork failure (empty_session) -> fresh readonly fallback with excerpt.
  fake.forkError = new Error("POST /api/session/{id}/fork failed (400): empty_session");
  fake.askAnswer = "fallback answer 42";
  fake.events.length = 0;
  const fb = await tm.askQuestion(taskId, "What number?");
  assert.equal(fb.status, "ok", `fallback must succeed: ${JSON.stringify(fb)}`);
  assert.equal(fb.mode, "fresh-readonly-fallback");
  assert.equal(fb.opencode_ask_mode, "fresh-readonly-fallback");
  assert.equal(fb.answer, "fallback answer 42");
  const fbPrompt = fake.prompts[fake.prompts.length - 1]!;
  assert.match(fbPrompt.text, /Excerpt:/);
  assert.match(fbPrompt.text, /reply with marker|MARKER-42/);
  const fbId = fb.ask_session_id as string;
  assert.ok(fake.events.indexOf(`patch:${fbId}`) < fake.events.indexOf(`prompt:${fbId}`), "fallback patch before prompt");
  assert.ok(fake.events.indexOf(`interrupt:${fbId}`) < fake.events.indexOf(`delete:${fbId}`));
  fake.forkError = null;

  const primaryFinal = (await fake.listMessagesAsc(primaryId)).map((m) => `${m.type}:${msgText(m)}`);
  assert.deepEqual(primaryFinal, primaryBefore, "primary history unchanged after all asks");

  // Question validation.
  await assert.rejects(tm.askQuestion(taskId, "   "), /question is required|must not be empty/);
  await assert.rejects(tm.askQuestion(taskId, "x".repeat(ASK_QUESTION_MAX_CHARS + 1)), /exceeds/);
  await assert.rejects(tm.askQuestion("oc-does-not-exist-m23", "hi?"), /Unknown task_id|no OpenCode session/);
  console.log(JSON.stringify({ step: "m2-3-ask-fork-flow", primary_unchanged: true }));
}

async function unitDaemonAskModelsAndWorkspaceAuth(): Promise<void> {
  const repo = await makeTempRepo("oc-m23daemon-", { "README.md": "daemon\n" });
  const otherRepo = await makeTempRepo("oc-m23other-", { "README.md": "other\n" });
  const stateDir = makeTempDir("oc-m23state-");
  const fake = new FakeClientM23();
  fake.modelsRaw = RAW_MODELS;
  fake.askAnswer = "daemon ask answer";
  const daemon = new BridgeDaemon({
    stateDir,
    defaultWorkspace: repo,
    client: asClient(fake),
    clientMcpTransport: null,
  });
  const tm = daemon.getTaskManager();
  TM_TO_SHUTDOWN.push(tm);
  try {
    const taskId = nextTaskId();
    await tm.startTask({ goal: "daemon ask goal", workspace: repo, isolation: "readonly", task_id: taskId });
    await reconcileUntilTerminal(tm, taskId);

    const ask = await daemon.dispatchTool(
      "opencode_ask",
      { task_id: taskId, question: "summarize?" },
      { callerWorkspace: repo, callerConversationId: "m23-owner" },
    );
    const askPayload = ask.structuredContent as Record<string, any>;
    assert.equal(askPayload.status, "ok");
    assert.equal(askPayload.answer, "daemon ask answer");

    await assert.rejects(
      daemon.dispatchTool(
        "opencode_ask",
        { task_id: taskId, question: "cross workspace?" },
        { callerWorkspace: otherRepo, callerConversationId: "m23-owner" },
      ),
      /Cross-workspace access denied/,
    );

    const models = await daemon.dispatchTool("opencode_models", { refresh: true }, { callerWorkspace: repo });
    const modelsPayload = models.structuredContent as Record<string, any>;
    assert.ok(Array.isArray(modelsPayload.models) && modelsPayload.models.length === 3);
    assert.ok(!JSON.stringify(modelsPayload).includes("org-secret-m23-do-not-leak"));
    assert.ok(modelsPayload.provider_health && typeof modelsPayload.provider_health === "object");

    await assert.rejects(
      daemon.dispatchTool("opencode_models", { refresh: "yes" }, { callerWorkspace: repo }),
      /refresh must be a boolean/,
    );
    await assert.rejects(
      daemon.dispatchTool("opencode_ask", { task_id: taskId, question: "" }, { callerWorkspace: repo }),
      /question/,
    );
    await assert.rejects(
      daemon.dispatchTool(
        "opencode_start",
        { goal: "bad budget", workspace: repo, auto_fix_attempts: 2 },
        { callerWorkspace: repo },
      ),
      /auto_fix_attempts must be 0 or 1/,
    );
    console.log(JSON.stringify({ step: "m2-3-daemon-ask-models-auth" }));
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }
}

function unitToolSurface(): void {
  const names = TOOL_DEFINITIONS.map((t) => t.name);
  assert.equal(names.length, 16);
  assert.ok(names.includes("opencode_ask"));
  assert.ok(names.includes("opencode_models"));
  const config = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "plugins", "opencode-offload", "mcp_config.json"), "utf8"),
  );
  const tools = config.mcpServers.bridge.tools;
  assert.equal(Object.keys(tools).length, 16);
  for (const n of ["opencode_ask", "opencode_models"]) {
    assert.equal(tools[n].eager, false, `${n} must be lazy`);
    assert.equal(tools[n].background, "off", `${n} must be background off`);
  }
  const eager = Object.entries(tools).filter(([, v]: any) => v?.eager === true).map(([k]) => k).sort();
  assert.deepEqual(eager, ["opencode_await", "opencode_cancel", "opencode_reply_await", "opencode_run", "opencode_status"]);
  console.log(JSON.stringify({ step: "m2-3-tool-surface", tools: names.length, eager: eager.length }));
}


async function unitAskNewestBaselineEscalationRedaction(): Promise<void> {
  const repo = await makeTempRepo("oc-m23asknew-", { "README.md": "newest\n" });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const taskId = nextTaskId();
  await tm.startTask({ goal: "reply with marker", workspace: repo, isolation: "readonly", task_id: taskId });
  assert.equal(await reconcileUntilTerminal(tm, taskId), "completed");
  const primaryId = stateOf(tm, taskId).session_id as string;
  assert.ok(primaryId);

  // Multiple fresh messages: newest (index 0 in desc) must be returned, not oldest.
  fake.askAnswers = ["OLDEST intermediate", "NEWEST final answer"];
  const newest = await tm.askQuestion(taskId, "which is newest?");
  assert.equal(newest.status, "ok", JSON.stringify(newest));
  assert.equal(newest.answer, "NEWEST final answer");
  fake.askAnswers = null;

  // Escalation precedence: text + pending permission => explicit error, never ok.
  fake.askPendingEscalation = true;
  const esc = await tm.askQuestion(taskId, "trigger escalation?");
  assert.equal(esc.status, "error", `escalation must win over text: ${JSON.stringify(esc)}`);
  assert.match(String(esc.error), /escalation/);
  fake.askPendingEscalation = false;

  // Baseline failure: inherited parent text must NOT leak as ok; no prompt to fork.
  fake.baselineFailCount = 10;
  const promptsBeforeBaseline = fake.prompts.length;
  const baseFail = await tm.askQuestion(taskId, "inherited?");
  assert.equal(baseFail.status, "error", `baseline failure must fail closed: ${JSON.stringify(baseFail)}`);
  assert.equal(baseFail.answer, "");
  assert.ok(!String(baseFail.answer).includes("MARKER-42"));
  const newPrompts = fake.prompts.slice(promptsBeforeBaseline);
  assert.ok(!newPrompts.some((pr) => pr.text.includes("inherited?")), "must not prompt fork when baseline fails");
  fake.baselineFailCount = 0;

  // Outbound question redaction: registered secret must not reach the fork prompt.
  const secret = `m23-known-secret-${RUN_SUFFIX}`;
  fake.askAnswer = "redaction check done";
  const red = await tm.askQuestion(taskId, `please echo ${secret} privately`);
  assert.equal(red.status, "ok", JSON.stringify(red));
  const forkPrompt = fake.prompts[fake.prompts.length - 1]!.text;
  assert.ok(!forkPrompt.includes(secret), `question secret must be redacted before injection: ${forkPrompt.slice(0, 300)}`);
  assert.ok(forkPrompt.includes("[REDACTED]"), "redacted marker expected in prompt");
  console.log(JSON.stringify({ step: "m2-3-ask-newest-baseline-escalation-redaction" }));
}

async function unitAskHungBounds(): Promise<void> {
  const repo = await makeTempRepo("oc-m23askhung-", { "README.md": "hung\n" });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const taskId = nextTaskId();
  await tm.startTask({ goal: "reply", workspace: repo, isolation: "readonly", task_id: taskId });
  assert.equal(await reconcileUntilTerminal(tm, taskId), "completed");

  // Hung fork: bounded by deadline race.
  fake.hangMethods.add("forkSession");
  let t0 = Date.now();
  const hungFork = await tm.askQuestion(taskId, "hang fork?", { deadlineMs: 400 });
  let elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `hung fork elapsed ${elapsed} must be bounded`);
  assert.ok(["error", "timeout"].includes(String(hungFork.status)), JSON.stringify(hungFork));
  fake.hangMethods.delete("forkSession");

  // Hung poll (listRecent): bounded, timeout status.
  fake.hangMethods.add("listRecentMessagesDesc");
  // baseline also uses listRecent; baseline retry will consume deadline -> timeout/error, still bounded.
  t0 = Date.now();
  const hungPoll = await tm.askQuestion(taskId, "hang poll?", { deadlineMs: 400 });
  elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `hung poll elapsed ${elapsed} must be bounded`);
  assert.ok(["error", "timeout"].includes(String(hungPoll.status)), JSON.stringify(hungPoll));
  fake.hangMethods.delete("listRecentMessagesDesc");

  // Hung interrupt: interrupt invoked first (bounded race), archive/delete still run.
  fake.hangMethods.add("interrupt");
  fake.askAnswer = "interrupt hang answer";
  fake.events.length = 0;
  t0 = Date.now();
  const hungInt = await tm.askQuestion(taskId, "hang interrupt?", { deadlineMs: 5000 });
  elapsed = Date.now() - t0;
  assert.ok(elapsed < 8000, `hung interrupt elapsed ${elapsed} must be bounded (<=3s interrupt race)`);
  assert.equal(hungInt.status, "ok", JSON.stringify(hungInt));
  const hid = hungInt.ask_session_id as string;
  const iIdx = fake.events.indexOf(`interrupt:${hid}`);
  const aIdx = fake.events.indexOf(`archive:${hid}`);
  const dIdx = fake.events.indexOf(`delete:${hid}`);
  assert.ok(iIdx >= 0 && aIdx > iIdx && dIdx > aIdx, `interrupt must precede archive/delete even when hung: ${fake.events.join(",")}`);
  fake.hangMethods.delete("interrupt");
  console.log(JSON.stringify({ step: "m2-3-ask-hung-bounded", elapsed_ms: elapsed }));
}

async function unitPhase3bAutoFixBudgetAfterVerification(): Promise<void> {
  const repo = await makeTempRepo("oc-m23fix3b-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  // Call 1 = pre-verification checkBudgets (under budget), call 2+ = Phase3b autoFixBudgetBreach (over).
  fake.costSequence = [0, 10, 10];
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1, max_cost_usd: 1 });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "budget_exceeded", `Phase3b budget exhaustion must end budget_exceeded, got ${status}`);
  const s = stateOf(tm, taskId);
  assert.equal(s.verification_result?.passed, false, "failed verification must be preserved");
  assert.equal(s.committed, false, "verification-failing worktree must never be committed");
  assert.equal(fake.primaryPromptCount, 1, "no auto-fix continuation when Phase3b budget exhausted");
  // No branch commit: agent branch must still point at base_sha.
  if (s.branch && s.base_sha) {
    const head = (await runGitIn(repo, ["rev-parse", s.branch])).trim();
    assert.equal(head, s.base_sha, `branch ${s.branch} must not gain a commit (head=${head} base=${s.base_sha})`);
  }
  console.log(JSON.stringify({ step: "m2-3-phase3b-budget-after-verification", status, committed: s.committed }));
}

async function unitAutoFixFailClosedCost(): Promise<void> {
  const repo = await makeTempRepo("oc-m23fixfc-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  fake.onPrimaryPrompt = (count, directory) => {
    if (count >= 2) fs.rmSync(path.join(directory, "FAIL_MARKER.txt"), { force: true });
  };
  // First usage call (checkBudgets) succeeds under budget; Phase3b usage call throws -> fail closed.
  fake.costSequence = [0, 0];
  fake.usageErrorAfterCalls = 1;
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1, max_cost_usd: 1 });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "budget_exceeded", `fail-closed cost check must refuse auto-fix, got ${status}`);
  assert.equal(fake.primaryPromptCount, 1, "no continuation when usage cannot be verified");
  const s = stateOf(tm, taskId);
  assert.equal(s.committed, false);
  assert.equal(s.verification_result?.passed, false);
  console.log(JSON.stringify({ step: "m2-3-auto-fix-fail-closed-cost", status }));
}

async function unitAutoFixTailRedactionBound(): Promise<void> {
  const repo = await makeTempRepo("oc-m23tail-", { "README.md": "tail\n" });
  const tm = makeTm(repo, new FakeClientM23());
  const secret = `m23-known-secret-${RUN_SUFFIX}`;
  const longTail = `${secret} ${"x".repeat(5000)}`;
  const builder = (tm as unknown as { buildAutoFixInstruction(r: unknown): string }).buildAutoFixInstruction.bind(tm);
  const instruction = builder({
    passed: false,
    sandbox: "non-userns-fallback",
    residual_exposures: [],
    timeout_seconds: 60,
    duration_ms: 1,
    commands: [
      { index: 0, cmd: "node --test verify.test.mjs", exit_code: 1, timed_out: false, passed: false, duration_ms: 1, log_file: "verify-0.log", tail: longTail },
    ],
  });
  assert.ok(!instruction.includes(secret), "auto-fix tail must redact registered secret");
  assert.ok(instruction.includes("[REDACTED]"), "redacted marker expected in auto-fix instruction");
  // Tail portion bounded <=1500: whole instruction = header (~150) + <=1500 tail + command line.
  assert.ok(instruction.length <= 1900, `auto-fix instruction tail must be bounded, len=${instruction.length}`);
  console.log(JSON.stringify({ step: "m2-3-auto-fix-tail-redaction-bound", len: instruction.length }));
}

async function unitProviderHealthExpirySupersedeRecoveryWorkspace(): Promise<void> {
  const repoA = await makeTempRepo("oc-m23healthA-", { "README.md": "A\n" });
  const repoB = await makeTempRepo("oc-m23healthB-", { "README.md": "B\n" });
  const fake = new FakeClientM23();
  const tm = makeTm(repoA, fake);
  const now = Date.now();

  // Expiry: cooldown_until in the past => ok, cooldown fields gone.
  tm.recordProviderHealth("opencode", "idle error: type=provider.free-limit status=429 retryAfterMs=1000", "idle error: type=provider.free-limit status=429 retryAfterMs=1000", now - 5000);
  const expired = tm.getProviderHealth(undefined, now);
  assert.equal(expired["opencode"]?.status, "ok", `expired cooldown must become ok: ${JSON.stringify(expired["opencode"])}`);
  assert.equal(expired["opencode"]?.cooldown_until, undefined);

  // Superseding: newer replaces older; older arriving later must not overwrite newer.
  tm.recordProviderHealth("opencode", "idle error: type=provider.auth status=401", "idle error: type=provider.auth status=401", now);
  tm.recordProviderHealth("opencode", "idle error: type=provider.free-limit status=429 retryAfterMs=60000", "idle error: type=provider.free-limit status=429 retryAfterMs=60000", now + 1000);
  let health = tm.getProviderHealth(undefined, now + 1000);
  assert.equal(health["opencode"]?.kind, "free_limit", "newer observation must supersede older auth");
  tm.recordProviderHealth("opencode", "idle error: type=provider.auth status=401", "idle error: type=provider.auth status=401", now - 1000);
  health = tm.getProviderHealth(undefined, now + 1000);
  assert.equal(health["opencode"]?.kind, "free_limit", "stale older observation must not overwrite newer");

  // Recovery clearing on success.
  tm.recordProviderSuccess("opencode", undefined, now + 2000);
  health = tm.getProviderHealth(undefined, now + 2000);
  assert.equal(health["opencode"]?.status, "ok");
  assert.equal(health["opencode"]?.cooldown_until, undefined);

  // Workspace-scoped isolation: same provider, different workspaces, errors must not leak.
  tm.recordProviderHealth("wsprov", "idle error: type=provider.auth status=401 message=SECRET-A", "idle error: type=provider.auth status=401 message=SECRET-A", now, repoA);
  tm.recordProviderHealth("wsprov", "idle error: type=provider.free-limit status=429 retryAfterMs=60000 message=SECRET-B", "idle error: type=provider.free-limit status=429 retryAfterMs=60000 message=SECRET-B", now, repoB);
  const healthA = tm.getProviderHealth(repoA, now);
  const healthB = tm.getProviderHealth(repoB, now);
  assert.ok(healthA["wsprov"]?.last_error?.includes("SECRET-A"), JSON.stringify(healthA["wsprov"]));
  assert.ok(!healthA["wsprov"]?.last_error?.includes("SECRET-B"), "workspace B error must not leak to A");
  assert.ok(healthB["wsprov"]?.last_error?.includes("SECRET-B"));
  assert.ok(!healthB["wsprov"]?.last_error?.includes("SECRET-A"), "workspace A error must not leak to B");

  // refresh:true prunes expired cooldowns cleanly.
  fake.modelsRaw = RAW_MODELS;
  tm.recordProviderHealth("opencode", "idle error: type=provider.free-limit status=429 retryAfterMs=1000", undefined, Date.now() - 5000);
  const refreshed = await tm.listModels({ refresh: true, workspace: repoA });
  const ph = refreshed.provider_health as Record<string, any>;
  // opencode entry scoped to repoA via refresh prune: either ok or absent-as-cooldown; never stuck cooldown.
  assert.ok(ph["opencode"]?.status !== "cooldown", `refresh must prune expired cooldown: ${JSON.stringify(ph["opencode"])}`);
  console.log(JSON.stringify({ step: "m2-3-provider-health-expiry-supersede-recovery-ws" }));
}

/* ---------------------- Pass-2 fix2 regression tests ---------------------- */

async function unitPass2AskAbortCleanup(): Promise<void> {
  const repo = await makeTempRepo("oc-m23pass2abort-", { "README.md": "abort\n" });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const taskId = nextTaskId();
  await tm.startTask({ goal: "reply", workspace: repo, isolation: "readonly", task_id: taskId });
  assert.equal(await reconcileUntilTerminal(tm, taskId), "completed");
  const controller = new AbortController();
  fake.rejectAbortedSignal = true;
  fake.onAskPrompt = () => controller.abort();
  fake.events.length = 0;
  const res = await tm.askQuestion(taskId, "abort during ask?", { signal: controller.signal, deadlineMs: 5000 });
  assert.equal(res.status, "timeout", `caller abort must time out the ask: ${JSON.stringify(res)}`);
  const forkId = res.ask_session_id as string;
  assert.ok(forkId, "abort result must carry ask_session_id");
  const i = fake.events.indexOf(`interrupt:${forkId}`);
  const a = fake.events.indexOf(`archive:${forkId}`);
  const d = fake.events.indexOf(`delete:${forkId}`);
  assert.ok(i >= 0 && a > i && d > a, `cleanup interrupt->archive->delete must run after caller abort (fresh signals): ${fake.events.join(",")}`);
  fake.onAskPrompt = null;
  fake.rejectAbortedSignal = false;
  console.log(JSON.stringify({ step: "m2-3-pass2-ask-abort-cleanup" }));
}

async function unitPass2AskPollOrderingIdle(): Promise<void> {
  const repo = await makeTempRepo("oc-m23pass2poll-", { "README.md": "poll\n" });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const makeCompleted = async (): Promise<{ sessionId: string; baselineIds: Set<string>; baselineText: string }> => {
    const taskId = nextTaskId();
    await tm.startTask({ goal: "reply", workspace: repo, isolation: "readonly", task_id: taskId });
    assert.equal(await reconcileUntilTerminal(tm, taskId), "completed");
    const sessionId = stateOf(tm, taskId).session_id as string;
    const session = fake.sessions.get(sessionId)!;
    const baselineIds = new Set(session.messages.map((m) => m.id as string).filter(Boolean));
    return { sessionId, baselineIds, baselineText: "primary reply MARKER-42" };
  };
  const wait = (sessionId: string, baselineIds: Set<string>, baselineText: string, extra: Record<string, unknown> = {}) =>
    (tm as any).askWaitForAnswer(sessionId, baselineIds, baselineText, Date.now() + 5000, {
      baselineCaptured: true,
      ...extra,
    }) as Promise<{ text?: string; timeout?: boolean; error?: string }>;
  const pushAssistant = (sessionId: string, text: string) =>
    (fake as any).pushMsg(fake.sessions.get(sessionId)!, "assistant", text);

  // (b) listActive===true after newText: intermediate preamble ignored until settled final.
  {
    const { sessionId, baselineIds, baselineText } = await makeCompleted();
    fake.activeSessionIdForPlan = sessionId;
    pushAssistant(sessionId, "intermediate preamble");
    fake.listActivePlan = ["active", "active", "inactive"];
    fake.listRecentCallCount = 0;
    fake.listRecentHook = (call, session) => {
      if (call >= 3) (fake as any).pushMsg(session, "assistant", "FINAL settled answer");
    };
    const out = await wait(sessionId, baselineIds, baselineText);
    fake.listRecentHook = null;
    assert.equal(out.text, "FINAL settled answer", `active-after-newText must wait for settled final: ${JSON.stringify(out)}`);
    assert.equal(fake.listActivePlan.length, 0, "all active plan steps consumed");
  }

  // (a) transient listActive/listPendingPermissions throws: unknown, keep polling (no false ok).
  {
    const { sessionId, baselineIds, baselineText } = await makeCompleted();
    fake.activeSessionIdForPlan = sessionId;
    pushAssistant(sessionId, "intermediate preamble");
    fake.listPendingPermissionsPlan = ["throw"];
    fake.listActivePlan = ["throw", "inactive"];
    fake.listRecentCallCount = 0;
    fake.listRecentHook = (call, session) => {
      if (call >= 3) (fake as any).pushMsg(session, "assistant", "FINAL after transient errors");
    };
    const out = await wait(sessionId, baselineIds, baselineText);
    fake.listRecentHook = null;
    assert.equal(out.text, "FINAL after transient errors", `transient RPC errors must not falsely return ok: ${JSON.stringify(out)}`);
    assert.equal(fake.listActivePlan.length, 0, "active throw consumed then inactive observed");
    assert.equal(fake.listPendingPermissionsPlan.length, 0, "pending throw consumed");
  }

  // (c) repeated identical idle error with NEW message id fails fast (not 5s timeout spin).
  {
    const { sessionId, baselineIds, baselineText } = await makeCompleted();
    const session = fake.sessions.get(sessionId)!;
    const idleErr = { type: "provider.auth", status: 401, message: "unauthorized" };
    session.messages.push({ id: "idle-baseline-1", type: "idle", error: idleErr } as any);
    const withBaseline = new Set([...baselineIds, "idle-baseline-1"]);
    session.messages.push({ id: "idle-new-2", type: "idle", error: { ...idleErr } } as any);
    const t0 = Date.now();
    const out = await wait(sessionId, withBaseline, baselineText, {
      baselineIdleError: "idle error: type=provider.auth status=401 message=unauthorized",
      baselineIdleIds: new Set(["idle-baseline-1"]),
    });
    const elapsed = Date.now() - t0;
    assert.ok(out.error && out.error.includes("status=401"), `new idle error id must fail fast: ${JSON.stringify(out)}`);
    assert.ok(elapsed < 2500, `repeated idle error must not spin to deadline (elapsed=${elapsed}ms)`);
  }
  console.log(JSON.stringify({ step: "m2-3-pass2-ask-poll-ordering-idle" }));
}

async function unitPass2MaxCostZero(): Promise<void> {
  assert.throws(
    () => resolveAutoFixAttempts({ budgets: { auto_fix_attempts: 1, bogus_key: 1 } as any }),
    /unknown key|not a supported/,
  );
  const repo = await makeTempRepo("oc-m23pass2cost0-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  fake.costUsd = 0;
  fake.onPrimaryPrompt = (count, directory) => {
    if (count >= 2) fs.rmSync(path.join(directory, "FAIL_MARKER.txt"), { force: true });
  };
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1, max_cost_usd: 0 });
  const status = await reconcileUntilTerminal(tm, taskId);
  assert.equal(status, "completed", `max_cost_usd:0 with $0 usage must not trip budget_exceeded (auto-fix allowed): got ${status}`);
  assert.equal(fake.primaryPromptCount, 2, "auto-fix retry at $0 must be allowed");
  const s = stateOf(tm, taskId);
  assert.equal(s.committed, true);
  // continueTask null-budgets dereference guard: proper validation error, not TypeError.
  await assert.rejects(
    tm.continueTask(taskId, "again?", undefined, { budgets: null as any }),
    /budgets must be an object/,
  );
  console.log(JSON.stringify({ step: "m2-3-pass2-max-cost-zero", status }));
}

async function unitPass2AutoFixWallBeforeDispatch(): Promise<void> {
  const repo = await makeTempRepo("oc-m23pass2wall-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  fake.costUsd = 0;
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1, max_cost_usd: 10, max_wall_seconds: 60 });
  let mutatedStarted = 0;
  // Usage call idx 1 is the Phase 3b autoFixBudgetBreach check (idx 0 = pre-verification checkBudgets):
  // elapse the wall budget inside that check, i.e. right before dispatch re-checks it.
  fake.onComputeUsage = (idx) => {
    if (idx === 1) {
      mutatedStarted = Date.now() - 120_000;
      stateOf(tm, taskId).started_at_ms = mutatedStarted;
    }
  };
  const status = await reconcileUntilTerminal(tm, taskId);
  fake.onComputeUsage = null;
  const s = stateOf(tm, taskId);
  assert.equal(status, "budget_exceeded", `wall elapsed before dispatch must fail closed budget_exceeded: got ${status} usageCalls=${fake.usageCallCount}`);
  assert.ok(mutatedStarted > 0, "wall mutation hook must have fired at Phase3b usage call");
  assert.equal(s.started_at_ms, mutatedStarted, "started_at_ms must NEVER be reset by auto-fix dispatch");
  assert.equal(s.committed, false, "failing worktree must not be committed");
  assert.equal(s.verification_result?.passed, false, "failed verification preserved");
  assert.equal(fake.primaryPromptCount, 1, "no auto-fix prompt after wall breach");
  console.log(JSON.stringify({ step: "m2-3-pass2-autofix-wall-before-dispatch", status, usageCalls: fake.usageCallCount }));
}

async function unitPass2AutoFixWakeOnPreserved(): Promise<void> {
  const repo = await makeTempRepo("oc-m23pass2wake-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  fake.onPrimaryPrompt = (count, directory) => {
    if (count >= 2) fs.rmSync(path.join(directory, "FAIL_MARKER.txt"), { force: true });
  };
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1, wake_on: ["failed"] });
  const startedBefore = stateOf(tm, taskId).started_at_ms as number;
  const status = await reconcileUntilTerminal(tm, taskId);
  const s = stateOf(tm, taskId);
  assert.equal(status, "completed", `auto-fix success expected: got ${status}`);
  assert.equal(fake.primaryPromptCount, 2, "exactly one auto-fix continuation");
  assert.deepEqual(s.wake_on, ["failed"], "wake_on must be preserved across auto-fix dispatch");
  assert.equal(s.started_at_ms, startedBefore, "started_at_ms must not reset on auto-fix dispatch");
  console.log(JSON.stringify({ step: "m2-3-pass2-autofix-wake-on-preserved", status }));
}

async function unitPass2AutoFixCancelRace(): Promise<void> {
  const repo = await makeTempRepo("oc-m23pass2cancel-", {
    "verify.test.mjs": VERIFY_SCRIPT,
    "FAIL_MARKER.txt": "fail\n",
  });
  const fake = new FakeClientM23();
  const tm = makeTm(repo, fake);
  const taskId = await startVerifyTask(tm, repo, { auto_fix_attempts: 1 });
  fake.onPrimaryPrompt = (count) => {
    if (count >= 2) {
      // Racing cancel during the auto-fix prompt: sets cancelRequested/abort
      // synchronously, then waits on finalization (resolved by Phase 3b finally).
      void tm.cancelTask(taskId).catch(() => undefined);
    }
  };
  const status = await reconcileUntilTerminal(tm, taskId);
  const s = stateOf(tm, taskId);
  assert.equal(status, "cancelled", `cancel racing auto-fix must end cancelled: got ${status}`);
  assert.equal(s.committed, false, "cancel must NEVER commit a verification-failing worktree");
  assert.equal(s.verification_result?.passed, false, "failed verification_result must be preserved on cancel rollback");
  console.log(JSON.stringify({ step: "m2-3-pass2-autofix-cancel-race", status, prompts: fake.primaryPromptCount }));
}

async function unitPass2ProviderHealthHygiene(): Promise<void> {
  // provider.go-active = live 429 free-pool rollover.
  assert.deepEqual(classifyProviderIdleError("idle error: type=provider.go-active message=free pool rollover"), {
    kind: "free_limit",
    status: 429,
    retry_after_ms: null,
  });
  assert.equal(
    classifyProviderIdleError("idle error: type=provider.go-active status=429 retryAfterMs=5000")?.kind,
    "free_limit",
  );
  assert.equal(classifyProviderIdleError("idle error: type=provider.go-active status=429 retryAfterMs=5000")?.retry_after_ms, 5000);

  const repo = await makeTempRepo("oc-m23pass2health-", { "README.md": "health\n" });
  const fake = new FakeClientM23();
  fake.modelsRaw = RAW_MODELS;
  const tm = makeTm(repo, fake);
  const now = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const taskId = nextTaskId();
    await tm.startTask({ goal: "reply", workspace: repo, isolation: "readonly", task_id: taskId });
    assert.equal(await reconcileUntilTerminal(tm, taskId), "completed");
    ids.push(taskId);
  }
  const [olderId, newerId] = ids as [string, string];
  const older = stateOf(tm, olderId);
  const newer = stateOf(tm, newerId);
  older.model = { providerID: "gate-prov", id: "m", modelID: "m" } as any;
  newer.model = { providerID: "gate-prov", id: "m", modelID: "m" } as any;

  // Non-provider error text (failing auth/quota TESTS) must not poison health.
  older.status = "failed";
  older.error = "node --test authentication.test.mjs quota.test.mjs failed (2 failing)";
  older.completed_at_ms = now - 9000;
  newer.status = "failed";
  newer.error = undefined;
  newer.completed_at_ms = now - 8000;
  let health = tm.getProviderHealth(undefined, now);
  assert.equal(health["gate-prov"], undefined, `non-structured error must not poison provider_health: ${JSON.stringify(health["gate-prov"])}`);

  // Structured 401 poisons...
  older.error = "idle error: type=provider.auth status=401 message=unauthorized";
  older.completed_at_ms = now - 10000;
  health = tm.getProviderHealth(undefined, now);
  assert.equal(health["gate-prov"]?.status, "auth_error");

  // ...until a newer completed task on the same provider supersedes/recovers it.
  newer.status = "completed";
  newer.error = undefined;
  newer.completed_at_ms = now - 1000;
  health = tm.getProviderHealth(undefined, now);
  assert.equal(health["gate-prov"]?.status, "ok", `newer completed must recover older 401: ${JSON.stringify(health["gate-prov"])}`);

  // Zero raw host workspace paths / no workspace key in public provider_health.
  tm.recordProviderHealth("ws-raw-prov", "idle error: type=provider.auth status=401", "idle error: type=provider.auth status=401", now, repo);
  const scoped = tm.getProviderHealth(repo, now);
  assert.ok(!JSON.stringify(scoped).includes(repo), "scoped provider_health must contain zero raw host paths");
  assert.ok(!JSON.stringify(health).includes(repo), "unscoped provider_health must contain zero raw host paths");
  for (const entry of Object.values(scoped)) {
    assert.ok(!("workspace" in entry), "provider_health entries must omit workspace entirely");
  }
  const models = await tm.listModels({ workspace: repo });
  assert.ok(!JSON.stringify(models.provider_health).includes(repo), "opencode_models provider_health must contain zero raw host paths");

  // Post-restart: a fresh manager must load persisted tasks via listModels()
  // (loadPersistedTasksIfNeeded) and still recover gate-prov to ok.
  for (const id of ids) {
    (tm as any).persistState((tm as any).tasks.get(id));
  }
  const fakeRestart = new FakeClientM23();
  fakeRestart.modelsRaw = RAW_MODELS;
  const tmRestart = makeTm(repo, fakeRestart);
  const restartModels = await tmRestart.listModels({ workspace: repo });
  const restartHealth = restartModels.provider_health as Record<string, any>;
  assert.equal(restartHealth["gate-prov"]?.status, "ok", `post-restart persisted completed must recover: ${JSON.stringify(restartHealth["gate-prov"])}`);
  assert.ok(!JSON.stringify(restartHealth).includes(repo), "post-restart provider_health must contain zero raw host paths");
  console.log(JSON.stringify({ step: "m2-3-pass2-provider-health-hygiene" }));
}

async function unitPass2FreshFallbackNoPatchCap(): Promise<void> {
  const repo = await makeTempRepo("oc-m23pass2fresh-", { "README.md": "fresh\n" });
  const fake = new FakeClientM23();
  fake.sessionPatchPermissionsCap = false;
  fake.failAskPatch = true; // would fail IF patch were (incorrectly) called
  fake.askAnswer = "fresh fallback answer";
  const tm = makeTm(repo, fake);
  const taskId = nextTaskId();
  await tm.startTask({ goal: "reply", workspace: repo, isolation: "readonly", task_id: taskId });
  assert.equal(await reconcileUntilTerminal(tm, taskId), "completed");
  fake.events.length = 0;
  const res = await tm.askQuestion(taskId, "fallback without patch cap?");
  assert.equal(res.status, "ok", `create-permissions verified fallback must succeed without patch: ${JSON.stringify(res)}`);
  assert.equal(res.mode, "fresh-readonly-fallback");
  const freshId = res.ask_session_id as string;
  assert.ok(!fake.events.includes(`patch:${freshId}`), `must not call patchSessionPermissions when cap is false: ${fake.events.join(",")}`);

  // Unverifiable create permissions (empty) still fail closed before prompt.
  fake.askCreatePermissionsEmpty = true;
  const promptsBefore = fake.prompts.length;
  const bad = await tm.askQuestion(taskId, "unverifiable fallback?");
  assert.equal(bad.status, "error", `empty create permissions must fail closed: ${JSON.stringify(bad)}`);
  assert.match(String(bad.error), /could not be verified|fail closed/);
  const badId = bad.ask_session_id as string;
  assert.ok(!fake.prompts.slice(promptsBefore).some((p) => p.sessionId === badId), "must never prompt unverified fallback session");
  const bi = fake.events.indexOf(`interrupt:${badId}`);
  const bd = fake.events.indexOf(`delete:${badId}`);
  assert.ok(bi >= 0 && bd > bi, "unverified fallback must still be cleaned up interrupt->delete");
  console.log(JSON.stringify({ step: "m2-3-pass2-fresh-fallback-no-patch-cap" }));
}

/* ------------------------------- live suite -------------------------------- */

async function liveSuite(): Promise<void> {
  const serviceVersion = (() => {
    try {
      const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
      const raw = JSON.parse(fs.readFileSync(path.join(stateHome, "opencode", "service.json"), "utf8")) as any;
      return typeof raw.version === "string" ? raw.version : "unknown";
    } catch {
      return "unknown";
    }
  })();
  const repo = await makeTempRepo("oc-m23live-", { "README.md": "m23 live\n" });
  const client = new OpenCodeClient();
  const tm = new TaskManager(repo, client, { clientMcpTransport: null });
  TM_TO_SHUTDOWN.push(tm);
  let taskId = "";
  let primaryId = "";
  let primaryCountBefore = 0;
  const fixture: Record<string, unknown> = {
    milestone: "M2-3",
    opencode_version: serviceVersion,
    captured_at: new Date().toISOString(),
  };
  try {
    const started = await tm.startTask({
      goal: "Reply with exactly: READY 7",
      workspace: repo,
      isolation: "readonly",
      model: LIVE_MODEL,
      task_id: nextTaskId(),
    });
    taskId = String(started.task_id);
    primaryId = String(started.session_id);
    assert.ok(taskId && primaryId, `live task must start: ${JSON.stringify(started).slice(0, 300)}`);
    const wake = await tm.awaitTask(taskId, 240_000);
    assert.equal(wake.status, "completed", `live task must complete: ${JSON.stringify(wake).slice(0, 600)}`);
    const primaryMessages = await client.listMessagesAsc(primaryId);
    primaryCountBefore = primaryMessages.length;
    assert.ok(primaryCountBefore > 0);

    const caps = await tm.getDriverCaps().catch(() => null);
    fixture.fork_cap = caps ? { supported: caps.fork, session_patch_permissions: caps.sessionPatchPermissions, version: caps.version } : { supported: false };

    // Fresh canary: 17+25=42 is NOT in the parent prompt (parent only said READY 7),
    // so a correct 42 proves the answer came from the fork computing now, not inherited text.
    const parentTextBefore = (await client.listMessagesAsc(primaryId)).map((m) => msgText(m)).join("\n");
    assert.ok(!/\b42\b/.test(parentTextBefore), "canary 42 must be absent from parent prompt/history before ask");
    let askRes: Record<string, any> | null = null;
    for (let attempt = 0; attempt < 2 && !askRes; attempt += 1) {
      const r = (await tm.askQuestion(taskId, "What is 17 + 25? Reply with only the number.")) as Record<string, any>;
      if (r.status === "ok") askRes = r;
      else if (attempt === 0) await sleep(1000);
      else askRes = r;
    }
    assert.equal(askRes?.status, "ok", `live ask must succeed: ${JSON.stringify(askRes)}`);
    assert.ok(String(askRes.answer).includes("42"), `live ask answer must contain fresh canary 42: ${askRes.answer}`);
    assert.ok((askRes.answer as string).length <= ASK_ANSWER_MAX_CHARS);
    assert.equal(askRes.untrusted, true);
    const afterAskCount = (await client.listMessagesAsc(primaryId)).length;
    assert.equal(afterAskCount, primaryCountBefore, "live ask must not mutate primary history");
    fixture.ask = {
      mode: askRes.mode,
      status: askRes.status,
      answer_chars: (askRes.answer as string).length,
      truncated: askRes.truncated,
      primary_history_unchanged: true,
    };

    // Archived-parent fork: bridge sessions are archived at creation; archive
    // explicitly again (idempotent) and ask once more.
    await client.archiveSession(primaryId).catch(() => undefined);
    const archivedAsk = (await tm.askQuestion(taskId, "What word did you reply with, in one word?")) as Record<string, any>;
    fixture.archived_parent_fork = {
      mode: archivedAsk.mode,
      status: archivedAsk.status,
      ok: archivedAsk.status === "ok",
    };
    if (archivedAsk.status === "ok") {
      assert.match(String(archivedAsk.answer), /READY/i);
    } else {
      // Fresh fallback after archived fork failure is contractually acceptable; record honestly.
      assert.equal(archivedAsk.mode, "fresh-readonly-fallback");
    }
    assert.equal((await client.listMessagesAsc(primaryId)).length, primaryCountBefore);

    // Direct fork/interrupt/archive/delete probe (sanitized status summary only).
    const forked = await client.forkSession(primaryId);
    assert.ok(forked.id && forked.id !== primaryId);
    await client.patchSessionPermissions(forked.id, compileAskPermissions());
    await client.interrupt(forked.id);
    await client.archiveSession(forked.id).catch(() => undefined);
    const deleted = await client.deleteSession(forked.id);
    assert.equal(deleted, true);
    fixture.fork_probe = { fork_status: "ok", archive_status: "ok", delete_status: deleted ? "ok" : "failed" };

    const modelsRes = await tm.listModels({ refresh: true });
    const models = modelsRes.models as Array<Record<string, any>>;
    assert.ok(Array.isArray(models) && models.length > 0, "live catalog must be non-empty");
    const modelsJson = JSON.stringify(modelsRes);
    assert.ok(!modelsJson.includes("x-opencode-org-id"), "live catalog must strip org-id headers");
    assert.ok(!/"headers"/.test(modelsJson));
    assert.ok(!/"settings"/.test(modelsJson));
    for (const m of models) {
      assert.ok(typeof m.slug === "string" && m.slug.includes("/"));
      assert.ok(typeof m.review_family === "string");
      assert.ok(!("headers" in m) && !("settings" in m));
    }
    fixture.models = {
      count: models.length,
      cached: modelsRes.cached,
      providers: [...new Set(models.map((m) => m.provider))].sort(),
      review_families: [...new Set(models.map((m) => m.review_family))].sort(),
      paid_count: models.filter((m) => m.paid).length,
      sample_slugs: models.slice(0, 5).map((m) => m.slug),
      provider_health_providers: Object.keys((modelsRes.provider_health as object) ?? {}).sort(),
    };
    console.log(JSON.stringify({ step: "m2-3-live-ask-models", ask_mode: askRes.mode, model_count: models.length }));
  } finally {
    // Delete the primary live session too so zero orphan OpenCode sessions remain.
    if (primaryId) {
      await client.interrupt(primaryId).catch(() => undefined);
      await client.archiveSession(primaryId).catch(() => undefined);
      await client.deleteSession(primaryId).catch(() => undefined);
    }
    await tm.shutdown().catch(() => undefined);
    await client.close().catch(() => undefined);
  }

  const fixtureText = `${JSON.stringify(fixture, null, 2)}\n`;
  assert.ok(!fixtureText.includes("x-opencode-org-id"), "fixture must be org-id free");
  assert.ok(!fixtureText.includes(os.homedir()), "fixture must not contain raw home paths");
  assert.ok(!/password|api[_-]?key|authorization/i.test(fixtureText), "fixture must be credential free");
  const fixturePath = writeSanitizedFixture("m2-3-fork-models.json", fixture);
  console.log(JSON.stringify({ step: "m2-3-live-fixture-written", fixture: fixturePath }));
}

/* ---------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  const ocBefore = new Set(listOcTmpLeaks());
  registerKnownSecret(`m23-known-secret-${RUN_SUFFIX}`);
  let restoreEnv: (() => void) | null = isolateUnitServiceEnv();
  const prevDefaultModel = process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = "mock-provider/mock-model#low";
  const restoreDefaultModel = () => {
    if (prevDefaultModel === undefined) delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    else process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = prevDefaultModel;
  };
  try {
    unitToolSurface();
    unitAskPermissionMatrix();
    unitModelProjection();
    unitAutoFixValidation();
    // caps sanity: fork path present in full probe
    assert.equal(deriveDriverCaps("2.6.5", FULL_PATHS).fork, true);
    await unitModelCacheAndHealth();
    await unitAutoFixDefaultZero();
    await unitAutoFixOptInSucceeds();
    await unitAutoFixStopsAfterOne();
    await unitAutoFixBudgetExhausted();
    await unitAskForkFlow();
    await unitAskNewestBaselineEscalationRedaction();
    await unitAskHungBounds();
    await unitPhase3bAutoFixBudgetAfterVerification();
    await unitAutoFixFailClosedCost();
    await unitAutoFixTailRedactionBound();
    await unitProviderHealthExpirySupersedeRecoveryWorkspace();
    await unitPass2AskAbortCleanup();
    await unitPass2AskPollOrderingIdle();
    await unitPass2MaxCostZero();
    await unitPass2AutoFixWallBeforeDispatch();
    await unitPass2AutoFixWakeOnPreserved();
    await unitPass2AutoFixCancelRace();
    await unitPass2ProviderHealthHygiene();
    await unitPass2FreshFallbackNoPatchCap();
    await unitDaemonAskModelsAndWorkspaceAuth();
    restoreDefaultModel();
    if (!UNIT_ONLY) {
      if (restoreEnv) restoreEnv();
      restoreEnv = null;
      await liveSuite();
    }
    console.log(JSON.stringify({ step: "m2-3-e2e-pass", unit_only: UNIT_ONLY }));
  } finally {
    restoreDefaultModel();
    if (restoreEnv) restoreEnv();
    for (const tm of TM_TO_SHUTDOWN.splice(0)) {
      await tm.shutdown().catch(() => undefined);
    }
    if (!UNIT_ONLY) {
      await closeAgent().catch(() => undefined);
    }
    for (const repo of REPO_DIRS) {
      try {
        fs.rmSync(siblingOffloadDir(repo), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    for (const dir of [...TEMP_DIRS].reverse()) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  const leaked = listOcTmpLeaks().filter((name) => !ocBefore.has(name));
  assert.deepEqual(leaked, [], `zero new /tmp/oc-* or .oc-*.offload dirs after run, leaked: ${leaked.join(", ")}`);
  console.log(JSON.stringify({ step: "m2-3-no-tmp-leaks", leaked: leaked.length }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
