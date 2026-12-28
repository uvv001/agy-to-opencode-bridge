import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BlackboardError,
  BLACKBOARD_MAX_JSON_BYTES,
  BLACKBOARD_TRUNCATION_NOTICE,
  readBlackboardFull,
  readBlackboardSlice,
  validateBlackboardKey,
} from "../../../src/bridge/blackboard.ts";
import {
  ClientMcpManager,
  CLIENT_MCP_DEFAULT_MAX_RECONNECT_ATTEMPTS,
  CLIENT_MCP_DEFAULT_RECONNECT_BASE_MS,
  CLIENT_MCP_DEFAULT_RECONNECT_MAX_MS,
  CLIENT_MCP_INSTRUCTIONS,
  CLIENT_MCP_TOOL_DEFINITIONS,
  CLIENT_MCP_TOOL_NAMES,
  type ClientMcpTransport,
} from "../../../src/bridge/client-mcp.ts";
import { BridgeDaemon, RpcError } from "../../../src/bridge/daemon.ts";
import { registerKnownSecret, scrubbedEnv } from "../../../src/bridge/env.ts";
import {
  OpenCodeClient,
  deriveDriverCaps,
  isVersionInTestedRange,
  type SessionInfo,
} from "../../../src/bridge/opencode.ts";
import {
  AGY_BRIDGE_MCP_PERMISSION_ACTIONS,
  CODE_MODE_EXECUTE_PERMISSION_ACTION,
  compilePermissions,
  globMatches,
  type PermissionRule,
} from "../../../src/bridge/policy.ts";
import { TaskManager, WAKE_ON_MAX_ITEMS } from "../../../src/bridge/task-manager.ts";
import {
  RESOURCE_TEMPLATES,
  TOOL_DEFINITIONS,
  WAKE_ON_VALUES,
} from "../../../src/bridge/tools.ts";
import { resolveCanonicalMainCheckoutRoot } from "../../../src/bridge/worktree.ts";
import {
  closeAgent,
  loadServiceInfo,
  REPO_ROOT,
} from "../lib/opencode-client.ts";
import { resolveCompatTestModel, shutdownTestDaemon } from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);
const UNIT_ONLY = process.argv.includes("--unit-only") || process.env.M2_2_E2E_UNIT_ONLY === "1";
const RUN_SUFFIX = Date.now().toString(36).slice(-6);
const M22_LIVE_MODEL = UNIT_ONLY ? "mock-provider/mock-model#low" : resolveCompatTestModel("M2_2_E2E_MODEL");

const TEMP_DIRS: string[] = [];
const REPO_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/**
 * B3 hermetic unit harness: point XDG_STATE_HOME at an isolated dir with a
 * pinned fake service.json (v2.5.1) so unit suites never read the host's
 * live service.json. Returns a restore function.
 */
function isolateUnitServiceEnv(): () => void {
  const previous = process.env.XDG_STATE_HOME;
  const previousModel = process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const previousConfigFile = process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  const isolated = makeTempDir("oc-m22-xdg-");
  const serviceDir = path.join(isolated, "opencode");
  fs.mkdirSync(serviceDir, { recursive: true });
  fs.writeFileSync(
    path.join(serviceDir, "service.json"),
    JSON.stringify({
      id: "oc-m22-unit",
      version: "2.5.1",
      url: "http://127.0.0.1:9",
      pid: 0,
      password: "m22-unit-isolated-password",
    }),
    "utf8",
  );
  const isolatedConfigHome = makeTempDir("oc-m22-xdg-config-");
  process.env.XDG_STATE_HOME = isolated;
  process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = "mock-provider/mock-model#low";
  process.env.XDG_CONFIG_HOME = isolatedConfigHome;
  delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  return () => {
    if (previous === undefined) {
      delete process.env.XDG_STATE_HOME;
    } else {
      process.env.XDG_STATE_HOME = previous;
    }
    if (previousModel === undefined) {
      delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    } else {
      process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = previousModel;
    }
    if (previousXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    }
    if (previousConfigFile === undefined) {
      delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    } else {
      process.env.OPENCODE_OFFLOAD_CONFIG_FILE = previousConfigFile;
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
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
  await runGitIn(dir, ["config", "user.email", "m22@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m22-test"]);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  await runGitIn(dir, ["add", "-A"]);
  await runGitIn(dir, ["commit", "-qm", "init"]);
  return dir;
}

function siblingOffloadDir(repo: string): string {
  const resolved = path.resolve(repo);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.offload`);
}

function canonical(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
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

/* ----------------------------- fake transport ----------------------------- */

class FakeSocket {
  readyState = 1;
  sent: string[] = [];
  location = "";
  closedByClient = false;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, cb: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  send(data: string): void {
    if (this.readyState !== 1) {
      throw new Error("FakeSocket send on closed socket");
    }
    this.sent.push(String(data));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedByClient = true;
    this.emit("close", {});
    this.emit("error", {});
  }

  emit(type: string, event: unknown): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb(event);
    }
  }

  recv(frame: unknown): void {
    const data = typeof frame === "string" ? frame : JSON.stringify(frame);
    this.emit("message", { data });
  }

  serverClose(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {});
  }

  frames(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const raw of this.sent) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>);
        }
      } catch {
        // ignore non-JSON
      }
    }
    return out;
  }
}

class FakeTransport implements ClientMcpTransport {
  sockets: FakeSocket[] = [];
  mintCalls: string[] = [];
  connectCalls: Array<{ location: string; ticket: string }> = [];
  failMint: Error | null = null;
  failConnect: Error | null = null;
  private ticketCounter = 0;

  async mintTicket(location: string): Promise<{ ticket: string; expires_in?: number }> {
    this.mintCalls.push(location);
    if (this.failMint) throw this.failMint;
    this.ticketCounter += 1;
    return { ticket: `tkt-m22-${this.ticketCounter}`, expires_in: 60 };
  }

  connect(location: string, ticket: string): { ws: WebSocket; opened: Promise<void> } {
    this.connectCalls.push({ location, ticket });
    if (this.failConnect) throw this.failConnect;
    const ws = new FakeSocket();
    ws.location = location;
    this.sockets.push(ws);
    return { ws: ws as unknown as WebSocket, opened: Promise.resolve() };
  }
}

/* ------------------------------- fake client ------------------------------ */

class FakeClientM22 {
  openApiPaths = new Set(FULL_PATHS);
  failOpenApi = false;
  prompts: Array<{ sessionId: string; text: string; delivery?: string }> = [];
  synthetics: Array<{ sessionId: string; text: string; description?: string }> = [];
  contracts: Array<{ sessionId: string; key: string; value: string }> = [];
  interrupted: string[] = [];
  deleted: string[] = [];
  replies: Array<{ sessionId: string; id: string; decision: string }> = [];
  pendingPerms: Array<Record<string, unknown>> = [];
  active = new Set<string>();
  sessions = new Map<string, { directory?: string; parentID?: string }>();
  outcomes = new Map<string, "succeeded" | "failed" | "interrupted">();

  async fetchOpenApiPaths(): Promise<Set<string>> {
    if (this.failOpenApi) throw new Error("openapi unavailable");
    return new Set(this.openApiPaths);
  }

  async createSession(input: {
    directory: string;
    permissions: unknown[];
    taskId: string;
  }): Promise<SessionInfo> {
    const id = `ses-${input.taskId}`;
    this.sessions.set(id, { directory: input.directory });
    return {
      id,
      projectID: "proj",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      location: { directory: input.directory },
    } as SessionInfo;
  }

  registerChild(parentId: string, childId: string, directory?: string): string {
    this.sessions.set(childId, {
      ...(directory !== undefined ? { directory } : {}),
      parentID: parentId,
    });
    return childId;
  }

  async setContractInstruction(sessionId: string, key: string, value: string): Promise<void> {
    this.contracts.push({ sessionId, key, value });
  }

  async injectSynthetic(sessionId: string, text: string, description?: string): Promise<void> {
    this.synthetics.push({ sessionId, text, description });
  }

  async prompt(sessionId: string, text: string, delivery?: string): Promise<void> {
    this.prompts.push({ sessionId, text, delivery });
  }

  async replyPermission(sessionId: string, id: string, decision: string): Promise<void> {
    this.replies.push({ sessionId, id, decision });
    this.pendingPerms = this.pendingPerms.filter((p) => p.id !== id);
  }

  async replyForm(): Promise<void> {}
  async cancelForm(): Promise<void> {}

  async interrupt(sessionId: string): Promise<void> {
    this.interrupted.push(sessionId);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this.deleted.push(sessionId);
    return true;
  }

  async listActive(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const sid of this.active) out[sid] = {};
    return out;
  }

  async listRunningShells(): Promise<unknown[]> {
    return [];
  }

  async listPendingPermissions(sessionId: string): Promise<unknown[]> {
    return this.pendingPerms.filter((p) => p.sessionID === sessionId);
  }

  async listPendingForms(): Promise<unknown[]> {
    return [];
  }

  async listChildSessions(rootSessionId: string): Promise<Array<{ id: string }>> {
    const out: Array<{ id: string }> = [];
    for (const [id, info] of this.sessions) {
      if (info.parentID === rootSessionId) out.push({ id });
    }
    return out;
  }

  async getSession(sessionId: string): Promise<SessionInfo> {
    const info = this.sessions.get(sessionId);
    if (!info) {
      throw new Error(`Session ${sessionId} not found (404)`);
    }
    const outcome = this.outcomes.get(sessionId);
    return {
      id: sessionId,
      projectID: "proj",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      ...(info.parentID ? { parentID: info.parentID } : {}),
      ...(outcome ? { outcome } : {}),
      ...(info.directory !== undefined ? { location: { directory: info.directory } } : {}),
    } as SessionInfo;
  }

  async listRecentMessagesDesc(): Promise<unknown[]> {
    return [];
  }

  async listMessagesAsc(): Promise<unknown[]> {
    return [];
  }

  async computeUsageTree(): Promise<unknown> {
    return {
      tokens_tree: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 },
      cost_usd_tree: 0,
      session_count: 1,
    };
  }

  async *openEventStream(signal: AbortSignal): AsyncGenerator<unknown> {
    yield { type: "server.connected", data: {} };
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  async close(): Promise<void> {}
}

function asClient(fake: FakeClientM22): OpenCodeClient {
  return fake as unknown as OpenCodeClient;
}

function readStateJson(root: string, taskId: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(root, ".ai", "opencode-offload", "tasks", taskId, "state.json"), "utf8"),
  ) as Record<string, unknown>;
}

function readEventsJsonl(root: string, taskId: string): Array<Record<string, unknown>> {
  const file = path.join(root, ".ai", "opencode-offload", "tasks", taskId, "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/* --------------------------- client-mcp wire helpers ---------------------- */

async function initializeFakeSocket(
  ws: FakeSocket,
): Promise<{ instructions: string; tools: Array<{ name: string }> }> {
  ws.recv({
    jsonrpc: "2.0",
    id: 100,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "opencode", version: "2.5.1" },
    },
  });
  let frame = await waitFrame(ws, 100);
  const result = frame.result as {
    protocolVersion?: string;
    capabilities?: Record<string, unknown>;
    serverInfo?: { name?: string };
    instructions?: string;
  };
  assert.equal(result.protocolVersion, "2025-11-25");
  assert.equal(result.serverInfo?.name, "agy-bridge");
  assert.ok(result.instructions && result.instructions.includes('tools["agy-bridge"].'));
  assert.ok(result.instructions.includes("bridge_read_blackboard"));
  assert.ok(result.instructions.includes("bridge_report_checkpoint"));
  assert.ok(result.instructions.includes("bridge_ask_orchestrator"));
  assert.ok(/untrusted/i.test(result.instructions));
  assert.ok(result.instructions.includes(CLIENT_MCP_INSTRUCTIONS));
  ws.recv({ jsonrpc: "2.0", method: "notifications/initialized" });
  ws.recv({ jsonrpc: "2.0", id: 101, method: "tools/list" });
  frame = await waitFrame(ws, 101);
  const tools = ((frame.result as { tools?: Array<{ name: string }> })?.tools ?? []);
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [...CLIENT_MCP_TOOL_NAMES].sort(),
  );
  assert.equal(CLIENT_MCP_TOOL_DEFINITIONS.length, 3);
  ws.recv({ jsonrpc: "2.0", id: 102, method: "ping" });
  frame = await waitFrame(ws, 102);
  assert.deepEqual(frame.result, {});
  return { instructions: result.instructions!, tools };
}

async function waitFrame(
  ws: FakeSocket,
  id: number | string,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  const found = await waitFor(
    () => ws.frames().some((f) => f.id === id),
    timeoutMs,
    10,
  );
  assert.ok(found, `expected response frame id=${String(id)}; sent=${JSON.stringify(ws.frames()).slice(0, 800)}`);
  return ws.frames().find((f) => f.id === id)!;
}

async function callToolViaSocket(
  ws: FakeSocket,
  id: number,
  name: string,
  args: Record<string, unknown>,
  sessionId?: string,
): Promise<{
  frame: Record<string, unknown>;
  isError: boolean;
  payload: Record<string, unknown>;
  elapsedMs: number;
}> {
  const started = Date.now();
  ws.recv({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      ...(sessionId !== undefined
        ? { _meta: { "ai.opencode/sessionID": sessionId, progressToken: id } }
        : {}),
    },
  });
  const frame = await waitFrame(ws, id, 10_000);
  const elapsedMs = Date.now() - started;
  const result = (frame.result ?? {}) as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = result.content?.[0]?.text ?? "{}";
  return {
    frame,
    isError: result.isError === true,
    payload: JSON.parse(text) as Record<string, unknown>,
    elapsedMs,
  };
}

function openSocketFor(transport: FakeTransport, location: string): FakeSocket {
  const matches = transport.sockets.filter(
    (s) => s.readyState === 1 && canonical(s.location) === canonical(location),
  );
  assert.ok(matches.length > 0, `no open client-mcp socket for ${location}`);
  return matches[matches.length - 1]!;
}

async function waitForAttached(
  manager: ClientMcpManager | null,
  location: string,
  timeoutMs = 3000,
): Promise<void> {
  assert.ok(manager, "client-mcp manager must be configured");
  const expected = canonical(location);
  const ok = await waitFor(() => {
    const snap = manager.getLocationSnapshot(expected);
    return Boolean(snap?.attached);
  }, timeoutMs);
  assert.ok(ok, `expected attached client-mcp location ${expected}: ${JSON.stringify(manager.listLocations())}`);
}

/* ----------------------------- policy unit -------------------------------- */

function evaluateRules(rules: PermissionRule[], action: string, resource: string): string {
  let effect = "ask";
  for (const rule of rules) {
    if (
      (rule.action === "*" || rule.action === action || globMatches(rule.action, action)) &&
      (rule.resource === "*" || rule.resource === resource || globMatches(rule.resource, resource))
    ) {
      effect = rule.effect;
    }
  }
  return effect;
}

async function unitPolicyPermissions(): Promise<void> {
  // B1: live OpenCode v2.5.1 checks `agy-bridge_<tool>` actions with resource
  // `*` for Code Mode agy-bridge calls; readonly mode also needs `execute`
  // allowed so the Code Mode tool is exposed. Everything else stays locked.
  for (const isolation of ["readonly", "worktree"] as const) {
    const rules = compilePermissions({ isolation });
    for (const action of AGY_BRIDGE_MCP_PERMISSION_ACTIONS) {
      assert.equal(
        evaluateRules(rules, action, "*"),
        "allow",
        `${isolation} must allow narrow agy-bridge action ${action}`,
      );
    }
    for (const unrelated of ["other-server_tool", "mcp_other", "agy-bridge-other_tool"]) {
      assert.notEqual(
        evaluateRules(rules, unrelated, "*"),
        "allow",
        `${isolation} must not allow unrelated MCP action ${unrelated}`,
      );
    }
    assert.equal(evaluateRules(rules, "read", ".env"), "deny");
    assert.equal(evaluateRules(rules, "read", "sub/.env.local"), "deny");
    assert.equal(evaluateRules(rules, "read", "secret.pem"), "deny");
    assert.equal(evaluateRules(rules, "edit", ".env"), "deny");
    assert.equal(evaluateRules(rules, "write", "secret.pem"), "deny");
  }

  const readonlyRules = compilePermissions({ isolation: "readonly" });
  assert.equal(evaluateRules(readonlyRules, CODE_MODE_EXECUTE_PERMISSION_ACTION, "*"), "allow");
  assert.equal(evaluateRules(readonlyRules, "shell", "ls"), "deny");
  assert.equal(evaluateRules(readonlyRules, "edit", "src/a.ts"), "deny");
  assert.equal(evaluateRules(readonlyRules, "write", "src/a.ts"), "deny");
  assert.equal(evaluateRules(readonlyRules, "patch", "package.json"), "deny");

  const worktreeRules = compilePermissions({ isolation: "worktree" });
  assert.equal(evaluateRules(worktreeRules, "shell", "ls"), "ask");
  assert.equal(evaluateRules(worktreeRules, "edit", "src/a.ts"), "allow");
  assert.equal(evaluateRules(worktreeRules, "edit", "package.json"), "ask");
  assert.equal(evaluateRules(worktreeRules, "write", "package.json"), "ask");

  console.log(JSON.stringify({
    step: "m2-2-policy-permissions",
    agy_actions: AGY_BRIDGE_MCP_PERMISSION_ACTIONS.length,
  }));
}

/* ------------------------------ blackboard unit --------------------------- */

async function unitBlackboardConfinement(): Promise<void> {
  const invalidKeys = [".", "..", ".hidden", "a/../b", "../secret", "a/b", "a\\b", "bad\0key", "", "-lead", "a..b"];
  for (const key of invalidKeys) {
    assert.throws(
      () => validateBlackboardKey(key),
      (err: unknown) => err instanceof BlackboardError && err.code === "invalid_key",
      `key ${JSON.stringify(key)} must be rejected as invalid_key`,
    );
  }
  assert.equal(validateBlackboardKey("Valid.Key-1_ok"), "Valid.Key-1_ok");

  // Symlinked .ai directory.
  {
    const repo = await makeTempRepo("oc-m22bbai-", { "README.md": "ai\n" });
    const outside = makeTempDir("oc-m22bbai-out-");
    fs.mkdirSync(path.join(outside, "blackboard"), { recursive: true });
    fs.writeFileSync(path.join(outside, "blackboard", "notes.md"), "OUTSIDE\n", "utf8");
    fs.symlinkSync(outside, path.join(repo, ".ai"));
    await assert.rejects(
      () => readBlackboardSlice(repo, "notes"),
      (err: unknown) => err instanceof BlackboardError && err.code === "confinement",
    );
  }

  // Symlinked .ai/blackboard directory.
  {
    const repo = await makeTempRepo("oc-m22bbdir-", { "README.md": "bb\n" });
    const outside = makeTempDir("oc-m22bbdir-out-");
    fs.writeFileSync(path.join(outside, "notes.md"), "OUTSIDE_DIR\n", "utf8");
    fs.mkdirSync(path.join(repo, ".ai"), { recursive: true });
    fs.symlinkSync(outside, path.join(repo, ".ai", "blackboard"));
    await assert.rejects(
      () => readBlackboardSlice(repo, "notes"),
      (err: unknown) => err instanceof BlackboardError && err.code === "confinement",
    );
  }

  // File symlink inside a real blackboard dir.
  {
    const repo = await makeTempRepo("oc-m22bbfile-", { "README.md": "file\n" });
    const outside = makeTempDir("oc-m22bbfile-out-");
    const outsideFile = path.join(outside, "secret.md");
    fs.writeFileSync(outsideFile, "OUTSIDE_FILE\n", "utf8");
    fs.mkdirSync(path.join(repo, ".ai", "blackboard"), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(repo, ".ai", "blackboard", "link.md"));
    await assert.rejects(
      () => readBlackboardSlice(repo, "link"),
      (err: unknown) => err instanceof BlackboardError && err.code === "confinement",
    );
  }

  // Missing file and missing .ai are not_found (and never create .ai).
  {
    const repo = await makeTempRepo("oc-m22bbmiss-", { "README.md": "miss\n" });
    await assert.rejects(
      () => readBlackboardSlice(repo, "missing"),
      (err: unknown) => err instanceof BlackboardError && err.code === "not_found",
    );
    assert.equal(fs.existsSync(path.join(repo, ".ai")), false, "blackboard read must never create .ai");
  }

  // Pre-slice redaction: a secret straddling the slice boundary never leaks
  // (NB2: assert zero secret-prefix leakage too, including at the 64k boundary).
  {
    const repo = await makeTempRepo("oc-m22bbred-", { "README.md": "red\n" });
    const token = `m22PreSliceToken${RUN_SUFFIX}XYZ`;
    const known = `m22KnownSecret${RUN_SUFFIX}QQQ`;
    registerKnownSecret(known);
    const content = `${"P".repeat(480)} Authorization: Bearer ${token} ${known} ${"Q".repeat(200)}\n`;
    fs.mkdirSync(path.join(repo, ".ai", "blackboard"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".ai", "blackboard", "secrets.md"), content, "utf8");
    const slices = await Promise.all(
      [460, 495, 510, 530].map((offset) => readBlackboardSlice(repo, "secrets", { offset, limit: 90 })),
    );
    for (const slice of slices) {
      assert.ok(!slice.content.includes(token), `token leaked across slice: ${slice.content}`);
      assert.ok(!slice.content.includes(known), `known secret leaked across slice: ${slice.content}`);
      for (const secret of [token, known]) {
        for (let len = 6; len <= secret.length; len += 1) {
          assert.ok(
            !slice.content.includes(secret.slice(0, len)),
            `secret prefix (${len}) leaked across slice: ${slice.content}`,
          );
        }
      }
    }
    assert.ok(slices[0]!.content.includes("[REDACTED]"), "expected redaction marker in slice");
    assert.equal(slices[0]!.untrusted, true);

    // 64k pagination boundary: secret straddles the 64,000-character slice edge.
    const boundaryToken = `m22BoundaryToken${RUN_SUFFIX}XYZ`;
    const boundaryKnown = `m22BoundaryKnown${RUN_SUFFIX}QQQ`;
    registerKnownSecret(boundaryKnown);
    const boundaryContent = `${"B".repeat(64_000 - 18)} Authorization: Bearer ${boundaryToken} ${boundaryKnown} ${"C".repeat(500)}\n`;
    fs.writeFileSync(
      path.join(repo, ".ai", "blackboard", "boundary.md"),
      boundaryContent,
      "utf8",
    );
    const firstPage = await readBlackboardSlice(repo, "boundary", { offset: 0, limit: 64_000 });
    const secondPage = await readBlackboardSlice(repo, "boundary", {
      offset: firstPage.next_offset ?? 64_000,
      limit: 64_000,
    });
    const boundarySlices = [
      firstPage,
      secondPage,
      ...(await Promise.all(
        [63_920, 63_980, 64_040, 64_100].map((offset) =>
          readBlackboardSlice(repo, "boundary", { offset, limit: 120 }),
        ),
      )),
    ];
    for (const slice of boundarySlices) {
      assert.ok(!slice.content.includes(boundaryToken), "boundary token leaked");
      assert.ok(!slice.content.includes(boundaryKnown), "boundary known secret leaked");
      for (const secret of [boundaryToken, boundaryKnown]) {
        for (let len = 6; len <= secret.length; len += 1) {
          assert.ok(
            !slice.content.includes(secret.slice(0, len)),
            `boundary secret prefix (${len}) leaked across slice`,
          );
        }
      }
    }
    assert.ok(
      firstPage.content.includes("[REDACTED]") || secondPage.content.includes("[REDACTED]"),
      "expected redaction marker at 64k boundary pagination",
    );
  }

  // 1 MiB raw cap and 2 MiB post-JSON cap.
  {
    const repo = await makeTempRepo("oc-m22bbcaps-", { "README.md": "caps\n" });
    fs.mkdirSync(path.join(repo, ".ai", "blackboard"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".ai", "blackboard", "big.md"),
      "a".repeat(1024 * 1024 + 50_000),
      "utf8",
    );
    const full = await readBlackboardFull(repo, "big");
    assert.equal(full.truncated, true);
    assert.ok(full.text.includes("[truncated for MCP resource read"));
    const slice = await readBlackboardSlice(repo, "big", { offset: 0, limit: 100 });
    assert.equal(slice.truncated, true);
    assert.equal(slice.content.length, 100);

    // NB3: 1 MiB of quote characters escapes to >2,097,152 JSON bytes, so the
    // post-JSON cap must actually trigger and append the truncation notice.
    fs.writeFileSync(
      path.join(repo, ".ai", "blackboard", "quotes.md"),
      '"'.repeat(1024 * 1024 + 1024),
      "utf8",
    );
    const quoted = await readBlackboardFull(repo, "quotes");
    assert.equal(quoted.truncated, true, "post-JSON cap must mark the result truncated");
    assert.ok(
      quoted.text.includes(BLACKBOARD_TRUNCATION_NOTICE.trim()),
      `expected post-JSON truncation marker in ${JSON.stringify(quoted.text.slice(-160))}`,
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(quoted.text), "utf8") <= BLACKBOARD_MAX_JSON_BYTES,
      "post-JSON byte cap must hold",
    );
  }

  // Sibling worktree resolves main .ai/blackboard/<key>.md with zero .ai residue.
  {
    const repo = await makeTempRepo("oc-m22bbwt-", { "README.md": "wt\n" });
    fs.mkdirSync(path.join(repo, ".ai", "blackboard"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".ai", "blackboard", "plan.md"), "M22_MAIN_BLACKBOARD_CANARY\n", "utf8");
    const fake = new FakeClientM22();
    const transport = new FakeTransport();
    const tm = new TaskManager(repo, asClient(fake), {
      clientMcpTransport: transport,
      maxParallel: 5,
    });
    const taskId = `oc-m22bbwt${RUN_SUFFIX}`;
    try {
      await tm.startTask({
        goal: "sibling worktree blackboard read",
        workspace: repo,
        isolation: "worktree",
        task_id: taskId,
      });
      const state = readStateJson(repo, taskId);
      const workingDir = String(state.working_dir);
      assert.notEqual(canonical(workingDir), canonical(repo), "worktree must differ from main checkout");
      assert.equal(fs.existsSync(path.join(workingDir, ".ai")), false, "worktree must have zero .ai residue");
      assert.equal(transport.sockets.length, 1);
      const ws = transport.sockets[0]!;
      await initializeFakeSocket(ws);
      const rootSession = `ses-${taskId}`;
      const res = await callToolViaSocket(ws, 200, "bridge_read_blackboard", { key: "plan" }, rootSession);
      assert.equal(res.isError, false, JSON.stringify(res.payload));
      assert.equal(res.payload.content, "M22_MAIN_BLACKBOARD_CANARY\n");
      assert.equal(res.payload.untrusted, true);
      assert.equal(fs.existsSync(path.join(workingDir, ".ai")), false, "worktree must still have zero .ai residue");
      assert.equal(await resolveCanonicalMainCheckoutRoot(workingDir), canonical(repo));
      await tm.cancelTask(taskId, true);
      await tm.cleanupTask(taskId, true);
    } finally {
      await tm.shutdown().catch(() => undefined);
    }
  }

  console.log(JSON.stringify({ step: "m2-2-blackboard-confinement", invalid_keys: invalidKeys.length }));
}

/* ------------------------- daemon blackboard resources -------------------- */

async function unitBlackboardResources(): Promise<void> {
  assert.equal(RESOURCE_TEMPLATES.length, 7);
  const bbTemplate = RESOURCE_TEMPLATES.find(
    (t) => t.uriTemplate === "opencode://blackboard/{key}",
  );
  assert.ok(bbTemplate, "7th resource template opencode://blackboard/{key} missing");
  assert.equal(bbTemplate?.mimeType, "text/markdown");

  const repoA = await makeTempRepo("oc-m22resa-", { "README.md": "a\n" });
  const repoB = await makeTempRepo("oc-m22resb-", { "README.md": "b\n" });
  fs.mkdirSync(path.join(repoA, ".ai", "blackboard"), { recursive: true });
  fs.mkdirSync(path.join(repoB, ".ai", "blackboard"), { recursive: true });
  fs.writeFileSync(path.join(repoA, ".ai", "blackboard", "shared.md"), "A_SHARED_CONTENT\n", "utf8");
  fs.writeFileSync(path.join(repoA, ".ai", "blackboard", "only_a.md"), "ONLY_A_CONTENT\n", "utf8");
  fs.writeFileSync(path.join(repoB, ".ai", "blackboard", "shared.md"), "B_SHARED_CONTENT\n", "utf8");
  const stateDir = makeTempDir("oc-m22res-st-");
  const daemon = new BridgeDaemon({
    stateDir,
    defaultWorkspace: repoA,
    client: asClient(new FakeClientM22()),
    clientMcpTransport: null,
  });
  try {
    const readFn = (
      daemon as unknown as {
        handleResourcesRead(
          params: Record<string, unknown>,
          ctx: { callerWorkspace?: string; callerConversationId?: string },
        ): Promise<Record<string, unknown>>;
      }
    ).handleResourcesRead.bind(daemon);
    const resA = await readFn(
      { uri: "opencode://blackboard/shared" },
      { callerWorkspace: repoA, callerConversationId: "c-a" },
    );
    const contentsA = resA.contents as Array<{ uri: string; mimeType: string; text: string }>;
    assert.equal(contentsA[0]!.mimeType, "text/markdown");
    assert.equal(contentsA[0]!.uri, "opencode://blackboard/shared");
    assert.equal(contentsA[0]!.text, "A_SHARED_CONTENT\n");
    const direct = await readBlackboardFull(repoA, "shared");
    assert.equal(contentsA[0]!.text, direct.text, "northbound resource matches bridge_read_blackboard parity");

    const resB = await readFn(
      { uri: "opencode://blackboard/shared" },
      { callerWorkspace: repoB, callerConversationId: "c-b" },
    );
    assert.equal(
      (resB.contents as Array<{ text: string }>)[0]!.text,
      "B_SHARED_CONTENT\n",
      "workspace B must read its own blackboard, never workspace A",
    );
    await assert.rejects(
      () =>
        readFn(
          { uri: "opencode://blackboard/only_a" },
          { callerWorkspace: repoB, callerConversationId: "c-b" },
        ),
      (err: unknown) => err instanceof RpcError && err.code === -32002,
    );
    for (const badUri of [
      "opencode://blackboard/..",
      "opencode://blackboard/.",
      "opencode://blackboard/.hidden",
      "opencode://blackboard/a%2fb",
      "opencode://blackboard/a/b",
    ]) {
      await assert.rejects(
        () => readFn({ uri: badUri }, { callerWorkspace: repoA, callerConversationId: "c-a" }),
        (err: unknown) => err instanceof RpcError && err.code === -32602,
        `invalid blackboard URI must reject -32602: ${badUri}`,
      );
    }
    // Symlink confinement surfaces fail-closed northbound too.
    fs.symlinkSync(path.join(repoA, "README.md"), path.join(repoA, ".ai", "blackboard", "sym.md"));
    await assert.rejects(
      () =>
        readFn(
          { uri: "opencode://blackboard/sym" },
          { callerWorkspace: repoA, callerConversationId: "c-a" },
        ),
      (err: unknown) => err instanceof RpcError && err.code === -32002,
    );
  } finally {
    await daemon.shutdown().catch(() => undefined);
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  console.log(JSON.stringify({ step: "m2-2-blackboard-resources", templates: RESOURCE_TEMPLATES.length }));
}

/* ------------------ client-mcp protocol, refcount & routing --------------- */

async function unitClientMcpProtocolAndRouting(): Promise<void> {
  const repoA = await makeTempRepo("oc-m22prota-", { "README.md": "proto a\n" });
  const repoB = await makeTempRepo("oc-m22protb-", { "README.md": "proto b\n" });
  fs.mkdirSync(path.join(repoA, ".ai", "blackboard"), { recursive: true });
  fs.writeFileSync(path.join(repoA, ".ai", "blackboard", "plan.md"), "PROTO_PLAN_CANARY\n", "utf8");

  const fake = new FakeClientM22();
  const transport = new FakeTransport();
  const tm = new TaskManager(repoA, asClient(fake), {
    clientMcpTransport: transport,
    maxParallel: 10,
  });
  const idA1 = `oc-m22pa1${RUN_SUFFIX}`;
  const idA2 = `oc-m22pa2${RUN_SUFFIX}`;
  const idB = `oc-m22pb1${RUN_SUFFIX}`;
  try {
    // 2 tasks same Location -> 1 WS.
    await tm.startTask({ goal: "task a1", workspace: repoA, isolation: "readonly", task_id: idA1 });
    await tm.startTask({ goal: "task a2", workspace: repoA, isolation: "readonly", task_id: idA2 });
    assert.equal(transport.connectCalls.length, 1, "2 tasks same Location must share 1 WS");
    assert.equal(transport.mintCalls.length, 1);
    const manager = tm.getClientMcpManager();
    assert.ok(manager);
    const snapA = manager!.getLocationSnapshot(repoA);
    assert.equal(snapA?.ref_count, 2);
    assert.equal(snapA?.attached, true);
    assert.deepEqual(new Set(snapA?.holders ?? []), new Set([idA1, idA2]));

    const wsA = transport.sockets[0]!;
    assert.equal(canonical(wsA.location), canonical(repoA));
    const init = await initializeFakeSocket(wsA);
    assert.ok(init.instructions.includes('tools["agy-bridge"].'));
    assert.equal(init.tools.length, 3);

    // 2 Locations -> 2 WSs.
    await tm.startTask({ goal: "task b1", workspace: repoB, isolation: "readonly", task_id: idB });
    assert.equal(transport.connectCalls.length, 2, "2 Locations must open 2 WSs");
    assert.equal(manager!.listLocations().length, 2);
    const wsB = transport.sockets[1]!;
    assert.equal(canonical(wsB.location), canonical(repoB));
    await initializeFakeSocket(wsB);

    const rootA1 = `ses-${idA1}`;
    const rootA2 = `ses-${idA2}`;
    const rootB = `ses-${idB}`;

    // Missing _meta -> fail-closed tool error.
    const missingMeta = await callToolViaSocket(wsA, 300, "bridge_report_checkpoint", {
      name: "no-meta",
      summary: "should fail",
    });
    assert.equal(missingMeta.isError, true);
    assert.match(String(missingMeta.payload.error), /ai\.opencode\/sessionID|Missing/i);

    // Unknown session -> fail-closed.
    const unknown = await callToolViaSocket(
      wsA,
      301,
      "bridge_report_checkpoint",
      { name: "unknown", summary: "nope" },
      "ses-unknown-m22",
    );
    assert.equal(unknown.isError, true);
    assert.match(String(unknown.payload.error), /Unknown|cross-workspace/i);

    // Cross-workspace: wsA must reject repoB's session.
    const cross = await callToolViaSocket(
      wsA,
      302,
      "bridge_report_checkpoint",
      { name: "cross", summary: "nope" },
      rootB,
    );
    assert.equal(cross.isError, true);
    assert.match(String(cross.payload.error), /Unknown|cross-workspace/i);
    const crossB = await callToolViaSocket(
      wsB,
      303,
      "bridge_report_checkpoint",
      { name: "cross", summary: "nope" },
      rootA1,
    );
    assert.equal(crossB.isError, true);

    // Root session routes to owning task: blackboard read.
    const bb = await callToolViaSocket(wsA, 310, "bridge_read_blackboard", { key: "plan" }, rootA2);
    assert.equal(bb.isError, false, JSON.stringify(bb.payload));
    assert.equal(bb.payload.content, "PROTO_PLAN_CANARY\n");
    assert.equal(bb.payload.untrusted, true);

    // Child session parentID routing.
    const childId = fake.registerChild(rootA1, "ses-m22-child-a1", repoA);
    const childCp = await callToolViaSocket(
      wsA,
      311,
      "bridge_report_checkpoint",
      { name: "child-cp", summary: "from child session" },
      childId,
    );
    assert.equal(childCp.isError, false, JSON.stringify(childCp.payload));
    assert.equal(childCp.payload.recorded, true);
    assert.equal(childCp.payload.woke, false);
    const stateA1 = readStateJson(repoA, idA1);
    assert.ok((stateA1.session_ids as string[]).includes(childId), "child session must be appended to task tree");
    assert.ok(
      (stateA1.checkpoints as Array<Record<string, unknown>>).some((c) => c.name === "child-cp"),
      "checkpoint must persist on task state",
    );

    // NB7: child-session routing fails closed if getSession omits location.directory.
    const noDirectoryChild = fake.registerChild(rootA1, "ses-m22-child-nodir", undefined);
    const noDirectoryRes = await callToolViaSocket(
      wsA,
      313,
      "bridge_report_checkpoint",
      { name: "nodir", summary: "must reject" },
      noDirectoryChild,
    );
    assert.equal(noDirectoryRes.isError, true, "child session without location.directory must fail closed");
    assert.match(String(noDirectoryRes.payload.error), /Unknown|cross-workspace/i);

    // Unknown tool name is rejected.
    const unknownTool = await callToolViaSocket(wsA, 312, "bridge_does_not_exist", {}, rootA1);
    assert.equal(unknownTool.isError, true);

    // Refcount release: cancelling one task keeps WS; cancelling the other detaches cleanly.
    await tm.cancelTask(idA1);
    assert.equal(manager!.getLocationSnapshot(repoA)?.ref_count, 1);
    assert.equal(manager!.getLocationSnapshot(repoA)?.attached, true);
    assert.equal(wsA.readyState, 1, "WS stays attached while a second holder remains");
    await tm.cancelTask(idA2);
    assert.equal(manager!.getLocationSnapshot(repoA), null, "refcount 0 must detach Location");
    assert.equal(wsA.readyState, 3, "WS must be closed when refcount hits 0");
    assert.equal(wsA.closedByClient, true);

    // Reconnect on WS close with fresh ticket (simulated opencode service restart).
    await tm.cancelTask(idB);
    const idB2 = `oc-m22pb2${RUN_SUFFIX}`;
    await tm.startTask({ goal: "task b2", workspace: repoB, isolation: "readonly", task_id: idB2 });
    const socketsBefore = transport.sockets.length;
    assert.equal(socketsBefore, 3);
    const wsB2 = transport.sockets[2]!;
    const mintsBefore = transport.mintCalls.length;
    wsB2.serverClose();
    const reattached = await waitFor(() => {
      const snap = manager!.getLocationSnapshot(repoB);
      return Boolean(snap?.attached) && transport.sockets.length === socketsBefore + 1;
    }, 3000);
    assert.ok(reattached, "WS close must trigger reconnect + re-attach");
    assert.ok(transport.mintCalls.length > mintsBefore, "reconnect must renew the single-use ticket");
    await initializeFakeSocket(transport.sockets[socketsBefore]!);
    await tm.cancelTask(idB2);
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-2-client-mcp-protocol-routing" }));
}

/* ---------------------- client-mcp lease/resilience ----------------------- */

async function unitClientMcpLeaseResilience(): Promise<void> {
  // B3 regression: a new acquire during an in-flight release must cancel the
  // stale closeWhenIdle flag so the tool-call finally block cannot kill the
  // new lease's WebSocket.
  {
    const location = makeTempDir("oc-m22b3-");
    const transport = new FakeTransport();
    let releaseTool!: (value: unknown) => void;
    let markToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    const manager = new ClientMcpManager({
      transport,
      resolveSessionContext: (sessionId, loc) => ({
        session_id: sessionId,
        task_id: "task-b3",
        location: loc,
      }),
      callTool: () => {
        markToolStarted();
        return new Promise((resolve) => {
          releaseTool = resolve;
        });
      },
    });
    try {
      const first = await manager.acquire(location, "holder-1");
      assert.equal(first.attached, true);
      assert.equal(first.held, true);
      const ws = transport.sockets[0]!;
      await initializeFakeSocket(ws);
      const inFlight = callToolViaSocket(
        ws,
        900,
        "bridge_report_checkpoint",
        { name: "b3", summary: "in flight" },
        "ses-b3",
      );
      await toolStarted;
      manager.release(location, "holder-1");
      assert.equal(ws.readyState, 1, "in-flight release must keep WS open");
      assert.equal(manager.getLocationSnapshot(location)?.attached, true);
      const second = await manager.acquire(location, "holder-2");
      assert.equal(second.attached, true);
      assert.equal(second.held, true);
      releaseTool({ recorded: true });
      const res = await inFlight;
      assert.equal(res.isError, false, JSON.stringify(res.payload));
      assert.equal(ws.readyState, 1, "stale closeWhenIdle must not close new lease WS");
      assert.equal(ws.closedByClient, false);
      const snap = manager.getLocationSnapshot(location);
      assert.equal(snap?.attached, true);
      assert.equal(snap?.ref_count, 1);
      assert.deepEqual(snap?.holders, ["holder-2"]);
    } finally {
      await manager.shutdown().catch(() => undefined);
      fs.rmSync(location, { recursive: true, force: true });
    }
  }

  // B4/NB11: default bounded exponential backoff spans ~30-60s of retries.
  {
    assert.ok(
      CLIENT_MCP_DEFAULT_MAX_RECONNECT_ATTEMPTS >= 8,
      "default reconnect attempts must cover realistic service restarts",
    );
    let totalSpan = 0;
    for (
      let attempt = 1;
      attempt < CLIENT_MCP_DEFAULT_MAX_RECONNECT_ATTEMPTS;
      attempt += 1
    ) {
      totalSpan += Math.min(
        CLIENT_MCP_DEFAULT_RECONNECT_MAX_MS,
        CLIENT_MCP_DEFAULT_RECONNECT_BASE_MS * 2 ** attempt,
      );
    }
    assert.ok(
      totalSpan >= 30_000 && totalSpan <= 60_000,
      `default backoff span ${totalSpan}ms must be between 30s and 60s`,
    );
  }

  // B4/NB11: per-Location degradation isolation, transient service-restart
  // recovery with bounded backoff, and automatic clear on re-probe/attach.
  {
    const repoA = await makeTempRepo("oc-m22b4a-", { "README.md": "b4 a\n" });
    const repoB = await makeTempRepo("oc-m22b4b-", { "README.md": "b4 b\n" });
    const fake = new FakeClientM22();
    const transport = new FakeTransport();
    const tm = new TaskManager(repoA, asClient(fake), {
      clientMcpTransport: transport,
      maxParallel: 10,
      clientMcpReconnectBaseMs: 10,
      clientMcpReconnectMaxMs: 40,
      clientMcpMaxReconnectAttempts: 4,
    });
    const idA = `oc-m22b4a${RUN_SUFFIX}`;
    const idB = `oc-m22b4b${RUN_SUFFIX}`;
    try {
      await tm.startTask({ goal: "b4 a", workspace: repoA, isolation: "readonly", task_id: idA });
      await tm.startTask({ goal: "b4 b", workspace: repoB, isolation: "readonly", task_id: idB });
      const manager = tm.getClientMcpManager();
      assert.ok(manager);
      assert.equal(transport.sockets.length, 2);
      const wsA = transport.sockets.find((s) => canonical(s.location) === canonical(repoA))!;
      const wsB = transport.sockets.find((s) => canonical(s.location) === canonical(repoB))!;

      const originalMint = transport.mintTicket.bind(transport);
      let attemptsA = 0;
      transport.mintTicket = async (loc: string) => {
        if (canonical(loc) === canonical(repoA)) {
          attemptsA += 1;
          if (attemptsA <= 2) {
            throw new Error("connect ECONNREFUSED 127.0.0.1:49374");
          }
        }
        return originalMint(loc);
      };
      wsA.serverClose();
      const recoveredTransient = await waitFor(() => {
        const snap = manager!.getLocationSnapshot(repoA);
        return Boolean(snap?.attached) && attemptsA >= 3;
      }, 3000);
      assert.ok(recoveredTransient, "bounded backoff must recover after transient restart");
      assert.equal(manager.isDegraded(), false);
      assert.equal(wsB.readyState, 1, "Location B must stay attached during A's reconnect");
      assert.equal(manager.getLocationSnapshot(repoB)?.degraded, false);
      transport.mintTicket = originalMint;

      // Permanent failure at Location A degrades only A; B stays healthy.
      transport.failMint = new Error(
        "POST /api/experimental/client-mcp/token failed (404): route not found",
      );
      const wsA2 = transport.sockets
        .filter((s) => canonical(s.location) === canonical(repoA))
        .at(-1)!;
      wsA2.serverClose();
      const degradedA = await waitFor(() => manager.isLocationDegraded(repoA), 3000);
      assert.ok(degradedA, "Location A must degrade on permanent 404 attach failure");
      assert.equal(manager.isLocationDegraded(repoB), false, "Location B must not inherit A's degradation");
      assert.equal(manager.getLocationSnapshot(repoB)?.attached, true);
      const statusB = await tm.getStatus(idB);
      assert.ok(
        !((statusB.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
        "healthy Location B task must not be marked caps_degraded client_mcp",
      );
      const statusA = await tm.getStatus(idA);
      assert.ok(
        ((statusA.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
        "degraded Location A task must report caps_degraded client_mcp",
      );
      assert.equal(statusA.conservative_mode, true);

      // Subsequent re-probe/attach succeeds and clears degraded state.
      transport.failMint = null;
      const recovered = await manager.acquire(repoA, idA);
      assert.equal(recovered.attached, true, "re-probe/attach must recover Location A");
      assert.equal(manager.isLocationDegraded(repoA), false);
      assert.equal(manager.isDegraded(), false);
      const statusAAfter = await tm.getStatus(idA);
      assert.ok(
        !((statusAAfter.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
        "recovered Location A task must clear caps_degraded client_mcp",
      );
    } finally {
      await tm.shutdown().catch(() => undefined);
    }
  }
  console.log(JSON.stringify({ step: "m2-2-client-mcp-lease-resilience" }));
}

/* ------------------------ wake_on checkpoint extension -------------------- */

async function unitWakeOnCheckpoints(): Promise<void> {
  const repo = await makeTempRepo("oc-m22wake-", { "README.md": "wake\n" });
  const fake = new FakeClientM22();
  const transport = new FakeTransport();
  const tm = new TaskManager(repo, asClient(fake), {
    clientMcpTransport: transport,
    maxParallel: 10,
  });
  const validationId = `oc-m22wakev${RUN_SUFFIX}`;
  const taskId = `oc-m22wake${RUN_SUFFIX}`;
  const continueId = `oc-m22wakec${RUN_SUFFIX}`;
  try {
    // Invalid wake_on values rejected on start/continue/TaskManager.
    for (const bad of [["checkpoint:Bad"], ["checkpoint:"], ["checkpoint:a/b"], ["budget_80pct"], ["bogus"]]) {
      await assert.rejects(
        () =>
          tm.startTask({
            goal: "bad wake",
            workspace: repo,
            isolation: "readonly",
            task_id: validationId,
            wake_on: bad,
          }),
        /wake_on|Invalid/i,
        `startTask must reject wake_on ${JSON.stringify(bad)}`,
      );
    }
    // NB8: cap wake_on array length (Set dedupe happens only inside the cap).
    const tooManyWakeOn = Array.from({ length: WAKE_ON_MAX_ITEMS + 1 }, () => "completed");
    await assert.rejects(
      () =>
        tm.startTask({
          goal: "too many wake entries",
          workspace: repo,
          isolation: "readonly",
          task_id: validationId,
          wake_on: tooManyWakeOn,
        }),
      /at most 32|wake_on/i,
      "startTask must reject wake_on arrays over 32 entries",
    );
    for (const tool of TOOL_DEFINITIONS) {
      const wakeOnSchema = (tool.inputSchema.properties as Record<string, Record<string, unknown>>)
        .wake_on;
      if (wakeOnSchema) {
        assert.equal(
          wakeOnSchema.maxItems,
          WAKE_ON_MAX_ITEMS,
          `${tool.name} wake_on schema must declare maxItems=${WAKE_ON_MAX_ITEMS}`,
        );
      }
    }
    const dedupeId = `oc-m22wakedup${RUN_SUFFIX}`;
    await tm.startTask({
      goal: "dedupe wake entries",
      workspace: repo,
      isolation: "readonly",
      task_id: dedupeId,
      wake_on: Array.from({ length: WAKE_ON_MAX_ITEMS }, () => "completed"),
    });
    assert.deepEqual(readStateJson(repo, dedupeId).wake_on, ["completed"]);
    await tm.continueTask(dedupeId, "dedupe continue", tooManyWakeOn).then(
      () => {
        throw new Error("continueTask must reject wake_on arrays over 32 entries");
      },
      (err: unknown) => {
        assert.match(String(err), /at most 32|wake_on/i);
      },
    );
    await tm.cancelTask(dedupeId);

    // Daemon boundary validation for wake_on on start/run.
    const daemonStateDir = makeTempDir("oc-m22waked-");
    const daemon = new BridgeDaemon({
      stateDir: daemonStateDir,
      defaultWorkspace: repo,
      client: asClient(fake),
      clientMcpTransport: transport,
    });
    try {
      const ctx = { callerWorkspace: repo, callerConversationId: "wake-conv" };
      for (const tool of ["opencode_start", "opencode_run"]) {
        await assert.rejects(
          () =>
            daemon.dispatchTool(
              tool,
              {
                goal: "bad daemon wake",
                workspace: repo,
                isolation: "readonly",
                task_id: `oc-m22dbad${tool.endsWith("run") ? "r" : "s"}${RUN_SUFFIX}`,
                wake_on: ["checkpoint:UPPER"],
              },
              ctx,
            ),
          /wake_on|Invalid/i,
        );
        await assert.rejects(
          () =>
            daemon.dispatchTool(
              tool,
              {
                goal: "non-array wake",
                workspace: repo,
                isolation: "readonly",
                wake_on: "completed",
              },
              ctx,
            ),
          /wake_on|array/i,
        );
        await assert.rejects(
          () =>
            daemon.dispatchTool(
              tool,
              {
                goal: "too many wake entries",
                workspace: repo,
                isolation: "readonly",
                task_id: `oc-m22dmany${tool.endsWith("run") ? "r" : "s"}${RUN_SUFFIX}`,
                wake_on: tooManyWakeOn,
              },
              ctx,
            ),
          /at most 32|wake_on/i,
        );
      }
      assert.equal(WAKE_ON_VALUES.length, 5);

      // opencode_run with checkpoint wake_on wakes only on matching checkpoint.
      const runId = `oc-m22wakerun${RUN_SUFFIX}`;
      const runPromise = daemon.dispatchTool(
        "opencode_run",
        {
          goal: "run with checkpoint wake",
          workspace: repo,
          isolation: "readonly",
          task_id: runId,
          wake_on: ["checkpoint:phase-1"],
        },
        ctx,
      );
      const started = await waitFor(
        () =>
          transport.sockets.some(
            (s) => s.readyState === 1 && canonical(s.location) === canonical(repo),
          ) && fake.prompts.some((p) => p.sessionId === `ses-${runId}`),
        3000,
      );
      assert.ok(started, "opencode_run must start task and attach WS");
      const runWs = openSocketFor(transport, repo);
      await initializeFakeSocket(runWs);
      const runSession = `ses-${runId}`;
      const nonMatching = await callToolViaSocket(
        runWs,
        400,
        "bridge_report_checkpoint",
        { name: "phase-2", summary: "non-matching checkpoint" },
        runSession,
      );
      assert.deepEqual(nonMatching.payload, { recorded: true, woke: false });
      const matching = await callToolViaSocket(
        runWs,
        401,
        "bridge_report_checkpoint",
        { name: "phase-1", summary: "matching checkpoint" },
        runSession,
      );
      assert.deepEqual(matching.payload, { recorded: true, woke: true });
      const runResult = await Promise.race([
        runPromise,
        sleep(3000).then(() => {
          throw new Error("opencode_run did not wake on checkpoint:phase-1");
        }),
      ]);
      const wakePayload = runResult.structuredContent ?? {};
      const cp = wakePayload.checkpoint as { name?: string; summary?: string; untrusted?: boolean };
      assert.equal(cp?.name, "phase-1");
      assert.equal(cp?.summary, "matching checkpoint");
      assert.equal(cp?.untrusted, true);
      const runState = readStateJson(repo, runId);
      assert.deepEqual(runState.wake_on, ["checkpoint:phase-1"]);

      // 300-char summary cap enforced (reject, never truncate) and invalid name rejected.
      const activeWs = openSocketFor(transport, repo);
      const overCap = await callToolViaSocket(
        activeWs,
        402,
        "bridge_report_checkpoint",
        { name: "phase-3", summary: "x".repeat(301) },
        runSession,
      );
      assert.equal(overCap.isError, true);
      assert.match(String(overCap.payload.error), /300|exceed/i);
      const badName = await callToolViaSocket(
        activeWs,
        403,
        "bridge_report_checkpoint",
        { name: "Bad/Name", summary: "ok" },
        runSession,
      );
      assert.equal(badName.isError, true);
      // NB9: cap enforcement happens again after redaction (redaction can expand
      // a short secret beyond the 300-char summary cap).
      const shortSecret = `S${RUN_SUFFIX.slice(0, 5)}`;
      registerKnownSecret(shortSecret);
      const postRedactionOverCap = `${shortSecret}${"y".repeat(300 - shortSecret.length)}`;
      const postRedactRes = await callToolViaSocket(
        activeWs,
        404,
        "bridge_report_checkpoint",
        { name: "post-redact", summary: postRedactionOverCap },
        runSession,
      );
      assert.equal(postRedactRes.isError, true, "post-redaction over-cap summary must be rejected");
      assert.match(String(postRedactRes.payload.error), /300|exceed/i);
      assert.ok(
        !(readStateJson(repo, runId).checkpoints as Array<Record<string, unknown>>).some(
          (c) => c.name === "post-redact",
        ),
        "post-redaction over-cap checkpoint must not be persisted",
      );

      // NB10: newlines/control chars in checkpoint summaries are sanitized in live-status.md.
      const sanitizedRes = await callToolViaSocket(
        activeWs,
        407,
        "bridge_report_checkpoint",
        { name: "sanitize", summary: "line1\n- status: spoofed\u0007\tline2" },
        runSession,
      );
      assert.equal(sanitizedRes.payload.recorded, true, JSON.stringify(sanitizedRes.payload));
      const liveStatus = fs.readFileSync(
        path.join(repo, ".ai", "opencode-offload", "tasks", runId, "live-status.md"),
        "utf8",
      );
      assert.ok(liveStatus.includes("Checkpoints (worker-reported, untrusted data)"));
      assert.ok(liveStatus.includes("phase-1"));
      assert.ok(liveStatus.includes("matching checkpoint"));
      assert.ok(!liveStatus.includes("x".repeat(301)));
      assert.ok(
        liveStatus.includes("sanitize: line1 - status: spoofed line2"),
        "checkpoint summary must be flattened to one line in live-status.md",
      );
      assert.ok(!liveStatus.includes("\u0007"), "control chars must not reach live-status.md");
      assert.ok(!liveStatus.includes("\n- status: spoofed"), "newline injection must be neutralized");
      const events = readEventsJsonl(repo, runId);
      assert.ok(events.some((e) => e.kind === "checkpoint.reported" && e.checkpoint_name === "phase-1"));
      await daemon.dispatchTool("opencode_cancel", { task_id: runId }, ctx);
    } finally {
      await daemon.shutdown().catch(() => undefined);
      try {
        fs.rmSync(daemonStateDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    // start + continue wake_on checkpoint behavior on TaskManager directly.
    await tm.startTask({
      goal: "wake start",
      workspace: repo,
      isolation: "readonly",
      task_id: taskId,
      wake_on: ["checkpoint:start-ok"],
    });
    const startState = readStateJson(repo, taskId);
    assert.deepEqual(startState.wake_on, ["checkpoint:start-ok"]);
    const ws = openSocketFor(transport, repo);
    await initializeFakeSocket(ws);
    const session = `ses-${taskId}`;
    const awaitPromise = tm.awaitTask(taskId, 5000);
    await sleep(20);
    const cpWake = await callToolViaSocket(
      ws,
      404,
      "bridge_report_checkpoint",
      { name: "start-ok", summary: "start wake" },
      session,
    );
    assert.equal(cpWake.payload.woke, true);
    const woken = await awaitPromise;
    assert.equal((woken.checkpoint as Record<string, unknown>)?.name, "start-ok");

    // continue with checkpoint wake_on (persisted and wakes).
    await tm.startTask({
      goal: "wake continue",
      workspace: repo,
      isolation: "readonly",
      task_id: continueId,
    });
    const cont = await tm.continueTask(continueId, "continue please", ["checkpoint:cont-ok"]);
    assert.deepEqual(cont.wake_on, ["checkpoint:cont-ok"]);
    assert.deepEqual(readStateJson(repo, continueId).wake_on, ["checkpoint:cont-ok"]);
    const contAwait = tm.awaitTask(continueId, 5000);
    await sleep(20);
    const contCp = await callToolViaSocket(
      ws,
      405,
      "bridge_report_checkpoint",
      { name: "cont-ok", summary: "continue wake" },
      `ses-${continueId}`,
    );
    assert.equal(contCp.payload.woke, true);
    const contWoken = await contAwait;
    assert.equal((contWoken.checkpoint as Record<string, unknown>)?.name, "cont-ok");
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-2-wake-on-checkpoints" }));
}

/* ------------------------------- ask tickets ------------------------------ */

async function unitAskTickets(): Promise<void> {
  const repo = await makeTempRepo("oc-m22ticket-", { "README.md": "ticket\n" });
  const fake = new FakeClientM22();
  const transport = new FakeTransport();
  const tm = new TaskManager(repo, asClient(fake), {
    clientMcpTransport: transport,
    maxParallel: 10,
  });
  const taskId = `oc-m22tkt${RUN_SUFFIX}`;
  const ttlId = `oc-m22ttl${RUN_SUFFIX}`;
  const steerId = `oc-m22steer${RUN_SUFFIX}`;
  const budgetId = `oc-m22budg${RUN_SUFFIX}`;
  try {
    // Pending ticket: <10s return, blocking ignored, redaction, idle pause persisted.
    await tm.startTask({
      goal: "ask ticket flow",
      workspace: repo,
      isolation: "readonly",
      task_id: taskId,
      max_idle_seconds: 600,
    });
    const ws = transport.sockets.find((s) => canonical(s.location) === canonical(repo))!;
    await initializeFakeSocket(ws);
    const session = `ses-${taskId}`;
    const secret = `m22TicketSecret${RUN_SUFFIX}`;
    const ask = await callToolViaSocket(
      ws,
      500,
      "bridge_ask_orchestrator",
      {
        question: `How should I proceed? Authorization: Bearer ${secret}`,
        options: ["ALPHA", "BETA"],
        context_refs: ["README.md"],
        blocking: true,
      },
      session,
    );
    assert.equal(ask.isError, false, JSON.stringify(ask.payload));
    assert.ok(ask.elapsedMs < 10_000, `ticket call must return <10s (took ${ask.elapsedMs}ms)`);
    assert.equal(ask.payload.status, "pending");
    assert.match(String(ask.payload.ticket_id), /^tkt_/);
    assert.ok(typeof ask.payload.expires_at === "string");
    const ticketId = String(ask.payload.ticket_id);
    const createdMs = Date.parse(
      String((readStateJson(repo, taskId).pending_escalations as Array<Record<string, unknown>>)[0]!.created_at),
    );
    const expiresMs = Date.parse(String((readStateJson(repo, taskId).pending_escalations as Array<Record<string, unknown>>)[0]!.expires_at));
    assert.equal(expiresMs - createdMs, 1800_000, "default ticket TTL must be 1800s");

    const state = readStateJson(repo, taskId);
    assert.equal(state.status, "needs_input");
    assert.equal(typeof state.idle_paused_since_ms, "number", "open ticket must pause + persist idle_paused_since_ms");
    const pending = state.pending_escalations as Array<Record<string, unknown>>;
    assert.equal(pending[0]!.kind, "ticket");
    assert.equal(pending[0]!.untrusted, true);
    assert.ok(!String(pending[0]!.question).includes(secret), "worker question must be redacted before persisting");
    assert.ok(String(pending[0]!.question).includes("[REDACTED]"));
    const tickets = state.tickets as Array<Record<string, unknown>>;
    assert.equal(tickets[0]!.ticket_id, ticketId);
    assert.equal(tickets[0]!.status, "pending");
    const events = readEventsJsonl(repo, taskId);
    const createdEvent = events.find((e) => e.kind === "ticket.created");
    assert.ok(createdEvent, "ticket.created must be persisted in events.jsonl");
    assert.equal(createdEvent!.untrusted, true);
    assert.equal(createdEvent!.blocking_ignored, true);
    assert.ok(!JSON.stringify(createdEvent).includes(secret));
    const liveStatus = fs.readFileSync(
      path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "live-status.md"),
      "utf8",
    );
    assert.ok(liveStatus.includes(ticketId));

    // NB9: ticket question cap is enforced after redaction too.
    const ticketShortSecret = `T${RUN_SUFFIX.slice(0, 5)}`;
    registerKnownSecret(ticketShortSecret);
    const overCapQuestion = `${ticketShortSecret}${"q".repeat(2000 - ticketShortSecret.length)}`;
    const overCapAsk = await callToolViaSocket(
      ws,
      510,
      "bridge_ask_orchestrator",
      { question: overCapQuestion },
      session,
    );
    assert.equal(overCapAsk.isError, true, "post-redaction over-cap ticket question must be rejected");
    assert.match(String(overCapAsk.payload.error), /2000|exceed/i);
    assert.equal(readStateJson(repo, taskId).escalation_count, 1);

    // Simulate >10 minutes elapsed (max_idle_seconds=600 -> aged 700s) while ticket open:
    // idle_paused_since_ms must prevent idle budget breach, and ticket must hold off verifying.
    const taskRef = (tm as unknown as { tasks: Map<string, Record<string, unknown>> }).tasks.get(taskId)!;
    const runtimeState = taskRef.state as Record<string, unknown>;
    runtimeState.last_activity_ms = Date.now() - 700_000;
    const reconcileFn = (
      tm as unknown as { reconcileTask(task: unknown): Promise<void> }
    ).reconcileTask.bind(tm);
    await reconcileFn(taskRef);
    const agedState = readStateJson(repo, taskId);
    assert.equal(agedState.status, "needs_input");
    assert.equal(agedState.budget_breach_reason, undefined, "paused idle timer must not trip max_idle_seconds");
    assert.equal(typeof agedState.idle_paused_since_ms, "number");

    const idleCheck = await (
      tm as unknown as {
        isTreeCompletelyIdle(task: unknown): Promise<{ idle: boolean; hasEscalation: boolean }>;
      }
    ).isTreeCompletelyIdle(taskRef);
    assert.equal(idleCheck.idle, false, "open ticket must block isTreeCompletelyIdle");
    assert.equal(idleCheck.hasEscalation, true);
    fake.outcomes.set(session, "succeeded");
    runtimeState.status = "needs_input";
    await (
      tm as unknown as { verifyAndCompleteIfIdle(task: unknown): Promise<void> }
    ).verifyAndCompleteIfIdle(taskRef);
    assert.notEqual(readStateJson(repo, taskId).status, "completed", "ticket must hold task out of verifying/completion");

    // Reply via escalation selector + answer: idle delivery uses queue (not silent synthetic).
    const synthBefore = fake.synthetics.length;
    const replied = await tm.respondTask(taskId, {
      escalation_id: `ticket:${session}:${ticketId}`,
      answer: "ALPHA",
    });
    assert.equal(replied.ticket_resolved && (replied.ticket_resolved as Record<string, unknown>).delivered_as, "queue");
    assert.equal(fake.synthetics.length, synthBefore, "idle ticket reply must never use silent synthetic resume:false");
    const lastPrompt = fake.prompts[fake.prompts.length - 1]!;
    assert.equal(lastPrompt.sessionId, session);
    assert.equal(lastPrompt.delivery, "queue");
    assert.ok(lastPrompt.text.includes("ALPHA"));
    assert.ok(await waitFor(() => readStateJson(repo, taskId).status === "completed", 2000), "ticket reply completion-gate re-entry must complete task");
    const doneState = readStateJson(repo, taskId);
    assert.equal(doneState.idle_paused_since_ms, undefined, "idle pause resumes after ticket settles");
    assert.equal((doneState.tickets as Array<Record<string, unknown>>)[0]!.status, "answered");
    assert.ok(readEventsJsonl(repo, taskId).some((e) => e.kind === "ticket.answered"));
    assert.ok(
      fs.existsSync(path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "receipt.json")),
      "completed ticket task must write receipt",
    );

    // TTL expiry: delivers via queue and re-triggers completion gate.
    await tm.startTask({
      goal: "ttl ticket flow",
      workspace: repo,
      isolation: "readonly",
      task_id: ttlId,
      escalation_ttl_seconds: 1,
    });
    const ttlSession = `ses-${ttlId}`;
    fake.outcomes.set(ttlSession, "succeeded");
    const ttlAsk = await callToolViaSocket(
      openSocketFor(transport, repo),
      501,
      "bridge_ask_orchestrator",
      { question: "TTL question" },
      ttlSession,
    );
    assert.equal(ttlAsk.payload.status, "pending");
    const ttlPromptBefore = fake.prompts.length;
    const expired = await waitFor(
      () => fake.prompts.slice(ttlPromptBefore).some((p) => /expired/i.test(p.text)),
      4000,
    );
    assert.ok(expired, "TTL expiry must deliver a transition message to the worker");
    const expiryPrompt = fake.prompts.slice(ttlPromptBefore).find((p) => /expired/i.test(p.text))!;
    assert.equal(expiryPrompt.delivery, "queue");
    assert.equal(expiryPrompt.sessionId, ttlSession);
    assert.ok(
      await waitFor(() => readStateJson(repo, ttlId).status === "completed", 2000),
      "TTL expiry must explicitly re-trigger completion gate",
    );
    const ttlState = readStateJson(repo, ttlId);
    assert.equal((ttlState.tickets as Array<Record<string, unknown>>)[0]!.status, "expired");
    assert.ok(readEventsJsonl(repo, ttlId).some((e) => e.kind === "ticket.expired"));

    // Active-session reply uses steer delivery.
    await tm.startTask({
      goal: "steer ticket flow",
      workspace: repo,
      isolation: "readonly",
      task_id: steerId,
    });
    const steerSession = `ses-${steerId}`;
    fake.active.add(steerSession);
    const steerAsk = await callToolViaSocket(
      openSocketFor(transport, repo),
      502,
      "bridge_ask_orchestrator",
      { question: "Running question", blocking: false },
      steerSession,
    );
    const steerTicket = String(steerAsk.payload.ticket_id);
    const steerRes = await tm.respondTask(steerId, { escalation_id: steerTicket, answer: "BETA" });
    assert.equal(
      (steerRes.ticket_resolved as Record<string, unknown> | undefined)?.delivered_as,
      "steer",
    );
    const steerPrompt = fake.prompts[fake.prompts.length - 1]!;
    assert.equal(steerPrompt.delivery, "steer");
    assert.ok(steerPrompt.text.includes("BETA"));
    fake.active.delete(steerSession);
    await tm.cancelTask(steerId);

    // max_escalations counts tickets and breaches deterministically.
    await tm.startTask({
      goal: "budget ticket flow",
      workspace: repo,
      isolation: "readonly",
      task_id: budgetId,
      max_escalations: 1,
    });
    const budgetSession = `ses-${budgetId}`;
    const firstAsk = await callToolViaSocket(
      openSocketFor(transport, repo),
      503,
      "bridge_ask_orchestrator",
      { question: "first" },
      budgetSession,
    );
    assert.equal(firstAsk.payload.status, "pending");
    assert.equal(readStateJson(repo, budgetId).escalation_count, 1);
    const secondAsk = await callToolViaSocket(
      openSocketFor(transport, repo),
      504,
      "bridge_ask_orchestrator",
      { question: "second" },
      budgetSession,
    );
    assert.equal(secondAsk.isError, false, JSON.stringify(secondAsk.payload));
    assert.equal(secondAsk.payload.status, "rejected", "breached ticket must never return pending");
    assert.ok(String(secondAsk.payload.reason).includes("max_escalations"));
    assert.ok(secondAsk.elapsedMs < 1000, `breached ticket must reject quickly (took ${secondAsk.elapsedMs}ms)`);
    assert.ok(
      await waitFor(() => readStateJson(repo, budgetId).status === "budget_exceeded", 2000),
      "second ticket over max_escalations must breach to budget_exceeded",
    );
    const breachState = readStateJson(repo, budgetId);
    assert.equal(breachState.escalation_count, 2);
    assert.ok(String(breachState.budget_breach_reason).includes("max_escalations"));
    const secondTicketId = String(secondAsk.payload.ticket_id);
    const breachedTicket = (breachState.tickets as Array<Record<string, unknown>>).find(
      (t) => t.ticket_id === secondTicketId,
    );
    assert.equal(breachedTicket?.status, "rejected");
    assert.ok(readEventsJsonl(repo, budgetId).some((e) => e.kind === "budget.escalation_exceeded"));
    assert.ok(readEventsJsonl(repo, budgetId).some((e) => e.kind === "ticket.rejected"));

    // B6: concurrent breached asks cannot interleave or overwrite budget_exceeded.
    const budgetId2 = `oc-m22budg2${RUN_SUFFIX}`;
    await tm.startTask({
      goal: "concurrent budget ticket flow",
      workspace: repo,
      isolation: "readonly",
      task_id: budgetId2,
      max_escalations: 0,
    });
    const budgetSession2 = `ses-${budgetId2}`;
    const wsBudget2 = openSocketFor(transport, repo);
    await initializeFakeSocket(wsBudget2);
    const [concA, concB] = await Promise.all([
      callToolViaSocket(wsBudget2, 505, "bridge_ask_orchestrator", { question: "conc-a" }, budgetSession2),
      callToolViaSocket(wsBudget2, 506, "bridge_ask_orchestrator", { question: "conc-b" }, budgetSession2),
    ]);
    for (const res of [concA, concB]) {
      assert.notEqual(res.payload.status, "pending", "breached ticket must never be pending");
    }
    assert.ok(
      [concA, concB].some((res) => res.payload.status === "rejected"),
      "at least one concurrent breached ask must return rejected",
    );
    assert.ok(
      await waitFor(() => readStateJson(repo, budgetId2).status === "budget_exceeded", 2000),
      "concurrent breached asks must still finalize budget_exceeded",
    );
    const breach2 = readStateJson(repo, budgetId2);
    assert.ok(String(breach2.budget_breach_reason).includes("max_escalations"));
    assert.ok(
      !(breach2.tickets as Array<Record<string, unknown>> | undefined)?.some(
        (t) => t.status === "pending",
      ),
      "breached task must not retain pending tickets",
    );
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-2-ask-tickets" }));
}

/* --------------------- real opencode_reply_await ticket ------------------- */

async function unitReplyAwaitTicketDelivery(): Promise<void> {
  const repo = await makeTempRepo("oc-m22replyawait-", { "README.md": "reply await\n" });
  const stateDir = makeTempDir("oc-m22replyawait-st-");
  const taskId = `oc-m22replyawait${RUN_SUFFIX}`;
  const ctx = { callerWorkspace: repo, callerConversationId: "m22-reply-await-conv" };
  const fake = new FakeClientM22();
  const transport = new FakeTransport();
  const daemon = new BridgeDaemon({
    stateDir,
    defaultWorkspace: repo,
    client: asClient(fake),
    clientMcpTransport: transport,
  });
  try {
    const started = await daemon.dispatchTool(
      "opencode_start",
      {
        goal: "ticket delivery via opencode_reply_await",
        workspace: repo,
        isolation: "readonly",
        task_id: taskId,
        detached: true,
        max_idle_seconds: 600,
      },
      ctx,
    );
    assert.equal(started.structuredContent?.status, "running");
    const rootSession = `ses-${taskId}`;
    const ws = openSocketFor(transport, repo);
    await initializeFakeSocket(ws);
    const ask = await callToolViaSocket(
      ws,
      700,
      "bridge_ask_orchestrator",
      { question: "Which option?", options: ["ALPHA", "BETA"], blocking: true },
      rootSession,
    );
    assert.equal(ask.payload.status, "pending");
    const ticketId = String(ask.payload.ticket_id);
    fake.outcomes.set(rootSession, "succeeded");

    const reply = await daemon.dispatchTool(
      "opencode_reply_await",
      { task_id: taskId, escalation_id: ticketId, answer: "ALPHA" },
      ctx,
    );
    const sc = reply.structuredContent ?? {};
    assert.equal(sc.status, "completed", `opencode_reply_await must return completed wake: ${JSON.stringify(sc)}`);
    assert.ok(
      fake.prompts.some((p) => p.sessionId === rootSession && p.text.includes("ALPHA") && p.delivery === "queue"),
      "ticket answer must be delivered to the idle asking session via queue prompt",
    );
    const state = readStateJson(repo, taskId);
    assert.equal(state.status, "completed");
    assert.equal((state.tickets as Array<Record<string, unknown>>)[0]!.status, "answered");
    assert.ok(fs.existsSync(path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "receipt.json")));
    assert.equal(
      daemon.getTaskManager().getClientMcpManager()?.listLocations().length ?? 0,
      0,
      "finalizeTerminalTask must release the client-mcp lease in finally",
    );
  } finally {
    await daemon.shutdown().catch(() => undefined);
    await shutdownTestDaemon(stateDir).catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-2-reply-await-ticket-delivery" }));
}

/* ---------------------- daemon restart reattach + tickets ------------------ */

async function unitDaemonRestart(): Promise<void> {
  const repo = await makeTempRepo("oc-m22restart-", { "README.md": "restart\n" });
  const stateDir = makeTempDir("oc-m22st-");
  const taskId = `oc-m22rest${RUN_SUFFIX}`;
  const rootSession = `ses-${taskId}`;
  const ctx = { callerWorkspace: repo, callerConversationId: "m22-restart-conv" };
  let ticketId = "";
  let firstTransport: FakeTransport | undefined;

  try {
    const fake1 = new FakeClientM22();
    firstTransport = new FakeTransport();
    const daemon1 = new BridgeDaemon({
      stateDir,
      defaultWorkspace: repo,
      client: asClient(fake1),
      clientMcpTransport: firstTransport,
    });
    try {
      const started = await daemon1.dispatchTool(
        "opencode_start",
        {
          goal: "restart persistence",
          isolation: "readonly",
          task_id: taskId,
          detached: true,
          max_idle_seconds: 600,
        },
        ctx,
      );
      assert.equal(started.structuredContent?.status, "running");
      assert.equal(firstTransport.sockets.length, 1);
      const ws = firstTransport.sockets[0]!;
      await initializeFakeSocket(ws);
      const ask = await callToolViaSocket(
        ws,
        600,
        "bridge_ask_orchestrator",
        { question: "ticket across restart" },
        rootSession,
      );
      ticketId = String(ask.payload.ticket_id);
      assert.equal(ask.payload.status, "pending");
      const before = readStateJson(repo, taskId);
      assert.equal(before.status, "needs_input");
      assert.equal(before.escalation_count, 1);
      assert.equal(typeof before.idle_paused_since_ms, "number");
      assert.equal((before.tickets as Array<Record<string, unknown>>)[0]!.status, "pending");
    } finally {
      await daemon1.shutdown().catch(() => undefined);
    }
    assert.equal(firstTransport.sockets[0]!.readyState, 3, "daemon shutdown must close WS");

    // New daemon instance restores the task, re-attaches WS, and reconciles open ticket.
    const fake2 = new FakeClientM22();
    fake2.sessions.set(rootSession, { directory: repo });
    fake2.outcomes.set(rootSession, "succeeded");
    const transport2 = new FakeTransport();
    const daemon2 = new BridgeDaemon({
      stateDir,
      defaultWorkspace: repo,
      client: asClient(fake2),
      clientMcpTransport: transport2,
      clientMcpReconnectBaseMs: 20,
    });
    await daemon2.listen();
    try {
      const attached = await waitFor(
        () => transport2.sockets.length === 1 && Boolean(daemon2.getTaskManager().getClientMcpManager()?.getLocationSnapshot(repo)?.attached),
        3000,
      );
      assert.ok(attached, "restarted daemon must re-attach per-Location client-mcp WS");
      const statusRes = await daemon2.dispatchTool("opencode_status", { task_id: taskId }, ctx);
      const status = statusRes.structuredContent ?? {};
      assert.equal(status.status, "needs_input");
      assert.equal(status.pending_escalation_count, 1);
      assert.equal(status.escalation_count, 1, "restored ticket must not double-count escalations");
      const afterRestart = readStateJson(repo, taskId);
      assert.equal(afterRestart.escalation_count, 1);
      assert.equal(typeof afterRestart.idle_paused_since_ms, "number");
      assert.equal((afterRestart.tickets as Array<Record<string, unknown>>)[0]!.status, "pending");
      assert.equal(
        ((afterRestart.pending_escalations as Array<Record<string, unknown>>)[0]!.kind),
        "ticket",
      );

      const replied = await daemon2.dispatchTool(
        "opencode_respond",
        { task_id: taskId, escalation_id: ticketId, answer: "AFTER_RESTART" },
        ctx,
      );
      const replySc = replied.structuredContent ?? {};
      assert.equal(
        (replySc.ticket_resolved as Record<string, unknown> | undefined)?.delivered_as,
        "queue",
      );
      assert.ok(
        await waitFor(() => readStateJson(repo, taskId).status === "completed", 3000),
        "restored ticket reply must re-trigger completion gate",
      );
      const done = readStateJson(repo, taskId);
      assert.equal((done.tickets as Array<Record<string, unknown>>)[0]!.status, "answered");
      assert.equal(done.idle_paused_since_ms, undefined);
      assert.ok(fake2.prompts.some((p) => p.text.includes("AFTER_RESTART") && p.delivery === "queue"));
    } finally {
      await daemon2.shutdown().catch(() => undefined);
    }
  } finally {
    await shutdownTestDaemon(stateDir).catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-2-daemon-restart-reattach" }));
}

/* ----------------------- degraded mode + ToS R4 checks -------------------- */

async function unitDegradedMode(): Promise<void> {
  // Source-level ToS checks (strengthened): zero TCP listeners / no loopback
  // HTTP MCP fallback (R4) and zero AGY spawns/forwarding in bridge code (R2).
  const bridgeDir = path.join(REPO_ROOT, "src", "bridge");
  const bridgeSrcFiles = fs
    .readdirSync(bridgeDir)
    .filter((name) => name.endsWith(".ts"))
    .sort();
  const bridgeSources = new Map(
    bridgeSrcFiles.map((name) => [name, fs.readFileSync(path.join(bridgeDir, name), "utf8")]),
  );
  const clientMcpSrc = bridgeSources.get("client-mcp.ts") ?? "";
  assert.ok(clientMcpSrc.length > 0, "client-mcp.ts source missing");
  assert.ok(!/\bcreateServer\s*\(/.test(clientMcpSrc), "client-mcp must never create a server/listener");
  assert.ok(!/\.listen\s*\(/.test(clientMcpSrc), "client-mcp must never listen on a socket/port");
  assert.ok(
    !/from\s+["']node:(?:net|http|https|dns|child_process)["']/.test(clientMcpSrc),
    "client-mcp must not import network/listener/child-process modules",
  );
  assert.ok(!/\bnew\s+WebSocket\b/.test(clientMcpSrc), "client-mcp must only use injected outbound WS transport");
  assert.ok(!/\bfetch\s*\(/.test(clientMcpSrc), "client-mcp must not perform HTTP fetch");
  assert.ok(!/from\s+["']undici["']/.test(clientMcpSrc), "client-mcp must not import undici");
  assert.ok(!clientMcpSrc.includes("/api/experimental/mcp/"), "no loopback HTTP MCP fallback (ToS R4)");
  assert.ok(!clientMcpSrc.includes("ANTIGRAVITY_"), "client-mcp must not touch ANTIGRAVITY_* env (R1/R2)");

  const daemonSrc = bridgeSources.get("daemon.ts") ?? "";
  assert.ok(!daemonSrc.includes("PUT /api/experimental/mcp"), "daemon must not call PUT /api/experimental/mcp");
  assert.ok(!/http\.createServer|https\.createServer|Bun\.serve|dgram\.createSocket/.test(daemonSrc));
  assert.ok(/net\.createServer\s*\(/.test(daemonSrc), "daemon must use net Unix-socket server");
  assert.ok(
    /server\.listen\(this\.sockPath\b/.test(daemonSrc),
    "daemon's sole listener must bind the 0600 Unix socket path, never a TCP port",
  );
  assert.ok(!/\.listen\s*\(\s*\d/.test(daemonSrc), "daemon must not listen on a numeric TCP port");

  const listenerFiles = [...bridgeSources.entries()]
    .filter(([, src]) => /\bcreateServer\s*\(/.test(src))
    .map(([name]) => name);
  assert.deepEqual(
    listenerFiles,
    ["daemon.ts"],
    `only the daemon UDS listener may create a server; found: ${listenerFiles.join(", ")}`,
  );
  for (const [name, src] of bridgeSources) {
    assert.ok(
      !/(?:spawn|spawnSync|exec|execFile|execFileSync)\s*\(\s*["'`]agy\b/i.test(src),
      `${name} must contain zero agy spawns (ToS R2)`,
    );
    assert.ok(
      !/\bagy\s+(?:acp|-p|--print)/i.test(src),
      `${name} must not invoke agy CLI/ACP/print (ToS R2)`,
    );
    assert.ok(
      !src.includes("product.v1.ConversationService") && !src.includes("ANTIGRAVITY_LS_ADDRESS"),
      `${name} must contain zero Antigravity internal service paths (ToS R3)`,
    );
  }

  // B3: verified 2.5.x and 2.6.x are in range; 2.9.0 stays out of range.
  assert.equal(isVersionInTestedRange("2.5.1"), true);
  assert.equal(isVersionInTestedRange("2.6.5"), true);
  assert.equal(isVersionInTestedRange("2.9.0"), false);
  assert.equal(deriveDriverCaps("2.6.5", FULL_PATHS).reverseMcp, true);
  assert.equal(
    deriveDriverCaps("2.6.5", new Set([...FULL_PATHS].filter((p) => !p.endsWith("/token"))))
      .reverseMcp,
    false,
    "reverseMcp requires BOTH client-mcp and client-mcp/token routes",
  );

  const repo = await makeTempRepo("oc-m22deg-", { "README.md": "deg\n" });

  // Probe missing reverseMcp -> immediate degradation, zero attach attempts, task fully operable.
  {
    const fake = new FakeClientM22();
    fake.openApiPaths.delete("/api/experimental/client-mcp");
    const transport = new FakeTransport();
    const tm = new TaskManager(repo, asClient(fake), {
      clientMcpTransport: transport,
      maxParallel: 5,
    });
    const taskId = `oc-m22degp${RUN_SUFFIX}`;
    try {
      const started = await tm.startTask({
        goal: "degraded probe task",
        workspace: repo,
        isolation: "readonly",
        task_id: taskId,
      });
      assert.equal(transport.mintCalls.length, 0, "probe failure must not attempt token mint");
      assert.equal(transport.connectCalls.length, 0, "probe failure must not attempt WS connect");
      assert.equal(started.conservative_mode, true);
      assert.ok((started.caps_degraded as string[]).includes("client_mcp"));
      // NB2: initial probe failure releases the holder and must not leak a
      // zero-holder LocationConnection entry.
      const probeSnap = tm.getClientMcpManager()?.getLocationSnapshot(repo);
      assert.equal(probeSnap, null, "probe failure must not leak a zero-holder LocationConnection");
      const caps = await tm.getDriverCaps();
      assert.ok(caps.caps_degraded.includes("client_mcp"));
      const state = readStateJson(repo, taskId);
      assert.ok((state.caps_degraded as string[]).includes("client_mcp"));
      assert.equal(fake.prompts.length, 1, "task must still be fully operable via native flow");
      const cancelled = await tm.cancelTask(taskId);
      assert.equal(cancelled.status, "cancelled");
      assert.ok(
        ((cancelled.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
        "post-cancel terminal caps must retain client_mcp",
      );
      // B1: terminal degradation survives lease release ...
      const afterCancel = readStateJson(repo, taskId);
      assert.ok(
        ((afterCancel.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
        "persisted terminal caps_degraded must retain client_mcp after cancelTask",
      );
      assert.equal(afterCancel.conservative_mode, true);
      // B1: ... and across a daemon restart with a healthy probe.
      const tmRestart = new TaskManager(repo, asClient(new FakeClientM22()), {
        clientMcpTransport: null,
        maxParallel: 5,
      });
      try {
        const restartedStatus = await tmRestart.getStatus(taskId);
        assert.ok(
          ((restartedStatus.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
          "post-restart terminal caps_degraded must retain client_mcp",
        );
        assert.equal(restartedStatus.conservative_mode, true);
        const restartedState = readStateJson(repo, taskId);
        assert.ok(
          ((restartedState.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
          "restart must not mutate historical terminal state.json",
        );
      } finally {
        await tmRestart.shutdown().catch(() => undefined);
      }
    } finally {
      await tm.shutdown().catch(() => undefined);
    }
  }

  // Permanent attach failure -> degraded, task still operable.
  {
    const fake = new FakeClientM22();
    const transport = new FakeTransport();
    transport.failMint = new Error("POST /api/experimental/client-mcp/token failed (404): route not found");
    const tm = new TaskManager(repo, asClient(fake), {
      clientMcpTransport: transport,
      maxParallel: 5,
      clientMcpMaxReconnectAttempts: 1,
    });
    const taskId = `oc-m22degf${RUN_SUFFIX}`;
    try {
      const started = await tm.startTask({
        goal: "degraded attach task",
        workspace: repo,
        isolation: "readonly",
        task_id: taskId,
      });
      assert.equal(statusCaps(started), true);
      assert.equal(transport.connectCalls.length, 0);
      assert.equal(tm.getClientMcpManager()?.isDegraded(), true);
      const caps = await tm.getDriverCaps();
      assert.ok(caps.caps_degraded.includes("client_mcp"));
      assert.ok(
        ((readStateJson(repo, taskId).caps_degraded as string[] | undefined) ?? []).includes(
          "client_mcp",
        ),
      );
      assert.equal(fake.prompts.length, 1);
      const cancelled = await tm.cancelTask(taskId);
      assert.equal(cancelled.status, "cancelled");
    } finally {
      await tm.shutdown().catch(() => undefined);
    }
  }

  // WS drops permanently -> degraded; existing task stays operable.
  {
    const fake = new FakeClientM22();
    const transport = new FakeTransport();
    const tm = new TaskManager(repo, asClient(fake), {
      clientMcpTransport: transport,
      maxParallel: 5,
      clientMcpReconnectBaseMs: 15,
      clientMcpMaxReconnectAttempts: 1,
    });
    const taskId = `oc-m22degd${RUN_SUFFIX}`;
    try {
      const started = await tm.startTask({
        goal: "degraded drop task",
        workspace: repo,
        isolation: "readonly",
        task_id: taskId,
      });
      assert.ok(!((started.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"));
      assert.equal(transport.sockets.length, 1);
      transport.failMint = new Error("POST token failed (404): gone");
      transport.sockets[0]!.serverClose();
      const degraded = await waitFor(() => tm.getClientMcpManager()?.isDegraded() === true, 3000);
      assert.ok(degraded, "permanent WS drop must report caps_degraded client_mcp");
      const caps = await tm.getDriverCaps();
      assert.ok(caps.caps_degraded.includes("client_mcp"));
      const statusRes = await tm.getStatus(taskId);
      assert.ok((statusRes.caps_degraded as string[]).includes("client_mcp"));
      assert.equal(statusRes.conservative_mode, true);
      const cancel = await tm.cancelTask(taskId);
      assert.equal(cancel.status, "cancelled");
      assert.ok(
        ((readStateJson(repo, taskId).caps_degraded as string[] | undefined) ?? []).includes(
          "client_mcp",
        ),
        "terminal caps_degraded must retain client_mcp after cancel (lease released)",
      );
    } finally {
      await tm.shutdown().catch(() => undefined);
    }
  }

  const stateDir = makeTempDir("oc-m22degd-st-");
  const daemon = new BridgeDaemon({
    stateDir,
    defaultWorkspace: repo,
    client: asClient(new FakeClientM22()),
    clientMcpTransport: null,
  });
  try {
    const res = await daemon.dispatchTool(
      "opencode_status",
      {},
      { callerWorkspace: repo, callerConversationId: "deg-conv" },
    );
    assert.ok(Array.isArray(res.structuredContent?.caps_degraded));
  } finally {
    await daemon.shutdown().catch(() => undefined);
    await shutdownTestDaemon(stateDir).catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-2-degraded-mode" }));
}

async function unitReconnectAfterOpenApiOutage(): Promise<void> {
  // B2 (TM level): a failed /openapi.json probe must not be negative-cached
  // for 5 minutes; once the outage clears, re-acquire attaches immediately.
  const repo = await makeTempRepo("oc-m22b2-", { "README.md": "b2\n" });
  {
    const fake = new FakeClientM22();
    fake.failOpenApi = true;
    const transport = new FakeTransport();
    const tm = new TaskManager(repo, asClient(fake), {
      clientMcpTransport: transport,
      maxParallel: 5,
      clientMcpReconnectBaseMs: 15,
    });
    const taskId = `oc-m22b2${RUN_SUFFIX}`;
    try {
      const started = await tm.startTask({
        goal: "transient openapi outage task",
        workspace: repo,
        isolation: "readonly",
        task_id: taskId,
      });
      assert.ok(
        ((started.caps_degraded as string[] | undefined) ?? []).includes("client_mcp"),
        "task must report client_mcp degradation during the outage",
      );
      fake.failOpenApi = false;
      const manager = tm.getClientMcpManager()!;
      const reacquired = await manager.acquire(repo, taskId);
      assert.equal(reacquired.degraded, false, "re-acquire after outage must not stay degraded");
      await waitForAttached(manager, repo, 3000);
      const caps = await tm.getDriverCaps();
      assert.ok(!caps.caps_degraded.includes("client_mcp"), "healthy probe must clear client_mcp");
      const cancelled = await tm.cancelTask(taskId);
      assert.equal(cancelled.status, "cancelled");
      manager.release(repo, taskId);
    } finally {
      await tm.shutdown().catch(() => undefined);
    }
  }

  // B2 (manager level): reconnect attempts force a fresh probe
  // (force=true when reconnectAttempts > 0) and recover after a transient
  // probe outage instead of being stuck behind a negative cache.
  {
    const transport = new FakeTransport();
    let outage = false;
    const forces: boolean[] = [];
    const manager = new ClientMcpManager({
      transport,
      probe: async (force = false) => {
        forces.push(force);
        return !outage;
      },
      resolveSessionContext: async () => null,
      callTool: async () => null,
      reconnectBaseMs: 15,
      reconnectMaxMs: 50,
      maxReconnectAttempts: 10,
      logError: () => undefined,
    });
    try {
      await manager.acquire(repo, "b2-direct-holder");
      await waitForAttached(manager, repo, 3000);
      outage = true;
      transport.sockets[transport.sockets.length - 1]!.serverClose();
      const sawReconnectAttempt = await waitFor(
        () => (manager.getLocationSnapshot(repo)?.reconnect_attempts ?? 0) >= 1,
        3000,
      );
      assert.ok(sawReconnectAttempt, "probe outage during reconnect must count a reconnect attempt");
      outage = false;
      await waitForAttached(manager, repo, 5000);
      assert.ok(
        forces.includes(true),
        `reconnect attempts must force fresh probing; probe forces=${JSON.stringify(forces)}`,
      );
      manager.release(repo, "b2-direct-holder");
    } finally {
      await manager.shutdown().catch(() => undefined);
    }
  }
  console.log(JSON.stringify({ step: "m2-2-reconnect-openapi-outage" }));
}

function statusCaps(payload: Record<string, unknown>): boolean {
  return Boolean(
    payload.conservative_mode === true &&
      Array.isArray(payload.caps_degraded) &&
      (payload.caps_degraded as string[]).includes("client_mcp"),
  );
}

/* --------------------------------- live ----------------------------------- */

async function waitForAsyncGuarded(
  predicate: () => Promise<boolean>,
  guard: () => void,
  timeoutMs = 120_000,
  intervalMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    guard();
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  guard();
  return predicate();
}

/**
 * B1 fail-fast diagnostics: unexpected `permission.asked` during live Code
 * Mode agy-bridge tests aborts immediately with the observed action/resources
 * instead of waiting for the full timeout.
 */
function assertNoUnexpectedPermissionAsked(
  repo: string,
  taskId: string,
  taskDir?: string,
): void {
  const resolvedTaskDir =
    taskDir ?? path.join(repo, ".ai", "opencode-offload", "tasks", taskId);
  const eventsPath = path.join(resolvedTaskDir, "events.jsonl");
  if (fs.existsSync(eventsPath)) {
    let events: Array<Record<string, unknown>> = [];
    try {
      events = readEventsJsonl(repo, taskId);
    } catch {
      events = [];
    }
    const asked = events.find((e) => e.kind === "permission.asked");
    if (asked) {
      throw new Error(
        `unexpected permission.asked in live task ${taskId} (B1 regression): action=${String(asked.action)} resources=${JSON.stringify(asked.resources)}`,
      );
    }
  }
  const statePath = path.join(resolvedTaskDir, "state.json");
  if (fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        status?: string;
        pending_escalation?: { kind?: string; action?: string; resources?: unknown };
        pending_escalations?: Array<{ kind?: string; action?: string; resources?: unknown }>;
      };
      const pending = [
        ...(Array.isArray(state.pending_escalations) ? state.pending_escalations : []),
        ...(state.pending_escalation ? [state.pending_escalation] : []),
      ];
      const perm = pending.find((esc) => esc.kind === "permission");
      if (state.status === "needs_permission" || perm) {
        throw new Error(
          `unexpected live permission escalation in task ${taskId} (B1 regression): status=${String(state.status)} action=${String(perm?.action ?? "")} resources=${JSON.stringify(perm?.resources ?? [])}`,
        );
      }
    } catch (err) {
      if (err instanceof Error && /unexpected live permission/i.test(err.message)) {
        throw err;
      }
    }
  }
}

async function cleanupLiveSessionTree(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const client = new OpenCodeClient();
  try {
    const ids = new Set<string>([sessionId]);
    try {
      for (const child of await client.listChildSessions(sessionId)) {
        if (child?.id) ids.add(child.id);
      }
    } catch {
      // best-effort child discovery
    }
    for (const sid of ids) {
      await client.interrupt(sid).catch(() => undefined);
      await client.deleteSession(sid).catch(() => undefined);
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function cleanupLiveTaskBestEffort(
  daemon: BridgeDaemon | undefined,
  taskId: string,
  ctx: { callerWorkspace: string; callerConversationId: string },
): Promise<void> {
  if (!daemon) return;
  try {
    const info = daemon.getTaskManager().getTaskInfoSync(taskId);
    if (info) {
      await daemon
        .dispatchTool("opencode_cancel", { task_id: taskId }, ctx)
        .catch(() => undefined);
      await daemon
        .dispatchTool("opencode_cleanup", { task_id: taskId, delete_branch: true }, ctx)
        .catch(() => undefined);
    }
  } catch {
    // best-effort cleanup must never mask the test failure
  }
}

async function liveOpenCodeSuite(): Promise<void> {
  const service = loadServiceInfo();
  assert.ok(
    isVersionInTestedRange(service.version),
    `M2-2 live suite expects OpenCode in tested range, got ${service.version}`,
  );

  const repo = await makeTempRepo("oc-m22livewt-", { "README.md": "live m22\n" });
  const blackboardDir = path.join(repo, ".ai", "blackboard");
  fs.mkdirSync(blackboardDir, { recursive: true });
  const canary = "M22_LIVE_BLACKBOARD_CANARY_ALPHA";
  fs.writeFileSync(path.join(blackboardDir, "plan.md"), `${canary}\n`, "utf8");

  /* ---- live worktree Code Mode: blackboard read + checkpoint, zero .ai residue ---- */
  {
    const stateDir = makeTempDir("oc-m22livewt-st-");
    const daemon = new BridgeDaemon({ stateDir, defaultWorkspace: repo });
    const taskId = `oc-m22livewt${RUN_SUFFIX}`;
    const taskDir = path.join(repo, ".ai", "opencode-offload", "tasks", taskId);
    const ctx = { callerWorkspace: repo, callerConversationId: "m22-live-conv" };
    let rootSession = "";
    let cleanedUp = false;
    try {
      await daemon.listen();
      const started = await daemon.dispatchTool(
        "opencode_start",
        {
          goal:
            "You are an OpenCode offloaded worker with the agy-bridge client-mcp server attached. " +
            "Use the execute (Code Mode) tool to run: const r = await tools[\"agy-bridge\"].bridge_read_blackboard({ key: \"plan\" }); return r; " +
            "Then in Code Mode call: const c = await tools[\"agy-bridge\"].bridge_report_checkpoint({ name: \"phase-1\", summary: \"BLACKBOARD=\" + r.content.trim() }); return c; " +
            `The checkpoint summary must be <=300 chars and must include the exact token ${canary}. ` +
            "Do not run shell commands. After both tool calls succeed, reply exactly: M22_LIVE_WT_DONE",
          isolation: "worktree",
          model: M22_LIVE_MODEL,
          task_id: taskId,
          wake_on: ["checkpoint:phase-1", "completed"],
        },
        ctx,
      );
      assert.equal(started.structuredContent?.status, "running");
      rootSession = String(started.structuredContent?.session_id ?? "");
      assert.ok(rootSession.length > 0);
      const statePath = path.join(taskDir, "state.json");
      const permissionGuard = () => assertNoUnexpectedPermissionAsked(repo, taskId, taskDir);

      const checkpointSeen = await waitForAsyncGuarded(
        () => {
          if (!fs.existsSync(statePath)) return Promise.resolve(false);
          const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
            checkpoints?: Array<{ name?: string; summary?: string }>;
          };
          return Promise.resolve(
            Boolean(state.checkpoints?.some((c) => c.name === "phase-1")),
          );
        },
        permissionGuard,
        240_000,
        750,
      );
      assert.ok(checkpointSeen, "live worker must call agy-bridge.bridge_report_checkpoint via Code Mode");
      const stateAfterCp = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        working_dir: string;
        checkpoints: Array<{ name: string; summary: string; untrusted: boolean }>;
        wake_on?: string[];
      };
      const cp = stateAfterCp.checkpoints.find((c) => c.name === "phase-1");
      assert.ok(cp, "phase-1 checkpoint missing");
      assert.equal(cp!.untrusted, true);
      assert.ok(
        cp!.summary.includes(canary),
        `checkpoint summary must prove live blackboard read resolved main .ai/blackboard/plan.md: ${cp!.summary}`,
      );
      assert.deepEqual(stateAfterCp.wake_on, ["checkpoint:phase-1", "completed"]);
      assert.equal(
        fs.existsSync(path.join(stateAfterCp.working_dir, ".ai")),
        false,
        "live sibling worktree must have zero .ai residue after blackboard read",
      );

      const finished = await waitForAsyncGuarded(
        () => {
          const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as { status?: string };
          return Promise.resolve(
            state.status === "completed" || state.status === "failed" || state.status === "cancelled",
          );
        },
        permissionGuard,
        240_000,
        750,
      );
      assert.ok(finished, "live worktree task must finish");
      const finalState = JSON.parse(fs.readFileSync(statePath, "utf8")) as { status: string; error?: string };
      assert.equal(
        finalState.status,
        "completed",
        `live worktree task must complete (error=${String(finalState.error ?? "")})`,
      );
      assert.ok(
        fs.existsSync(path.join(taskDir, "receipt.json")),
        "live worktree task must write receipt",
      );
      const events = readEventsJsonl(repo, taskId);
      assert.ok(events.some((e) => e.kind === "checkpoint.reported" && e.checkpoint_name === "phase-1"));
      assert.ok(
        events.some((e) => e.kind === "task.started" && JSON.stringify(e).includes("agy-bridge") === false),
      );
      assert.equal(
        daemon.getTaskManager().getClientMcpManager()?.listLocations().length ?? 0,
        0,
        "WS lease must detach after live task completion",
      );
      await daemon.dispatchTool("opencode_cleanup", { task_id: taskId, delete_branch: true }, ctx);
      cleanedUp = true;
    } finally {
      if (!cleanedUp) {
        await cleanupLiveTaskBestEffort(daemon, taskId, ctx);
      }
      if (rootSession) {
        await cleanupLiveSessionTree(rootSession).catch(() => undefined);
      }
      await daemon.shutdown().catch(() => undefined);
      await shutdownTestDaemon(stateDir).catch(() => undefined);
    }
    console.log(JSON.stringify({ step: "m2-2-live-codemode-blackboard-checkpoint" }));
  }

  /* ---- live ask ticket + daemon restart reattach + orchestrator reply ---- */
  {
    const stateDir = makeTempDir("oc-m22liveask-st-");
    const taskId = `oc-m22liveask${RUN_SUFFIX}`;
    const taskDir = path.join(repo, ".ai", "opencode-offload", "tasks", taskId);
    const statePath = path.join(taskDir, "state.json");
    const ctx = { callerWorkspace: repo, callerConversationId: "m22-live-ask-conv" };
    let ticketId = "";
    let rootSession = "";
    let daemon1: BridgeDaemon | undefined;
    let daemon2: BridgeDaemon | undefined;
    try {
      daemon1 = new BridgeDaemon({ stateDir, defaultWorkspace: repo });
      await daemon1.listen();
      const started = await daemon1.dispatchTool(
        "opencode_start",
        {
          goal:
            "You are an OpenCode offloaded worker with the agy-bridge client-mcp server attached. " +
            "Use the execute (Code Mode) tool to call: const r = await tools[\"agy-bridge\"].bridge_ask_orchestrator({ question: \"M22_LIVE_ASK_CANARY: reply with the required token\", options: [\"ALPHA\", \"BETA\"], blocking: true }); return r; " +
            "Do not run shell commands. Reply with ONLY the ticket_id string returned by the tool, then stop and wait for the orchestrator reply.",
          isolation: "readonly",
          model: M22_LIVE_MODEL,
          task_id: taskId,
          max_idle_seconds: 120,
        },
        ctx,
      );
      rootSession = String(started.structuredContent?.session_id ?? "");
      assert.ok(rootSession.length > 0);
      const permissionGuard = () => assertNoUnexpectedPermissionAsked(repo, taskId, taskDir);

      const ticketSeen = await waitForAsyncGuarded(
        () => {
          if (!fs.existsSync(statePath)) return Promise.resolve(false);
          const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
            pending_escalations?: Array<{ kind?: string; id?: string }>;
          };
          const ticket = state.pending_escalations?.find((e) => e.kind === "ticket");
          return Promise.resolve(Boolean(ticket?.id));
        },
        permissionGuard,
        240_000,
        750,
      );
      assert.ok(ticketSeen, "live worker must call agy-bridge.bridge_ask_orchestrator via Code Mode");
      const openState = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        status: string;
        idle_paused_since_ms?: number;
        pending_escalations: Array<{ kind: string; id: string }>;
        escalation_count: number;
      };
      const ticket = openState.pending_escalations.find((e) => e.kind === "ticket")!;
      ticketId = ticket.id;
      assert.equal(openState.status, "needs_input");
      assert.equal(typeof openState.idle_paused_since_ms, "number");
      assert.equal(openState.escalation_count, 1);
      const locSnap = daemon1.getTaskManager().getClientMcpManager()?.getLocationSnapshot(repo);
      assert.equal(locSnap?.attached, true, "live daemon must have attached agy-bridge WS");

      // Restart the daemon: WS must re-attach and the open ticket must reconcile.
      await daemon1.shutdown();
      daemon1 = undefined;
      daemon2 = new BridgeDaemon({ stateDir, defaultWorkspace: repo });
      await daemon2.listen();
      const reattached = await waitFor(
        () => Boolean(daemon2?.getTaskManager().getClientMcpManager()?.getLocationSnapshot(repo)?.attached),
        5000,
      );
      assert.ok(reattached, "live daemon restart must re-attach agy-bridge WS");
      const afterRestart = await daemon2.dispatchTool("opencode_status", { task_id: taskId }, ctx);
      assert.equal(afterRestart.structuredContent?.status, "needs_input");
      assert.equal(afterRestart.structuredContent?.escalation_count, 1);
      assert.equal(afterRestart.structuredContent?.pending_escalation_count, 1);

      const replied = await daemon2.dispatchTool(
        "opencode_respond",
        {
          task_id: taskId,
          escalation_id: ticketId,
          answer: "ALPHA",
        },
        ctx,
      );
      const delivered = (
        replied.structuredContent?.ticket_resolved as Record<string, unknown> | undefined
      )?.delivered_as;
      assert.ok(delivered === "steer" || delivered === "queue", `unexpected delivery: ${String(delivered)}`);

      const completed = await waitForAsyncGuarded(
        () => {
          const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as { status?: string };
          return Promise.resolve(
            state.status === "completed" || state.status === "failed" || state.status === "cancelled",
          );
        },
        permissionGuard,
        240_000,
        750,
      );
      assert.ok(completed, "live ask task must finish after orchestrator reply");
      const finalState = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        status: string;
        error?: string;
        tickets?: Array<{ status: string }>;
        idle_paused_since_ms?: number;
      };
      assert.equal(
        finalState.status,
        "completed",
        `live ask task must complete after reply (error=${String(finalState.error ?? "")})`,
      );
      assert.equal(finalState.tickets?.[0]?.status, "answered");
      assert.equal(finalState.idle_paused_since_ms, undefined);
      assert.ok(readEventsJsonl(repo, taskId).some((e) => e.kind === "ticket.answered"));
      assert.ok(fs.existsSync(path.join(taskDir, "receipt.json")));
    } finally {
      const liveDaemon = daemon2 ?? daemon1;
      await cleanupLiveTaskBestEffort(liveDaemon, taskId, ctx);
      if (rootSession) {
        await cleanupLiveSessionTree(rootSession).catch(() => undefined);
      }
      if (daemon1) await daemon1.shutdown().catch(() => undefined);
      if (daemon2) await daemon2.shutdown().catch(() => undefined);
      await shutdownTestDaemon(stateDir).catch(() => undefined);
    }
    console.log(JSON.stringify({ step: "m2-2-live-ask-ticket-restart" }));
  }

  /* ---- live degraded mode: OpenCode OpenAPI probe minus client-mcp ---- */
  {
    const stateDir = makeTempDir("oc-m22livedeg-st-");
    const degradedClient = new OpenCodeClient();
    const realProbe = await degradedClient.fetchOpenApiProbe();
    const degradedPaths = new Set(realProbe.paths);
    degradedPaths.delete("/api/experimental/client-mcp");
    degradedClient.fetchOpenApiProbe = async () => ({
      paths: degradedPaths,
      sessionPatchPermissions: realProbe.sessionPatchPermissions,
    });
    const daemon = new BridgeDaemon({
      stateDir,
      defaultWorkspace: repo,
      client: degradedClient,
      clientMcpTransport: null,
    });
    try {
      const status = await daemon.dispatchTool(
        "opencode_status",
        {},
        { callerWorkspace: repo, callerConversationId: "m22-live-deg" },
      );
      assert.equal(status.structuredContent?.conservative_mode, true);
      assert.ok(
        (status.structuredContent?.caps_degraded as string[] | undefined)?.includes("client_mcp"),
        "missing reverseMcp route must report caps_degraded: ['client_mcp']",
      );
      assert.equal(status.structuredContent?.opencode_version, service.version);
    } finally {
      await daemon.shutdown().catch(() => undefined);
      await shutdownTestDaemon(stateDir).catch(() => undefined);
    }
    console.log(JSON.stringify({ step: "m2-2-live-degraded-mode" }));
  }
}

/* ---------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  const ocBefore = new Set(listOcTmpLeaks());
  const restoreServiceEnv = isolateUnitServiceEnv();
  let envRestored = false;
  const restoreOnce = () => {
    if (!envRestored) {
      envRestored = true;
      restoreServiceEnv();
    }
  };
  try {
    await unitPolicyPermissions();
    await unitBlackboardConfinement();
    await unitBlackboardResources();
    await unitClientMcpProtocolAndRouting();
    await unitClientMcpLeaseResilience();
    await unitWakeOnCheckpoints();
    await unitAskTickets();
    await unitReplyAwaitTicketDelivery();
    await unitDaemonRestart();
    await unitDegradedMode();
    await unitReconnectAfterOpenApiOutage();
    restoreOnce();
    if (!UNIT_ONLY) {
      await liveOpenCodeSuite();
    }
    console.log(JSON.stringify({ step: "m2-2-e2e-pass", unit_only: UNIT_ONLY }));
  } finally {
    restoreOnce();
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
  assert.deepEqual(
    leaked,
    [],
    `zero new /tmp/oc-* or .oc-*.offload dirs after run, leaked: ${leaked.join(", ")}`,
  );
  console.log(JSON.stringify({ step: "m2-2-no-tmp-leaks", leaked: leaked.length }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
