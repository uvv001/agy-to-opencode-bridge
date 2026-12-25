import assert from "node:assert/strict";
import { execFile as execFileCb, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { scrubbedEnv } from "../../../src/bridge/env.ts";
import { EXPECTED_TOOL_NAMES } from "../../../src/bridge/tools.ts";
import { REPO_ROOT } from "../lib/opencode-client.ts";
import {
  makeIsolatedStateDir,
  resolveBridgeServerPath,
  resolveCompatTestModel,
  resolvePluginRoot,
  shutdownTestDaemon,
} from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);
const BRIDGE_SERVER = resolveBridgeServerPath();
const PLUGIN_ROOT = resolvePluginRoot();

interface JsonRpcResponse {
  jsonrpc: string;
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ShimOpts {
  cwd?: string;
  stateDir?: string;
  conversationId?: string;
  extraEnv?: Record<string, string>;
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly stderrLines: string[] = [];
  private nextId = 1;
  readonly pid: number | undefined;

  constructor(opts: ShimOpts = {}) {
    this.child = spawn("node", [BRIDGE_SERVER], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: {
        ...scrubbedEnv({
          PLUGIN_ROOT,
          ...(opts.stateDir
            ? {
                OPENCODE_OFFLOAD_STATE_DIR: opts.stateDir,
                OPENCODE_OFFLOAD_IDLE_EXIT_MS: "60000",
                OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
              }
            : {}),
          ...(opts.extraEnv ?? {}),
        }),
        ...(opts.conversationId ? { ANTIGRAVITY_CONVERSATION_ID: opts.conversationId } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pid = this.child.pid;
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse;
      } catch {
        return;
      }
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        waiter.reject(new Error(`JSON-RPC error (${msg.error.code}): ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result ?? {});
      }
    });
    const errRl = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => {
      this.stderrLines.push(line);
    });
    this.child.on("exit", (code, signal) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(
          new Error(
            `MCP server exited unexpectedly (code=${code}, signal=${signal}). stderr=${this.stderrLines.join(" | ")}`,
          ),
        );
      }
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async init(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "m1-1-daemon-e2e", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 300_000,
  ): Promise<Record<string, unknown>> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.structuredContent && typeof res.structuredContent === "object") {
      return res.structuredContent as Record<string, unknown>;
    }
    const text =
      Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
        ? String((res.content[0] as { text?: unknown }).text ?? "{}")
        : "{}";
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { _raw_text: text, ...(res.isError ? { _is_error: true } : {}) };
    }
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.isError) {
      const text =
        Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
          ? String((res.content[0] as { text?: unknown }).text ?? "")
          : JSON.stringify(res);
      throw new Error(`Tool ${name} returned isError: ${text}`);
    }
    if (res.structuredContent && typeof res.structuredContent === "object") {
      return res.structuredContent as Record<string, unknown>;
    }
    const text =
      Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
        ? String((res.content[0] as { text?: unknown }).text ?? "{}")
        : "{}";
    return JSON.parse(text) as Record<string, unknown>;
  }

  kill(signal: NodeJS.Signals = "SIGKILL"): void {
    try {
      this.child.kill(signal);
    } catch {
      // ignore
    }
  }

  async close(): Promise<void> {
    try {
      this.child.stdin.end();
    } catch {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGTERM");
        resolve();
      }, 3_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function modeOf(p: string): number {
  return fs.lstatSync(p).mode & 0o777;
}

function readDaemonPid(stateDir: string): number {
  const lock = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.lock"), "utf8")) as { pid: number };
  return lock.pid;
}

async function runGitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, env: scrubbedEnv(), encoding: "utf8" });
  return stdout;
}

async function makeTempGitRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wsb-"));
  await runGitIn(dir, ["init", "-q"]);
  await runGitIn(dir, ["config", "user.email", "m11@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m11-test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "workspace B\n", "utf8");
  await runGitIn(dir, ["add", "README.md"]);
  await runGitIn(dir, ["commit", "-qm", "init"]);
  return dir;
}

async function runHook(
  scriptName: string,
  stdin: Record<string, unknown>,
  stateDir: string,
): Promise<Record<string, unknown>> {
  const scriptPath = path.join(PLUGIN_ROOT, "scripts", scriptName);
  const env = {
    ...scrubbedEnv({ OPENCODE_OFFLOAD_STATE_DIR: stateDir }),
  };
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(scriptPath, [], { cwd: PLUGIN_ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let errText = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errText += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(out);
      } else {
        reject(new Error(`hook ${scriptName} exited ${code}: ${errText}`));
      }
    });
    child.stdin.write(`${JSON.stringify(stdin)}\n`);
    child.stdin.end();
  });
  return JSON.parse(stdout.trim() || "{}") as Record<string, unknown>;
}

/** Direct UDS JSON-RPC call (bypasses the shim) for spoof/missing-identity probes. */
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

async function pollStatusUntil(
  shim: StdioMcpClient,
  taskId: string,
  wanted: string[],
  timeoutMs = 180_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    last = await shim.callTool("opencode_status", { task_id: taskId }, 60_000).catch(async (err) => {
      // status on a just-started task may race; retry
      await new Promise((r) => setTimeout(r, 1000));
      throw err;
    }).catch(() => last);
    if (wanted.includes(String(last.status))) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out waiting for status in ${wanted.join("|")}; last=${JSON.stringify(last)}`);
}

async function main(): Promise<void> {
  const stateDir = makeIsolatedStateDir();
  const stateDir2 = makeIsolatedStateDir("oc-maxp-");
  const stateDir3 = makeIsolatedStateDir("oc-ttl-");
  const runSuffix = Date.now().toString(36).slice(-6);
  let repoB = "";
  const shims: StdioMcpClient[] = [];
  const track = (s: StdioMcpClient): StdioMcpClient => {
    shims.push(s);
    return s;
  };
  let taskId = "";
  let shimA: StdioMcpClient | null = null;
  let completed = false;

  try {
    /* ---- 1) Two shims, one daemon, strict permissions, ToS scrub ---- */
    shimA = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: "conv-A" }));
    await shimA.init();
    const listRes = await shimA.request("tools/list", {});
    const toolNames = ((listRes.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    assert.equal(
      toolNames.length,
      EXPECTED_TOOL_NAMES.length,
      `expected ${EXPECTED_TOOL_NAMES.length} tools, got ${toolNames.length}: ${toolNames.join(",")}`,
    );
    for (const expected of EXPECTED_TOOL_NAMES) {
      assert.ok(toolNames.includes(expected), `missing tool in tools/list: ${expected}`);
    }

    const statusA = await shimA.callTool("opencode_status", {});
    const shimB2 = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: "conv-B2" }));
    await shimB2.init();
    const statusB2 = await shimB2.callTool("opencode_status", {});
    const daemonPidA = Number(statusA.daemon_pid);
    const daemonPidB = Number(statusB2.daemon_pid);
    assert.ok(daemonPidA > 0, `daemon_pid missing: ${JSON.stringify(statusA)}`);
    assert.equal(daemonPidB, daemonPidA, "two shims must share one daemon pid");
    assert.equal(readDaemonPid(stateDir), daemonPidA);
    // ACL-ish strict modes
    assert.equal(modeOf(stateDir), 0o700, "state dir must be 0700");
    assert.equal(modeOf(path.join(stateDir, "bridge.sock")), 0o600, "bridge.sock must be 0600");
    assert.equal(modeOf(path.join(stateDir, "daemon.lock")), 0o600, "daemon.lock must be 0600");
    assert.equal(modeOf(path.join(stateDir, "status.json")), 0o600, "status.json must be 0600");
    // ToS: daemon env has zero ANTIGRAVITY_* keys
    const environ = fs.readFileSync(`/proc/${daemonPidA}/environ`, "utf8");
    const envKeys = environ.split("\0").filter(Boolean).map((kv) => kv.split("=")[0]);
    const agKeys = envKeys.filter((k) => /^ANTIGRAVITY_/i.test(k));
    assert.deepEqual(agKeys, [], `daemon env must contain zero ANTIGRAVITY_* keys, found: ${agKeys.join(",")}`);
    console.log(JSON.stringify({ step: "shared-daemon", daemon_pid: daemonPidA, tools: EXPECTED_TOOL_NAMES.length, tos_scrub_ok: true }));

    /* ---- 2) Start task on shim A, escalation, kill shim A ---- */
    const started = await shimA.callTool("opencode_start", {
      isolation: "worktree",
      model: resolveCompatTestModel(),
      goal: "Create a file named M11_SMOKE.txt containing 'M11_OK', then run shell command 'cat M11_SMOKE.txt' and reply with its contents.",
    });
    taskId = String(started.task_id ?? "");
    assert.ok(taskId.startsWith("oc-"), `bad task_id ${taskId}`);
    const escalated = await pollStatusUntil(shimA, taskId, ["needs_permission", "needs_input"], 180_000);
    assert.ok(escalated.pending_escalation_count && Number(escalated.pending_escalation_count) > 0, `expected pending escalation: ${JSON.stringify(escalated)}`);
    console.log(JSON.stringify({ step: "escalated-on-A", task_id: taskId, status: escalated.status }));

    /* ---- 5a) Hooks against real status.json (owner still conv-A) ---- */
    const artDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-art-"));
    try {
      const ss = await runHook("session-start.sh", { workspacePaths: [REPO_ROOT], conversationId: "conv-A" }, stateDir);
      const ssSteps = JSON.stringify(ss);
      assert.ok(ssSteps.includes(taskId), `SessionStart should surface task: ${ssSteps}`);

      const basePre = { workspacePaths: [REPO_ROOT], conversationId: "conv-A", artifactDirectoryPath: artDir, invocationNum: 5, initialNumSteps: 10 };
      const pre1 = await runHook("pre-invocation.sh", basePre, stateDir);
      assert.ok(JSON.stringify(pre1).includes(taskId), `PreInvocation first should inject: ${JSON.stringify(pre1)}`);
      const pre2 = await runHook("pre-invocation.sh", basePre, stateDir);
      assert.deepEqual(pre2, {}, `PreInvocation repeat must be {}: ${JSON.stringify(pre2)}`);
      // Normal next turn: invocationNum resets 5 -> 1 on EVERY new turn in
      // live agy v1.5.30 while initialNumSteps rises 10 -> 15. This must NOT
      // false-trigger an injection.
      const pre3 = await runHook("pre-invocation.sh", { ...basePre, invocationNum: 1, initialNumSteps: 15 }, stateDir);
      assert.deepEqual(pre3, {}, `PreInvocation normal next turn (invocationNum reset, steps rise) must be {}: ${JSON.stringify(pre3)}`);
      // Simulated /compact: initialNumSteps drops 15 -> 3.
      const pre4 = await runHook("pre-invocation.sh", { ...basePre, invocationNum: 1, initialNumSteps: 3 }, stateDir);
      assert.ok(JSON.stringify(pre4).includes(taskId), `PreInvocation simulated compact (steps drop) should inject: ${JSON.stringify(pre4)}`);
      const pre5 = await runHook("pre-invocation.sh", { ...basePre, invocationNum: 1, initialNumSteps: 5 }, stateDir);
      assert.deepEqual(pre5, {}, `PreInvocation post-compact repeat must be {}: ${JSON.stringify(pre5)}`);

      const stopBase = { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [REPO_ROOT], conversationId: "conv-A" };
      const stop1 = await runHook("stop-gate.sh", stopBase, stateDir);
      assert.equal(stop1.decision, "continue", `Stop should continue on pending escalation: ${JSON.stringify(stop1)}`);
      assert.ok(String(stop1.reason ?? "").includes(taskId));
      const stopIdle = await runHook("stop-gate.sh", { ...stopBase, fullyIdle: false }, stateDir);
      assert.deepEqual(stopIdle, {}, "Stop must be silent when fullyIdle=false");
      const stopCancel = await runHook("stop-gate.sh", { ...stopBase, terminationReason: "USER_CANCELED" }, stateDir);
      assert.deepEqual(stopCancel, {}, "Stop must be silent on USER_CANCELED");
      const stopWrongConv = await runHook("stop-gate.sh", { ...stopBase, conversationId: "conv-other" }, stateDir);
      assert.deepEqual(stopWrongConv, {}, "Stop must be silent for wrong conversationId");
      console.log(JSON.stringify({ step: "hooks", ok: true }));
    } finally {
      fs.rmSync(artDir, { recursive: true, force: true });
    }

    /* ---- Kill shim A mid-escalation; daemon + TTL survive ---- */
    shimA.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 1000));
    process.kill(daemonPidA, 0); // throws if dead
    const shimB = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: "conv-B" }));
    await shimB.init();
    const afterKill = await shimB.callTool("opencode_status", { task_id: taskId });
    assert.ok(
      ["needs_permission", "needs_input"].includes(String(afterKill.status)),
      `escalation must survive shim kill: ${JSON.stringify(afterKill)}`,
    );
    assert.equal(Number(afterKill.daemon_pid), daemonPidA, "same daemon after shim kill");

    /* ---- 3) Cross-workspace denial (workspace B shim, same daemon) ---- */
    repoB = await makeTempGitRepo();
    const shimW = track(new StdioMcpClient({ cwd: repoB, stateDir, conversationId: "conv-W" }));
    await shimW.init();
    const deniedOps: Array<[string, Record<string, unknown>]> = [
      ["opencode_status", { task_id: taskId }],
      ["opencode_await", { task_id: taskId, timeout_ms: 1000 }],
      ["opencode_respond", { task_id: taskId, decision: "once" }],
      ["opencode_reply_await", { task_id: taskId, decision: "once" }],
      ["opencode_read_artifact", { task_id: taskId, kind: "output" }],
      ["opencode_cancel", { task_id: taskId }],
      ["opencode_cleanup", { task_id: taskId, delete_branch: false }],
      ["opencode_attach", { task_id: taskId }],
    ];
    for (const [op, opArgs] of deniedOps) {
      const raw = await shimW.callToolRaw(op, opArgs, 30_000);
      const text = JSON.stringify(raw);
      assert.ok(
        text.includes("Cross-workspace access denied"),
        `workspace B ${op} must be denied with specific Cross-workspace text: ${text}`,
      );
    }
    const listW = await shimW.callTool("opencode_status", {});
    const listedIds = ((listW.tasks as Array<{ task_id?: string }>) ?? []).map((t) => t.task_id);
    assert.ok(!listedIds.includes(taskId), `workspace B status list must not include A's task: ${listedIds.join(",")}`);
    // Cross-repo start via args.workspace must be denied even though the
    // target workspace is explicitly passed (server-derived git check).
    const crossStart = await shimW.callToolRaw("opencode_start", {
      goal: "Create X.txt containing 'x'.",
      workspace: REPO_ROOT,
    });
    assert.ok(
      JSON.stringify(crossStart).includes("Cross-workspace access denied"),
      `cross-repo start must be denied: ${JSON.stringify(crossStart)}`,
    );
    // Regression (BLOCKING #1): whitespace-only workspace ("   " is truthy)
    // from workspace B must operate strictly in B, never fall through to
    // the daemon default workspace (REPO_ROOT / workspace A).
    const wsTaskId = `oc-m1wsw${runSuffix}`;
    const wsStarted = await shimW.callTool("opencode_start", {
      task_id: wsTaskId,
      workspace: "   ",
      isolation: "worktree",
      model: resolveCompatTestModel(),
      goal: "Run shell command 'sleep 25 && echo WS_OK' and reply with its output.",
    });
    assert.equal(String(wsStarted.task_id ?? ""), wsTaskId);
    const canonRepoBWs = fs.realpathSync(repoB);
    const canonRepoRootWs = fs.realpathSync(REPO_ROOT);
    assert.equal(String(wsStarted.repo_root ?? ""), canonRepoBWs, `whitespace workspace must resolve to B repo_root: ${JSON.stringify(wsStarted)}`);
    assert.equal(String(wsStarted.workspace_path ?? ""), canonRepoBWs, `whitespace workspace must resolve to B workspace_path: ${JSON.stringify(wsStarted)}`);
    assert.equal(
      String(wsStarted.git_common_dir ?? ""),
      fs.realpathSync(path.join(canonRepoBWs, ".git")),
      `whitespace workspace git_common_dir must be B's: ${JSON.stringify(wsStarted)}`,
    );
    const wsTaskDir = String((wsStarted.artifacts as { task_dir?: string } | undefined)?.task_dir ?? "");
    assert.ok(wsTaskDir.startsWith(path.join(canonRepoBWs, ".ai")), `whitespace task_dir must be under B: ${wsTaskDir}`);
    assert.ok(!wsTaskDir.startsWith(canonRepoRootWs), `whitespace task_dir must NEVER be under default/A workspace: ${wsTaskDir}`);
    const wsStatusW = await shimW.callTool("opencode_status", { task_id: wsTaskId });
    assert.equal(String(wsStatusW.repo_root ?? ""), canonRepoBWs, `whitespace task status from B must show B repo_root: ${JSON.stringify(wsStatusW)}`);
    // Workspace A (REPO_ROOT shim B) can never access the whitespace task.
    const wsDeniedA = await shimB.callToolRaw("opencode_status", { task_id: wsTaskId });
    assert.ok(
      JSON.stringify(wsDeniedA).includes("Cross-workspace access denied"),
      `workspace A must be denied the B whitespace task: ${JSON.stringify(wsDeniedA)}`,
    );
    const wsListA = await shimB.callTool("opencode_status", {});
    const wsListedA = ((wsListA.tasks as Array<{ task_id?: string }>) ?? []).map((t) => t.task_id);
    assert.ok(!wsListedA.includes(wsTaskId), `workspace A list must exclude B whitespace task: ${wsListedA.join(",")}`);
    const wsListW = await shimW.callTool("opencode_status", {});
    const wsListedW = ((wsListW.tasks as Array<{ task_id?: string }>) ?? []).map((t) => t.task_id);
    assert.ok(wsListedW.includes(wsTaskId), `workspace B list must include its whitespace task: ${wsListedW.join(",")}`);
    await shimW.callToolRaw("opencode_cancel", { task_id: wsTaskId, cleanup_worktree: true }, 60_000);
    await shimW.callToolRaw("opencode_cleanup", { task_id: wsTaskId, delete_branch: true }, 60_000);
    console.log(JSON.stringify({ step: "whitespace-workspace-stays-in-B", task_id: wsTaskId }));
    // Direct-UDS probes: missing callerWorkspace fails closed; a spoofed
    // callerGitCommonDir naming the victim repo is ignored server-side.
    const missingWs = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "opencode_status", arguments: { task_id: taskId } },
    });
    const missingText = JSON.stringify(missingWs);
    assert.ok(missingText.includes("callerWorkspace is required"), `missing callerWorkspace must fail closed: ${missingText}`);
    const spoofGit = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      callerWorkspace: repoB,
      callerGitCommonDir: path.join(REPO_ROOT, ".git"),
      callerConversationId: "conv-W",
      params: { name: "opencode_status", arguments: { task_id: taskId } },
    });
    const spoofText = JSON.stringify(spoofGit);
    assert.ok(
      spoofText.includes("Cross-workspace access denied"),
      `spoofed callerGitCommonDir must be ignored (server-derived): ${spoofText}`,
    );
    // Tool-arg owner spoof is stripped: a non-owner in the same workspace
    // cannot bypass ownership by passing owner_conversation_id in args.
    const ownerSpoof = await udsCall(stateDir, {
      jsonrpc: "2.0",
      id: 43,
      method: "tools/call",
      callerWorkspace: REPO_ROOT,
      callerConversationId: "conv-spoofer",
      params: {
        name: "opencode_respond",
        arguments: { task_id: taskId, decision: "once", owner_conversation_id: "conv-A" },
      },
    });
    const ownerSpoofText = JSON.stringify(ownerSpoof);
    assert.ok(ownerSpoofText.includes("opencode_attach"), `arg owner spoof must be stripped and denied: ${ownerSpoofText}`);
    // __shutdown via MCP stdio must never be forwarded (M4).
    const shutdownViaShim = await shimB.request("__shutdown", {}, 10_000).catch((e) => ({ error: String(e) }));
    assert.ok(
      JSON.stringify(shutdownViaShim).includes("Method not found"),
      `__shutdown over stdio must be method-not-found: ${JSON.stringify(shutdownViaShim)}`,
    );
    try {
      process.kill(daemonPidA, 0);
    } catch {
      assert.fail("daemon must survive __shutdown-via-shim probe");
    }
    console.log(JSON.stringify({ step: "cross-workspace-denied", ops: deniedOps.length, spoof_probes: true }));

    /* ---- Owner rejection before attach, then audited attach ---- */
    const directRespond = await shimB.callToolRaw("opencode_respond", { task_id: taskId, decision: "once" });
    const directText = JSON.stringify(directRespond);
    assert.ok(directText.includes("opencode_attach"), `non-owner respond must instruct attach: ${directText}`);

    const attached = await shimB.callTool("opencode_attach", { task_id: taskId });
    assert.ok(
      Array.isArray(attached.pending_escalations) && (attached.pending_escalations as unknown[]).length > 0,
      `attach must reconcile pending escalations: ${JSON.stringify(attached)}`,
    );
    const artifacts = attached.artifacts as { events_path?: string } | undefined;
    assert.ok(artifacts?.events_path && fs.existsSync(artifacts.events_path), "events_path missing on attach");
    const eventsText = fs.readFileSync(artifacts.events_path, "utf8");
    assert.ok(eventsText.includes("task.attached"), `audited takeover event missing: ${eventsText.slice(-2000)}`);
    assert.ok(eventsText.includes("conv-A") && eventsText.includes("conv-B"), "attach event must record previous and new owner");
    console.log(JSON.stringify({ step: "attach", task_id: taskId, previous: "conv-A", owner: "conv-B" }));

    /* ---- Complete via reply_await on new owner, then cleanup ---- */
    const done = await shimB.callTool("opencode_reply_await", { task_id: taskId, decision: "once" }, 300_000);
    assert.equal(done.status, "completed", `expected completed after attach+reply: ${JSON.stringify(done).slice(0, 2000)}`);
    completed = true;
    const gitInfo = done.git as { branch?: string; changed_files?: string[] } | undefined;
    assert.ok(gitInfo?.changed_files?.includes("M11_SMOKE.txt"), `changed_files missing marker: ${JSON.stringify(gitInfo)}`);
    const patchRes = await shimB.callTool("opencode_read_artifact", { task_id: taskId, kind: "patch", offset: 0, limit: 8000 });
    assert.ok(String(patchRes.content ?? "").includes("M11_OK"), "patch must contain M11_OK");
    const cleaned = await shimB.callTool("opencode_cleanup", { task_id: taskId, delete_branch: true });
    assert.equal(cleaned.cleaned_up, true);
    const cleanedTaskId = taskId;
    // B7: cleaned_up persisted in state.json + status.json, hooks go silent.
    const statusJson = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
      tasks: Array<{ task_id: string; cleaned_up?: boolean }>;
    };
    const statusEntry = (statusJson.tasks ?? []).find((t) => t.task_id === cleanedTaskId);
    assert.ok(statusEntry?.cleaned_up === true, `status.json cleaned_up must be true: ${JSON.stringify(statusEntry)}`);
    const persistedState = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, ".ai", "opencode-offload", "tasks", cleanedTaskId, "state.json"), "utf8"),
    ) as { cleaned_up?: boolean; cleaned_up_at?: string };
    assert.ok(persistedState.cleaned_up === true && typeof persistedState.cleaned_up_at === "string", `state.json cleaned_up missing: ${JSON.stringify(persistedState)}`);
    const ssAfter = await runHook("session-start.sh", { workspacePaths: [REPO_ROOT], conversationId: "conv-B" }, stateDir);
    assert.ok(!JSON.stringify(ssAfter).includes(cleanedTaskId), `SessionStart must not nudge cleaned task: ${JSON.stringify(ssAfter)}`);
    const stopAfter = await runHook(
      "stop-gate.sh",
      { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [REPO_ROOT], conversationId: "conv-B" },
      stateDir,
    );
    assert.deepEqual(stopAfter, {}, `Stop must be silent for cleaned task: ${JSON.stringify(stopAfter)}`);
    taskId = ""; // cleaned up; don't cancel in finally
    console.log(JSON.stringify({ step: "completed-and-cleaned", branch: gitInfo?.branch, cleaned_hooks_silent: true }));

    /* ---- 4) Global max_parallel=1 on a fresh isolated daemon ---- */
    const shimC = track(new StdioMcpClient({
      cwd: REPO_ROOT,
      stateDir: stateDir2,
      conversationId: "conv-C",
      extraEnv: { OFFLOAD_MAX_PARALLEL: "1" },
    }));
    await shimC.init();
    // B1: truly concurrent starts (Promise.all) against MAX_PARALLEL=1 with
    // distinct explicit ids — exactly one must win the synchronous slot.
    const concResults = await Promise.allSettled([
      shimC.callToolRaw("opencode_start", {
        task_id: `oc-m1conc${runSuffix}a`,
        isolation: "worktree",
        model: resolveCompatTestModel(),
        goal: "Run shell command 'sleep 30 && echo MAXP_OK' and reply with its output.",
      }),
      shimC.callToolRaw("opencode_start", {
        task_id: `oc-m1conc${runSuffix}b`,
        isolation: "worktree",
        model: resolveCompatTestModel(),
        goal: "Create MAXP2.txt containing 'x'.",
      }),
    ]);
    const concValues = concResults.map((r) => (r.status === "fulfilled" ? r.value : { rejected: String(r.reason) }));
    const concTexts = concValues.map((v) => JSON.stringify(v));
    const winners = concValues.filter((v) => typeof v.task_id === "string" && String(v.task_id).startsWith("oc-m1conc"));
    const losersWithMaxParallel = concTexts.filter((t) => t.includes("max_parallel"));
    assert.equal(winners.length, 1, `exactly one concurrent start must succeed: ${concTexts.join(" | ")}`);
    assert.equal(losersWithMaxParallel.length, 1, `exactly one concurrent start must be max_parallel-rejected: ${concTexts.join(" | ")}`);
    const firstId = String(winners[0].task_id ?? "");
    assert.ok(firstId.startsWith("oc-"), `first task bad id: ${JSON.stringify(winners[0])}`);
    const cancelled = await shimC.callTool("opencode_cancel", { task_id: firstId, cleanup_worktree: true });
    assert.equal(cancelled.status, "cancelled", `cancel first: ${JSON.stringify(cancelled).slice(0, 1000)}`);
    const cleanedFirst = await shimC.callToolRaw("opencode_cleanup", { task_id: firstId, delete_branch: true });
    void cleanedFirst;
    console.log(JSON.stringify({ step: "max-parallel", first_task: firstId, rejected: true }));

    /* ---- TTL auto-expiry fires in the daemon after shim SIGKILL ---- */
    const shimTtl = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir: stateDir3, conversationId: "conv-T" }));
    await shimTtl.init();
    const ttlStarted = await shimTtl.callTool("opencode_start", {
      task_id: `oc-m1ttl${runSuffix}`,
      isolation: "worktree",
      model: resolveCompatTestModel(),
      escalation_ttl_seconds: 5,
      goal: "Run shell command 'cat TTL_MARKER.txt' and reply with its output.",
    });
    const ttlTaskId = String(ttlStarted.task_id ?? "");
    assert.equal(ttlTaskId, `oc-m1ttl${runSuffix}`);
    const ttlEsc = await pollStatusUntil(shimTtl, ttlTaskId, ["needs_permission", "needs_input"], 180_000);
    assert.ok(Number(ttlEsc.pending_escalation_count ?? 0) > 0, `TTL task must escalate: ${JSON.stringify(ttlEsc)}`);
    const ttlEventsPath = path.join(REPO_ROOT, ".ai", "opencode-offload", "tasks", ttlTaskId, "events.jsonl");
    const ttlDaemonPid = Number(ttlEsc.daemon_pid);
    shimTtl.kill("SIGKILL");
    // No shim is connected now: the daemon alone must expire the escalation.
    const ttlDeadline = Date.now() + 90_000;
    let ttlExpiredSeen = false;
    while (Date.now() < ttlDeadline) {
      await new Promise((r) => setTimeout(r, 2000));
      let daemonAlive = Number.isInteger(ttlDaemonPid) && ttlDaemonPid > 0;
      if (daemonAlive) {
        try {
          process.kill(ttlDaemonPid, 0);
        } catch {
          daemonAlive = false;
        }
      }
      if (daemonAlive) {
        try {
          const st = fs.readFileSync(`/proc/${ttlDaemonPid}/stat`, "utf8");
          const state = st.slice(st.lastIndexOf(")") + 2).split(/\s+/).filter(Boolean)[0];
          if (state === "Z" || state === "X") {
            daemonAlive = false;
          }
        } catch {
          daemonAlive = false;
        }
      }
      console.log(
        JSON.stringify({
          step: "ttl-wait",
          daemon_pid: ttlDaemonPid,
          daemon_alive: daemonAlive,
          events_tail: fs.existsSync(ttlEventsPath) ? fs.readFileSync(ttlEventsPath, "utf8").slice(-500) : "missing",
        }),
      );
      assert.ok(daemonAlive, `TTL daemon must survive shim SIGKILL (pid=${ttlDaemonPid})`);
      if (fs.existsSync(ttlEventsPath) && fs.readFileSync(ttlEventsPath, "utf8").includes("escalation.ttl_expired")) {
        ttlExpiredSeen = true;
        break;
      }
    }
    assert.ok(ttlExpiredSeen, "daemon TTL must auto-expire escalation with 0 shims connected");
    const shimTtl2 = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir: stateDir3, conversationId: "conv-T" }));
    await shimTtl2.init();
    const ttlAfter = await shimTtl2.callTool("opencode_status", { task_id: ttlTaskId });
    assert.ok(
      !["needs_permission", "needs_input"].includes(String(ttlAfter.status)),
      `expired escalation must clear waiting status: ${JSON.stringify(ttlAfter)}`,
    );
    await shimTtl2.callToolRaw("opencode_cancel", { task_id: ttlTaskId, cleanup_worktree: true }, 60_000);
    await shimTtl2.callToolRaw("opencode_cleanup", { task_id: ttlTaskId, delete_branch: true }, 60_000);
    console.log(JSON.stringify({ step: "ttl-autonomous-expiry", task_id: ttlTaskId }));

    /* ---- Daemon restart restores a non-default workspace task (B6) ---- */
    const bTaskId = `oc-m1wsb${runSuffix}`;
    const bStarted = await shimW.callTool("opencode_start", {
      task_id: bTaskId,
      isolation: "worktree",
      model: resolveCompatTestModel(),
      goal: "Run shell command 'sleep 25 && echo B_OK' and reply with its output.",
    });
    assert.equal(String(bStarted.task_id ?? ""), bTaskId);
    const bStatus0 = await shimW.callTool("opencode_status", { task_id: bTaskId });
    const oldDaemonPid = Number(bStatus0.daemon_pid);
    assert.ok(oldDaemonPid > 0, `B task daemon pid missing: ${JSON.stringify(bStatus0)}`);
    const registryPath = path.join(stateDir, "workspaces.json");
    assert.ok(fs.existsSync(registryPath), "workspaces.json registry must exist after B task start");
    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8")) as { workspaces?: string[] };
    const canonRepoB = fs.realpathSync(repoB);
    assert.ok(
      (registry.workspaces ?? []).includes(canonRepoB),
      `registry must contain canonical repoB ${canonRepoB}: ${JSON.stringify(registry)}`,
    );
    // Snapshot the pre-restart status.json entry: after restart we poll the
    // FILE (no shim tool call for this task) for an autonomous change.
    const preRestartEntry = (() => {
      try {
        const sj = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
          tasks?: Array<Record<string, unknown>>;
        };
        return (sj.tasks ?? []).find((t) => t.task_id === bTaskId) ?? null;
      } catch {
        return null;
      }
    })();
    const preRestartStatus = String(preRestartEntry?.status ?? bStatus0.status ?? "");
    const preRestartPending = String(preRestartEntry?.pending_escalation_id ?? "");
    const preRestartUpdated = String(preRestartEntry?.updated_at ?? "");
    // Kill the daemon (SIGTERM handler) while the B task is persisted.
    process.kill(oldDaemonPid, "SIGTERM");
    const deadDeadline = Date.now() + 30_000;
    let daemonGone = false;
    while (Date.now() < deadDeadline) {
      let alive = true;
      try {
        process.kill(oldDaemonPid, 0);
      } catch {
        alive = false;
      }
      if (alive) {
        const st = (() => {
          try {
            return fs.readFileSync(`/proc/${oldDaemonPid}/stat`, "utf8");
          } catch {
            return "";
          }
        })();
        const afterParen = st.slice(st.lastIndexOf(")") + 2).split(/\s+/).filter(Boolean)[0];
        if (!st || afterParen === "Z" || afterParen === "X") {
          alive = false;
        }
      }
      if (!alive) {
        daemonGone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(daemonGone, `daemon ${oldDaemonPid} must be gone after SIGTERM`);
    await shimW.close().catch(() => undefined);
    // Respawn via a REPO_ROOT shim first: daemon defaultWorkspace is now
    // REPO_ROOT, so restoring the B task can only come from the registry.
    const shimRestart = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: "conv-R" }));
    await shimRestart.init();
    const restartDaemonPid = Number((await shimRestart.callTool("opencode_status", {})).daemon_pid);
    assert.ok(restartDaemonPid > 0 && restartDaemonPid !== oldDaemonPid, `restarted daemon pid must differ: ${restartDaemonPid} vs ${oldDaemonPid}`);
    const shimW2 = track(new StdioMcpClient({ cwd: repoB, stateDir, conversationId: "conv-W" }));
    await shimW2.init();
    // Regression (BLOCKING #2): with NO shim calling opencode_await /
    // opencode_start (or indeed any tool) for this task, the restarted
    // daemon must autonomously reconcile it — poll status.json directly
    // until the restored entry transitions/completes/expires vs pre-kill.
    const autonomousDeadline = Date.now() + 180_000;
    let autonomousSeen = false;
    let lastEntry: Record<string, unknown> | null = null;
    while (Date.now() < autonomousDeadline) {
      try {
        const sj = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
          tasks?: Array<Record<string, unknown>>;
        };
        lastEntry = (sj.tasks ?? []).find((t) => t.task_id === bTaskId) ?? null;
      } catch {
        lastEntry = null;
      }
      if (lastEntry) {
        const changed =
          String(lastEntry.status ?? "") !== preRestartStatus ||
          String(lastEntry.pending_escalation_id ?? "") !== preRestartPending ||
          String(lastEntry.updated_at ?? "") !== preRestartUpdated;
        if (changed) {
          autonomousSeen = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(
      autonomousSeen,
      `restarted daemon must autonomously reconcile restored task without await/start: pre=${preRestartStatus}/${preRestartPending} last=${JSON.stringify(lastEntry)}`,
    );
    console.log(JSON.stringify({ step: "daemon-restart-autonomous-reconcile", task_id: bTaskId, from: preRestartStatus, to: String(lastEntry?.status ?? "") }));
    const bRestored = await shimW2.callTool("opencode_status", { task_id: bTaskId });
    assert.equal(String(bRestored.task_id), bTaskId, `B task must restore after daemon restart: ${JSON.stringify(bRestored)}`);
    assert.equal(Number(bRestored.daemon_pid), restartDaemonPid);
    await shimW2.callToolRaw("opencode_cancel", { task_id: bTaskId, cleanup_worktree: true }, 60_000);
    await shimW2.callToolRaw("opencode_cleanup", { task_id: bTaskId, delete_branch: true }, 60_000);
    console.log(JSON.stringify({ step: "daemon-restart-restores-nondefault", task_id: bTaskId, old_pid: oldDaemonPid, new_pid: restartDaemonPid }));

    console.log(JSON.stringify({ step: "m1-1-e2e-pass", completed }));
  } finally {
    for (const shim of shims) {
      await shim.close().catch(() => undefined);
    }
    if (taskId) {
      // Best-effort cancel via a fresh shim on the same state dir before daemon shutdown.
      try {
        const rescue = new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: "conv-B" });
        shims.push(rescue);
        await rescue.init();
        await rescue.callToolRaw("opencode_attach", { task_id: taskId }, 30_000);
        await rescue.callToolRaw("opencode_cancel", { task_id: taskId, cleanup_worktree: true }, 60_000);
        await rescue.callToolRaw("opencode_cleanup", { task_id: taskId, delete_branch: true }, 60_000);
        await rescue.close();
      } catch {
        // ignore; daemon shutdown below still proceeds
      }
    }
    await shutdownTestDaemon(stateDir);
    await shutdownTestDaemon(stateDir2);
    await shutdownTestDaemon(stateDir3);
    if (repoB) {
      fs.rmSync(repoB, { recursive: true, force: true });
    }
    // Ensure no leaked marker files in main checkout.
    for (const marker of ["M11_SMOKE.txt", "MAXP_SMOKE.txt"]) {
      const p = path.join(REPO_ROOT, marker);
      if (fs.existsSync(p)) {
        fs.rmSync(p, { force: true });
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
