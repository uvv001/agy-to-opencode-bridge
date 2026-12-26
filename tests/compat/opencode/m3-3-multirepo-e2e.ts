import assert from "node:assert/strict";
import { execFile as execFileCb, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import type { ClientMcpTransport } from "../../../src/bridge/client-mcp.ts";
import { BridgeDaemon, RpcError } from "../../../src/bridge/daemon.ts";
import { scrubbedEnv } from "../../../src/bridge/env.ts";
import {
  OpenCodeClient,
  isVersionInTestedRange,
  type SessionInfo,
  type SessionMessage,
} from "../../../src/bridge/opencode.ts";
import { isPidAlive, readWorkspaceRegistry } from "../../../src/bridge/state-dir.ts";
import { TaskManager } from "../../../src/bridge/task-manager.ts";
import { TOOL_DEFINITIONS } from "../../../src/bridge/tools.ts";
import { probeBwrapSandbox } from "../../../src/bridge/verify.ts";
import { closeAgent, loadServiceInfo, REPO_ROOT } from "../lib/opencode-client.ts";
import {
  makeIsolatedStateDir,
  resolveBridgeServerPath,
  resolveCompatTestModel,
  resolvePluginRoot,
  shutdownTestDaemon,
} from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);
const UNIT_ONLY = process.argv.includes("--unit-only") || process.env.M3_3_E2E_UNIT_ONLY === "1";
const RUN_SUFFIX = Date.now().toString(36).slice(-6);
const BRIDGE_SERVER = resolveBridgeServerPath();
const PLUGIN_ROOT = resolvePluginRoot();

const TEMP_DIRS: string[] = [];
const REPO_DIRS: string[] = [];
const SPAWNED_DAEMON_PIDS: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function isolateUnitServiceEnv(): () => void {
  const previous = process.env.XDG_STATE_HOME;
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const previousConfigFile = process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  const isolated = makeTempDir("oc-m33-xdg-");
  const serviceDir = path.join(isolated, "opencode");
  fs.mkdirSync(serviceDir, { recursive: true });
  fs.writeFileSync(
    path.join(serviceDir, "service.json"),
    JSON.stringify({
      id: "oc-m33-unit",
      version: "2.6.5",
      url: "http://127.0.0.1:9",
      pid: 0,
      password: "m33-unit-isolated-password",
    }),
    "utf8",
  );
  const isolatedConfigHome = makeTempDir("oc-m33-xdg-config-");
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, intervalMs = 20): Promise<boolean> {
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
  await runGitIn(dir, ["config", "user.email", "m33@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m33-test"]);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  await runGitIn(dir, ["add", "-A"]);
  await runGitIn(dir, ["commit", "-qm", "init"]);
  return dir;
}

function makeNonGitDir(prefix: string, files: Record<string, string>): string {
  const dir = makeTempDir(prefix);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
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

function readStateJson(root: string, taskId: string): Record<string, any> {
  return JSON.parse(
    fs.readFileSync(path.join(root, ".ai", "opencode-offload", "tasks", taskId, "state.json"), "utf8"),
  ) as Record<string, any>;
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

const RAW_MODELS = {
  data: [
    {
      id: "mock-model-1",
      modelID: "mock-model-1",
      providerID: "mock-provider",
      family: "mock-family",
      name: "Mock Model 1",
      variants: [{ id: "low", settings: {} }],
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      limit: { context: 1048576, output: 270000 },
      status: "active",
      enabled: true,
    },
  ],
};

/* ------------------------------- fake client ------------------------------- */

interface FakeSession {
  id: string;
  directory: string;
  messages: SessionMessage[];
  permissions: unknown[];
}

class FakeClientM33 {
  events: string[] = [];
  prompts: Array<{ sessionId: string; text: string; delivery?: string }> = [];
  synthetics: Array<{ sessionId: string; text: string }> = [];
  sessions = new Map<string, FakeSession>();
  askSessionIds = new Set<string>();
  primaryPromptCount = 0;
  onPrimaryPrompt: ((count: number, directory: string, text: string, sessionId: string) => void) | null = null;
  primaryAnswer = "primary reply M33_OK";
  askAnswer = "ask answer M33_ASK_OK";
  deleted: string[] = [];
  interrupted: string[] = [];
  createCount = 0;
  modelsCallCount = 0;
  /** Task ids whose primary session stays "active" (no outcome) until released. */
  holdTaskIds = new Set<string>();
  heldSessions = new Set<string>();
  private counter = 0;
  private msgCounter = 0;

  release(sessionId: string): void {
    this.heldSessions.delete(sessionId);
  }
  releaseTask(taskId: string): void {
    this.heldSessions.delete(`ses-${taskId}`);
  }
  isHeld(sessionId: string): boolean {
    return this.heldSessions.has(sessionId);
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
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
    return { paths: new Set(FULL_PATHS), sessionPatchPermissions: true };
  }
  async fetchOpenApiPaths(): Promise<Set<string>> {
    return new Set(FULL_PATHS);
  }

  async createSession(input: {
    directory: string;
    title: string;
    permissions: unknown[];
    taskId?: string;
    model?: unknown;
  }): Promise<SessionInfo> {
    this.createCount += 1;
    const isAsk = input.title.startsWith("offload-ask:");
    const id = !isAsk && input.taskId ? `ses-${input.taskId}` : this.nextId("ses-fake");
    if (isAsk) this.askSessionIds.add(id);
    if (input.taskId && this.holdTaskIds.has(input.taskId)) this.heldSessions.add(id);
    this.sessions.set(id, { id, directory: input.directory, messages: [], permissions: input.permissions });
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
  async injectSynthetic(sessionId: string, text: string): Promise<void> {
    this.synthetics.push({ sessionId, text });
  }

  async prompt(sessionId: string, text: string, delivery?: string): Promise<void> {
    this.events.push(`prompt:${sessionId}`);
    this.prompts.push({ sessionId, text, delivery });
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown session ${sessionId}`);
    if (this.askSessionIds.has(sessionId)) {
      this.pushMsg(session, "user", text);
      this.pushMsg(session, "assistant", this.askAnswer);
      return;
    }
    this.primaryPromptCount += 1;
    this.pushMsg(session, "user", text);
    this.onPrimaryPrompt?.(this.primaryPromptCount, session.directory, text, sessionId);
    this.pushMsg(session, "assistant", this.primaryAnswer);
  }

  async patchSessionPermissions(sessionId: string, permissions: unknown[]): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) s.permissions = permissions;
  }

  async forkSession(sessionId: string): Promise<SessionInfo> {
    this.events.push(`fork:${sessionId}`);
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

  async archiveSession(): Promise<void> {}
  async interrupt(sessionId: string): Promise<void> {
    this.interrupted.push(sessionId);
  }
  async deleteSession(sessionId: string): Promise<boolean> {
    this.deleted.push(sessionId);
    this.sessions.delete(sessionId);
    this.heldSessions.delete(sessionId);
    return true;
  }

  async listActive(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const sid of this.heldSessions) out[sid] = {};
    return out;
  }
  async listRunningShells(): Promise<unknown[]> {
    return [];
  }
  async listChildSessions(): Promise<unknown[]> {
    return [];
  }
  async listPendingPermissions(): Promise<unknown[]> {
    return [];
  }
  async listPendingForms(): Promise<unknown[]> {
    return [];
  }
  async replyPermission(): Promise<void> {}
  async replyForm(): Promise<void> {}
  async cancelForm(): Promise<void> {}

  async getSession(sessionId: string): Promise<SessionInfo> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session ${sessionId} not found (404)`);
    const held = this.heldSessions.has(sessionId);
    return {
      ...this.sessionInfo(sessionId),
      ...(held ? {} : { outcome: "succeeded" }),
    } as SessionInfo;
  }

  async listRecentMessagesDesc(sessionId: string): Promise<SessionMessage[]> {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    return [...s.messages].reverse();
  }
  async listMessagesAsc(sessionId: string): Promise<SessionMessage[]> {
    const s = this.sessions.get(sessionId);
    return s ? [...s.messages] : [];
  }
  async computeUsageTree(): Promise<unknown> {
    return {
      tokens_tree: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 },
      cost_usd_tree: 0,
      session_count: 1,
    };
  }
  async listModels(): Promise<unknown> {
    this.modelsCallCount += 1;
    return RAW_MODELS;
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

function asClient(fake: FakeClientM33): OpenCodeClient {
  return fake as unknown as OpenCodeClient;
}

/* ------------------------------ fake transport ------------------------------ */

class FakeSocket {
  readyState = 1;
  sent: string[] = [];
  location = "";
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
    if (this.readyState !== 1) throw new Error("FakeSocket send on closed socket");
    this.sent.push(String(data));
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {});
    this.emit("error", {});
  }
  emit(type: string, event: unknown): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb(event);
  }
  recv(frame: unknown): void {
    this.emit("message", { data: typeof frame === "string" ? frame : JSON.stringify(frame) });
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
        // ignore
      }
    }
    return out;
  }
}

class FakeTransport implements ClientMcpTransport {
  sockets: FakeSocket[] = [];
  mintCalls: string[] = [];
  private ticketCounter = 0;
  async mintTicket(location: string): Promise<{ ticket: string; expires_in?: number }> {
    this.mintCalls.push(location);
    this.ticketCounter += 1;
    return { ticket: `tkt-m33-${this.ticketCounter}`, expires_in: 60 };
  }
  connect(location: string, ticket: string): { ws: WebSocket; opened: Promise<void> } {
    void ticket;
    const ws = new FakeSocket();
    ws.location = location;
    this.sockets.push(ws);
    return { ws: ws as unknown as WebSocket, opened: Promise.resolve() };
  }
}

async function waitFrame(ws: FakeSocket, id: number): Promise<Record<string, unknown>> {
  const ok = await waitFor(() => ws.frames().some((f) => f.id === id), 5000, 10);
  assert.ok(ok, `expected frame id=${id}; sent=${JSON.stringify(ws.frames()).slice(0, 600)}`);
  return ws.frames().find((f) => f.id === id)!;
}

async function initializeFakeSocket(ws: FakeSocket): Promise<void> {
  ws.recv({
    jsonrpc: "2.0",
    id: 100,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "opencode", version: "2.6.5" },
    },
  });
  await waitFrame(ws, 100);
  ws.recv({ jsonrpc: "2.0", method: "notifications/initialized" });
}

async function callViaSocket(
  ws: FakeSocket,
  id: number,
  name: string,
  args: Record<string, unknown>,
  sessionId: string,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  ws.recv({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      _meta: { "ai.opencode/sessionID": sessionId, progressToken: id },
    },
  });
  const frame = await waitFrame(ws, id);
  const result = (frame.result ?? {}) as { isError?: boolean; content?: Array<{ text?: string }> };
  const text = result.content?.[0]?.text ?? "{}";
  return { isError: result.isError === true, payload: JSON.parse(text) as Record<string, unknown> };
}

function openSocketFor(transport: FakeTransport, location: string): FakeSocket {
  const matches = transport.sockets.filter(
    (s) => s.readyState === 1 && canonical(s.location) === canonical(location),
  );
  assert.ok(matches.length > 0, `no open fake socket for ${location}; sockets=${transport.sockets.map((s) => s.location).join(",")}`);
  return matches[matches.length - 1]!;
}

/* --------------------------------- helpers ---------------------------------- */

type Ctx = { callerWorkspace: string; callerConversationId: string };

function payloadOf(result: { structuredContent?: Record<string, unknown>; content: Array<{ text: string }> }): Record<string, any> {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, any>;
  }
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, any>;
}

async function dispatch(
  daemon: BridgeDaemon,
  name: string,
  args: Record<string, unknown>,
  ctx: Ctx,
): Promise<Record<string, any>> {
  return payloadOf(await daemon.dispatchTool(name, args, ctx));
}

async function dispatchRejects(
  daemon: BridgeDaemon,
  name: string,
  args: Record<string, unknown>,
  ctx: Ctx,
  pattern: RegExp,
  label: string,
): Promise<void> {
  await assert.rejects(
    () => daemon.dispatchTool(name, args, ctx),
    (err: unknown) => {
      assert.match(String(err instanceof Error ? err.message : err), pattern, `${label}: ${String(err)}`);
      return true;
    },
    label,
  );
}

async function driveToCompleted(
  daemon: BridgeDaemon,
  taskId: string,
  ctx: Ctx,
  timeoutMs = 180_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, any> = {};
  while (Date.now() < deadline) {
    last = await dispatch(daemon, "opencode_status", { task_id: taskId }, ctx);
    const status = String(last.status ?? "");
    if (status === "completed") return last;
    if (status === "failed" || status === "budget_exceeded" || status === "cancelled" || status === "rejected") {
      throw new Error(`task ${taskId} reached terminal failure '${status}': ${JSON.stringify(last).slice(0, 1200)}`);
    }
    if (status === "needs_permission") {
      await daemon.dispatchTool("opencode_respond", { task_id: taskId, decision: "once" }, ctx).catch(() => undefined);
    } else if (status === "needs_input") {
      await daemon
        .dispatchTool("opencode_respond", { task_id: taskId, answer: "proceed" }, ctx)
        .catch(() => undefined);
    }
    await sleep(400);
  }
  throw new Error(`timed out driving ${taskId} to completed; last=${JSON.stringify(last).slice(0, 800)}`);
}

async function runHook(
  scriptName: string,
  stdin: Record<string, unknown>,
  stateDir: string,
): Promise<Record<string, any>> {
  const scriptPath = path.join(PLUGIN_ROOT, "scripts", scriptName);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("sh", [scriptPath], {
      cwd: PLUGIN_ROOT,
      env: scrubbedEnv({ OPENCODE_OFFLOAD_STATE_DIR: stateDir }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let errText = "";
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      errText += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`hook ${scriptName} exited ${code}: ${errText}`));
    });
    child.stdin.write(`${JSON.stringify(stdin)}\n`);
    child.stdin.end();
  });
  return JSON.parse(stdout.trim() || "{}") as Record<string, any>;
}

function daemonPrivate(daemon: BridgeDaemon): {
  handleResourcesList(ctx: Ctx): Promise<Record<string, unknown>>;
  handleResourcesRead(params: Record<string, unknown>, ctx: Ctx): Promise<Record<string, unknown>>;
} {
  return daemon as unknown as {
    handleResourcesList(ctx: Ctx): Promise<Record<string, unknown>>;
    handleResourcesRead(params: Record<string, unknown>, ctx: Ctx): Promise<Record<string, unknown>>;
  };
}

async function udsCall(stateDir: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sockPath = path.join(stateDir, "bridge.sock");
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.setTimeout(10_000);
    let buf = "";
    sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const line = buf.split("\n")[0];
      if (line) {
        try {
          sock.destroy();
          resolve(JSON.parse(line) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      }
    });
    sock.on("error", reject);
    sock.on("timeout", () => {
      sock.destroy();
      reject(new Error("uds timeout"));
    });
  });
}

/* ------------------------------ stdio shim client ------------------------------ */

interface ShimResponse {
  jsonrpc: string;
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private nextId = 1;
  private exited = false;

  constructor(opts: { cwd: string; stateDir: string; conversationId: string }) {
    this.child = spawn("node", [BRIDGE_SERVER], {
      cwd: opts.cwd,
      env: {
        ...scrubbedEnv({
          PLUGIN_ROOT,
          OPENCODE_OFFLOAD_STATE_DIR: opts.stateDir,
          OPENCODE_OFFLOAD_IDLE_EXIT_MS: "60000",
          OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
        }),
        ANTIGRAVITY_CONVERSATION_ID: opts.conversationId,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let msg: ShimResponse;
      try {
        msg = JSON.parse(line) as ShimResponse;
      } catch {
        return;
      }
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`JSON-RPC error (${msg.error.code}): ${msg.error.message}`));
      else waiter.resolve(msg.result ?? {});
    });
    this.child.on("exit", () => {
      this.exited = true;
      for (const [, w] of this.pending) w.reject(new Error("shim exited"));
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async init(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "m3-3-multirepo-e2e", version: "0.1.0" },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  }

  kill(): void {
    if (!this.exited) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

/* ------------------------- unit: daemon cwd + caller ------------------------- */

async function unitDaemonCwdAndCallerWorkspaceFailClosed(): Promise<void> {
  const repoA = await makeTempRepo("oc-m33cwd-", { "README.md": "cwd repo\n" });
  const stateDir = makeIsolatedStateDir("oc-m33cwd-st-");
  TEMP_DIRS.push(stateDir);
  const shim = new StdioMcpClient({ cwd: repoA, stateDir, conversationId: "conv-cwd" });
  try {
    await shim.init();
    const toolsRes = await shim.request("tools/list", {});
    const toolNames = ((toolsRes.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    assert.equal(toolNames.length, TOOL_DEFINITIONS.length, `tools/list must have ${TOOL_DEFINITIONS.length} tools`);
    // Trigger daemon spawn exactly as a real shim would (from Repo A cwd).
    await shim.request(
      "tools/call",
      { name: "opencode_status", arguments: {} },
      60_000,
    );
    const lock = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.lock"), "utf8")) as { pid: number };
    const daemonPid = lock.pid;
    SPAWNED_DAEMON_PIDS.push(daemonPid);
    assert.ok(daemonPid > 0);
    const okAlive = await waitFor(() => isPidAlive(daemonPid), 5000);
    assert.ok(okAlive, "spawned daemon must be alive");
    const daemonCwd = canonical(`/proc/${daemonPid}/cwd`);
    assert.equal(daemonCwd, canonical(stateDir), `daemon cwd must be stateDir, got ${daemonCwd}`);
    assert.notEqual(daemonCwd, canonical(repoA), "daemon cwd must NEVER be the spawning repo");

    // Missing / whitespace callerWorkspace must fail closed on every UDS surface.
    const missingTools = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "opencode_status", arguments: {} },
    });
    assert.match(JSON.stringify(missingTools), /callerWorkspace is required/, `${JSON.stringify(missingTools)}`);
    const wsTools = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      callerWorkspace: "   ",
      callerConversationId: "conv-cwd",
      params: { name: "opencode_status", arguments: {} },
    });
    assert.match(JSON.stringify(wsTools), /callerWorkspace is required/, `${JSON.stringify(wsTools)}`);
    const missingList = await udsCall(stateDir, { jsonrpc: "2.0", id: 13, method: "resources/list", params: {} });
    assert.match(JSON.stringify(missingList), /callerWorkspace is required/, `${JSON.stringify(missingList)}`);
    const wsList = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 14,
      method: "resources/list",
      callerWorkspace: "  ",
      params: {},
    });
    assert.match(JSON.stringify(wsList), /callerWorkspace is required/, `${JSON.stringify(wsList)}`);
    const missingRead = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 15,
      method: "resources/read",
      params: { uri: "opencode://blackboard/plan" },
    });
    assert.match(JSON.stringify(missingRead), /callerWorkspace is required/, `${JSON.stringify(missingRead)}`);
    const wsRead = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 16,
      method: "resources/read",
      callerWorkspace: "\t",
      params: { uri: "opencode://blackboard/plan" },
    });
    assert.match(JSON.stringify(wsRead), /callerWorkspace is required/, `${JSON.stringify(wsRead)}`);
  } finally {
    shim.kill();
    await shutdownTestDaemon(stateDir).catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-daemon-cwd-and-caller-fail-closed" }));
}

/* ------------------------- unit: concurrent multi-repo ------------------------ */

const VERIFY_A_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import fs from "node:fs";',
  'import test from "node:test";',
  'test("canary written by worker", () => {',
  '  assert.equal(fs.readFileSync("canary.txt", "utf8").trim(), "A_CANARY");',
  "});",
  "",
].join("\n");

const CHECK_B_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import fs from "node:fs";',
  'import test from "node:test";',
  'test("canary written by worker", () => {',
  '  assert.equal(fs.readFileSync("canary.txt", "utf8").trim(), "B_CANARY");',
  "});",
  "",
].join("\n");

async function unitConcurrentMultiRepo(): Promise<void> {
  const repoA = await makeTempRepo("oc-m33ra-", {
    "package.json": JSON.stringify({ name: "repo-a", type: "module", scripts: {} }),
    "README.md": "repo A js\n",
    "verify.test.mjs": VERIFY_A_SCRIPT,
  });
  // Repo B: non-JS, zero package.json / node_modules / JS project files at base.
  const repoB = await makeTempRepo("oc-m33rb-", {
    "README.md": "repo B non-js\n",
    "data.txt": "B_DATA\n",
  });
  assert.equal(fs.existsSync(path.join(repoB, "package.json")), false);
  assert.equal(fs.existsSync(path.join(repoB, "node_modules")), false);
  for (const [repo, token] of [
    [repoA, "A_PLAN_CANARY"],
    [repoB, "B_PLAN_CANARY"],
  ] as const) {
    fs.mkdirSync(path.join(repo, ".ai", "blackboard"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".ai", "blackboard", "plan.md"), `${token}\n`, "utf8");
    fs.writeFileSync(path.join(repo, ".ai", "blackboard", "shared.md"), `${token}_SHARED\n`, "utf8");
  }
  fs.writeFileSync(path.join(repoA, ".ai", "blackboard", "only_a.md"), "ONLY_A_CONTENT\n", "utf8");

  const stateDir = makeTempDir("oc-m33conc-st-");
  const fake = new FakeClientM33();
  const transport = new FakeTransport();
  const taskA = `oc-m33a${RUN_SUFFIX}`;
  const taskB = `oc-m33b${RUN_SUFFIX}`;
  fake.holdTaskIds.add(taskA);
  fake.holdTaskIds.add(taskB);
  fake.onPrimaryPrompt = (_count, directory, _text, sessionId) => {
    if (sessionId === `ses-${taskA}`) {
      fs.writeFileSync(path.join(directory, "canary.txt"), "A_CANARY\n", "utf8");
    } else if (sessionId === `ses-${taskB}`) {
      fs.writeFileSync(path.join(directory, "canary.txt"), "B_CANARY\n", "utf8");
      fs.writeFileSync(path.join(directory, "check.test.mjs"), CHECK_B_SCRIPT, "utf8");
    }
  };
  // No defaultWorkspace: shared daemon with zero startup-workspace fallback.
  const daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: transport });
  const ctxA: Ctx = { callerWorkspace: repoA, callerConversationId: "conv-m33-a" };
  const ctxB: Ctx = { callerWorkspace: repoB, callerConversationId: "conv-m33-b" };
  try {
    await daemon.listen();
    const [startedA, startedB] = await Promise.all([
      dispatch(
        daemon,
        "opencode_start",
        {
          goal: "create canary.txt with A_CANARY",
          workspace: repoA,
          isolation: "worktree",
          task_id: taskA,
          mode: "implement",
          verification: { commands: [{ argv: ["node", "--test", "verify.test.mjs"] }], timeout_seconds: 120 },
        },
        ctxA,
      ),
      dispatch(
        daemon,
        "opencode_start",
        {
          goal: "create canary.txt with B_CANARY and check.test.mjs",
          workspace: repoB,
          isolation: "worktree",
          task_id: taskB,
          mode: "implement",
          verification: { commands: [{ argv: ["node", "--test", "check.test.mjs"] }], timeout_seconds: 120 },
        },
        ctxB,
      ),
    ]);
    assert.equal(startedA.status, "running", JSON.stringify(startedA));
    assert.equal(startedB.status, "running", JSON.stringify(startedB));

    // Concurrent on ONE daemon.
    const statusA0 = await dispatch(daemon, "opencode_status", {}, ctxA);
    assert.equal(statusA0.active_count, 2, `active_count must be 2 concurrently: ${JSON.stringify(statusA0)}`);
    const idsA = ((statusA0.tasks as Array<{ task_id: string }>) ?? []).map((t) => t.task_id);
    assert.deepEqual(new Set(idsA), new Set([taskA]), "A status list must contain only A task");
    const statusB0 = await dispatch(daemon, "opencode_status", {}, ctxB);
    const idsB = ((statusB0.tasks as Array<{ task_id: string }>) ?? []).map((t) => t.task_id);
    assert.deepEqual(new Set(idsB), new Set([taskB]), "B status list must contain only B task");

    // Independent Tier A WS attachments (per worktree Location) + blackboards.
    const stateA = readStateJson(repoA, taskA);
    const stateB = readStateJson(repoB, taskB);
    const wtA = String(stateA.working_dir);
    const wtB = String(stateB.working_dir);
    assert.notEqual(canonical(wtA), canonical(wtB));
    const wsA = openSocketFor(transport, wtA);
    const wsB = openSocketFor(transport, wtB);
    assert.notEqual(wsA, wsB, "each repo Location needs its own WS");
    await initializeFakeSocket(wsA);
    await initializeFakeSocket(wsB);
    const bbA = await callViaSocket(wsA, 201, "bridge_read_blackboard", { key: "plan" }, `ses-${taskA}`);
    assert.equal(bbA.isError, false, JSON.stringify(bbA.payload));
    assert.equal(bbA.payload.content, "A_PLAN_CANARY\n");
    const bbB = await callViaSocket(wsB, 202, "bridge_read_blackboard", { key: "plan" }, `ses-${taskB}`);
    assert.equal(bbB.isError, false, JSON.stringify(bbB.payload));
    assert.equal(bbB.payload.content, "B_PLAN_CANARY\n");
    const crossBb = await callViaSocket(wsA, 203, "bridge_read_blackboard", { key: "plan" }, `ses-${taskB}`);
    assert.equal(crossBb.isError, true, "wsA must refuse B session (cross-workspace)");
    const cpA = await callViaSocket(
      wsA,
      204,
      "bridge_report_checkpoint",
      { name: "a-cp", summary: "A_CP_CANARY" },
      `ses-${taskA}`,
    );
    assert.equal(cpA.isError, false, JSON.stringify(cpA.payload));
    assert.equal(cpA.payload.recorded, true);
    const cpCross = await callViaSocket(
      wsB,
      205,
      "bridge_report_checkpoint",
      { name: "x-cp", summary: "nope" },
      `ses-${taskA}`,
    );
    assert.equal(cpCross.isError, true, "wsB must refuse A session");
    assert.ok(
      ((readStateJson(repoA, taskA).checkpoints ?? []) as Array<{ name: string }>).some((c) => c.name === "a-cp"),
      "checkpoint must persist on A",
    );
    assert.ok(
      !(((readStateJson(repoB, taskB).checkpoints ?? []) as Array<{ name: string }>).map((c) => c.name).includes("a-cp")),
      "A checkpoint must never appear on B",
    );

    // Strict cross-repo isolation while both are running.
    const crossOps: Array<[string, Record<string, unknown>]> = [
      ["opencode_status", { task_id: taskA }],
      ["opencode_await", { task_id: taskA, timeout_ms: 10 }],
      ["opencode_read_artifact", { task_id: taskA, kind: "receipt" }],
      ["opencode_attach", { task_id: taskA }],
      ["opencode_poll", { task_ids: [taskA], wait_ms: 10 }],
      ["opencode_steer", { task_id: taskA, text: "intrude" }],
      ["opencode_continue", { task_id: taskA, instruction: "intrude" }],
      ["opencode_ask", { task_id: taskA, question: "intrude?" }],
      ["opencode_land", { task_id: taskA, dry_run: true }],
      ["opencode_cleanup", { task_id: taskA, delete_branch: false }],
      ["opencode_cancel", { task_id: taskA }],
      ["opencode_respond", { task_id: taskA, decision: "once" }],
    ];
    for (const [op, args] of crossOps) {
      await dispatchRejects(daemon, op, args, ctxB, /Cross-workspace access denied/, `B->A ${op} must be denied`);
    }
    for (const [op, args] of crossOps) {
      const bArgs = { ...args, task_id: taskB, task_ids: [taskB] };
      await dispatchRejects(daemon, op, bArgs, ctxA, /Cross-workspace access denied/, `A->B ${op} must be denied`);
    }
    // Resources isolation (tasks + blackboard).
    const priv = daemonPrivate(daemon);
    const listB = await priv.handleResourcesList(ctxB);
    const urisB = ((listB.resources as Array<{ uri: string }>) ?? []).map((r) => r.uri).join("\n");
    assert.ok(!urisB.includes(taskA), `B resources/list must not mention A task: ${urisB}`);
    await assert.rejects(
      () => priv.handleResourcesRead({ uri: `opencode://tasks/${taskA}/receipt` }, ctxB),
      (err: unknown) => err instanceof RpcError && err.code === -32001,
      "B reading A receipt resource must be -32001",
    );
    const bbResB = await priv.handleResourcesRead({ uri: "opencode://blackboard/shared" }, ctxB);
    assert.equal(((bbResB.contents as Array<{ text: string }>)[0] ?? {}).text, "B_PLAN_CANARY_SHARED\n");
    await assert.rejects(
      () => priv.handleResourcesRead({ uri: "opencode://blackboard/only_a" }, ctxB),
      (err: unknown) => err instanceof RpcError && err.code === -32002,
      "B reading only_a blackboard must be not-found",
    );
    // provider_health isolation via opencode_models.
    const tm = daemon.getTaskManager();
    tm.recordProviderHealth(
      "wsprov-m33",
      "idle error: type=provider.auth status=401 message=SECRET-A-M33",
      "idle error: type=provider.auth status=401 message=SECRET-A-M33",
      Date.now(),
      repoA,
    );
    const modelsB = await dispatch(daemon, "opencode_models", {}, ctxB);
    assert.ok(!JSON.stringify(modelsB.provider_health ?? {}).includes("SECRET-A-M33"), "B models must not leak A provider_health");
    assert.ok(!("wsprov-m33" in ((modelsB.provider_health as Record<string, unknown>) ?? {})), "B provider_health must exclude A-only provider");
    const modelsA = await dispatch(daemon, "opencode_models", {}, ctxA);
    assert.ok("wsprov-m33" in ((modelsA.provider_health as Record<string, unknown>) ?? {}), "A models must include A provider_health");
    // Consistent scoping across the repo's subdirectories + sibling worktree:
    // health recorded from a Repo A subdirectory is visible from the main
    // checkout and from A's worktree Location, never from Repo B, and no raw
    // host paths appear anywhere in provider_health.
    const subdirA = path.join(repoA, "sub", "deep");
    fs.mkdirSync(subdirA, { recursive: true });
    const nonGitDirForHealth = makeNonGitDir("oc-m33phng-", { "notes.txt": "ph ng\n" });
    tm.recordProviderHealth(
      "wsprov-sub-m33",
      "idle error: type=provider.free-limit status=429 retryAfterMs=60000 message=SECRET-SUB-A",
      "idle error: type=provider.free-limit status=429 retryAfterMs=60000 message=SECRET-SUB-A",
      Date.now(),
      subdirA,
    );
    const healthMain = tm.getProviderHealth(repoA);
    assert.ok("wsprov-sub-m33" in healthMain, "main checkout must share subdir-recorded provider_health");
    assert.ok(!JSON.stringify(healthMain).includes(canonical(repoA)), "provider_health must contain zero raw host paths (repoA)");
    assert.ok(!JSON.stringify(healthMain).includes(canonical(subdirA)), "provider_health must contain zero raw host paths (subdir)");
    const healthWorktree = tm.getProviderHealth(wtA);
    assert.ok("wsprov-sub-m33" in healthWorktree, "sibling worktree must share Repo A provider_health");
    const healthSubViaModels = await dispatch(
      daemon,
      "opencode_models",
      {},
      { callerWorkspace: subdirA, callerConversationId: "conv-m33-a" },
    );
    assert.ok(
      "wsprov-sub-m33" in ((healthSubViaModels.provider_health as Record<string, unknown>) ?? {}),
      "opencode_models from a Repo A subdirectory must share Repo A provider_health",
    );
    assert.ok(!JSON.stringify(healthSubViaModels.provider_health ?? {}).includes(canonical(repoA)), "subdir models provider_health must contain zero raw host paths");
    const healthB2 = tm.getProviderHealth(repoB);
    assert.ok(!("wsprov-sub-m33" in healthB2), "Repo B must never see Repo A subdir provider_health");
    assert.ok(!JSON.stringify(healthB2).includes("SECRET-SUB-A"), "Repo B must never see Repo A subdir error");
    const healthNG = tm.getProviderHealth(nonGitDirForHealth);
    assert.ok(!("wsprov-sub-m33" in healthNG), "non-git folder must never see Repo A provider_health");
    assert.ok(!("wsprov-m33" in healthNG), "non-git folder must never see Repo A main provider_health");

    // Owner attach + steer while running.
    const attached = await dispatch(daemon, "opencode_attach", { task_id: taskA }, ctxA);
    assert.equal(attached.attached, true);
    const steered = await dispatch(daemon, "opencode_steer", { task_id: taskA, text: "keep going A" }, ctxA);
    assert.ok(steered.delivered_as === "steer" || steered.delivered_as === "queue", JSON.stringify(steered));
    const awaitedB = await dispatch(daemon, "opencode_await", { task_id: taskB, timeout_ms: 10 }, ctxB);
    assert.equal(String(awaitedB.status), "running");

    // Release both workers; verification (bwrap) must pass in both repos.
    fake.releaseTask(taskA);
    fake.releaseTask(taskB);
    const doneA = await driveToCompleted(daemon, taskA, ctxA);
    const doneB = await driveToCompleted(daemon, taskB, ctxB);
    const bwrapAvailable = probeBwrapSandbox().available;
    for (const [label, done] of [
      ["A", doneA],
      ["B", doneB],
    ] as const) {
      const verification = (done as any).verification as Record<string, any> | undefined;
      assert.ok(verification, `${label} receipt must carry verification`);
      assert.equal(verification!.passed, true, `${label} verification must pass: ${JSON.stringify(verification)}`);
      if (bwrapAvailable) {
        assert.equal(verification!.sandbox, "bwrap", `${label} verification sandbox must be bwrap`);
      }
    }
    assert.ok(((doneA.git?.changed_files ?? []) as string[]).includes("canary.txt"), "A changed_files must include canary");
    assert.ok(((doneB.git?.changed_files ?? []) as string[]).includes("canary.txt"), "B changed_files must include canary");

    // Poll + read_artifact + ask (owner surfaces) after completion.
    const polled = await dispatch(daemon, "opencode_poll", { task_ids: [taskA], wait_ms: 10 }, ctxA);
    assert.equal(polled.timed_out, false, `poll must wake, not time out: ${JSON.stringify(polled).slice(0, 600)}`);
    assert.equal(polled.woken_task_id, taskA, `poll must require an actual wake for ${taskA}: ${JSON.stringify(polled).slice(0, 600)}`);
    const patchA = await dispatch(daemon, "opencode_read_artifact", { task_id: taskA, kind: "patch" }, ctxA);
    assert.ok(String(patchA.content ?? "").includes("A_CANARY"), "A patch must contain A_CANARY");
    assert.ok(!String(patchA.content ?? "").includes("B_CANARY"), "A patch must never contain B_CANARY");
    fake.askAnswer = "A_ASK_CANARY_ANSWER";
    const asked = await dispatch(daemon, "opencode_ask", { task_id: taskA, question: "What canary did you write?" }, ctxA);
    assert.equal(asked.status, "ok", JSON.stringify(asked));
    assert.ok(String(asked.answer ?? "").includes("A_ASK_CANARY_ANSWER"));

    // Continue A (owner), then drive to completed again.
    fake.holdTaskIds.add(taskA);
    fake.heldSessions.add(`ses-${taskA}`);
    const continued = await dispatch(
      daemon,
      "opencode_continue",
      { task_id: taskA, instruction: "confirm canary.txt still contains A_CANARY" },
      ctxA,
    );
    assert.equal(continued.continued, true, JSON.stringify(continued));
    fake.releaseTask(taskA);
    await driveToCompleted(daemon, taskA, ctxA);

    // Hooks: completed+unlanded tasks surface only to their own repo/conv.
    daemon.writeStatus();
    const artDir = makeTempDir("oc-m33hooks-");
    const ssA = await runHook("session-start.sh", { workspacePaths: [repoA], conversationId: "conv-m33-a" }, stateDir);
    assert.ok(JSON.stringify(ssA).includes(taskA) && !JSON.stringify(ssA).includes(taskB), `session-start A isolation: ${JSON.stringify(ssA)}`);
    const ssB = await runHook("session-start.sh", { workspacePaths: [repoB], conversationId: "conv-m33-b" }, stateDir);
    assert.ok(JSON.stringify(ssB).includes(taskB) && !JSON.stringify(ssB).includes(taskA), `session-start B isolation: ${JSON.stringify(ssB)}`);
    const preA = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [repoA], conversationId: "conv-m33-a", artifactDirectoryPath: artDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(JSON.stringify(preA).includes(taskA) && !JSON.stringify(preA).includes(taskB), `pre-invocation A isolation: ${JSON.stringify(preA)}`);
    const preB = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [repoB], conversationId: "conv-m33-b", artifactDirectoryPath: artDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(JSON.stringify(preB).includes(taskB) && !JSON.stringify(preB).includes(taskA), `pre-invocation B isolation: ${JSON.stringify(preB)}`);
    const preCross = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [repoB], conversationId: "conv-m33-a", artifactDirectoryPath: artDir, invocationNum: 2, initialNumSteps: 2 },
      stateDir,
    );
    assert.ok(!JSON.stringify(preCross).includes(taskA), `pre-invocation B must never mention A task: ${JSON.stringify(preCross)}`);
    const stopA = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [repoA], conversationId: "conv-m33-a" },
      stateDir,
    );
    assert.ok(JSON.stringify(stopA).includes(taskA) && !JSON.stringify(stopA).includes(taskB), `stop-gate A isolation: ${JSON.stringify(stopA)}`);
    const stopB = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [repoB], conversationId: "conv-m33-b" },
      stateDir,
    );
    assert.ok(JSON.stringify(stopB).includes(taskB) && !JSON.stringify(stopB).includes(taskA), `stop-gate B isolation: ${JSON.stringify(stopB)}`);

    // Land dry-run then real, both repos; then cleanup.
    for (const [taskId, ctx, repo, canary] of [
      [taskA, ctxA, repoA, "A_CANARY"],
      [taskB, ctxB, repoB, "B_CANARY"],
    ] as const) {
      const dry = await dispatch(daemon, "opencode_land", { task_id: taskId, dry_run: true }, ctx);
      assert.equal(dry.can_land, true, `dry land ${taskId}: ${JSON.stringify(dry)}`);
      assert.equal(dry.landed, false);
      const landed = await dispatch(daemon, "opencode_land", { task_id: taskId, dry_run: false }, ctx);
      assert.equal(landed.landed, true, `land ${taskId}: ${JSON.stringify(landed)}`);
      assert.equal(fs.readFileSync(path.join(repo, "canary.txt"), "utf8").trim(), canary);
    }
    for (const [taskId, ctx] of [
      [taskA, ctxA],
      [taskB, ctxB],
    ] as const) {
      const cleaned = await dispatch(daemon, "opencode_cleanup", { task_id: taskId, delete_branch: true }, ctx);
      assert.equal(cleaned.cleaned_up, true);
    }
    assert.ok(fake.deleted.includes(`ses-${taskA}`) && fake.deleted.includes(`ses-${taskB}`), "cleanup must delete both sessions");
    assert.equal(fs.existsSync(path.join(siblingOffloadDir(repoA), taskA)), false, "A worktree must be removed");
    assert.equal(fs.existsSync(path.join(siblingOffloadDir(repoB), taskB)), false, "B worktree must be removed");
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-concurrent-multi-repo-unit" }));
}

/* ----------------------- unit: deleted-first-repo ----------------------- */

async function unitDeletedFirstRepoResilience(): Promise<void> {
  const repoA = await makeTempRepo("oc-m33delA-", { "README.md": "del A\n" });
  const repoB = await makeTempRepo("oc-m33delB-", { "README.md": "del B\n", "data.txt": "B\n" });
  const stateDir = makeTempDir("oc-m33del-st-");
  const fake = new FakeClientM33();
  const taskA = `oc-m33delA${RUN_SUFFIX}`;
  const taskB = `oc-m33delB${RUN_SUFFIX}`;
  fake.onPrimaryPrompt = (_c, directory, _t, sessionId) => {
    if (sessionId === `ses-${taskA}`) fs.writeFileSync(path.join(directory, "canary.txt"), "DEL_A\n", "utf8");
    if (sessionId === `ses-${taskB}`) fs.writeFileSync(path.join(directory, "canary.txt"), "DEL_B\n", "utf8");
  };
  const ctxA: Ctx = { callerWorkspace: repoA, callerConversationId: "conv-del-a" };
  const ctxB: Ctx = { callerWorkspace: repoB, callerConversationId: "conv-del-b" };
  let daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: null });
  try {
    await daemon.listen();
    await dispatch(
      daemon,
      "opencode_start",
      { goal: "create canary", workspace: repoA, isolation: "worktree", task_id: taskA },
      ctxA,
    );
    await driveToCompleted(daemon, taskA, ctxA);
    assert.ok(readWorkspaceRegistry(stateDir).includes(canonical(repoA)), "registry must contain A before deletion");

    // Delete the spawning repo from disk; the shared daemon (cwd=stateDir) lives on.
    fs.rmSync(repoA, { recursive: true, force: true });
    assert.equal(fs.existsSync(repoA), false);

    // Full task in Repo B on the SAME daemon.
    await dispatch(
      daemon,
      "opencode_start",
      { goal: "create canary", workspace: repoB, isolation: "worktree", task_id: taskB },
      ctxB,
    );
    const doneB = await driveToCompleted(daemon, taskB, ctxB);
    assert.ok(((doneB.git?.changed_files ?? []) as string[]).includes("canary.txt"));

    await daemon.shutdown().catch(() => undefined);
    // Reload: constructor prunes deleted A from workspaces.json, B restores.
    daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: null });
    await daemon.listen();
    const registry = readWorkspaceRegistry(stateDir);
    assert.ok(!registry.includes(canonical(repoA)), `registry must prune deleted A: ${JSON.stringify(registry)}`);
    assert.ok(registry.includes(canonical(repoB)), `registry must keep B: ${JSON.stringify(registry)}`);
    const restoredB = await dispatch(daemon, "opencode_status", { task_id: taskB }, ctxB);
    assert.equal(restoredB.status, "completed", JSON.stringify(restoredB));
    await dispatchRejects(daemon, "opencode_status", { task_id: taskB }, ctxA, /Cross-workspace access denied/, "deleted-A ctx must not access B task");
    const receiptB = await dispatch(daemon, "opencode_read_artifact", { task_id: taskB, kind: "receipt" }, ctxB);
    assert.ok(String(receiptB.content ?? "").includes(taskB));
    const cleanedB = await dispatch(daemon, "opencode_cleanup", { task_id: taskB, delete_branch: true }, ctxB);
    assert.equal(cleanedB.cleaned_up, true);
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-deleted-first-repo-unit" }));
}

/* --------------------------- unit: non-git folders --------------------------- */

async function unitNonGitSemantics(): Promise<void> {
  const dirA = makeNonGitDir("oc-m33ngA-", { "notes.txt": "NG_A_NOTES\n" });
  const dirB = makeNonGitDir("oc-m33ngB-", { "notes.txt": "NG_B_NOTES\n" });
  for (const [dir, token] of [
    [dirA, "NG_A_PLAN"],
    [dirB, "NG_B_PLAN"],
  ] as const) {
    fs.mkdirSync(path.join(dir, ".ai", "blackboard"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".ai", "blackboard", "plan.md"), `${token}\n`, "utf8");
  }
  const gitRepo = await makeTempRepo("oc-m33nggit-", { "README.md": "ng git neighbor\n" });
  const stateDir = makeTempDir("oc-m33ng-st-");
  const fake = new FakeClientM33();
  const transport = new FakeTransport();
  const taskA = `oc-m33ngA${RUN_SUFFIX}`;
  const taskB = `oc-m33ngB${RUN_SUFFIX}`;
  fake.holdTaskIds.add(taskA);
  const daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: transport });
  const ctxA: Ctx = { callerWorkspace: dirA, callerConversationId: "conv-ng-a" };
  const ctxB: Ctx = { callerWorkspace: dirB, callerConversationId: "conv-ng-b" };
  const ctxGit: Ctx = { callerWorkspace: gitRepo, callerConversationId: "conv-ng-git" };
  const tm = daemon.getTaskManager();
  try {
    await daemon.listen();
    const createsBefore = fake.createCount;
    // worktree (explicit and omitted-default) fails fast with ZERO side effects.
    await dispatchRejects(
      daemon,
      "opencode_start",
      { goal: "worktree on non-git", workspace: dirA, isolation: "worktree", task_id: `oc-m33ngwf${RUN_SUFFIX}` },
      ctxA,
      /not a git repository.*readonly|readonly.*non-git/i,
      "non-git worktree must fail fast",
    );
    await dispatchRejects(
      daemon,
      "opencode_start",
      { goal: "default isolation on non-git", workspace: dirA, task_id: `oc-m33ngdf${RUN_SUFFIX}` },
      ctxA,
      /not a git repository/i,
      "non-git default isolation must fail fast",
    );
    await assert.rejects(
      () => tm.startTask({ goal: "tm worktree on non-git", workspace: dirA, task_id: `oc-m33ngtm${RUN_SUFFIX}` }),
      /not a git repository/i,
    );
    assert.equal(fake.createCount, createsBefore, "failed non-git worktree starts must create zero sessions");
    assert.equal(fs.existsSync(siblingOffloadDir(dirA)), false, "failed non-git worktree must create zero .offload dirs");
    assert.equal(fs.existsSync(path.join(dirA, ".ai", "opencode-offload")), false, "failed non-git worktree must create zero .ai/opencode-offload task dirs");
    {
      const registry = readWorkspaceRegistry(stateDir);
      assert.ok(!registry.includes(canonical(dirA)), `failed starts must not pollute workspaces.json: ${JSON.stringify(registry)}`);
    }
    // Nonexistent / non-directory workspaces fail closed DISTINCTLY: the
    // caller workspace matches the target exactly, so the daemon authority
    // check passes and TaskManager's own existence/shape rejection surfaces
    // (never masked behind Cross-workspace access denied).
    const missingWs = path.join(dirA, "no-such-dir");
    await assert.rejects(
      () =>
        daemon.dispatchTool(
          "opencode_start",
          { goal: "missing dir", workspace: missingWs, isolation: "readonly", task_id: `oc-m33ngmiss${RUN_SUFFIX}` },
          { callerWorkspace: missingWs, callerConversationId: "conv-ng-a" },
        ),
      (err: unknown) => {
        const msg = String(err instanceof Error ? err.message : err);
        assert.match(msg, /does not exist/i, `nonexistent workspace must reject as does-not-exist: ${msg}`);
        assert.ok(!/Cross-workspace access denied/i.test(msg), `nonexistent rejection must not be masked as cross-workspace: ${msg}`);
        return true;
      },
      "nonexistent workspace must fail closed distinctly",
    );
    const fileWs = path.join(dirA, "notes.txt");
    await assert.rejects(
      () =>
        daemon.dispatchTool(
          "opencode_start",
          { goal: "file workspace", workspace: fileWs, isolation: "readonly", task_id: `oc-m33ngfile${RUN_SUFFIX}` },
          { callerWorkspace: fileWs, callerConversationId: "conv-ng-a" },
        ),
      (err: unknown) => {
        const msg = String(err instanceof Error ? err.message : err);
        assert.match(msg, /not a directory/i, `file workspace must reject as not-a-directory: ${msg}`);
        assert.ok(!/Cross-workspace access denied/i.test(msg), `file workspace rejection must not be masked as cross-workspace: ${msg}`);
        return true;
      },
      "file workspace must fail closed distinctly",
    );
    await assert.rejects(
      () => tm.startTask({ goal: "missing dir tm", workspace: path.join(dirA, "no-such-dir"), isolation: "readonly", task_id: `oc-m33ngmiss2${RUN_SUFFIX}` }),
      /does not exist/i,
      "TM must reject nonexistent workspace with exact message",
    );
    await assert.rejects(
      () => tm.startTask({ goal: "file workspace tm", workspace: path.join(dirA, "notes.txt"), isolation: "readonly", task_id: `oc-m33ngfile2${RUN_SUFFIX}` }),
      /not a directory/i,
      "TM must reject non-directory workspace with exact message",
    );

    // readonly succeeds cleanly on non-git.
    const started = await dispatch(
      daemon,
      "opencode_start",
      { goal: "summarize notes.txt", workspace: dirA, isolation: "readonly", task_id: taskA },
      ctxA,
    );
    assert.equal(started.status, "running", JSON.stringify(started));
    const persisted = readStateJson(dirA, taskA);
    assert.equal(persisted.repo_root, canonical(dirA));
    assert.equal(persisted.artifact_root, canonical(dirA));
    assert.equal(persisted.working_dir, canonical(dirA));
    assert.equal(persisted.git_common_dir, undefined, "non-git task must have no git_common_dir");
    assert.equal(persisted.isolation, "readonly");

    // Tier A on non-git Location: blackboard + checkpoint.
    const wsNG = openSocketFor(transport, canonical(dirA));
    await initializeFakeSocket(wsNG);
    const bb = await callViaSocket(wsNG, 301, "bridge_read_blackboard", { key: "plan" }, `ses-${taskA}`);
    assert.equal(bb.isError, false, JSON.stringify(bb.payload));
    assert.equal(bb.payload.content, "NG_A_PLAN\n");
    const cp = await callViaSocket(wsNG, 302, "bridge_report_checkpoint", { name: "ng-cp", summary: "NG_CP" }, `ses-${taskA}`);
    assert.equal(cp.isError, false, JSON.stringify(cp.payload));

    // Isolation: NG-B and a git repo can neither see nor touch the NG-A task.
    const listB = await dispatch(daemon, "opencode_status", {}, ctxB);
    assert.ok(!(((listB.tasks as Array<{ task_id: string }>) ?? []).map((t) => t.task_id).includes(taskA)), "NG-B list must exclude NG-A task");
    const listGit = await dispatch(daemon, "opencode_status", {}, ctxGit);
    assert.ok(!(((listGit.tasks as Array<{ task_id: string }>) ?? []).map((t) => t.task_id).includes(taskA)), "git list must exclude NG-A task");
    await dispatchRejects(daemon, "opencode_status", { task_id: taskA }, ctxB, /Cross-workspace access denied/, "NG-B status on NG-A denied");
    await dispatchRejects(daemon, "opencode_read_artifact", { task_id: taskA, kind: "receipt" }, ctxGit, /Cross-workspace access denied/, "git read_artifact on NG-A denied");
    await dispatchRejects(daemon, "opencode_land", { task_id: taskA, dry_run: true }, ctxB, /Cross-workspace access denied/, "NG-B land on NG-A denied");
    const priv = daemonPrivate(daemon);
    const bbResB = await priv.handleResourcesRead({ uri: "opencode://blackboard/plan" }, ctxB);
    assert.equal(((bbResB.contents as Array<{ text: string }>)[0] ?? {}).text, "NG_B_PLAN\n", "NG-B blackboard resource must be its own");

    // Hooks: status.json carries gitCommonDir:null; hooks isolate NG-A.
    daemon.writeStatus();
    const statusJson = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
      tasks: Array<{ task_id: string; gitCommonDir: unknown; workspacePath: string }>;
    };
    const entry = (statusJson.tasks ?? []).find((t) => t.task_id === taskA);
    assert.ok(entry, "status.json must contain NG-A task");
    assert.equal(entry!.gitCommonDir, null, "non-git status entry must write gitCommonDir:null, never a folder path");
    const hookA = await runHook("session-start.sh", { workspacePaths: [dirA], conversationId: "conv-ng-a" }, stateDir);
    assert.ok(JSON.stringify(hookA).includes(taskA), `NG-A session-start must surface task: ${JSON.stringify(hookA)}`);
    const hookB = await runHook("session-start.sh", { workspacePaths: [dirB], conversationId: "conv-ng-b" }, stateDir);
    assert.ok(!JSON.stringify(hookB).includes(taskA), "NG-B session-start must never mention NG-A task");
    const hookGit = await runHook("session-start.sh", { workspacePaths: [gitRepo], conversationId: "conv-ng-git" }, stateDir);
    assert.ok(!JSON.stringify(hookGit).includes(taskA), "git session-start must never mention NG-A task");
    // ALL 3 hooks while NG-A is still running (held), for NG-A / NG-B / git.
    const ngArtDir = makeTempDir("oc-m33nghooks-");
    const preNGA = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [dirA], conversationId: "conv-ng-a", artifactDirectoryPath: ngArtDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(JSON.stringify(preNGA).includes(taskA), `NG-A pre-invocation must surface running task: ${JSON.stringify(preNGA)}`);
    const preNGB = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [dirB], conversationId: "conv-ng-b", artifactDirectoryPath: ngArtDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(!JSON.stringify(preNGB).includes(taskA), "NG-B pre-invocation must never mention NG-A task");
    const preNGGit = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [gitRepo], conversationId: "conv-ng-git", artifactDirectoryPath: ngArtDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(!JSON.stringify(preNGGit).includes(taskA), "git pre-invocation must never mention NG-A task");
    const stopNGA = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [dirA], conversationId: "conv-ng-a" },
      stateDir,
    );
    assert.ok(JSON.stringify(stopNGA).includes(taskA), `NG-A stop-gate must gate on running task: ${JSON.stringify(stopNGA)}`);
    const stopNGB = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [dirB], conversationId: "conv-ng-b" },
      stateDir,
    );
    assert.ok(!JSON.stringify(stopNGB).includes(taskA), "NG-B stop-gate must never mention NG-A task");
    const stopNGGit = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [gitRepo], conversationId: "conv-ng-git" },
      stateDir,
    );
    assert.ok(!JSON.stringify(stopNGGit).includes(taskA), "git stop-gate must never mention NG-A task");

    // Complete, then every readonly surface works; land refuses cleanly.
    fake.releaseTask(taskA);
    await driveToCompleted(daemon, taskA, ctxA);
    const models = await dispatch(daemon, "opencode_models", {}, ctxA);
    assert.ok(Array.isArray(models.models), "non-git opencode_models must return a catalog");
    const receipt = await dispatch(daemon, "opencode_read_artifact", { task_id: taskA, kind: "receipt" }, ctxA);
    assert.ok(String(receipt.content ?? "").includes(taskA));
    const resList = await priv.handleResourcesList(ctxA);
    assert.ok(((resList.resources as Array<{ uri: string }>) ?? []).some((r) => r.uri === `opencode://tasks/${taskA}/receipt`), "NG-A resources/list must include own receipt");
    const resRead = await priv.handleResourcesRead({ uri: `opencode://tasks/${taskA}/receipt` }, ctxA);
    assert.ok(String(((resRead.contents as Array<{ text: string }>)[0] ?? {}).text ?? "").includes(taskA));
    const bbResA = await priv.handleResourcesRead({ uri: "opencode://blackboard/plan" }, ctxA);
    assert.equal(((bbResA.contents as Array<{ text: string }>)[0] ?? {}).text, "NG_A_PLAN\n");
    fake.askAnswer = "NG_ASK_ANSWER";
    const asked = await dispatch(daemon, "opencode_ask", { task_id: taskA, question: "summarize?" }, ctxA);
    assert.equal(asked.status, "ok", JSON.stringify(asked));
    await dispatchRejects(daemon, "opencode_land", { task_id: taskA, dry_run: true }, ctxA, /non-git/i, "owner land on non-git must refuse cleanly");
    await dispatchRejects(daemon, "opencode_land", { task_id: taskA, dry_run: false }, ctxA, /non-git/i, "owner land(false) on non-git must refuse cleanly");

    // Continue on non-git (git delta skipped cleanly), then complete again.
    const continued = await dispatch(daemon, "opencode_continue", { task_id: taskA, instruction: "reply again" }, ctxA);
    assert.equal(continued.continued, true, JSON.stringify(continued));
    assert.equal(continued.delta_injected, false, "non-git continue must skip git delta");
    await driveToCompleted(daemon, taskA, ctxA);

    const cleaned = await dispatch(daemon, "opencode_cleanup", { task_id: taskA, delete_branch: true }, ctxA);
    assert.equal(cleaned.cleaned_up, true);
    assert.ok(fake.deleted.includes(`ses-${taskA}`));

    // Second non-git folder works independently end-to-end (quick cycle).
    const startedB = await dispatch(
      daemon,
      "opencode_start",
      { goal: "summarize notes", workspace: dirB, isolation: "readonly", task_id: taskB },
      ctxB,
    );
    assert.equal(startedB.status, "running");
    await driveToCompleted(daemon, taskB, ctxB);
    const cleanedB = await dispatch(daemon, "opencode_cleanup", { task_id: taskB }, ctxB);
    assert.equal(cleanedB.cleaned_up, true);
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }

  // Restart restoration for the cleaned NG-A task via a fresh daemon.
  const daemon2 = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: null });
  try {
    await daemon2.listen();
    const restored = await dispatch(daemon2, "opencode_status", { task_id: taskA }, ctxA);
    assert.equal(restored.status, "completed", `NG-A task must restore after restart: ${JSON.stringify(restored)}`);
    const receipt2 = await dispatch(daemon2, "opencode_read_artifact", { task_id: taskA, kind: "receipt" }, ctxA);
    assert.ok(String(receipt2.content ?? "").includes(taskA));
  } finally {
    await daemon2.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-non-git-unit" }));
}

/* ------------- unit: BLOCKER 1 symlinked .ai + rollback ------------- */

async function unitSymlinkedAiRejectionAndRollback(): Promise<void> {
  const outsideNG = makeTempDir("oc-m33symoutNG-");
  const dirNG = makeNonGitDir("oc-m33symNG-", { "notes.txt": "sym ng\n" });
  fs.symlinkSync(outsideNG, path.join(dirNG, ".ai"), "dir");
  const outsideGit = makeTempDir("oc-m33symoutGit-");
  const repoGit = await makeTempRepo("oc-m33symGit-", { "README.md": "sym git\n" });
  fs.symlinkSync(outsideGit, path.join(repoGit, ".ai"), "dir");
  const stateDir = makeTempDir("oc-m33sym-st-");
  const fake = new FakeClientM33();
  const transport = new FakeTransport();
  const tm = new TaskManager(null, asClient(fake), { stateDir, clientMcpTransport: transport, maxParallel: 5 });
  const taskNG = `oc-m33symNG${RUN_SUFFIX}`;
  const taskGit = `oc-m33symGit${RUN_SUFFIX}`;
  try {
    const createsBefore = fake.createCount;
    const mintsBefore = transport.mintCalls.length;
    const socketsBefore = transport.sockets.length;
    // readonly on non-git with symlinked .ai -> reject before anything.
    await assert.rejects(
      () => tm.startTask({ goal: "symlink ng readonly", workspace: dirNG, isolation: "readonly", task_id: taskNG }),
      /Refusing.*symlink|symlinked/i,
      "symlinked .ai (non-git readonly) must reject fail-closed",
    );
    assert.equal(fs.existsSync(path.join(outsideNG, "opencode-offload")), false, "outside dir must NEVER receive opencode-offload artifacts");
    // worktree on git repo with symlinked .ai -> reject before worktree/session.
    await assert.rejects(
      () => tm.startTask({ goal: "symlink git worktree", workspace: repoGit, isolation: "worktree", task_id: taskGit }),
      /Refusing.*symlink|symlinked/i,
      "symlinked .ai (git worktree) must reject fail-closed",
    );
    assert.equal(fs.existsSync(path.join(outsideGit, "opencode-offload")), false, "outside git dir must NEVER receive artifacts");
    assert.equal(fs.existsSync(path.join(siblingOffloadDir(repoGit), taskGit)), false, "zero sibling worktrees may leak for rejected symlink start");
    assert.equal(fake.createCount, createsBefore, "zero OpenCode sessions may leak for rejected symlink starts");
    assert.equal(transport.mintCalls.length, mintsBefore, "zero ClientMcp leases may be minted for rejected symlink starts");
    assert.equal(transport.sockets.length, socketsBefore, "zero ClientMcp sockets may leak for rejected symlink starts");
    assert.equal((tm as unknown as { tasks: Map<string, unknown> }).tasks.size, 0, "zero this.tasks entries may leak");
    assert.equal(tm.activeCount(), 0);

    // Intermediate component symlink: real .ai, opencode-offload -> outside.
    const dirNG2 = makeNonGitDir("oc-m33symMid-", { "notes.txt": "sym mid\n" });
    const outsideMid = makeTempDir("oc-m33symoutMid-");
    fs.mkdirSync(path.join(dirNG2, ".ai"), { recursive: true });
    fs.symlinkSync(outsideMid, path.join(dirNG2, ".ai", "opencode-offload"), "dir");
    await assert.rejects(
      () => tm.startTask({ goal: "symlink intermediate", workspace: dirNG2, isolation: "readonly", task_id: `oc-m33symMid${RUN_SUFFIX}` }),
      /Refusing.*symlink|symlinked/i,
      "symlinked intermediate opencode-offload dir must reject",
    );
    assert.equal(fs.existsSync(path.join(outsideMid, "tasks")), false, "intermediate symlink target must never receive task dirs");
    assert.equal((tm as unknown as { tasks: Map<string, unknown> }).tasks.size, 0);

    // Post-creation rollback: persistState throws AFTER session creation.
    const dirOK = makeNonGitDir("oc-m33rbNG-", { "notes.txt": "rb ng\n" });
    const repoOK = await makeTempRepo("oc-m33rbGit-", { "README.md": "rb git\n" });
    const tmAny = tm as unknown as Record<string, any>;
    const socketsBeforeRollback = transport.sockets.length;
    tmAny.persistState = () => {
      throw new Error("injected persist failure m33");
    };
    try {
      const rbNG = `oc-m33rbNG${RUN_SUFFIX}`;
      await assert.rejects(
        () => tm.startTask({ goal: "rollback ng", workspace: dirOK, isolation: "readonly", task_id: rbNG }),
        /injected persist failure m33/,
        "persist failure after session creation must reject",
      );
      assert.ok(fake.deleted.includes(`ses-${rbNG}`), "rollback must interrupt/delete the created session");
      assert.equal((tm as unknown as { tasks: Map<string, unknown> }).tasks.size, 0, "rollback must remove the task entry");
      assert.equal(
        fs.existsSync(path.join(dirOK, ".ai", "opencode-offload", "tasks", rbNG)),
        false,
        "rollback must leave no persisted task dir",
      );
      const rbWT = `oc-m33rbGit${RUN_SUFFIX}`;
      await assert.rejects(
        () => tm.startTask({ goal: "rollback wt", workspace: repoOK, isolation: "worktree", task_id: rbWT }),
        /injected persist failure m33/,
        "persist failure (worktree) after session creation must reject",
      );
      assert.ok(fake.deleted.includes(`ses-${rbWT}`), "worktree rollback must delete the created session");
      assert.equal((tm as unknown as { tasks: Map<string, unknown> }).tasks.size, 0, "worktree rollback must remove the task entry");
      assert.equal(
        fs.existsSync(path.join(siblingOffloadDir(repoOK), rbWT)),
        false,
        "worktree rollback must remove the sibling worktree",
      );
    } finally {
      delete tmAny.persistState;
    }
    // Every ClientMcp socket minted for the rolled-back starts must be closed
    // (lease released), never leaked open.
    for (const sock of transport.sockets.slice(socketsBeforeRollback)) {
      assert.equal(sock.readyState, 3, `rolled-back lease socket for ${sock.location} must be closed`);
    }
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-symlinked-ai-blocker1-unit" }));
}

/* -------- unit: BLOCKER 2 deleted running repo never resurrects -------- */

async function unitDeletedRunningRepoNotResurrected(): Promise<void> {
  const repoA = await makeTempRepo("oc-m33delRunA-", { "README.md": "del run A\n" });
  const repoB = await makeTempRepo("oc-m33delRunB-", { "README.md": "del run B\n", "data.txt": "B\n" });
  const stateDir = makeTempDir("oc-m33delRun-st-");
  const fake = new FakeClientM33();
  const taskA = `oc-m33delRunA${RUN_SUFFIX}`;
  const taskA2 = `oc-m33delRunA2${RUN_SUFFIX}`;
  const taskB = `oc-m33delRunB${RUN_SUFFIX}`;
  fake.holdTaskIds.add(taskA);
  fake.holdTaskIds.add(taskA2);
  fake.onPrimaryPrompt = (_c, directory, _text, sessionId) => {
    if (sessionId === `ses-${taskB}`) fs.writeFileSync(path.join(directory, "canary.txt"), "DEL_RUN_B\n", "utf8");
  };
  const ctxA: Ctx = { callerWorkspace: repoA, callerConversationId: "conv-delrun-a" };
  const ctxB: Ctx = { callerWorkspace: repoB, callerConversationId: "conv-delrun-b" };
  let daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: null });
  try {
    await daemon.listen();
    const startedA = await dispatch(
      daemon,
      "opencode_start",
      { goal: "stay running", workspace: repoA, isolation: "worktree", task_id: taskA },
      ctxA,
    );
    assert.equal(startedA.status, "running", JSON.stringify(startedA));
    // Second active/uncleaned worktree task in Repo A: the cleanupTask target
    // (taskA above is the cancelTask target). Both stay held-running.
    const startedA2 = await dispatch(
      daemon,
      "opencode_start",
      { goal: "stay running cleanup target", workspace: repoA, isolation: "worktree", task_id: taskA2 },
      ctxA,
    );
    assert.equal(startedA2.status, "running", JSON.stringify(startedA2));
    assert.ok(fs.existsSync(path.join(siblingOffloadDir(repoA), taskA)), "cancel-target sibling worktree must exist before deletion");
    assert.ok(fs.existsSync(path.join(siblingOffloadDir(repoA), taskA2)), "cleanup-target sibling worktree must exist before deletion");
    assert.ok(readWorkspaceRegistry(stateDir).includes(canonical(repoA)), "registry must contain A before deletion");

    // Delete Repo A from disk while its task is still non-terminal (running).
    fs.rmSync(repoA, { recursive: true, force: true });
    assert.equal(fs.existsSync(repoA), false);

    const tm = daemon.getTaskManager();
    const tmAny = tm as unknown as Record<string, any>;
    const runtime = tmAny.tasks.get(taskA);
    assert.ok(runtime, "Repo A task must still be in-memory while running");
    assert.equal(runtime.state.status, "running");
    // Live-status + persist + event-log triggers must NEVER resurrect Repo A.
    assert.equal(tm.writeLiveStatusNow(taskA), false, "live-status must skip writing under a deleted root");
    assert.equal(fs.existsSync(repoA), false, "writeLiveStatusSnapshot must never resurrect deleted Repo A");
    tmAny.persistState(runtime);
    assert.equal(fs.existsSync(repoA), false, "persistState must never resurrect deleted Repo A");
    tmAny.appendEventLog(runtime, "m33.deleted-root.probe");
    assert.equal(fs.existsSync(repoA), false, "appendEventLog must never resurrect deleted Repo A");
    tmAny.writeLiveStatusSnapshot(runtime);
    assert.equal(fs.existsSync(repoA), false, "writeLiveStatusSnapshot must never resurrect deleted Repo A");

    // BLOCKER 2 regression: real cancelTask(..., true) on the first active
    // Repo A task must cleanly remove its sibling worktree without spawning
    // git against the deleted repo or resurrecting it.
    fake.releaseTask(taskA);
    await tm.cancelTask(taskA, true);
    assert.equal(runtime.state.status, "cancelled", "cancelTask must finalize in-memory under a deleted root");
    assert.equal(fs.existsSync(repoA), false, "cancelTask(..., true) must never resurrect deleted Repo A");
    assert.equal(
      fs.existsSync(path.join(siblingOffloadDir(repoA), taskA)),
      false,
      ".repoA.offload/<cancel taskId> must be completely removed after cancelTask(..., true)",
    );

    // BLOCKER 2 regression: real cleanupTask(..., true) on a separate
    // active/uncleaned Repo A task must remove its sibling worktree, delete
    // its OpenCode session, and report cleaned_up without resurrecting Repo A.
    const runtimeA2 = tmAny.tasks.get(taskA2);
    assert.ok(runtimeA2, "cleanup-target Repo A task must still be in-memory while running");
    assert.equal(runtimeA2.state.status, "running");
    fake.releaseTask(taskA2);
    const cleanedA2 = await tm.cleanupTask(taskA2, true);
    assert.equal(cleanedA2.cleaned_up, true, `cleanupTask must report cleaned_up: ${JSON.stringify(cleanedA2)}`);
    assert.equal(fs.existsSync(repoA), false, "cleanupTask(..., true) must never resurrect deleted Repo A");
    assert.equal(
      fs.existsSync(path.join(siblingOffloadDir(repoA), taskA2)),
      false,
      ".repoA.offload/<cleanup taskId> must be completely removed after cleanupTask(..., true)",
    );
    assert.ok(fake.deleted.includes(`ses-${taskA2}`), "cleanupTask must delete the OpenCode session");
    assert.equal(runtimeA2.state.cleaned_up, true, "cleanup target state must be cleaned_up");

    // Also clean up the cancelled task so its session is deleted too.
    const cleanedA = await tm.cleanupTask(taskA, true);
    assert.equal(cleanedA.cleaned_up, true, `cleanup of cancelled task must report cleaned_up: ${JSON.stringify(cleanedA)}`);
    assert.ok(fake.deleted.includes(`ses-${taskA}`), "cleanup of cancelled task must delete its OpenCode session");
    assert.equal(fs.existsSync(repoA), false, "Repo A must stay ENOENT after cancel+cleanup");
    assert.equal(
      fs.existsSync(path.join(siblingOffloadDir(repoA), taskA)),
      false,
      "cancelled task sibling worktree must stay removed after cleanup",
    );

    // Repo B runs cleanly on the SAME daemon.
    await dispatch(
      daemon,
      "opencode_start",
      { goal: "create canary", workspace: repoB, isolation: "worktree", task_id: taskB },
      ctxB,
    );
    const doneB = await driveToCompleted(daemon, taskB, ctxB);
    assert.ok(((doneB.git?.changed_files ?? []) as string[]).includes("canary.txt"), `Repo B must complete cleanly after Repo A deletion: ${JSON.stringify(doneB).slice(0, 1200)}`);
    assert.equal(fs.existsSync(repoA), false, "Repo B activity must never resurrect Repo A");

    await daemon.shutdown().catch(() => undefined);
    // Reload: pruneWorkspaceRegistry removes deleted A; B restores.
    daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: null });
    await daemon.listen();
    const registry = readWorkspaceRegistry(stateDir);
    assert.ok(!registry.includes(canonical(repoA)), `reload must prune deleted Repo A: ${JSON.stringify(registry)}`);
    assert.ok(registry.includes(canonical(repoB)), `reload must keep Repo B: ${JSON.stringify(registry)}`);
    assert.equal(fs.existsSync(repoA), false, "daemon reload must never resurrect deleted Repo A");
    const restoredB = await dispatch(daemon, "opencode_status", { task_id: taskB }, ctxB);
    assert.equal(restoredB.status, "completed", JSON.stringify(restoredB));
    const cleanedB = await dispatch(daemon, "opencode_cleanup", { task_id: taskB, delete_branch: true }, ctxB);
    assert.equal(cleanedB.cleaned_up, true);
    assert.equal(fs.existsSync(repoA), false, "Repo A must stay ENOENT after reload + Repo B cleanup");
  } finally {
    await daemon.shutdown().catch(() => undefined);
    try {
      fs.rmSync(siblingOffloadDir(repoA), { recursive: true, force: true });
    } catch {
      // best-effort sibling cleanup for the deleted repo's worktree
    }
  }
  console.log(JSON.stringify({ step: "m3-3-deleted-running-repo-blocker2-unit" }));
}

/* ------- unit: BLOCKER 1 provider_health deleted nested repo leak ------- */

async function unitProviderHealthDeletedNestedRepoNoLeak(): Promise<void> {
  const parent = await makeTempRepo("oc-m33parent-", { "README.md": "parent repo\n" });
  const child = path.join(parent, "child");
  fs.mkdirSync(child, { recursive: true });
  REPO_DIRS.push(child);
  await runGitIn(child, ["init", "-q", "-b", "main"]);
  await runGitIn(child, ["config", "user.email", "m33@test.local"]);
  await runGitIn(child, ["config", "user.name", "m33-test"]);
  fs.writeFileSync(path.join(child, "README.md"), "nested child repo\n", "utf8");
  await runGitIn(child, ["add", "-A"]);
  await runGitIn(child, ["commit", "-qm", "init"]);

  const stateDir = makeTempDir("oc-m33nest-st-");
  const fake = new FakeClientM33();
  const daemon = new BridgeDaemon({ stateDir, client: asClient(fake), clientMcpTransport: null });
  const ctxP: Ctx = { callerWorkspace: parent, callerConversationId: "conv-nest-p" };
  const ctxC: Ctx = { callerWorkspace: child, callerConversationId: "conv-nest-c" };
  const taskC = `oc-m33nestC${RUN_SUFFIX}`;
  const liveProvider = "nestedlive-m33p2";
  const taskProvider = "nestedtask-m33p2";
  try {
    await daemon.listen();
    // A failed Repo C task (persisted structured idle error for taskProvider).
    await dispatch(
      daemon,
      "opencode_start",
      { goal: "reply", workspace: child, isolation: "readonly", task_id: taskC },
      ctxC,
    );
    await driveToCompleted(daemon, taskC, ctxC);
    const tm = daemon.getTaskManager();
    const tmAny = tm as unknown as Record<string, any>;
    const runtimeC = tmAny.tasks.get(taskC);
    assert.ok(runtimeC, "Repo C task must be loaded");
    runtimeC.state.status = "failed";
    runtimeC.state.model = { providerID: taskProvider, id: "mock-model-1", modelID: "mock-model-1" };
    runtimeC.state.error = "idle error: type=provider.auth status=401 message=SECRET-NESTED-TASK";
    runtimeC.state.completed_at_ms = Date.now();
    tmAny.persistState(runtimeC);
    // Live recordProviderHealth in Repo C (distinct provider).
    tm.recordProviderHealth(
      liveProvider,
      "idle error: type=provider.auth status=401 message=SECRET-NESTED-LIVE",
      "idle error: type=provider.auth status=401 message=SECRET-NESTED-LIVE",
      Date.now(),
      child,
    );
    // Sanity BEFORE deletion: both sources are visible from Repo C itself.
    const healthC = tm.getProviderHealth(child);
    assert.ok(liveProvider in healthC, "Repo C must see its live provider_health before deletion");
    assert.ok(taskProvider in healthC, "Repo C must see its failed-task provider_health before deletion");
    const modelsC = await dispatch(daemon, "opencode_models", {}, ctxC);
    assert.ok(liveProvider in ((modelsC.provider_health as Record<string, unknown>) ?? {}), "Repo C models must include live provider before deletion");
    assert.ok(taskProvider in ((modelsC.provider_health as Record<string, unknown>) ?? {}), "Repo C models must include task provider before deletion");

    // Delete nested Repo C entirely; its parent Repo P remains.
    fs.rmSync(child, { recursive: true, force: true });
    assert.equal(fs.existsSync(child), false);
    assert.equal(fs.existsSync(parent), true);

    // BLOCKER 1: opencode_models from Repo P must contain ZERO entries or
    // diagnostics from the deleted nested Repo C (live or failed-task).
    const modelsP = await dispatch(daemon, "opencode_models", {}, ctxP);
    const phP = (modelsP.provider_health as Record<string, unknown>) ?? {};
    assert.ok(!(liveProvider in phP), `parent provider_health must exclude nested live provider: ${JSON.stringify(phP)}`);
    assert.ok(!(taskProvider in phP), `parent provider_health must exclude nested task provider: ${JSON.stringify(phP)}`);
    assert.ok(!JSON.stringify(phP).includes("SECRET-NESTED-LIVE"), "parent provider_health must never leak nested live diagnostic");
    assert.ok(!JSON.stringify(phP).includes("SECRET-NESTED-TASK"), "parent provider_health must never leak nested task diagnostic");
    assert.ok(!JSON.stringify(phP).includes(canonical(child)), "parent provider_health must contain zero raw nested host paths");
    const healthP = tm.getProviderHealth(parent);
    assert.ok(!(liveProvider in healthP) && !(taskProvider in healthP), "getProviderHealth(parent) must exclude deleted nested Repo C entirely");
    assert.ok(!JSON.stringify(healthP).includes("SECRET-NESTED"), "getProviderHealth(parent) must never leak nested diagnostics");
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-provider-health-deleted-nested-repo-unit" }));
}

/* --------------------- unit: TaskManager null default --------------------- */

async function unitTaskManagerNullDefault(): Promise<void> {
  const dir = makeNonGitDir("oc-m33tmnull-", { "notes.txt": "tm null\n" });
  const stateDir = makeTempDir("oc-m33tmnull-st-");
  const fake = new FakeClientM33();
  const tm = new TaskManager(null, asClient(fake), { stateDir, clientMcpTransport: null, maxParallel: 5 });
  try {
    await assert.rejects(
      () => tm.startTask({ goal: "no workspace", task_id: `oc-m33tmn1${RUN_SUFFIX}` }),
      /workspace is required/i,
      "null-default startTask without workspace must fail closed",
    );
    await assert.rejects(
      () => tm.startTask({ goal: "blank workspace", workspace: "   ", task_id: `oc-m33tmn2${RUN_SUFFIX}` }),
      /workspace is required/i,
      "blank workspace must fail closed when default is null",
    );
    const taskId = `oc-m33tmn3${RUN_SUFFIX}`;
    const started = await tm.startTask({ goal: "readonly tm", workspace: dir, isolation: "readonly", task_id: taskId });
    assert.equal(started.status, "running");
    const deadline = Date.now() + 60_000;
    let status = "";
    while (Date.now() < deadline) {
      const payload = await tm.getStatus(taskId);
      status = String(payload.status ?? "");
      if (["completed", "failed", "cancelled", "budget_exceeded"].includes(status)) break;
      await sleep(300);
    }
    assert.equal(status, "completed", `tm readonly task must complete, got ${status}`);
    const cleaned = await tm.cleanupTask(taskId);
    assert.equal(cleaned.cleaned_up, true);
    // readArtifactRawBounded: unknown task + null default fails closed.
    const rawBounded = (tm as unknown as {
      readArtifactRawBounded(id: string, kind: string, idx: number): unknown;
    }).readArtifactRawBounded.bind(tm);
    assert.throws(
      () => rawBounded(`oc-m33tmunknown${RUN_SUFFIX}`, "receipt", 0),
      /no default workspace/i,
      "unknown task with null default must fail closed in readArtifactRawBounded",
    );
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m3-3-taskmanager-null-default-unit" }));
}

/* ----------------------------------- live ----------------------------------- */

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
      // best-effort
    }
    for (const sid of ids) {
      await client.interrupt(sid).catch(() => undefined);
      await client.deleteSession(sid).catch(() => undefined);
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function liveSuite(): Promise<void> {
  const model = resolveCompatTestModel("M3_3_E2E_MODEL");
  const service = loadServiceInfo();
  assert.ok(isVersionInTestedRange(service.version), `M3-3 live expects OpenCode in tested range, got ${service.version}`);

  const repoA = await makeTempRepo("oc-m33liveA-", {
    "package.json": JSON.stringify({ name: "live-a", type: "module", scripts: {} }),
    "README.md": "live repo A\n",
    "verify.test.mjs": VERIFY_A_SCRIPT,
  });
  const repoB = await makeTempRepo("oc-m33liveB-", {
    "README.md": "live repo B non-js\n",
    "data.txt": "B_DATA\n",
  });
  assert.equal(fs.existsSync(path.join(repoB, "package.json")), false);
  assert.equal(fs.existsSync(path.join(repoB, "node_modules")), false);
  const canaryA = "M33_LIVE_BLACKBOARD_A";
  const canaryB = "M33_LIVE_BLACKBOARD_B";
  for (const [repo, token] of [
    [repoA, canaryA],
    [repoB, canaryB],
  ] as const) {
    fs.mkdirSync(path.join(repo, ".ai", "blackboard"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".ai", "blackboard", "plan.md"), `${token}\n`, "utf8");
  }

  const stateDir = makeTempDir("oc-m33live-st-");
  const daemon = new BridgeDaemon({ stateDir });
  const ctxA: Ctx = { callerWorkspace: repoA, callerConversationId: "m33-live-a" };
  const ctxB: Ctx = { callerWorkspace: repoB, callerConversationId: "m33-live-b" };
  const taskA = `oc-m33liveA${RUN_SUFFIX}`;
  const taskB = `oc-m33liveB${RUN_SUFFIX}`;
  const rootSessions: string[] = [];
  let cleanedA = false;
  let cleanedB = false;
  try {
    await daemon.listen();
    const goalFor = (token: string, extra: string) =>
      "You are an OpenCode offloaded worker with the agy-bridge client-mcp server attached. " +
      "Use the execute (Code Mode) tool to run: const r = await tools[\"agy-bridge\"].bridge_read_blackboard({ key: \"plan\" }); return r; " +
      `Then in Code Mode call: const c = await tools[\"agy-bridge\"].bridge_report_checkpoint({ name: "phase-1", summary: "BLACKBOARD=" + r.content.trim() }); return c; ` +
      `The checkpoint summary must include the exact token ${token}. ` +
      extra +
      " Do not run shell commands. After all steps succeed, reply exactly: M33_LIVE_DONE";
    const [startedA, startedB] = await Promise.all([
      dispatch(
        daemon,
        "opencode_start",
        {
          goal: goalFor(canaryA, "Then create a file named canary.txt containing exactly the text A_CANARY (use the write/edit tool, not shell)."),
          isolation: "worktree",
          model,
          task_id: taskA,
          mode: "implement",
          wake_on: ["checkpoint:phase-1", "completed"],
          verification: { commands: [{ argv: ["node", "--test", "verify.test.mjs"] }], timeout_seconds: 300 },
        },
        ctxA,
      ),
      dispatch(
        daemon,
        "opencode_start",
        {
          goal: goalFor(
            canaryB,
            "Then create canary.txt containing exactly B_CANARY and create check.test.mjs, a node:test file asserting canary.txt trimmed content equals B_CANARY (use write/edit tools, not shell).",
          ),
          isolation: "worktree",
          model,
          task_id: taskB,
          mode: "implement",
          wake_on: ["checkpoint:phase-1", "completed"],
          verification: { commands: [{ argv: ["node", "--test", "check.test.mjs"] }], timeout_seconds: 300 },
        },
        ctxB,
      ),
    ]);
    assert.equal(startedA.status, "running", JSON.stringify(startedA).slice(0, 800));
    assert.equal(startedB.status, "running", JSON.stringify(startedB).slice(0, 800));
    if (startedA.session_id) rootSessions.push(String(startedA.session_id));
    if (startedB.session_id) rootSessions.push(String(startedB.session_id));

    // Concurrent active_count === 2 on the one shared daemon.
    const statusNow = await dispatch(daemon, "opencode_status", {}, ctxA).catch(() => null);
    assert.ok(statusNow, "status must respond while both tasks run");
    assert.equal(statusNow!.active_count, 2, `live active_count must be 2: ${JSON.stringify(statusNow).slice(0, 600)}`);

    // Drive both to completion (answering any permission escalation), checking checkpoints.
    const driveLive = async (taskId: string, ctx: Ctx): Promise<Record<string, any>> => {
      const deadline = Date.now() + 420_000;
      let last: Record<string, any> = {};
      while (Date.now() < deadline) {
        last = await dispatch(daemon, "opencode_status", { task_id: taskId }, ctx).catch(() => last);
        const status = String(last.status ?? "");
        if (status === "completed") return last;
        if (["failed", "budget_exceeded", "cancelled", "rejected"].includes(status)) {
          throw new Error(`live task ${taskId} failed (${status}): ${JSON.stringify(last).slice(0, 1200)}`);
        }
        if (status === "needs_permission") {
          await daemon.dispatchTool("opencode_respond", { task_id: taskId, decision: "once" }, ctx).catch(() => undefined);
        } else if (status === "needs_input") {
          await daemon.dispatchTool("opencode_respond", { task_id: taskId, answer: "proceed" }, ctx).catch(() => undefined);
        }
        await sleep(1500);
      }
      throw new Error(`live task ${taskId} timed out; last=${JSON.stringify(last).slice(0, 800)}`);
    };
    const [doneA, doneB] = await Promise.all([driveLive(taskA, ctxA), driveLive(taskB, ctxB)]);

    for (const [taskId, repo, token] of [
      [taskA, repoA, canaryA],
      [taskB, repoB, canaryB],
    ] as const) {
      const state = readStateJson(repo, taskId);
      const cp = ((state.checkpoints ?? []) as Array<{ name: string; summary: string }>).find((c) => c.name === "phase-1");
      assert.ok(cp, `live ${taskId} must record phase-1 checkpoint: ${JSON.stringify(state.checkpoints)}`);
      assert.ok(cp!.summary.includes(token), `live ${taskId} checkpoint must prove own blackboard read: ${cp!.summary}`);
      const verification = state.verification_result as Record<string, any> | undefined;
      assert.ok(verification?.passed === true, `live ${taskId} verification must pass: ${JSON.stringify(verification)}`);
      if (probeBwrapSandbox().available) {
        assert.equal(verification!.sandbox, "bwrap", `live ${taskId} sandbox must be bwrap`);
      }
    }
    assert.ok(!JSON.stringify(readStateJson(repoA, taskA).checkpoints).includes(canaryB), "A must never checkpoint B token");
    assert.ok(!JSON.stringify(readStateJson(repoB, taskB).checkpoints).includes(canaryA), "B must never checkpoint A token");

    // Cross-repo isolation (live surfaces).
    await dispatchRejects(daemon, "opencode_status", { task_id: taskA }, ctxB, /Cross-workspace access denied/, "live B->A status denied");
    await dispatchRejects(daemon, "opencode_read_artifact", { task_id: taskB, kind: "receipt" }, ctxA, /Cross-workspace access denied/, "live A->B artifact denied");
    const priv = daemonPrivate(daemon);
    const listA = await priv.handleResourcesList(ctxA);
    assert.ok(!JSON.stringify(listA).includes(taskB), "live A resources/list must exclude B task");
    const bbA = await priv.handleResourcesRead({ uri: "opencode://blackboard/plan" }, ctxA);
    assert.equal(((bbA.contents as Array<{ text: string }>)[0] ?? {}).text, `${canaryA}\n`);
    const models = await dispatch(daemon, "opencode_models", {}, ctxA);
    assert.ok(Array.isArray(models.models) && models.models.length > 0, "live models catalog must be non-empty");

    // ALL 3 hooks live for BOTH repos (completed+unlanded, deterministic).
    daemon.writeStatus();
    const liveArtDir = makeTempDir("oc-m33livehooks-");
    const ssLiveA = await runHook("session-start.sh", { workspacePaths: [repoA], conversationId: "m33-live-a" }, stateDir);
    assert.ok(JSON.stringify(ssLiveA).includes(taskA) && !JSON.stringify(ssLiveA).includes(taskB), `live session-start A isolation: ${JSON.stringify(ssLiveA).slice(0, 400)}`);
    const ssLiveB = await runHook("session-start.sh", { workspacePaths: [repoB], conversationId: "m33-live-b" }, stateDir);
    assert.ok(JSON.stringify(ssLiveB).includes(taskB) && !JSON.stringify(ssLiveB).includes(taskA), `live session-start B isolation: ${JSON.stringify(ssLiveB).slice(0, 400)}`);
    const preLiveA = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [repoA], conversationId: "m33-live-a", artifactDirectoryPath: liveArtDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(JSON.stringify(preLiveA).includes(taskA) && !JSON.stringify(preLiveA).includes(taskB), `live pre-invocation A isolation: ${JSON.stringify(preLiveA).slice(0, 400)}`);
    const preLiveB = await runHook(
      "pre-invocation.sh",
      { workspacePaths: [repoB], conversationId: "m33-live-b", artifactDirectoryPath: liveArtDir, invocationNum: 1, initialNumSteps: 1 },
      stateDir,
    );
    assert.ok(JSON.stringify(preLiveB).includes(taskB) && !JSON.stringify(preLiveB).includes(taskA), `live pre-invocation B isolation: ${JSON.stringify(preLiveB).slice(0, 400)}`);
    const stopLiveA = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [repoA], conversationId: "m33-live-a" },
      stateDir,
    );
    assert.ok(JSON.stringify(stopLiveA).includes(taskA) && !JSON.stringify(stopLiveA).includes(taskB), `live stop-gate A isolation: ${JSON.stringify(stopLiveA).slice(0, 400)}`);
    const stopLiveB = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [repoB], conversationId: "m33-live-b" },
      stateDir,
    );
    assert.ok(JSON.stringify(stopLiveB).includes(taskB) && !JSON.stringify(stopLiveB).includes(taskA), `live stop-gate B isolation: ${JSON.stringify(stopLiveB).slice(0, 400)}`);

    // Live cross-repo opencode_ask + resources/read isolation.
    await dispatchRejects(daemon, "opencode_ask", { task_id: taskB, question: "cross ask?" }, ctxA, /Cross-workspace access denied/, "live A->B ask denied");
    await dispatchRejects(daemon, "opencode_ask", { task_id: taskA, question: "cross ask?" }, ctxB, /Cross-workspace access denied/, "live B->A ask denied");
    await assert.rejects(
      () => priv.handleResourcesRead({ uri: `opencode://tasks/${taskB}/receipt` }, ctxA),
      (err: unknown) => err instanceof RpcError && err.code === -32001,
      "live A reading B receipt resource must be -32001",
    );
    const bbLiveB = await priv.handleResourcesRead({ uri: "opencode://blackboard/plan" }, ctxB);
    assert.equal(((bbLiveB.contents as Array<{ text: string }>)[0] ?? {}).text, `${canaryB}\n`);

    // Live provider_health isolation + subdir sharing + zero raw host paths.
    const tmLive = daemon.getTaskManager();
    tmLive.recordProviderHealth(
      "liveprov-m33",
      "idle error: type=provider.auth status=401 message=SECRET-LIVE-A",
      "idle error: type=provider.auth status=401 message=SECRET-LIVE-A",
      Date.now(),
      repoA,
    );
    const modelsLiveB = await dispatch(daemon, "opencode_models", {}, ctxB);
    assert.ok(!("liveprov-m33" in ((modelsLiveB.provider_health as Record<string, unknown>) ?? {})), "live B provider_health must exclude A-only provider");
    assert.ok(!JSON.stringify(modelsLiveB.provider_health ?? {}).includes("SECRET-LIVE-A"), "live B provider_health must never leak A error");
    const modelsLiveA = await dispatch(daemon, "opencode_models", {}, ctxA);
    assert.ok("liveprov-m33" in ((modelsLiveA.provider_health as Record<string, unknown>) ?? {}), "live A provider_health must include A provider");
    assert.ok(!JSON.stringify(modelsLiveA.provider_health ?? {}).includes(canonical(repoA)), "live provider_health must contain zero raw host paths");
    const liveSubdirA = path.join(repoA, "live-sub");
    fs.mkdirSync(liveSubdirA, { recursive: true });
    const modelsLiveSub = await dispatch(
      daemon,
      "opencode_models",
      {},
      { callerWorkspace: liveSubdirA, callerConversationId: "m33-live-a" },
    );
    assert.ok(
      "liveprov-m33" in ((modelsLiveSub.provider_health as Record<string, unknown>) ?? {}),
      "live Repo A subdirectory must share Repo A provider_health",
    );

    // Land + cleanup both live tasks.
    for (const [taskId, ctx, repo, canary] of [
      [taskA, ctxA, repoA, "A_CANARY"],
      [taskB, ctxB, repoB, "B_CANARY"],
    ] as const) {
      const dry = await dispatch(daemon, "opencode_land", { task_id: taskId, dry_run: true }, ctx);
      assert.equal(dry.can_land, true, `live dry land ${taskId}: ${JSON.stringify(dry).slice(0, 800)}`);
      const landed = await dispatch(daemon, "opencode_land", { task_id: taskId, dry_run: false }, ctx);
      assert.equal(landed.landed, true, `live land ${taskId}: ${JSON.stringify(landed).slice(0, 800)}`);
      assert.equal(fs.readFileSync(path.join(repo, "canary.txt"), "utf8").trim(), canary);
    }
    await dispatch(daemon, "opencode_cleanup", { task_id: taskA, delete_branch: true }, ctxA);
    cleanedA = true;
    await dispatch(daemon, "opencode_cleanup", { task_id: taskB, delete_branch: true }, ctxB);
    cleanedB = true;
    void doneA;
    void doneB;
    console.log(JSON.stringify({ step: "m3-3-live-concurrent" }));
  } finally {
    if (!cleanedA) {
      await daemon.dispatchTool("opencode_cancel", { task_id: taskA, cleanup_worktree: true }, ctxA).catch(() => undefined);
      await daemon.dispatchTool("opencode_cleanup", { task_id: taskA, delete_branch: true }, ctxA).catch(() => undefined);
    }
    if (!cleanedB) {
      await daemon.dispatchTool("opencode_cancel", { task_id: taskB, cleanup_worktree: true }, ctxB).catch(() => undefined);
      await daemon.dispatchTool("opencode_cleanup", { task_id: taskB, delete_branch: true }, ctxB).catch(() => undefined);
    }
    for (const sid of rootSessions) {
      await cleanupLiveSessionTree(sid).catch(() => undefined);
    }
    await daemon.shutdown().catch(() => undefined);
  }

  /* ---- live non-git readonly ---- */
  const dirNG = makeNonGitDir("oc-m33liveNG-", { "notes.txt": "live non-git notes\n" });
  const stateDir2 = makeTempDir("oc-m33liveNG-st-");
  const daemon2 = new BridgeDaemon({ stateDir: stateDir2 });
  const ctxNG: Ctx = { callerWorkspace: dirNG, callerConversationId: "m33-live-ng" };
  const taskNG = `oc-m33liveNG${RUN_SUFFIX}`;
  let ngSession = "";
  let ngCleaned = false;
  try {
    await daemon2.listen();
    // worktree must refuse cleanly live too, leaving zero task dirs.
    await dispatchRejects(
      daemon2,
      "opencode_start",
      { goal: "worktree on non-git live", isolation: "worktree", model, task_id: `oc-m33liveNGwf${RUN_SUFFIX}` },
      ctxNG,
      /not a git repository/i,
      "live non-git worktree must fail fast",
    );
    assert.equal(fs.existsSync(path.join(dirNG, ".ai", "opencode-offload")), false);
    const started = await dispatch(
      daemon2,
      "opencode_start",
      {
        goal: "Reply with exactly M33_LIVE_NG_OK. Do not edit, write, or create any files. Do not run shell commands.",
        isolation: "readonly",
        model,
        task_id: taskNG,
      },
      ctxNG,
    );
    assert.equal(started.status, "running", JSON.stringify(started).slice(0, 600));
    ngSession = String(started.session_id ?? "");
    const deadline = Date.now() + 300_000;
    let last: Record<string, any> = {};
    while (Date.now() < deadline) {
      last = await dispatch(daemon2, "opencode_status", { task_id: taskNG }, ctxNG).catch(() => last);
      const status = String(last.status ?? "");
      if (status === "completed") break;
      if (["failed", "budget_exceeded", "cancelled", "rejected"].includes(status)) {
        throw new Error(`live non-git task failed (${status}): ${JSON.stringify(last).slice(0, 1000)}`);
      }
      if (status === "needs_permission") {
        await daemon2.dispatchTool("opencode_respond", { task_id: taskNG, decision: "once" }, ctxNG).catch(() => undefined);
      }
      await sleep(1500);
    }
    assert.equal(last.status, "completed", `live non-git readonly must complete: ${JSON.stringify(last).slice(0, 800)}`);
    const persisted = readStateJson(dirNG, taskNG);
    assert.equal(persisted.git_common_dir, undefined);
    assert.equal(persisted.repo_root, canonical(dirNG));
    // Live non-git hooks (completed+unlanded surfaces deterministically in
    // session-start + stop-gate; pre-invocation for non-git is covered
    // deterministically in the unit suite while the task is held running).
    daemon2.writeStatus();
    const ssLiveNG = await runHook("session-start.sh", { workspacePaths: [dirNG], conversationId: "m33-live-ng" }, stateDir2);
    assert.ok(JSON.stringify(ssLiveNG).includes(taskNG), `live NG session-start must surface task: ${JSON.stringify(ssLiveNG).slice(0, 400)}`);
    const stopLiveNG = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [dirNG], conversationId: "m33-live-ng" },
      stateDir2,
    );
    assert.ok(JSON.stringify(stopLiveNG).includes(taskNG), `live NG stop-gate must gate on unlanded task: ${JSON.stringify(stopLiveNG).slice(0, 400)}`);
    await dispatchRejects(daemon2, "opencode_land", { task_id: taskNG, dry_run: false }, ctxNG, /non-git/i, "live non-git land must refuse");
    const cleaned = await dispatch(daemon2, "opencode_cleanup", { task_id: taskNG, delete_branch: true }, ctxNG);
    assert.equal(cleaned.cleaned_up, true);
    ngCleaned = true;
    console.log(JSON.stringify({ step: "m3-3-live-non-git" }));
  } finally {
    if (!ngCleaned) {
      await daemon2.dispatchTool("opencode_cancel", { task_id: taskNG, cleanup_worktree: true }, ctxNG).catch(() => undefined);
      await daemon2.dispatchTool("opencode_cleanup", { task_id: taskNG, delete_branch: true }, ctxNG).catch(() => undefined);
    }
    if (ngSession) await cleanupLiveSessionTree(ngSession).catch(() => undefined);
    await daemon2.shutdown().catch(() => undefined);
  }
}

/* ---------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  const ocBefore = new Set(listOcTmpLeaks());
  let restoreEnv: (() => void) | null = isolateUnitServiceEnv();
  const prevDefaultModel = process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = "mock-provider/mock-model#low";
  const restoreDefaultModel = () => {
    if (prevDefaultModel === undefined) delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    else process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = prevDefaultModel;
  };
  try {
    assert.equal(TOOL_DEFINITIONS.length, 16, "16 MCP tools must remain unchanged");
    await unitDaemonCwdAndCallerWorkspaceFailClosed();
    await unitConcurrentMultiRepo();
    await unitDeletedFirstRepoResilience();
    await unitNonGitSemantics();
    await unitSymlinkedAiRejectionAndRollback();
    await unitDeletedRunningRepoNotResurrected();
    await unitProviderHealthDeletedNestedRepoNoLeak();
    await unitTaskManagerNullDefault();
    restoreDefaultModel();
    if (restoreEnv) {
      restoreEnv();
      restoreEnv = null;
    }
    if (!UNIT_ONLY) {
      await liveSuite();
    }
    console.log(JSON.stringify({ step: "m3-3-e2e-pass", unit_only: UNIT_ONLY }));
  } finally {
    restoreDefaultModel();
    if (restoreEnv) restoreEnv();
    if (!UNIT_ONLY) {
      await closeAgent().catch(() => undefined);
    }
    for (const repo of REPO_DIRS) {
      try {
        fs.rmSync(siblingOffloadDir(repo), { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
    for (const dir of [...TEMP_DIRS].reverse()) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
  const leaked = listOcTmpLeaks().filter((name) => !ocBefore.has(name));
  assert.deepEqual(leaked, [], `zero new /tmp/oc-* leaks expected, leaked: ${leaked.join(", ")}`);
  for (const pid of SPAWNED_DAEMON_PIDS) {
    assert.equal(isPidAlive(pid), false, `spawned daemon pid ${pid} must not survive`);
  }
  console.log(JSON.stringify({ step: "m3-3-no-tmp-leaks", leaked: leaked.length, daemons_alive: 0 }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
