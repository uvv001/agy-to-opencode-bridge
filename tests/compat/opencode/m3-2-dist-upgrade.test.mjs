import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { getEventListeners } from "node:events";
import { redactSecrets } from "../../../src/bridge/env.ts";
import { TaskManager } from "../../../src/bridge/task-manager.ts";
import { BridgeDaemon, startDaemon } from "../../../src/bridge/daemon.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const pluginRoot = path.join(repoRoot, "plugins", "opencode-offload");
const srcEntry = path.join(repoRoot, "src", "bridge", "bridge-server.ts");
const createdDirs = [];
const spawnedDaemonPids = new Set();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  const idx = createdDirs.indexOf(dir);
  if (idx !== -1) createdDirs.splice(idx, 1);
}

let isolatedConfigHome = null;
function getIsolatedConfigHome() {
  if (!isolatedConfigHome || !fs.existsSync(isolatedConfigHome)) {
    isolatedConfigHome = mkTmp("oc-m32-xdg-config-empty-");
  }
  return isolatedConfigHome;
}

function buildSpawnEnv({ baseEnv = process.env, extraEnv = {} } = {}) {
  const env = {
    ...baseEnv,
    XDG_CONFIG_HOME: getIsolatedConfigHome(),
  };
  delete env.OPENCODE_OFFLOAD_CONFIG_FILE;
  delete env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  delete env.OPENCODE_OFFLOAD_STATE_DIR;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

let savedProcessEnv = null;
before(() => {
  savedProcessEnv = {};
  for (const key of [
    "XDG_CONFIG_HOME",
    "OPENCODE_OFFLOAD_CONFIG_FILE",
    "OPENCODE_OFFLOAD_DEFAULT_MODEL",
    "OPENCODE_OFFLOAD_STATE_DIR",
  ]) {
    savedProcessEnv[key] = process.env[key];
  }
  process.env.XDG_CONFIG_HOME = getIsolatedConfigHome();
  delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  delete process.env.OPENCODE_OFFLOAD_STATE_DIR;
});

after(() => {
  if (savedProcessEnv) {
    for (const [key, value] of Object.entries(savedProcessEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedProcessEnv = null;
  }
  if (isolatedConfigHome) {
    rmDir(isolatedConfigHome);
    isolatedConfigHome = null;
  }
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(50);
  }
  assert.ok(fn(), `timed out waiting for ${label}`);
}

function readLockPid(stateDir) {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.lock"), "utf8"));
    return typeof lock.pid === "number" ? lock.pid : null;
  } catch {
    return null;
  }
}

async function shutdownDaemon(stateDir) {
  const pid = readLockPid(stateDir);
  if (pid) spawnedDaemonPids.add(pid);
  const sockPath = path.join(stateDir, "bridge.sock");
  if (fs.existsSync(sockPath)) {
    await new Promise((resolve) => {
      const sock = net.createConnection(sockPath);
      sock.setTimeout(2000);
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 999001, method: "__shutdown", params: {} })}\n`);
      });
      sock.on("data", () => {
        sock.destroy();
        resolve();
      });
      sock.on("error", () => resolve());
      sock.on("timeout", () => {
        sock.destroy();
        resolve();
      });
      sock.on("close", () => resolve());
    });
  }
  if (pid) {
    for (let i = 0; i < 40 && isAlive(pid); i++) {
      await sleep(100);
      if (i === 10) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
    }
    if (isAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    for (let i = 0; i < 20 && isAlive(pid); i++) await sleep(50);
  }
}

class McpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        this.pending.delete(msg.id);
        waiter(msg);
      }
    });
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callTool(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    assert.equal(res.error, undefined, `tools/call ${name} errored: ${JSON.stringify(res.error)}`);
    const result = res.result ?? {};
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return { result, payload: result.structuredContent };
    }
    const text = result.content?.[0]?.text;
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    return { result, payload };
  }

  async close() {
    try {
      this.proc.stdin.end();
    } catch {}
    const exited = await Promise.race([
      new Promise((r) => this.proc.once("exit", () => r(true))),
      sleep(3000).then(() => false),
    ]);
    if (!exited) {
      try {
        this.proc.kill("SIGKILL");
      } catch {}
    }
  }
}

function spawnShim(entry, { stateDir, cwd, extraEnv = {} }) {
  const proc = spawn(process.execPath, [entry], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildSpawnEnv({
      extraEnv: {
        ...(stateDir !== undefined ? { OPENCODE_OFFLOAD_STATE_DIR: stateDir } : {}),
        OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
        ...extraEnv,
      },
    }),
  });
  proc.stderr.on("data", () => {});
  return new McpClient(proc);
}

function spawnDaemon({ stateDir, cwd, extraEnv = {}, entry = srcEntry }) {
  const proc = spawn(process.execPath, [entry, "--daemon"], {
    cwd,
    stdio: "ignore",
    detached: false,
    env: buildSpawnEnv({
      extraEnv: {
        OPENCODE_OFFLOAD_STATE_DIR: stateDir,
        OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
        ...extraEnv,
      },
    }),
  });
  proc.on("error", () => {});
  if (proc.pid) spawnedDaemonPids.add(proc.pid);
  return proc;
}

function writeTaskFixture(workspace, taskId, status, extra = {}) {
  const taskDir = path.join(workspace, ".ai", "opencode-offload", "tasks", taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const state = {
    task_id: taskId,
    status,
    goal: "m32 fixture",
    workspace_root: fs.realpathSync(workspace),
    repo_root: fs.realpathSync(workspace),
    working_dir: fs.realpathSync(workspace),
    isolation: "readonly",
    model_slug: "mock-provider/mock-model#low",
    model: { providerID: "mock-provider", id: "mock-model" },
    session_id: "ses_m32fake",
    session_ids: ["ses_m32fake"],
    max_wall_seconds: null,
    max_idle_seconds: null,
    max_cost_usd: null,
    escalation_ttl_seconds: 1800,
    started_at_ms: Date.now(),
    last_activity_ms: Date.now(),
    running_shells_count: 0,
    escalation_count: 0,
    max_escalations: 2,
    ...extra,
  };
  fs.writeFileSync(path.join(taskDir, "state.json"), JSON.stringify(state));
  return state;
}

function udsRequest(stateDir, msg, timeoutMs = 8000) {
  const sockPath = path.join(stateDir, "bridge.sock");
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let buffer = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`uds timeout for ${msg.method}`));
    }, timeoutMs);
    sock.on("connect", () => sock.write(`${JSON.stringify(msg)}\n`));
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buffer.slice(0, nl);
        sock.destroy();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(err);
        }
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("isolated copy zero-node_modules boot via dist/", async () => {
  const isoRoot = mkTmp("oc-m32-iso-");
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let client = null;
  try {
    const isoPlugin = path.join(isoRoot, "opencode-offload");
    fs.cpSync(pluginRoot, isoPlugin, { recursive: true });
    assert.ok(!fs.existsSync(path.join(isoPlugin, "node_modules")), "isolated copy must have no node_modules");
    assert.ok(!fs.existsSync(path.join(isoPlugin, ".git")), "isolated copy must have no .git");
    assert.ok(fs.existsSync(path.join(isoPlugin, "dist", "bridge-server.js")), "dist entry must exist in copy");

    // agy strict validation on the isolated copy (skip gracefully if absent).
    try {
      const out = execFileSync("agy", ["plugin", "validate", "--strict", isoPlugin], { encoding: "utf8" });
      assert.match(out, /Validation passed/);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        // agy unavailable in this environment; dist boot below is the proof.
      } else {
        throw err;
      }
    }

    const buildInfo = JSON.parse(fs.readFileSync(path.join(isoPlugin, "dist", "build-info.json"), "utf8"));

    client = spawnShim(path.join(isoPlugin, "dist", "bridge-server.js"), { stateDir, cwd: workspace });
    const init = await client.request("initialize", { protocolVersion: "2025-11-25" });
    assert.equal(init.result?.serverInfo?.version, "0.1.5");

    const tools = await client.request("tools/list", {});
    assert.equal(tools.result?.tools?.length, 16);

    const templates = await client.request("resources/templates/list", {});
    assert.equal(templates.result?.resourceTemplates?.length, 7);

    const { payload } = await client.callTool("opencode_status", {});
    assert.ok(payload, "opencode_status payload must parse");
    assert.equal(payload.daemon_version, "0.1.5");
    assert.equal(payload.build_fingerprint, buildInfo.build_fingerprint);
    assert.ok(!payload.daemon_version_mismatch, "matched fingerprints must not flag mismatch");

    const service = JSON.parse(fs.readFileSync(path.join(stateDir, "service.json"), "utf8"));
    assert.equal(service.daemon_version, "0.1.5");
    assert.equal(service.build_fingerprint, buildInfo.build_fingerprint);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(workspace);
    rmDir(isoRoot);
  }
});

test("daemon idle-recycles on build_fingerprint mismatch", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let client = null;
  let daemonProc = null;
  try {
    daemonProc = spawnDaemon({
      stateDir,
      cwd: workspace,
      extraEnv: { OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "old-fp" },
    });
    await waitFor(() => readLockPid(stateDir) !== null, 10000, "old daemon lock");
    const oldPid = readLockPid(stateDir);
    assert.ok(oldPid && isAlive(oldPid));

    client = spawnShim(srcEntry, {
      stateDir,
      cwd: workspace,
      // Generic fingerprint explicitly set in the shim env, so spawnDaemon()
      // forwards it (scrubbedEnv) to the replacement daemon spawned from
      // srcEntry; without it the replacement would read the src hash.
      extraEnv: {
        OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT: "new-fp",
        OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "new-fp",
      },
    });
    const { payload } = await client.callTool("opencode_status", {});
    assert.ok(payload, "status payload must parse");
    assert.equal(payload.build_fingerprint, "new-fp");
    assert.ok(!payload.daemon_version_mismatch, "after recycle mismatch must be absent/false");
    assert.notEqual(payload.daemon_pid, oldPid);
    assert.ok(!isAlive(oldPid), "old daemon must have exited cleanly");
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    if (daemonProc && !daemonProc.killed) {
      try {
        daemonProc.kill("SIGKILL");
      } catch {}
    }
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("concurrent idle recycle race: two shims converge on one replacement daemon", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let clientA = null;
  let clientB = null;
  let daemonProc = null;
  try {
    daemonProc = spawnDaemon({
      stateDir,
      cwd: workspace,
      extraEnv: { OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "old-fp" },
    });
    await waitFor(() => readLockPid(stateDir) !== null, 10000, "old daemon lock");
    const oldPid = readLockPid(stateDir);
    assert.ok(oldPid && isAlive(oldPid));

    clientA = spawnShim(srcEntry, {
      stateDir,
      cwd: workspace,
      // Generic fingerprint explicitly set in the shim env, so spawnDaemon()
      // forwards it (scrubbedEnv) to the replacement daemon spawned from
      // srcEntry; without it the replacement would read the src hash.
      extraEnv: {
        OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT: "new-fp",
        OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "new-fp",
      },
    });
    clientB = spawnShim(srcEntry, {
      stateDir,
      cwd: workspace,
      // Generic fingerprint explicitly set in the shim env, so spawnDaemon()
      // forwards it (scrubbedEnv) to the replacement daemon spawned from
      // srcEntry; without it the replacement would read the src hash.
      extraEnv: {
        OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT: "new-fp",
        OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "new-fp",
      },
    });

    // Both hit the outdated idle daemon simultaneously. callTool asserts
    // zero JSON-RPC errors, so any dead-socket surface fails here.
    const [a, b] = await Promise.all([
      clientA.callTool("opencode_status", {}),
      clientB.callTool("opencode_status", {}),
    ]);
    for (const { payload } of [a, b]) {
      assert.ok(payload, "status payload must parse for both racing shims");
      assert.equal(payload.build_fingerprint, "new-fp");
      assert.ok(!payload.daemon_version_mismatch, "after recycle mismatch must be absent/false");
    }
    assert.equal(a.payload.daemon_pid, b.payload.daemon_pid, "both shims must land on one replacement daemon");
    assert.notEqual(a.payload.daemon_pid, oldPid);
    assert.ok(!isAlive(oldPid), "old daemon must have exited cleanly after the race");

    // Follow-up calls on both established sockets also succeed (no cached
    // dead socket on either shim).
    const [a2, b2] = await Promise.all([
      clientA.callTool("opencode_status", {}),
      clientB.callTool("opencode_status", {}),
    ]);
    assert.equal(a2.payload.daemon_pid, a.payload.daemon_pid);
    assert.equal(b2.payload.daemon_pid, a.payload.daemon_pid);
    assert.ok(isAlive(a.payload.daemon_pid), "replacement daemon must be alive");
  } finally {
    if (clientA) await clientA.close().catch(() => {});
    if (clientB) await clientB.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    if (daemonProc && !daemonProc.killed) {
      try {
        daemonProc.kill("SIGKILL");
      } catch {}
    }
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("active-work refusal in-process: verifying/finalizing/pendingStart/needs_permission/ask/continue/in-flight RPC", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  const wsReal = fs.realpathSync(workspace);
  let daemon = null;
  const createDef = deferred();
  const promptDef = deferred();
  const modelsDef = deferred();
  let createStarted = false;
  let promptStarted = false;
  try {
    const modelRaw = [{ providerID: "mock-provider", id: "mock-model" }];
    const fakeClient = {
      async listModels() {
        return modelsDef.promise;
      },
      async createSession() {
        createStarted = true;
        return createDef.promise;
      },
      async listActive() {
        return {};
      },
      async prompt() {
        promptStarted = true;
        return promptDef.promise;
      },
      async openEventStream() {
        throw new Error("monitor preset by test");
      },
    };
    daemon = new BridgeDaemon({
      stateDir,
      defaultWorkspace: workspace,
      client: fakeClient,
      clientMcpTransport: null,
      buildFingerprint: "old-fp",
    });
    const tm = daemon.getTaskManager();
    tm.loadedFromDisk = true;
    const taskId = "oc-m32inproc1";
    const runtime = {
      state: {
        task_id: taskId,
        status: "completed",
        goal: "m32 in-process fixture",
        workspace_root: wsReal,
        repo_root: wsReal,
        working_dir: wsReal,
        isolation: "readonly",
        model_slug: "mock-provider/mock-model#low",
        model: { providerID: "mock-provider", id: "mock-model" },
        session_id: "ses_m32fake",
        session_ids: ["ses_m32fake"],
        max_wall_seconds: null,
        max_idle_seconds: null,
        max_cost_usd: null,
        escalation_ttl_seconds: 1800,
        started_at_ms: Date.now(),
        last_activity_ms: Date.now(),
        completed_at_ms: Date.now(),
        running_shells_count: 0,
        escalation_count: 0,
        max_escalations: 2,
        auto_fix_attempts: 0,
        auto_fix_attempts_used: 0,
        forbidden_globs: [],
      },
      waiters: [],
      escalations: new Map(),
      escalationTimers: new Map(),
      resolvingEscalations: new Set(),
      lockRunning: false,
      lockWaiters: [],
      finalizing: false,
      verifying: false,
      cleanedUp: false,
    };
    tm.tasks.set(taskId, runtime);

    // Baseline: terminal task, nothing pending => idle snapshot (no recycle
    // call yet, which would latch).
    assert.equal(tm.idleSnapshotForRecycle().idle, true, "baseline terminal task must be idle");

    // verifying blocks.
    runtime.verifying = true;
    let snap = tm.idleSnapshotForRecycle();
    assert.equal(snap.idle, false);
    assert.equal(snap.verifying_count, 1);
    assert.equal(daemon.recycleIfIdle().recycled, false, "verifying must block recycle");

    // finalizing blocks.
    runtime.verifying = false;
    runtime.finalizing = true;
    snap = tm.idleSnapshotForRecycle();
    assert.equal(snap.idle, false);
    assert.equal(snap.finalizing_count, 1);
    assert.equal(daemon.recycleIfIdle().recycled, false, "finalizing must block recycle");

    // pendingStart blocks.
    runtime.finalizing = false;
    tm.pendingStartTaskIds.add("oc-m32pending1");
    snap = tm.idleSnapshotForRecycle();
    assert.equal(snap.idle, false);
    assert.equal(snap.pending_start_count, 1);
    assert.equal(daemon.recycleIfIdle().recycled, false, "pendingStart must block recycle");
    tm.pendingStartTaskIds.delete("oc-m32pending1");

    // needs_permission / pending escalation blocks, with counts surfaced.
    const esc = {
      kind: "permission",
      id: "perm-m32-inproc",
      session_id: "ses_m32fake",
      action: "shell",
      resources: ["echo hi"],
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    };
    runtime.state.status = "needs_permission";
    runtime.escalations.set(`permission:ses_m32fake:${esc.id}`, esc);
    runtime.state.pending_escalation = esc;
    runtime.state.pending_escalations = [esc];
    snap = tm.idleSnapshotForRecycle();
    assert.equal(snap.idle, false);
    assert.equal(snap.needs_permission_count, 1);
    assert.ok(snap.pending_escalation_count >= 1, `pending_escalation_count=${snap.pending_escalation_count}`);
    const refused = daemon.recycleIfIdle();
    assert.equal(refused.recycled, false, "needs_permission must block recycle");
    assert.ok(refused.pending_escalation_count >= 1);
    assert.equal(refused.needs_permission_count, 1);
    // Clear back to a terminal, escalation-free task.
    runtime.escalations.clear();
    runtime.state.pending_escalation = undefined;
    runtime.state.pending_escalations = [];
    runtime.state.status = "completed";

    // In-flight askQuestion blocks via active_operation_count (task itself
    // is terminal, so only the tracked operation can block).
    const askP = tm.askQuestion(taskId, "what is the state?");
    await waitFor(() => createStarted, 10000, "ask createSession hang");
    snap = tm.idleSnapshotForRecycle();
    assert.equal(snap.idle, false, "in-flight askQuestion must not be idle");
    assert.ok(snap.active_operation_count >= 1, `active_operation_count=${snap.active_operation_count}`);
    assert.equal(daemon.recycleIfIdle().recycled, false, "in-flight askQuestion must block recycle");
    createDef.reject(new Error("m32 ask test abort"));
    const askResult = await askP;
    assert.equal(askResult.status === "error" || askResult.status === "timeout", true);
    assert.equal(tm.idleSnapshotForRecycle().idle, true, "idle again after ask settles");

    // In-flight continueTaskLocked blocks via the same tracker. Preset the
    // monitor so ensureMonitorConnected resolves immediately without SSE.
    tm.monitorAbort = new AbortController();
    tm.monitorConnectedPromise = Promise.resolve();
    const presetTimer = setInterval(() => {}, 60_000);
    presetTimer.unref();
    tm.reconcileTimer = presetTimer;
    const contP = tm.continueTask(taskId, "please continue");
    await waitFor(() => promptStarted, 10000, "continue prompt hang");
    snap = tm.idleSnapshotForRecycle();
    assert.equal(snap.idle, false, "in-flight continue must not be idle");
    assert.ok(snap.active_operation_count >= 1, `active_operation_count=${snap.active_operation_count} during continue`);
    assert.equal(daemon.recycleIfIdle().recycled, false, "in-flight continueTaskLocked must block recycle");
    promptDef.resolve();
    const contResult = await contP;
    assert.equal(contResult.continued, true);
    runtime.state.status = "completed";
    runtime.state.completed_at_ms = Date.now();
    assert.equal(tm.idleSnapshotForRecycle().idle, true, "idle again after continue settles");

    // In-flight RPC over UDS blocks recycle, then settles cleanly.
    await daemon.listen();
    const rpcP = udsRequest(
      stateDir,
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "opencode_models", arguments: {} },
        callerWorkspace: workspace,
        callerConversationId: "m32-test",
      },
      15000,
    );
    await waitFor(() => daemon.getInFlightRpcCount() === 1, 10000, "in-flight RPC count");
    const rec = await udsRequest(
      stateDir,
      { jsonrpc: "2.0", id: 43, method: "__bridge_recycle_if_idle", params: {} },
      8000,
    );
    assert.equal(rec.result?.recycled, false, "in-flight RPC must block recycle");
    assert.ok(Number(rec.result?.in_flight_count) >= 1, `in_flight_count=${rec.result?.in_flight_count}`);
    modelsDef.resolve(modelRaw);
    const rpcRes = await rpcP;
    assert.equal(rpcRes.error, undefined, `models RPC errored: ${JSON.stringify(rpcRes.error)}`);
    assert.equal(rpcRes.result?.structuredContent?.models?.length, 1);
    await waitFor(() => daemon.getInFlightRpcCount() === 0, 10000, "in-flight RPC drain");

    // Idle now: first direct recycle latches, second concurrent-style call
    // is the single-owner already_shutting_down path (no second exit).
    const first = daemon.recycleIfIdle();
    assert.equal(first.recycled, true);
    assert.equal(first.already_shutting_down, undefined);
    const second = daemon.recycleIfIdle();
    assert.equal(second.recycled, true);
    assert.equal(second.already_shutting_down, true);
    assert.equal(daemon.getRecycling(), true);

    // While recycling, handshake and non-internal dispatch are refused
    // pre-dispatch with -32099 daemon_recycling.
    const hs = await udsRequest(
      stateDir,
      { jsonrpc: "2.0", id: 44, method: "__bridge_handshake", params: {} },
      8000,
    );
    assert.equal(hs.error?.code, -32099, `handshake during recycling: ${JSON.stringify(hs)}`);
    assert.equal(hs.error?.message, "daemon_recycling");
    const tc = await udsRequest(
      stateDir,
      {
        jsonrpc: "2.0",
        id: 45,
        method: "tools/call",
        params: { name: "opencode_status", arguments: {} },
        callerWorkspace: workspace,
        callerConversationId: "m32-test",
      },
      8000,
    );
    assert.equal(tc.error?.code, -32099, `tools/call during recycling: ${JSON.stringify(tc)}`);
    assert.equal(tc.error?.message, "daemon_recycling");
  } finally {
    // Release any deferred hangs so a failed assertion cannot strand timers.
    try { createDef.reject(new Error("m32 cleanup")); } catch {}
    try { promptDef.resolve(); } catch {}
    try { modelsDef.resolve([{ providerID: "mock-provider", id: "mock-model" }]); } catch {}
    if (daemon) await daemon.shutdown().catch(() => {});
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("active task blocks recycle and surfaces daemon_version_mismatch", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let client = null;
  let daemonProc = null;
  try {
    const taskId = "oc-m32active1";
    const taskDir = path.join(workspace, ".ai", "opencode-offload", "tasks", taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const esc = {
      kind: "permission",
      id: "perm-m32-1",
      session_id: "ses_m32fake",
      action: "shell",
      resources: ["echo hi"],
      created_at: nowIso,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    };
    const state = {
      task_id: taskId,
      status: "needs_permission",
      goal: "m32 active refusal fixture",
      workspace_root: fs.realpathSync(workspace),
      repo_root: fs.realpathSync(workspace),
      working_dir: fs.realpathSync(workspace),
      isolation: "readonly",
      model_slug: "mock-provider/mock-model#low",
      model: { providerID: "mock-provider", id: "mock-model" },
      session_id: "ses_m32fake",
      session_ids: ["ses_m32fake"],
      pending_escalation: esc,
      pending_escalations: [esc],
      max_wall_seconds: null,
      max_idle_seconds: null,
      max_cost_usd: null,
      escalation_ttl_seconds: 1800,
      started_at_ms: Date.now(),
      last_activity_ms: Date.now(),
      running_shells_count: 0,
      escalation_count: 0,
      max_escalations: 2,
    };
    fs.writeFileSync(path.join(taskDir, "state.json"), JSON.stringify(state));
    // M3-3: the shared daemon has no defaultWorkspace/cwd workspace fallback;
    // persisted-task restore scans only the pruned workspace registry (which
    // startTask always populates). Register the fixture workspace the same way.
    fs.writeFileSync(
      path.join(stateDir, "workspaces.json"),
      JSON.stringify({ workspaces: [fs.realpathSync(workspace)] }),
    );

    daemonProc = spawnDaemon({
      stateDir,
      cwd: workspace,
      extraEnv: { OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "old-fp" },
    });
    await waitFor(() => readLockPid(stateDir) !== null, 10000, "old daemon lock");
    const oldPid = readLockPid(stateDir);

    client = spawnShim(srcEntry, {
      stateDir,
      cwd: workspace,
      // Generic fingerprint explicitly set in the shim env, so spawnDaemon()
      // forwards it (scrubbedEnv) to the replacement daemon spawned from
      // srcEntry; without it the replacement would read the src hash.
      extraEnv: {
        OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT: "new-fp",
        OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "new-fp",
      },
    });
    const { result, payload } = await client.callTool("opencode_status", {});
    assert.ok(payload, "status payload must parse");
    assert.equal(payload.daemon_version_mismatch, true);
    assert.equal(payload.running_build_fingerprint, "old-fp");
    assert.equal(payload.shim_build_fingerprint, "new-fp");
    assert.equal(payload.running_version, "0.1.5");
    assert.equal(payload.shim_version, "0.1.5");
    assert.ok(Number(payload.active_count) >= 1, `active_count must be >=1, got ${payload.active_count}`);
    assert.ok(isAlive(oldPid), "active daemon must NOT be recycled/interrupted");
    assert.equal(payload.daemon_pid, oldPid, "shim must remain connected to the old daemon");
    // BOTH structuredContent AND JSON content[0].text carry the mismatch.
    const structured = result.structuredContent ?? {};
    assert.equal(structured.daemon_version_mismatch, true, "structuredContent must flag mismatch");
    assert.equal(structured.running_build_fingerprint, "old-fp");
    assert.equal(structured.shim_build_fingerprint, "new-fp");
    assert.equal(structured.running_version, "0.1.5");
    assert.equal(structured.shim_version, "0.1.5");
    const textPayload = JSON.parse(result.content[0].text);
    assert.equal(textPayload.daemon_version_mismatch, true, "content[0].text JSON must flag mismatch");
    assert.equal(textPayload.running_build_fingerprint, "old-fp");
    assert.equal(textPayload.shim_build_fingerprint, "new-fp");
    assert.equal(textPayload.running_version, "0.1.5");
    assert.equal(textPayload.shim_version, "0.1.5");
    // pending_escalation_count is surfaced on the task entry. NOTE: the
    // >=1 needs_permission count is asserted deterministically in the
    // in-process active-work test above; here the daemon's boot/status
    // REST reconciliation may prune the fixture escalation as stale
    // (fake session is not on the live server), so only the field's
    // presence/type is asserted on this integration path.
    const taskEntry = (payload.tasks ?? []).find((t) => t.task_id === taskId);
    assert.ok(taskEntry, "status tasks must include the needs_permission fixture");
    assert.equal(typeof taskEntry.pending_escalation_count, "number");

    // Raw UDS recycle attempt (idle check) refuses with full counts.
    const rec = await udsRequest(stateDir, {
      jsonrpc: "2.0",
      id: 77,
      method: "__bridge_recycle_if_idle",
      params: {},
    });
    assert.equal(rec.result?.recycled, false, "needs_permission daemon must refuse recycle");
    assert.equal(typeof rec.result?.pending_escalation_count, "number");
    assert.equal(typeof rec.result?.needs_permission_count, "number");
    assert.ok(Number(rec.result?.active_count) >= 1);
    assert.ok(isAlive(oldPid), "refused recycle must not interrupt the daemon");

    // Non-opencode_status calls are NOT mutated with mismatch fields.
    const poll = await client.callTool("opencode_poll", { task_ids: [taskId], wait_ms: 1 });
    assert.ok(poll.payload, "poll payload must parse");
    assert.equal(poll.result.structuredContent?.daemon_version_mismatch, undefined, "poll structuredContent must not be mutated");
    const pollText = JSON.parse(poll.result.content[0].text);
    assert.equal(pollText.daemon_version_mismatch, undefined, "poll content text must not be mutated");
    assert.ok(isAlive(oldPid), "daemon still on old pid after non-status call");
    assert.equal(payload.daemon_pid, oldPid);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    if (daemonProc && !daemonProc.killed) {
      try {
        daemonProc.kill("SIGKILL");
      } catch {}
    }
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("stdio smuggling of __bridge_* methods is refused with -32601", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let client = null;
  try {
    client = spawnShim(srcEntry, { stateDir, cwd: workspace });
    // Establish the daemon (matching fingerprint) and record its pid, so a
    // smuggled recycle would be observable as a pid change / dead daemon.
    const before = await client.callTool("opencode_status", {});
    const daemonPid = before.payload.daemon_pid;
    assert.ok(daemonPid && isAlive(daemonPid));

    // Raw __bridge_* / __shutdown methods over stdio: -32601, never forwarded.
    for (const method of ["__bridge_handshake", "__bridge_recycle_if_idle", "__shutdown"]) {
      const res = await client.request(method, {});
      assert.equal(res.error?.code, -32601, `${method} over stdio must be -32601, got ${JSON.stringify(res)}`);
    }

    // Notification-form __bridge_recycle_if_idle (no id): silently dropped,
    // daemon untouched (same pid on the next real call).
    client.notify("__bridge_recycle_if_idle", {});
    client.notify("__bridge_handshake", {});
    const ping = await client.request("ping", {});
    assert.equal(ping.error, undefined, `ping after notifications errored: ${JSON.stringify(ping)}`);
    const afterNotify = await client.callTool("opencode_status", {});
    assert.equal(afterNotify.payload.daemon_pid, daemonPid, "notification-form recycle must not recycle the daemon");
    assert.ok(isAlive(daemonPid));

    // tools/call smuggling: internal names as tool names are unknown tools,
    // never dispatched as raw UDS methods and never leak handshake fields.
    for (const name of ["__bridge_handshake", "__bridge_recycle_if_idle", "__shutdown"]) {
      const res = await client.request("tools/call", { name, arguments: {} });
      assert.equal(res.error, undefined, `tools/call ${name} must be a tool error, not JSON-RPC error: ${JSON.stringify(res)}`);
      assert.equal(res.result?.isError, true, `tools/call ${name} must be isError`);
      const text = res.result?.content?.[0]?.text ?? "";
      assert.match(text, /Unknown tool/, `tools/call ${name} text must be unknown-tool: ${text}`);
      assert.ok(!text.includes("build_fingerprint"), `tools/call ${name} must not leak handshake fingerprint`);
      assert.ok(!text.includes("daemon_recycling"), `tools/call ${name} must not reach daemon recycle`);
    }
    const afterSmuggle = await client.callTool("opencode_status", {});
    assert.equal(afterSmuggle.payload.daemon_pid, daemonPid, "tools/call smuggling must not recycle the daemon");
    assert.ok(isAlive(daemonPid));
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("opencode_models cold-empty retry and non-caching", async () => {
  const workspace = mkTmp("oc-m32-ws-");
  const modelRaw = [{ providerID: "mock-provider", id: "mock-model" }];
  try {
    // (a) [] then [model] -> returns [model] and caches it.
    {
      let calls = 0;
      const fake = {
        async listModels() {
          calls += 1;
          return calls === 1 ? [] : modelRaw;
        },
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const first = await tm.listModels();
      assert.equal(first.models.length, 1);
      assert.equal(first.cached, false);
      assert.equal(calls, 2, "empty first response must retry exactly once");
      const second = await tm.listModels();
      assert.equal(second.cached, true, "retried non-empty result must be cached");
      assert.equal(calls, 2, "cached call must not refetch");
      await tm.shutdown?.().catch(() => {});
    }
    // (b) [] on both attempts -> [] NOT cached; next call fetches live.
    {
      let calls = 0;
      const fake = {
        async listModels() {
          calls += 1;
          return calls <= 2 ? [] : modelRaw;
        },
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const first = await tm.listModels();
      assert.deepEqual(first.models, []);
      assert.equal(first.cached, false);
      assert.equal(calls, 2);
      const second = await tm.listModels();
      assert.equal(second.models.length, 1, "next call must fetch live, not serve cached []");
      assert.equal(second.cached, false);
      assert.equal(calls, 3);
      const third = await tm.listModels();
      assert.equal(third.cached, true);
      assert.equal(calls, 3);
      await tm.shutdown?.().catch(() => {});
    }
    // (c) Concurrent callers share ONE cold-empty retry and all get models.
    {
      let calls = 0;
      const retryDef = deferred();
      const fake = {
        async listModels() {
          calls += 1;
          if (calls === 1) return [];
          return retryDef.promise;
        },
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 25 });
      const p1 = tm.listModels();
      const p2 = tm.listModels();
      const p3 = tm.listModels();
      await waitFor(() => calls === 2, 10000, "shared cold-empty retry fetch");
      retryDef.resolve(modelRaw);
      const results = await Promise.all([p1, p2, p3]);
      for (const r of results) {
        assert.equal(r.models.length, 1, "every concurrent caller must get the retried models");
        assert.equal(r.cached, false);
      }
      assert.equal(calls, 2, "concurrent callers must share a single fetch+retry");
      const cached = await tm.listModels();
      assert.equal(cached.cached, true);
      assert.equal(calls, 2);
      await tm.shutdown?.().catch(() => {});
    }
    // (d) Single-caller abort: A rejects AbortError with zero leaked
    // listeners, while B (same shared fetch) still gets the retried models.
    {
      let calls = 0;
      const retryDef = deferred();
      const fake = {
        async listModels() {
          calls += 1;
          if (calls === 1) return [];
          return retryDef.promise;
        },
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 25 });
      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const pA = tm.listModels({ signal: ctrlA.signal });
      const pB = tm.listModels({ signal: ctrlB.signal });
      await waitFor(() => calls === 2, 10000, "abort-test retry fetch");
      assert.ok(
        getEventListeners(ctrlA.signal, "abort").length >= 1,
        "caller A abort listener must be registered while in flight",
      );
      ctrlA.abort();
      await assert.rejects(pA, (err) => err instanceof Error && err.name === "AbortError");
      assert.equal(
        getEventListeners(ctrlA.signal, "abort").length,
        0,
        "caller A must leak zero abort listeners after AbortError",
      );
      retryDef.resolve(modelRaw);
      const bResult = await pB;
      assert.equal(bResult.models.length, 1, "caller B must still get the retried models after A aborted");
      assert.equal(
        getEventListeners(ctrlB.signal, "abort").length,
        0,
        "caller B must leak zero abort listeners after success",
      );
      assert.equal(calls, 2);
      await tm.shutdown?.().catch(() => {});
    }
    // (e) refresh:true over a warm cache returning [] preserves the warm
    // cache (never serves or stores the empty result).
    {
      let calls = 0;
      let mode = "model";
      const fake = {
        async listModels() {
          calls += 1;
          return mode === "model" ? modelRaw : [];
        },
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const warm = await tm.listModels();
      assert.equal(warm.models.length, 1);
      assert.equal(calls, 1);
      mode = "empty";
      const refreshed = await tm.listModels({ refresh: true });
      assert.equal(refreshed.models.length, 1, "refresh [] must preserve warm cache models");
      assert.equal(refreshed.cached, true, "refresh [] must serve the warm cache as cached");
      assert.equal(calls, 3, "refresh [] must still do fetch + one cold-empty retry");
      const again = await tm.listModels();
      assert.equal(again.models.length, 1);
      assert.equal(again.cached, true);
      assert.equal(calls, 3, "warm cache must survive the empty refresh without refetch");
      await tm.shutdown?.().catch(() => {});
    }
    // (f) Fetch-exception cleanup: a throwing fetch never poisons the
    // shared promise; the next call fetches live. Warm cache + refresh
    // exception falls back to warm, then a later refresh recovers.
    {
      let calls = 0;
      let mode = "throw";
      const fake = {
        async listModels() {
          calls += 1;
          if (mode === "throw") throw new Error("m32 model fetch boom");
          return modelRaw;
        },
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const first = await tm.listModels();
      assert.deepEqual(first.models, []);
      assert.equal(first.cached, false);
      assert.match(String(first.error ?? ""), /boom/);
      assert.equal(calls, 1, "throwing fetch must not cold-empty retry");
      mode = "model";
      const second = await tm.listModels();
      assert.equal(second.models.length, 1, "call after exception must fetch live (promise cleaned up)");
      assert.equal(calls, 2);
      const third = await tm.listModels();
      assert.equal(third.cached, true);
      assert.equal(calls, 2);
      mode = "throw";
      const refreshed = await tm.listModels({ refresh: true });
      assert.equal(refreshed.models.length, 1, "refresh exception must fall back to warm cache");
      assert.equal(refreshed.cached, true);
      assert.match(String(refreshed.error ?? ""), /boom/);
      assert.equal(calls, 3);
      mode = "model";
      const recovered = await tm.listModels({ refresh: true });
      assert.equal(recovered.models.length, 1);
      assert.equal(recovered.cached, false);
      assert.equal(calls, 4, "refresh after exception must fetch live again");
      await tm.shutdown?.().catch(() => {});
    }
  } finally {
    rmDir(workspace);
  }
});

function trackUnhandledRejections() {
  const seen = [];
  const handler = (reason) => {
    seen.push(reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason));
  };
  process.on("unhandledRejection", handler);
  return {
    seen,
    stop() {
      process.removeListener("unhandledRejection", handler);
    },
  };
}

function procStartTimeFor(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen === -1 || closeParen + 2 >= raw.length) return null;
    const rest = raw.slice(closeParen + 2).split(/\s+/).filter(Boolean);
    return typeof rest[19] === "string" && rest[19].length > 0 ? rest[19] : null;
  } catch {
    return null;
  }
}

test("BLOCKER1a: concurrent requests on ONE shim during handshake/recycle both succeed on replacement daemon", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let client = null;
  let daemonProc = null;
  try {
    daemonProc = spawnDaemon({
      stateDir,
      cwd: workspace,
      extraEnv: { OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "old-fp" },
    });
    await waitFor(() => readLockPid(stateDir) !== null, 10000, "old daemon lock");
    const oldPid = readLockPid(stateDir);
    assert.ok(oldPid && isAlive(oldPid));

    client = spawnShim(srcEntry, {
      stateDir,
      cwd: workspace,
      extraEnv: {
        OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT: "new-fp",
        OPENCODE_OFFLOAD_BUILD_FINGERPRINT: "new-fp",
      },
    });

    // Two concurrent requests on the SAME (not-yet-connected) shim during
    // the initial handshake/recycle epoch. Request 2 must wait on the
    // shim's connecting promise instead of bypassing the handshake onto
    // the stale daemon; both must land cleanly on the replacement daemon
    // and never surface "daemon connection closed".
    const [a, b] = await Promise.all([
      client.callTool("opencode_status", {}),
      client.callTool("opencode_status", {}),
    ]);
    for (const { result, payload } of [a, b]) {
      assert.ok(payload, "concurrent status payload must parse");
      assert.equal(payload.build_fingerprint, "new-fp");
      assert.ok(!payload.daemon_version_mismatch, "after recycle mismatch must be absent/false");
      assert.notEqual(payload.daemon_pid, oldPid, "both requests must land on the replacement daemon");
      assert.ok(
        !JSON.stringify(result).includes("daemon connection closed"),
        "concurrent requests must never fail with daemon connection closed",
      );
    }
    assert.equal(a.payload.daemon_pid, b.payload.daemon_pid, "both concurrent requests must share the replacement daemon");
    assert.ok(!isAlive(oldPid), "old daemon must have exited cleanly");

    const follow = await client.callTool("opencode_status", {});
    assert.equal(follow.payload.daemon_pid, a.payload.daemon_pid);
    assert.equal(follow.payload.build_fingerprint, "new-fp");
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    if (daemonProc && !daemonProc.killed) {
      try {
        daemonProc.kill("SIGKILL");
      } catch {}
    }
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("BLOCKER1b: -32099 retry socket teardown does not corrupt replacement socket in-flight call", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const workspace = mkTmp("oc-m32-ws-");
  const sockPath = path.join(stateDir, "bridge.sock");
  let client = null;
  let server = null;
  const serverSockets = new Set();
  let conn1Sock = null;
  const fake = {
    connSeq: 0,
    recycling: false,
    conn1ToolsCalls: 0,
    conn2HandshakeStarted: false,
    conn2HandshakeResponded: false,
    conn2ToolsBeforeHandshake: false,
  };
  try {
    // Fake daemon lock held by this (live) test process: any real daemon
    // candidate the shim spawns during recycle loses election and exits,
    // leaving the fake UDS server as the sole endpoint.
    fs.writeFileSync(
      path.join(stateDir, "daemon.lock"),
      JSON.stringify({
        pid: process.pid,
        procStartTime: procStartTimeFor(process.pid),
        startedAt: new Date().toISOString(),
        version: "0.1.5",
        build_fingerprint: "old-fp",
      }),
    );
    const statusPayload = (pid) => ({
      daemon_pid: pid,
      daemon_version: "0.1.5",
      build_fingerprint: "new-fp",
      tasks: [],
      count: 0,
    });
    const asResult = (payload) => ({
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    });
    server = net.createServer((sock) => {
      serverSockets.add(sock);
      const connId = ++fake.connSeq;
      if (connId === 1) conn1Sock = sock;
      let buffer = "";
      sock.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) break;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          const respond = (obj) => {
            if (!sock.destroyed && sock.writable) sock.write(`${JSON.stringify(obj)}\n`);
          };
          if (msg.method === "__bridge_handshake") {
            if (connId === 1) {
              respond({
                jsonrpc: "2.0",
                id: msg.id,
                result: { build_fingerprint: "new-fp", daemon_version: "0.1.5", version: "0.1.5", daemon_pid: 1111 },
              });
            } else {
              fake.conn2HandshakeStarted = true;
              // Socket 1 tears down asynchronously while socket 2's
              // handshake is still in flight.
              setTimeout(() => {
                try {
                  conn1Sock?.destroy();
                } catch {}
              }, 30);
              setTimeout(() => {
                fake.conn2HandshakeResponded = true;
                respond({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { build_fingerprint: "new-fp", daemon_version: "0.1.5", version: "0.1.5", daemon_pid: 2222 },
                });
              }, 250);
            }
          } else if (msg.method === "tools/call") {
            if (connId === 1) {
              fake.conn1ToolsCalls += 1;
              if (fake.recycling) {
                respond({ jsonrpc: "2.0", id: msg.id, error: { code: -32099, message: "daemon_recycling" } });
              } else {
                respond({ jsonrpc: "2.0", id: msg.id, result: asResult(statusPayload(1111)) });
              }
            } else {
              if (!fake.conn2HandshakeResponded) fake.conn2ToolsBeforeHandshake = true;
              respond({ jsonrpc: "2.0", id: msg.id, result: asResult(statusPayload(2222)) });
            }
          } else {
            respond({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
          }
        }
      });
      sock.on("error", () => {});
      sock.on("close", () => serverSockets.delete(sock));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });
    fs.chmodSync(sockPath, 0o600);

    client = spawnShim(srcEntry, {
      stateDir,
      cwd: workspace,
      extraEnv: { OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT: "new-fp" },
    });
    const first = await client.callTool("opencode_status", {});
    assert.equal(first.payload.daemon_pid, 1111, "established socket must be fake epoch 1");

    // Socket 1 now returns -32099 (pre-dispatch daemon_recycling). The
    // shim tears socket 1 down, reconnects (socket 2, handshake delayed
    // 250ms) and retries exactly once on the replacement epoch.
    fake.recycling = true;
    const pA = client.callTool("opencode_status", {});
    await waitFor(() => fake.conn2HandshakeStarted, 10000, "replacement-socket handshake");
    // Second concurrent request while socket 2 handshake is in flight:
    // it must wait for the connecting/handshake epoch, not dispatch onto
    // socket 2 early, and socket 1's async teardown must not corrupt it.
    const pB = client.callTool("opencode_status", {});
    const [a, b] = await Promise.all([pA, pB]);
    for (const { result, payload } of [a, b]) {
      assert.ok(payload, "-32099 retry payload must parse");
      assert.equal(payload.daemon_pid, 2222, "retried/concurrent calls must succeed on replacement epoch");
      assert.equal(payload.build_fingerprint, "new-fp");
      assert.ok(!payload.daemon_version_mismatch, "replacement epoch must not flag mismatch");
      assert.ok(
        !JSON.stringify(result).includes("daemon connection closed"),
        "socket 1 teardown must not corrupt socket 2 in-flight request",
      );
    }
    assert.equal(fake.conn2ToolsBeforeHandshake, false, "no tools/call may dispatch on socket 2 before its handshake completes");
    assert.equal(fake.conn1ToolsCalls, 2, "epoch 1 must see the initial call plus the -32099 call");
  } finally {
    if (client) await client.close().catch(() => {});
    for (const s of serverSockets) {
      try {
        s.destroy();
      } catch {}
    }
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    rmDir(stateDir);
    rmDir(workspace);
  }
});

test("BLOCKER2a+b: pre-aborted and mid-flight-aborted listModels produce zero unhandledRejection", async () => {
  const workspace = mkTmp("oc-m32-ws-");
  const tracker = trackUnhandledRejections();
  try {
    // (a) Pre-aborted signal against a failing client: AbortError, the
    // driver is invoked 0 times, and no shared promise is orphaned.
    {
      let calls = 0;
      const fake = {
        async listModels() {
          calls += 1;
          throw new Error("m32 pre-abort fetch boom");
        },
        async close() {},
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const ctrl = new AbortController();
      ctrl.abort();
      await assert.rejects(
        tm.listModels({ signal: ctrl.signal }),
        (err) => err instanceof Error && err.name === "AbortError",
      );
      assert.equal(calls, 0, "pre-aborted caller must make zero upstream listModels calls");
      await sleep(100);
      assert.deepEqual(tracker.seen, [], "pre-aborted caller must produce zero unhandledRejection events");
      await tm.shutdown().catch(() => {});
    }
    // (b) Caller aborts mid-flight while the driver later rejects: the
    // caller sees AbortError and the late upstream rejection is handled.
    {
      let calls = 0;
      const def = deferred();
      const fake = {
        async listModels() {
          calls += 1;
          return def.promise;
        },
        async close() {},
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const ctrl = new AbortController();
      const p = tm.listModels({ signal: ctrl.signal });
      await waitFor(() => calls === 1, 10000, "mid-flight listModels fetch");
      ctrl.abort();
      await assert.rejects(p, (err) => err instanceof Error && err.name === "AbortError");
      def.reject(new Error("m32 late fetch boom"));
      await sleep(150);
      assert.deepEqual(tracker.seen, [], "mid-flight abort + late rejection must produce zero unhandledRejection events");
      assert.equal(calls, 1);
      await tm.shutdown().catch(() => {});
    }
  } finally {
    tracker.stop();
    rmDir(workspace);
  }
});

test("BLOCKER2c: upstream driver AbortError with caller not aborted returns structured/warm fallback", async () => {
  const workspace = mkTmp("oc-m32-ws-");
  const tracker = trackUnhandledRejections();
  const modelRaw = [{ providerID: "mock-provider", id: "mock-model" }];
  const driverAbort = () => {
    const err = new Error("driver aborted upstream");
    err.name = "AbortError";
    return err;
  };
  try {
    // Cold cache: structured { models: [], error }, never a caller abort.
    {
      const fake = {
        async listModels() {
          throw driverAbort();
        },
        async close() {},
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const ctrl = new AbortController();
      const res = await tm.listModels({ signal: ctrl.signal });
      assert.deepEqual(res.models, []);
      assert.equal(res.cached, false);
      assert.match(String(res.error ?? ""), /driver aborted upstream/);
      assert.equal(ctrl.signal.aborted, false);
      await tm.shutdown().catch(() => {});
    }
    // Warm cache + refresh: warm fallback cached:true with error.
    {
      let mode = "model";
      const fake = {
        async listModels() {
          if (mode === "model") return modelRaw;
          throw driverAbort();
        },
        async close() {},
      };
      const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 1 });
      const warm = await tm.listModels();
      assert.equal(warm.models.length, 1);
      mode = "abort";
      const ctrl = new AbortController();
      const res = await tm.listModels({ refresh: true, signal: ctrl.signal });
      assert.equal(res.models.length, 1, "driver AbortError must fall back to the warm cache");
      assert.equal(res.cached, true);
      assert.match(String(res.error ?? ""), /driver aborted upstream/);
      assert.equal(
        getEventListeners(ctrl.signal, "abort").length,
        0,
        "driver AbortError path must leak zero caller abort listeners",
      );
      await tm.shutdown().catch(() => {});
    }
    await sleep(50);
    assert.deepEqual(tracker.seen, [], "driver AbortError paths must produce zero unhandledRejection events");
  } finally {
    tracker.stop();
    rmDir(workspace);
  }
});

test("BLOCKER2d: shutdown interrupts cold-empty retry sleep cleanly (shared signal reaches driver)", async () => {
  const workspace = mkTmp("oc-m32-ws-");
  const tracker = trackUnhandledRejections();
  try {
    let calls = 0;
    const capturedSignals = [];
    const fake = {
      async listModels(opts) {
        calls += 1;
        capturedSignals.push(opts?.signal);
        return [];
      },
      async close() {},
    };
    const tm = new TaskManager(workspace, fake, { clientMcpTransport: null, coldEmptyRetryMs: 60_000 });
    const p = tm.listModels();
    await waitFor(() => calls === 1, 10000, "cold-empty first fetch");
    await sleep(50); // ensure the shared cold-empty retry sleep is active
    await tm.shutdown();
    const res = await Promise.race([
      p,
      new Promise((_resolve, reject) => {
        const t = setTimeout(() => reject(new Error("listModels hung after shutdown")), 3000);
        t.unref?.();
      }),
    ]);
    assert.deepEqual(res.models, [], "shutdown-aborted retry must settle with the empty catalog, not hang");
    assert.equal(calls, 1, "shutdown during retry sleep must skip the retry fetch");
    assert.ok(capturedSignals[0], "driver must receive the shared shutdown signal");
    assert.equal(capturedSignals[0].aborted, true, "shutdown must abort the signal passed to the driver");
    await sleep(100);
    assert.deepEqual(tracker.seen, [], "shutdown-interrupted retry must produce zero unhandledRejection events");
  } finally {
    tracker.stop();
    rmDir(workspace);
  }
});

test("standalone listModels cold-empty retry keeps event loop ref'd (no silent exit 0)", () => {
  const script = `
    import { TaskManager } from ${JSON.stringify(path.join(repoRoot, "src", "bridge", "task-manager.ts"))};
    let calls = 0;
    const fake = {
      async listModels() {
        calls += 1;
        return calls === 1 ? [] : [{ providerID: "opencode", id: "m", modelID: "m", name: "m" }];
      },
      async close() {},
    };
    const tm = new TaskManager(${JSON.stringify(os.tmpdir())}, fake, { coldEmptyRetryMs: 120, clientMcpTransport: null });
    const res = await tm.listModels({ refresh: true });
    console.log(JSON.stringify({ completed: true, calls, count: res.models.length }));
    await tm.shutdown();
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15_000,
    env: buildSpawnEnv(),
  });
  const parsed = JSON.parse(out.trim().split("\n").pop() || "{}");
  assert.deepEqual(parsed, { completed: true, calls: 2, count: 1 });
});

/* ----------------------- m3-4 MCP roots / _meta ----------------------- */

const distEntry = path.join(pluginRoot, "dist", "bridge-server.js");

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "m34@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "m34"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "m34 fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  return fs.realpathSync(dir);
}

function writeRegistry(stateDir, dirs) {
  fs.writeFileSync(
    path.join(stateDir, "workspaces.json"),
    JSON.stringify({ workspaces: dirs.map((d) => fs.realpathSync(d)) }),
  );
}

function rootsResultFor(dirs) {
  return { roots: dirs.map((d) => ({ uri: pathToFileURL(fs.realpathSync(d)).href, name: path.basename(d) })) };
}

class RootsMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.rootsRequestsSeen = [];
    this.rootsResult = { roots: [] };
    this.rootsError = null;
    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.method === "roots/list" && msg.id !== undefined && msg.id !== null) {
        this.rootsRequestsSeen.push(msg.id);
        try {
          if (this.rootsError) {
            const err = typeof this.rootsError === "function" ? this.rootsError() : this.rootsError;
            this.proc.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err?.message ?? err ?? "roots/list error") } })}\n`,
            );
          } else {
            // Answer from the CURRENT provider value (mutable for list_changed tests).
            const result = typeof this.rootsResult === "function" ? this.rootsResult() : this.rootsResult;
            this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
          }
        } catch {}
        return;
      }
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        this.pending.delete(msg.id);
        waiter(msg);
      }
    });
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callToolRaw(name, args = {}, meta) {
    const params = { name, arguments: args };
    if (meta !== undefined) params._meta = meta;
    const res = await this.request("tools/call", params);
    assert.equal(res.error, undefined, `tools/call ${name} errored: ${JSON.stringify(res.error)}`);
    const result = res.result ?? {};
    let payload = null;
    if (result.structuredContent && typeof result.structuredContent === "object") {
      payload = result.structuredContent;
    } else {
      const text = result.content?.[0]?.text;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
    }
    return { result, payload };
  }

  async close() {
    try {
      this.proc.stdin.end();
    } catch {}
    const exited = await Promise.race([
      new Promise((r) => this.proc.once("exit", () => r(true))),
      sleep(3000).then(() => false),
    ]);
    if (!exited) {
      try {
        this.proc.kill("SIGKILL");
      } catch {}
    }
  }
}

function spawnRootsShim({ stateDir, cwd }) {
  const proc = spawn(process.execPath, [distEntry], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildSpawnEnv({
      extraEnv: {
        OPENCODE_OFFLOAD_STATE_DIR: stateDir,
        OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
        OPENCODE_OFFLOAD_DEFAULT_MODEL: "mock-provider/mock-model#low",
        ANTIGRAVITY_CONVERSATION_ID: "",
      },
    }),
  });
  proc.stderr.on("data", () => {});
  return new RootsMcpClient(proc);
}

async function initRootsClient(client, rootsResult) {
  client.rootsResult = rootsResult;
  const init = await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: "m34-test", version: "0.0.1" },
  });
  assert.equal(init.error, undefined, `initialize errored: ${JSON.stringify(init)}`);
  client.notify("notifications/initialized", {});
}

test("m3-4a: roots/list resolves repo A from non-git shim cwd for status and worktree start", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const shimCwd = mkTmp("oc-m32-");
  const repoA = mkTmp("oc-m32-");
  let client = null;
  try {
    initGitRepo(repoA);
    const taskId = "ocm34a1";
    writeTaskFixture(repoA, taskId, "completed");
    writeRegistry(stateDir, [repoA, shimCwd]);
    client = spawnRootsShim({ stateDir, cwd: shimCwd });
    await initRootsClient(client, rootsResultFor([repoA]));

    const st = await client.callToolRaw("opencode_status", { task_id: taskId });
    assert.equal(st.result.isError, undefined, `status A must succeed: ${JSON.stringify(st.result)}`);
    const stText = st.result.content?.[0]?.text;
    assert.equal(typeof stText, "string", "status content[0].text must be a string");
    assert.ok(stText.length > 0, "status content[0].text must be non-empty");
    const stTextPayload = JSON.parse(stText);
    assert.equal(stTextPayload.task_id, taskId);
    assert.equal(stTextPayload.status, "completed");
    assert.equal(stTextPayload.workspace_path, fs.realpathSync(repoA));
    assert.equal(stTextPayload.repo_root, fs.realpathSync(repoA));
    assert.ok(st.payload, "status payload must parse");
    assert.equal(st.payload.task_id, taskId);
    assert.equal(st.payload.status, "completed");
    assert.equal(st.payload.workspace_path, fs.realpathSync(repoA));
    assert.equal(st.payload.repo_root, fs.realpathSync(repoA));
    assert.equal(st.payload.daemon_version, "0.1.5");
    assert.equal(typeof st.payload.daemon_pid, "number");
    assert.ok(client.rootsRequestsSeen.length >= 1, "shim must issue roots/list");

    // worktree start targeting a duplicate persisted task in A: passes the
    // git-repo gate (repo A) and fails only on the duplicate-id guard.
    // From the non-git shim cwd it would instead fail "requires a git repository".
    const start = await client.callToolRaw("opencode_start", {
      goal: "m34 roots start probe",
      isolation: "worktree",
      task_id: taskId,
    });
    const text = start.result.content?.[0]?.text ?? JSON.stringify(start.payload ?? {});
    assert.equal(typeof start.result.content?.[0]?.text, "string", "start content[0].text must be a string");
    assert.ok(start.result.content[0].text.length > 0, "start content[0].text must be non-empty");
    assert.match(text, /already exists/, `start must hit duplicate guard in repo A: ${text}`);
    assert.ok(!/requires a git repository/.test(text), `start must not fail non-git gate: ${text}`);
    assert.ok(!text.includes(fs.realpathSync(shimCwd)), `start error must not name shim cwd: ${text}`);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(shimCwd);
    rmDir(repoA);
  }
});

test("m3-4b: notifications/roots/list_changed switches shim from repo A to repo B", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const shimCwd = mkTmp("oc-m32-");
  const repoA = mkTmp("oc-m32-");
  const repoB = mkTmp("oc-m32-");
  let client = null;
  try {
    initGitRepo(repoA);
    initGitRepo(repoB);
    const taskA = "ocm34b1";
    const taskB = "ocm34b2";
    writeTaskFixture(repoA, taskA, "completed");
    writeTaskFixture(repoB, taskB, "completed");
    writeRegistry(stateDir, [repoA, repoB, shimCwd]);
    client = spawnRootsShim({ stateDir, cwd: shimCwd });
    await initRootsClient(client, rootsResultFor([repoA]));

    const before = await client.callToolRaw("opencode_status", { task_id: taskA });
    assert.equal(before.result.isError, undefined, `status A before switch must succeed: ${JSON.stringify(before.result)}`);

    client.rootsResult = rootsResultFor([repoB]);
    client.notify("notifications/roots/list_changed", {});

    const afterB = await client.callToolRaw("opencode_status", { task_id: taskB });
    assert.equal(afterB.result.isError, undefined, `status B after switch must succeed: ${JSON.stringify(afterB.result)}`);
    const afterA = await client.callToolRaw("opencode_status", { task_id: taskA });
    assert.equal(afterA.result.isError, true, `status A after switch must be denied: ${JSON.stringify(afterA.result)}`);
    const textA = afterA.result.content?.[0]?.text ?? "";
    assert.match(textA, /Cross-workspace access denied|Unknown task_id/, `A denial must be workspace-scoped: ${textA}`);
    assert.ok(client.rootsRequestsSeen.length >= 2, "list_changed must trigger a fresh roots/list");
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(shimCwd);
    rmDir(repoA);
    rmDir(repoB);
  }
});

test("m3-4c: multi-root honors explicit workspace repoB and denies unrooted repoC", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const shimCwd = mkTmp("oc-m32-");
  const repoA = mkTmp("oc-m32-");
  const repoB = mkTmp("oc-m32-");
  const repoC = mkTmp("oc-m32-");
  let client = null;
  try {
    initGitRepo(repoA);
    initGitRepo(repoB);
    initGitRepo(repoC);
    const taskB = "ocm34c2";
    const taskC = "ocm34c3";
    writeTaskFixture(repoB, taskB, "completed");
    writeTaskFixture(repoC, taskC, "completed");
    writeRegistry(stateDir, [repoA, repoB, repoC, shimCwd]);
    client = spawnRootsShim({ stateDir, cwd: shimCwd });
    await initRootsClient(client, rootsResultFor([repoA, repoB]));

    // Explicit workspace B: passes cross-workspace auth, fails only duplicate guard.
    const startB = await client.callToolRaw("opencode_start", {
      goal: "m34 multiroot B probe",
      isolation: "worktree",
      task_id: taskB,
      workspace: fs.realpathSync(repoB),
    });
    const textB = startB.result.content?.[0]?.text ?? JSON.stringify(startB.payload ?? {});
    assert.match(textB, /already exists/, `explicit B start must reach duplicate guard: ${textB}`);
    assert.ok(!/Cross-workspace access denied/.test(textB), `explicit B must not be denied: ${textB}`);

    // Unrooted workspace C: fail-closed at the shim (defense-in-depth)
    // before daemon dispatch, never silently falling back to roots[0].
    const startC = await client.request("tools/call", {
      name: "opencode_start",
      arguments: {
        goal: "m34 multiroot C probe",
        isolation: "worktree",
        task_id: taskC,
        workspace: fs.realpathSync(repoC),
      },
    });
    assert.equal(startC.error?.code, -32001, `unrooted C must fail closed -32001: ${JSON.stringify(startC)}`);
    assert.match(startC.error?.message ?? "", /Cross-workspace access denied: workspace is outside authorized MCP roots/, `unrooted C must be denied at shim: ${JSON.stringify(startC)}`);
    assert.equal(startC.result, undefined, `unrooted C must not dispatch to daemon: ${JSON.stringify(startC)}`);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(shimCwd);
    rmDir(repoA);
    rmDir(repoB);
    rmDir(repoC);
  }
});

test("m3-4d: non-roots client never receives roots/list and falls back to process.cwd()", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const cwdRepo = mkTmp("oc-m32-");
  let client = null;
  try {
    initGitRepo(cwdRepo);
    const taskId = "ocm34d1";
    writeTaskFixture(cwdRepo, taskId, "completed");
    writeRegistry(stateDir, [cwdRepo]);
    client = spawnRootsShim({ stateDir, cwd: cwdRepo });
    const init = await client.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "m34-noroots", version: "0.0.1" },
    });
    assert.equal(init.error, undefined);
    client.notify("notifications/initialized", {});
    client.notify("notifications/roots/list_changed", {});

    const st = await client.callToolRaw("opencode_status", { task_id: taskId });
    assert.equal(st.result.isError, undefined, `cwd fallback status must succeed: ${JSON.stringify(st.result)}`);
    assert.equal(client.rootsRequestsSeen.length, 0, "non-roots client must never receive roots/list");
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(cwdRepo);
  }
});

test("m3-4e: _meta conversation_id sets per-call owner; invalid/control-char _meta falls back", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const shimCwd = mkTmp("oc-m32-");
  const repoA = mkTmp("oc-m32-");
  let client = null;
  try {
    initGitRepo(repoA);
    const taskId = "ocm34e1";
    const badTaskId = "ocm34e2";
    const longTaskId = "ocm34e3";
    const bidiTaskId = "ocm34e4";
    const longOwner = "x".repeat(300);
    writeTaskFixture(repoA, taskId, "completed", { owner_conversation_id: "conv-meta-123" });
    writeTaskFixture(repoA, badTaskId, "completed", { owner_conversation_id: "bad\u0001owner" });
    writeTaskFixture(repoA, longTaskId, "completed", { owner_conversation_id: longOwner });
    writeTaskFixture(repoA, bidiTaskId, "completed", { owner_conversation_id: "bad\u202eowner" });
    writeRegistry(stateDir, [repoA, shimCwd]);
    client = spawnRootsShim({ stateDir, cwd: shimCwd });
    await initRootsClient(client, rootsResultFor([repoA]));

    // No _meta: fallback shim id != owner -> ownership denied on mutating op.
    const noMeta = await client.callToolRaw("opencode_cancel", { task_id: taskId });
    assert.equal(noMeta.result.isError, true, `cancel without meta must be owner-denied: ${JSON.stringify(noMeta.result)}`);
    assert.match(noMeta.result.content?.[0]?.text ?? "", /owned by a different conversation/);

    // Control-char _meta is ignored (falls back), even though it embeds the owner.
    const ctrlMeta = await client.callToolRaw(
      "opencode_cancel",
      { task_id: badTaskId },
      { "antigravity.google/conversation_id": "bad\u0001owner" },
    );
    assert.equal(ctrlMeta.result.isError, true, `cancel with control-char meta must be owner-denied: ${JSON.stringify(ctrlMeta.result)}`);
    assert.ok((ctrlMeta.result.content?.[0]?.text ?? "").length > 0, "control-char denial text must be non-empty");
    assert.match(ctrlMeta.result.content?.[0]?.text ?? "", /owned by a different conversation/);

    // Bidi-control _meta (U+202E) is likewise ignored and falls back.
    const bidiMeta = await client.callToolRaw(
      "opencode_cancel",
      { task_id: bidiTaskId },
      { "antigravity.google/conversation_id": "bad\u202eowner" },
    );
    assert.equal(bidiMeta.result.isError, true, `cancel with bidi-control meta must be owner-denied: ${JSON.stringify(bidiMeta.result)}`);
    assert.match(bidiMeta.result.content?.[0]?.text ?? "", /owned by a different conversation/);

    // Over-cap (>256 chars) _meta is ignored even when it equals the owner.
    const longMeta = await client.callToolRaw(
      "opencode_cancel",
      { task_id: longTaskId },
      { "antigravity.google/conversation_id": longOwner },
    );
    assert.equal(longMeta.result.isError, true, `cancel with over-cap meta must be owner-denied: ${JSON.stringify(longMeta.result)}`);
    assert.match(longMeta.result.content?.[0]?.text ?? "", /owned by a different conversation/);

    // Non-string _meta (array embedding the owner) is ignored, never coerced.
    const nonStringMeta = await client.callToolRaw(
      "opencode_cancel",
      { task_id: taskId },
      { "antigravity.google/conversation_id": ["conv-meta-123"] },
    );
    assert.equal(nonStringMeta.result.isError, true, `cancel with non-string meta must be owner-denied: ${JSON.stringify(nonStringMeta.result)}`);
    assert.match(nonStringMeta.result.content?.[0]?.text ?? "", /owned by a different conversation/);

    // Valid _meta (trimmed) sets caller conversation -> owner-authorized cancel succeeds.
    const good = await client.callToolRaw(
      "opencode_cancel",
      { task_id: taskId },
      { "antigravity.google/conversation_id": "  conv-meta-123  " },
    );
    assert.notEqual(good.result.isError, true, `cancel with valid meta must succeed: ${JSON.stringify(good.result)}`);
    const goodText = good.result.content?.[0]?.text;
    assert.equal(typeof goodText, "string", "valid-meta cancel content[0].text must be a string");
    assert.ok(goodText.length > 0, "valid-meta cancel content[0].text must be non-empty");
    assert.ok(!/owned by a different conversation/.test(goodText));
    const goodPayload = JSON.parse(goodText);
    assert.equal(goodPayload.task_id, taskId);
    assert.equal(goodPayload.status, "completed");
    assert.equal(goodPayload.owner_conversation_id, "conv-meta-123");
    assert.ok(good.payload, "valid-meta cancel payload must parse");
    assert.equal(good.payload.task_id, taskId);
    assert.equal(good.payload.status, "completed");

    // resources/list with _meta still dispatches without error.
    const resList = await client.request("resources/list", {
      _meta: { "antigravity.google/conversation_id": "conv-meta-123" },
    });
    assert.equal(resList.error, undefined, `resources/list with meta errored: ${JSON.stringify(resList)}`);
    assert.ok(Array.isArray(resList.result?.resources), `resources/list must return a resources array: ${JSON.stringify(resList)}`);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(shimCwd);
    rmDir(repoA);
  }
});

test("m3-4f: malformed / non-file / nonexistent root URIs are ignored fail-soft", async () => {
  const stateDir = mkTmp("oc-m32-state-");
  const shimCwd = mkTmp("oc-m32-");
  const repoA = mkTmp("oc-m32-");
  const repoB = mkTmp("oc-m32-");
  const evilSibling = `${fs.realpathSync(repoA)}-evil`;
  let client = null;
  try {
    initGitRepo(repoA);
    initGitRepo(repoB);
    fs.mkdirSync(evilSibling, { recursive: true });
    const taskId = "ocm34f1";
    writeTaskFixture(repoA, taskId, "completed");
    writeRegistry(stateDir, [repoA, repoB, shimCwd]);
    client = spawnRootsShim({ stateDir, cwd: shimCwd });
    // Discriminating order: the remote-host and %00 entries point at repoB
    // FIRST. If either were accepted, roots[0] would be repoB and the
    // repoA status below would be cross-workspace denied instead of
    // succeeding via the one valid trailing repoA root.
    const repoBUrl = pathToFileURL(fs.realpathSync(repoB));
    const badRoots = {
      roots: [
        { uri: `file://evil.example${repoBUrl.pathname}` },
        { uri: `${repoBUrl.href}%00evil` },
        { uri: "https://example.invalid/repoA" },
        { uri: "file:///nonexistent-m34-xyz-repo" },
        { uri: "file:///tmp/bad\u0001path" },
        { uri: "file:///tmp/%00evil" },
        { uri: 42 },
        {},
        { uri: pathToFileURL(path.join(repoA, "README.md")).href },
        { uri: pathToFileURL(fs.realpathSync(repoA)).href },
      ],
    };
    await initRootsClient(client, badRoots);

    const st = await client.callToolRaw("opencode_status", { task_id: taskId });
    assert.equal(st.result.isError, undefined, `status must succeed via the one valid root: ${JSON.stringify(st.result)}`);
    const stText = st.result.content?.[0]?.text;
    assert.ok(typeof stText === "string" && stText.length > 0, "m3-4f status text must be non-empty");
    assert.equal(JSON.parse(stText).task_id, taskId);
    assert.equal(JSON.parse(stText).workspace_path, fs.realpathSync(repoA));
    // Shim still alive and responsive after malformed roots.
    const ping = await client.request("ping", {});
    assert.equal(ping.error, undefined);
    assert.ok(client.rootsRequestsSeen.length >= 1);

    // Prefix-trick containment: `<repoA>-evil` string-prefixes repoA but is
    // NOT inside it (no path-separator boundary), so an explicit workspace
    // arg there must fail closed at the shim, not fall back to roots[0].
    const prefixTrick = await client.request("tools/call", {
      name: "opencode_start",
      arguments: {
        goal: "m34 prefix trick probe",
        isolation: "worktree",
        task_id: "ocm34f9",
        workspace: evilSibling,
      },
    });
    assert.equal(prefixTrick.error?.code, -32001, `prefix-trick workspace must fail closed -32001: ${JSON.stringify(prefixTrick)}`);
    assert.match(prefixTrick.error?.message ?? "", /Cross-workspace access denied: workspace is outside authorized MCP roots/, `prefix-trick must be denied at shim: ${JSON.stringify(prefixTrick)}`);
    assert.equal(prefixTrick.result, undefined, `prefix-trick must not dispatch to daemon: ${JSON.stringify(prefixTrick)}`);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(stateDir).catch(() => {});
    rmDir(stateDir);
    rmDir(shimCwd);
    rmDir(repoA);
    rmDir(repoB);
    rmDir(evilSibling);
  }
});

test("m3-4g: roots-capable client with empty/failed roots/list fails closed (never falls back to startup cwd)", async () => {
  // Sub-case 1: starts with roots=[repoA] while shim cwd is ALSO repoA, then
  // list_changed returns {roots:[]}. The vacuous fallback would succeed via
  // startup cwd repoA; fail-closed must instead return JSON-RPC -32001 on
  // tools/call, resources/list, and resources/read.
  {
    const stateDir = mkTmp("oc-m32-state-");
    const repoA = mkTmp("oc-m32-");
    let client = null;
    try {
      initGitRepo(repoA);
      const taskId = "ocm34g1";
      writeTaskFixture(repoA, taskId, "completed");
      writeRegistry(stateDir, [repoA]);
      // Shim cwd deliberately equals repoA: fallbackCaller === repoA, so any
      // cwd fallback is observable as a (wrong) success below.
      client = spawnRootsShim({ stateDir, cwd: repoA });
      await initRootsClient(client, rootsResultFor([repoA]));

      const before = await client.callToolRaw("opencode_status", { task_id: taskId });
      assert.equal(before.result.isError, undefined, `status before emptying roots must succeed: ${JSON.stringify(before.result)}`);
      assert.equal(before.payload?.task_id, taskId);
      assert.ok(client.rootsRequestsSeen.length >= 1);

      client.rootsResult = { roots: [] };
      client.notify("notifications/roots/list_changed", {});

      const after = await client.request("tools/call", {
        name: "opencode_status",
        arguments: { task_id: taskId },
      });
      assert.equal(after.error?.code, -32001, `empty roots tools/call must fail closed -32001: ${JSON.stringify(after)}`);
      assert.match(after.error?.message ?? "", /No active MCP workspace root available from client roots\/list; refusing to fall back to plugin\/startup cwd/, `empty roots message must name fail-closed refusal: ${JSON.stringify(after)}`);
      assert.equal(after.result, undefined, `empty roots tools/call must not dispatch/succeed via cwd: ${JSON.stringify(after)}`);

      const resList = await client.request("resources/list", {});
      assert.equal(resList.error?.code, -32001, `empty roots resources/list must fail closed -32001: ${JSON.stringify(resList)}`);
      assert.match(resList.error?.message ?? "", /No active MCP workspace root available/, `empty roots resources/list message: ${JSON.stringify(resList)}`);
      assert.equal(resList.result, undefined);

      const resRead = await client.request("resources/read", {
        uri: `opencode://tasks/${taskId}/output`,
      });
      assert.equal(resRead.error?.code, -32001, `empty roots resources/read must fail closed -32001: ${JSON.stringify(resRead)}`);
      assert.match(resRead.error?.message ?? "", /No active MCP workspace root available/, `empty roots resources/read message: ${JSON.stringify(resRead)}`);
      assert.equal(resRead.result, undefined);
      assert.ok(client.rootsRequestsSeen.length >= 2, "list_changed must trigger a fresh roots/list");
    } finally {
      if (client) await client.close().catch(() => {});
      await shutdownDaemon(stateDir).catch(() => {});
      rmDir(stateDir);
      rmDir(repoA);
    }
  }
  // Sub-case 2: roots-capable client whose INITIAL roots/list errors also
  // fails closed (shim cwd again equals the would-be repo).
  {
    const stateDir = mkTmp("oc-m32-state-");
    const repoA = mkTmp("oc-m32-");
    let client = null;
    try {
      initGitRepo(repoA);
      const taskId = "ocm34g2";
      writeTaskFixture(repoA, taskId, "completed");
      writeRegistry(stateDir, [repoA]);
      client = spawnRootsShim({ stateDir, cwd: repoA });
      client.rootsError = new Error("roots/list boom");
      await initRootsClient(client, rootsResultFor([repoA]));

      const st = await client.request("tools/call", {
        name: "opencode_status",
        arguments: { task_id: taskId },
      });
      assert.equal(st.error?.code, -32001, `errored initial roots/list must fail closed -32001: ${JSON.stringify(st)}`);
      assert.match(st.error?.message ?? "", /No active MCP workspace root available from client roots\/list; refusing to fall back to plugin\/startup cwd/, `errored roots message: ${JSON.stringify(st)}`);
      assert.equal(st.result, undefined, `errored roots tools/call must not succeed via cwd: ${JSON.stringify(st)}`);

      const resList = await client.request("resources/list", {});
      assert.equal(resList.error?.code, -32001, `errored roots resources/list must fail closed -32001: ${JSON.stringify(resList)}`);
      assert.equal(resList.result, undefined);
      assert.ok(client.rootsRequestsSeen.length >= 1, "shim must have attempted initial roots/list");
    } finally {
      if (client) await client.close().catch(() => {});
      await shutdownDaemon(stateDir).catch(() => {});
      rmDir(stateDir);
      rmDir(repoA);
    }
  }
});

test("config.json policy: unconfigured setup hint, allowlist enforcement, default_model, fail-closed errors, models filtering, hermetic isolation", async () => {
  const { parseModelSlug, TaskManager } = await import("../../../src/bridge/task-manager.ts");
  const {
    isCatalogModelAllowed,
    isModelAllowed,
    loadBridgeConfig,
    MAX_CONFIG_BYTES,
    readBridgeConfig,
    resolveConfigCandidates,
    resolveConfiguredDefaultModel,
    writeBridgeConfig,
  } = await import("../../../src/bridge/state-dir.ts");
  const { BridgeDaemon } = await import("../../../src/bridge/daemon.ts");

  const tmpDir = mkTmp("oc-m32-cfg-");
  const xdgConfigHome = path.join(tmpDir, "xdg-config");
  fs.mkdirSync(xdgConfigHome, { recursive: true });
  const envKeys = [
    "OPENCODE_OFFLOAD_STATE_DIR",
    "OPENCODE_OFFLOAD_CONFIG_FILE",
    "OPENCODE_OFFLOAD_DEFAULT_MODEL",
    "XDG_CONFIG_HOME",
  ];
  const savedEnv = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];

  const setAmbient = (stateDir) => {
    process.env.OPENCODE_OFFLOAD_STATE_DIR = stateDir;
    process.env.XDG_CONFIG_HOME = xdgConfigHome;
    delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  };
  const stateConfigPath = (dir) => path.join(dir, "config.json");
  const writeRaw = (dir, content) => {
    fs.mkdirSync(dir, { recursive: true });
    const file = stateConfigPath(dir);
    try {
      fs.unlinkSync(file);
    } catch {}
    fs.writeFileSync(
      file,
      typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`,
      { mode: 0o600 },
    );
    return file;
  };
  const makeSymlinkConfig = (dir, target) => {
    fs.mkdirSync(dir, { recursive: true });
    const file = stateConfigPath(dir);
    try {
      fs.unlinkSync(file);
    } catch {}
    fs.symlinkSync(target, file);
    return file;
  };
  const envFor = (dir) => ({
    XDG_CONFIG_HOME: xdgConfigHome,
    OPENCODE_OFFLOAD_STATE_DIR: dir,
  });

  const catalogRaw = [
    { providerID: "prov-a", id: "model-a", variants: ["low", "high"] },
    { providerID: "prov-b", id: "model-b", variants: ["low"] },
    { providerID: "prov-c", id: "model-c" },
  ];
  const makeFake = (opts = {}) => {
    const state = {
      listModelsCalls: 0,
      createSessionCalls: 0,
      promptCalls: 0,
      lastCreateModel: null,
    };
    const fake = {
      state,
      async listModels() {
        state.listModelsCalls += 1;
        return opts.catalog ?? catalogRaw;
      },
      async createSession(input) {
        state.createSessionCalls += 1;
        state.lastCreateModel = input?.model ?? null;
        if (opts.createSessionError) throw new Error(opts.createSessionError);
        return { id: `ses_cfg_${state.createSessionCalls}` };
      },
      async listActive() {
        return {};
      },
      async prompt() {
        state.promptCalls += 1;
        return {};
      },
      async interrupt() {},
      async deleteSession() {},
      async close() {},
      async openEventStream() {
        throw new Error("cfg test no monitor");
      },
    };
    return fake;
  };

  try {
    delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    process.env.XDG_CONFIG_HOME = xdgConfigHome;
    process.env.OPENCODE_OFFLOAD_STATE_DIR = path.join(tmpDir, "ambient-initial");

    const policyWs = path.join(tmpDir, "policy-ws");
    fs.mkdirSync(policyWs, { recursive: true });
    const gitWsDir = path.join(tmpDir, "git-ws");
    fs.mkdirSync(gitWsDir, { recursive: true });
    const gitWs = initGitRepo(gitWsDir);

    /* ------------------- (a) unconfigured status / models / start ------------------- */
    const unconfDir = path.join(tmpDir, "state-unconfigured");
    fs.mkdirSync(unconfDir, { recursive: true });
    const unconfLoaded = loadBridgeConfig(unconfDir, envFor(unconfDir));
    assert.equal(unconfLoaded.status, "ok");
    assert.equal(unconfLoaded.configured, false);
    assert.deepEqual(unconfLoaded.allowedModels, []);
    assert.equal(unconfLoaded.defaultModel, null);
    assert.equal(unconfLoaded.routingInstructions, null);
    assert.throws(
      () => parseModelSlug(undefined, unconfLoaded.defaultModel),
      (err) =>
        err instanceof Error &&
        /No OpenCode model specified/.test(err.message) &&
        /opencode-offload-configure/.test(err.message),
    );

    setAmbient(unconfDir);
    const fakeUnconf = makeFake();
    const daemonUnconf = new BridgeDaemon({
      stateDir: unconfDir,
      defaultWorkspace: policyWs,
      client: fakeUnconf,
      clientMcpTransport: null,
      buildFingerprint: "cfg-unconf",
    });
    try {
      const stRes = await daemonUnconf.dispatchTool(
        "opencode_status",
        {},
        { callerWorkspace: policyWs },
      );
      const stPayload = stRes.structuredContent;
      assert.equal(stPayload.configured, false);
      assert.match(String(stPayload.setup_hint ?? ""), /opencode-offload-configure/);
      assert.equal(stPayload.config_error, undefined);
      assert.deepEqual(stPayload.allowed_models, []);
      assert.equal(stPayload.routing_instructions, null);

      const modelsRes = await daemonUnconf.dispatchTool(
        "opencode_models",
        { refresh: true },
        { callerWorkspace: policyWs },
      );
      const modelsPayload = modelsRes.structuredContent;
      assert.equal(modelsPayload.configured, false);
      assert.match(String(modelsPayload.setup_hint ?? ""), /opencode-offload-configure/);
      assert.equal(modelsPayload.config_error, undefined);
      assert.equal(modelsPayload.filtered_by_allowlist, undefined);
      assert.deepEqual(
        modelsPayload.models.map((m) => m.slug),
        ["prov-a/model-a", "prov-b/model-b", "prov-c/model-c"],
      );

      await assert.rejects(
        daemonUnconf.dispatchTool(
          "opencode_models",
          { include_all: "yes" },
          { callerWorkspace: policyWs },
        ),
        /include_all must be a boolean/,
      );

      const tmUnconf = daemonUnconf.getTaskManager();
      await assert.rejects(
        tmUnconf.startTask({
          goal: "unconfigured probe",
          workspace: policyWs,
          isolation: "readonly",
          task_id: "cfg-unconf-start",
        }),
        (err) =>
          err instanceof Error &&
          /No OpenCode model specified/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(fakeUnconf.state.createSessionCalls, 0);
      assert.equal(
        fs.existsSync(path.join(policyWs, ".ai", "opencode-offload", "tasks", "cfg-unconf-start")),
        false,
      );
    } finally {
      await daemonUnconf.shutdown().catch(() => {});
    }

    /* ----------------------- (b) allowed_models enforcement ----------------------- */
    const policyDir = path.join(tmpDir, "state-policy");
    setAmbient(policyDir);
    // Base provider/model entry permits any valid #variant.
    writeBridgeConfig(stateConfigPath(policyDir), {
      allowed_models: ["prov-a/model-a"],
    });
    const fakePolicy = makeFake({ createSessionError: "sentinel: reached session creation" });
    const tmPolicy = new TaskManager(null, fakePolicy, {
      stateDir: policyDir,
      clientMcpTransport: null,
    });
    try {
      await assert.rejects(
        tmPolicy.startTask({
          goal: "base variant allowed probe",
          workspace: policyWs,
          isolation: "readonly",
          model: "prov-a/model-a#high",
          task_id: "cfg-base-variant",
        }),
        /sentinel: reached session creation/,
      );
      assert.equal(fakePolicy.state.createSessionCalls, 1);
      assert.deepEqual(fakePolicy.state.lastCreateModel, {
        providerID: "prov-a",
        id: "model-a",
        variant: "high",
      });

      // Pinned #variant entry allows only the exact effort.
      writeBridgeConfig(stateConfigPath(policyDir), {
        allowed_models: ["prov-a/model-a#low"],
      });
      await assert.rejects(
        tmPolicy.startTask({
          goal: "pinned variant rejected probe",
          workspace: policyWs,
          isolation: "readonly",
          model: "prov-a/model-a#high",
          task_id: "cfg-pinned-reject",
        }),
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(fakePolicy.state.createSessionCalls, 1, "pinned mismatch must not create a session");

      await assert.rejects(
        tmPolicy.startTask({
          goal: "pinned variant exact probe",
          workspace: policyWs,
          isolation: "readonly",
          model: "prov-a/model-a#low",
          task_id: "cfg-pinned-exact",
        }),
        /sentinel: reached session creation/,
      );
      assert.equal(fakePolicy.state.createSessionCalls, 2);
      assert.deepEqual(fakePolicy.state.lastCreateModel, {
        providerID: "prov-a",
        id: "model-a",
        variant: "low",
      });

      // Disallowed model in worktree mode fails before worktree/session creation.
      writeBridgeConfig(stateConfigPath(policyDir), {
        allowed_models: ["prov-b/model-b"],
      });
      await assert.rejects(
        tmPolicy.startTask({
          goal: "disallowed worktree probe",
          workspace: gitWs,
          isolation: "worktree",
          model: "prov-a/model-a#low",
          task_id: "cfg-disallowed-worktree",
        }),
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(fakePolicy.state.createSessionCalls, 2);
      const siblingOffload = path.join(path.dirname(gitWs), `.${path.basename(gitWs)}.offload`);
      assert.equal(fs.existsSync(siblingOffload), false, "rejected model must not create a worktree");

      // continueTask enforces allowed_models against task.state.model_slug.
      const contTaskId = "cfg-continue-disallowed";
      writeTaskFixture(policyWs, contTaskId, "completed", {
        model_slug: "prov-a/model-a#low",
        model: { providerID: "prov-a", id: "model-a", variant: "low" },
      });
      const fakeCont = makeFake();
      const tmCont = new TaskManager(policyWs, fakeCont, {
        stateDir: policyDir,
        clientMcpTransport: null,
      });
      try {
        await assert.rejects(
          tmCont.continueTask(contTaskId, "please continue"),
          (err) =>
            err instanceof Error &&
            /not allowed by allowed_models/.test(err.message) &&
            /opencode-offload-configure/.test(err.message),
        );
        assert.equal(fakeCont.state.promptCalls, 0, "disallowed continue must not prompt");
      } finally {
        await tmCont.shutdown().catch(() => {});
      }
    } finally {
      await tmPolicy.shutdown().catch(() => {});
    }

    // Exported matcher semantics.
    assert.equal(isModelAllowed("prov-a/model-a#high", ["prov-a/model-a"]), true);
    assert.equal(isModelAllowed("prov-a/model-a", ["prov-a/model-a"]), true);
    assert.equal(isModelAllowed("prov-a/model-a#high", ["prov-a/model-a#low"]), false);
    assert.equal(isModelAllowed("prov-a/model-a#low", ["prov-a/model-a#low"]), true);
    assert.equal(isModelAllowed("anything/else#high", []), true);
    assert.equal(isCatalogModelAllowed("prov-a/model-a", ["prov-a/model-a#low"]), true);
    assert.equal(isCatalogModelAllowed("prov-c/model-c", ["prov-a/model-a#low"]), false);
    assert.equal(isCatalogModelAllowed("prov-c/model-c", []), true);

    /* ---------------- (c) default_model defaulting & fail-closed ---------------- */
    const defaultDir = path.join(tmpDir, "state-default");
    const defaultCfgPath = stateConfigPath(defaultDir);
    writeBridgeConfig(defaultCfgPath, {
      allowed_models: ["prov-a/model-a#low", "prov-b/model-b"],
      routing_instructions: "Prefer prov-a for quick tasks.",
    });
    const loadedDefault = loadBridgeConfig(defaultDir, envFor(defaultDir));
    assert.equal(loadedDefault.status, "ok");
    assert.equal(loadedDefault.configured, true);
    assert.equal(loadedDefault.defaultModel, "prov-a/model-a#low");
    assert.deepEqual(loadedDefault.allowedModels, ["prov-a/model-a#low", "prov-b/model-b"]);
    assert.equal(loadedDefault.configPath, path.resolve(defaultCfgPath));
    assert.equal(loadedDefault.routingInstructions, "Prefer prov-a for quick tasks.");
    assert.equal(resolveConfiguredDefaultModel(defaultDir, envFor(defaultDir)), "prov-a/model-a#low");
    assert.deepEqual(parseModelSlug(undefined, loadedDefault.defaultModel), {
      slug: "prov-a/model-a#low",
      model: { providerID: "prov-a", id: "model-a", variant: "low" },
    });

    // Default outside allowed_models fails closed on both write and read.
    assert.throws(
      () =>
        writeBridgeConfig(defaultCfgPath, {
          allowed_models: ["prov-a/model-a"],
          default_model: "prov-b/model-b",
        }),
      /not permitted by allowed_models/,
    );
    writeRaw(defaultDir, {
      allowed_models: ["prov-a/model-a"],
      default_model: "prov-b/model-b",
    });
    const badDefault = loadBridgeConfig(defaultDir, envFor(defaultDir));
    assert.equal(badDefault.status, "error");
    assert.equal(badDefault.configured, false);
    assert.match(badDefault.error, /not permitted by allowed_models/);
    setAmbient(defaultDir);
    const fakeBadDefault = makeFake();
    const tmBadDefault = new TaskManager(null, fakeBadDefault, {
      stateDir: defaultDir,
      clientMcpTransport: null,
    });
    try {
      await assert.rejects(
        tmBadDefault.startTask({
          goal: "bad default probe",
          workspace: policyWs,
          isolation: "readonly",
          model: "prov-a/model-a",
          task_id: "cfg-bad-default",
        }),
        (err) =>
          err instanceof Error &&
          /invalid bridge config/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(fakeBadDefault.state.createSessionCalls, 0);
    } finally {
      await tmBadDefault.shutdown().catch(() => {});
    }

    // Precedence: explicit slug > env override > config default > allowed_models[0].
    writeBridgeConfig(defaultCfgPath, {
      allowed_models: ["prov-a/model-a#low", "prov-b/model-b"],
      default_model: "prov-a/model-a#low",
    });
    const envOverride = {
      ...envFor(defaultDir),
      OPENCODE_OFFLOAD_DEFAULT_MODEL: "prov-b/model-b#high",
    };
    assert.equal(
      resolveConfiguredDefaultModel(defaultDir, envOverride),
      "prov-b/model-b#high",
    );
    const loadedEnvOverride = loadBridgeConfig(defaultDir, envOverride);
    assert.equal(loadedEnvOverride.status, "ok");
    assert.equal(loadedEnvOverride.defaultModel, "prov-b/model-b#high");
    assert.deepEqual(parseModelSlug(undefined, loadedEnvOverride.defaultModel), {
      slug: "prov-b/model-b#high",
      model: { providerID: "prov-b", id: "model-b", variant: "high" },
    });
    assert.deepEqual(parseModelSlug("explicit/model#low", loadedEnvOverride.defaultModel), {
      slug: "explicit/model#low",
      model: { providerID: "explicit", id: "model", variant: "low" },
    });

    /* --------------------- (d) fail-closed malformed configs --------------------- */
    const failDir = path.join(tmpDir, "state-fail");
    const expectConfigError = (pattern) => {
      const res = loadBridgeConfig(failDir, envFor(failDir));
      assert.equal(res.status, "error");
      assert.equal(res.configured, false);
      assert.match(res.error, pattern);
      assert.ok(res.configPath.endsWith("config.json"));
      return res;
    };
    writeRaw(failDir, '{"allowed_models": ["prov-a/model-a"');
    expectConfigError(/invalid JSON/);
    writeRaw(failDir, { allowed_models: ["prov-a/model-a", "bad slug"] });
    expectConfigError(/invalid model slug/);
    writeRaw(failDir, {
      allowed_models: ["prov-a/model-a"],
      routing_instructions: "r".repeat(2001),
    });
    expectConfigError(/routing_instructions exceeds 2000/);
    writeRaw(failDir, {
      allowed_models: Array.from({ length: 65 }, (_, i) => `prov-a/model-${i}`),
    });
    expectConfigError(/between 1 and 64/);
    writeRaw(failDir, { allowed_models: "prov-a/model-a" });
    expectConfigError(/must be an array/);
    writeRaw(failDir, "[]");
    expectConfigError(/config root must be a JSON object/);
    // >64 KiB config is rejected before parsing.
    const hugeConfigPath = writeRaw(failDir, {
      routing_instructions: "x".repeat(MAX_CONFIG_BYTES),
    });
    assert.ok(fs.statSync(hugeConfigPath).size > MAX_CONFIG_BYTES);
    expectConfigError(new RegExp(`exceeds ${MAX_CONFIG_BYTES} bytes`));

    // Symlinked config.json fails closed on read and write.
    const symlinkTarget = path.join(tmpDir, "valid-symlink-target.json");
    writeBridgeConfig(symlinkTarget, {
      allowed_models: ["prov-a/model-a#low"],
      default_model: "prov-a/model-a#low",
    });
    const symlinkConfig = makeSymlinkConfig(failDir, symlinkTarget);
    expectConfigError(/symlink/);
    assert.throws(
      () => writeBridgeConfig(symlinkConfig, { allowed_models: ["prov-a/model-a"] }),
      /symlinked config/,
    );
    assert.throws(
      () => readBridgeConfig(undefined, { OPENCODE_OFFLOAD_CONFIG_FILE: symlinkConfig }),
      /symlink/,
    );

    // Write-time validation bounds/slugs/routing.
    const badWritePath = path.join(tmpDir, "bad-write-config.json");
    assert.throws(
      () => writeBridgeConfig(badWritePath, []),
      /config must be an object/,
    );
    assert.throws(
      () => writeBridgeConfig(badWritePath, { allowed_models: ["not a slug"] }),
      /Invalid model slug/,
    );
    assert.throws(
      () =>
        writeBridgeConfig(badWritePath, {
          allowed_models: Array.from({ length: 65 }, (_, i) => `prov-a/model-${i}`),
        }),
      /between 1 and 64/,
    );
    assert.throws(
      () =>
        writeBridgeConfig(badWritePath, {
          routing_instructions: "x".repeat(2001),
        }),
      /routing_instructions exceeds 2000/,
    );

    // Corrupt config with a valid allowlist entry fails closed instead of
    // silently filtering/dropping allowed_models.
    writeRaw(failDir, { allowed_models: ["prov-a/model-a", "bad slug"] });
    setAmbient(failDir);
    const fakeFail = makeFake();
    const tmFail = new TaskManager(null, fakeFail, {
      stateDir: failDir,
      clientMcpTransport: null,
    });
    try {
      await assert.rejects(
        tmFail.startTask({
          goal: "corrupt config fail closed probe",
          workspace: policyWs,
          isolation: "readonly",
          model: "prov-a/model-a",
          task_id: "cfg-corrupt-start",
        }),
        (err) =>
          err instanceof Error &&
          /invalid bridge config/.test(err.message) &&
          /invalid model slug/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(fakeFail.state.createSessionCalls, 0);
      const failModels = await tmFail.listModels();
      assert.equal(failModels.configured, false);
      assert.equal(failModels.setup_hint, undefined);
      assert.match(String(failModels.config_error ?? ""), /invalid model slug/);
    } finally {
      await tmFail.shutdown().catch(() => {});
    }

    /* ------------ (e) opencode_models allowlist filtering & include_all ------------ */
    const modelsDir = path.join(tmpDir, "state-models");
    const secretToken = "cfgsecret1234567890";
    writeBridgeConfig(stateConfigPath(modelsDir), {
      allowed_models: ["prov-a/model-a#low", "prov-b/model-b"],
      default_model: "prov-b/model-b",
      routing_instructions: `Route quick tasks to prov-a; fallback prov-b. Bearer ${secretToken}`,
    });
    setAmbient(modelsDir);
    const fakeModels = makeFake({ catalog: catalogRaw });
    const tmModels = new TaskManager(policyWs, fakeModels, {
      stateDir: modelsDir,
      clientMcpTransport: null,
      coldEmptyRetryMs: 1,
    });
    try {
      const filtered = await tmModels.listModels();
      assert.equal(filtered.configured, true);
      assert.equal(filtered.config_error, undefined);
      assert.equal(filtered.setup_hint, undefined);
      assert.ok(String(filtered.config_path).endsWith("config.json"));
      assert.equal(filtered.default_model, "prov-b/model-b");
      assert.deepEqual(filtered.allowed_models, ["prov-a/model-a#low", "prov-b/model-b"]);
      assert.equal(filtered.filtered_by_allowlist, true);
      assert.equal(filtered.total_catalog_count, 3);
      assert.deepEqual(
        filtered.models.map((m) => m.slug),
        ["prov-a/model-a", "prov-b/model-b"],
      );
      assert.ok(filtered.models.every((m) => m.allowed === true));
      assert.ok(typeof filtered.routing_instructions === "string");
      assert.ok(!filtered.routing_instructions.includes(secretToken));
      assert.ok(filtered.routing_instructions.includes("Bearer [REDACTED]"));
      assert.equal(fakeModels.state.listModelsCalls, 1);

      // Cached include_all:true returns full catalog with allowed flags.
      const fullCached = await tmModels.listModels({ include_all: true });
      assert.equal(fullCached.cached, true);
      assert.equal(fakeModels.state.listModelsCalls, 1, "cached include_all must not refetch");
      assert.equal(fullCached.filtered_by_allowlist, undefined);
      assert.equal(fullCached.total_catalog_count, 3);
      assert.deepEqual(
        fullCached.models.map((m) => [m.slug, m.allowed]),
        [
          ["prov-a/model-a", true],
          ["prov-b/model-b", true],
          ["prov-c/model-c", false],
        ],
      );
      assert.ok(!fullCached.routing_instructions.includes(secretToken));
      assert.ok(fullCached.routing_instructions.includes("Bearer [REDACTED]"));

      const fullFresh = await tmModels.listModels({ include_all: true, refresh: true });
      assert.equal(fullFresh.cached, false);
      assert.equal(fakeModels.state.listModelsCalls, 2);
      assert.equal(fullFresh.models.length, 3);
      assert.equal(fullFresh.total_catalog_count, 3);
      assert.ok(String(fullFresh.routing_instructions).includes("[REDACTED]"));
      assert.ok(!String(fullFresh.routing_instructions).includes(secretToken));
    } finally {
      await tmModels.shutdown().catch(() => {});
    }

    // opencode_status summary surface includes configured policy + redacted routing.
    const daemonModels = new BridgeDaemon({
      stateDir: modelsDir,
      defaultWorkspace: policyWs,
      client: fakeModels,
      clientMcpTransport: null,
      buildFingerprint: "cfg-models",
    });
    try {
      const stRes = await daemonModels.dispatchTool(
        "opencode_status",
        {},
        { callerWorkspace: policyWs },
      );
      const stPayload = stRes.structuredContent;
      assert.equal(stPayload.configured, true);
      assert.equal(stPayload.default_model, "prov-b/model-b");
      assert.ok(String(stPayload.config_path).endsWith("config.json"));
      assert.deepEqual(stPayload.allowed_models, ["prov-a/model-a#low", "prov-b/model-b"]);
      assert.ok(!String(stPayload.routing_instructions).includes(secretToken));
      assert.ok(String(stPayload.routing_instructions).includes("[REDACTED]"));
      assert.equal(stPayload.setup_hint, undefined);
      assert.equal(stPayload.config_error, undefined);
    } finally {
      await daemonModels.shutdown().catch(() => {});
    }

    /* ------------------- (f) hermetic isolation with state dir env ------------------- */
    const xdg2 = path.join(tmpDir, "xdg-hermetic");
    const xdg2Config = path.join(xdg2, "opencode-offload", "config.json");
    writeBridgeConfig(xdg2Config, {
      allowed_models: ["prov-a/model-a"],
      default_model: "prov-a/model-a",
    });
    const xdgOnlyEnv = { XDG_CONFIG_HOME: xdg2 };
    assert.deepEqual(resolveConfigCandidates(undefined, xdgOnlyEnv), [path.resolve(xdg2Config)]);
    const loadedXdg = loadBridgeConfig(undefined, xdgOnlyEnv);
    assert.equal(loadedXdg.status, "ok");
    assert.equal(loadedXdg.configured, true);
    assert.equal(loadedXdg.defaultModel, "prov-a/model-a");
    assert.equal(loadedXdg.configPath, path.resolve(xdg2Config));

    const isoState = path.join(tmpDir, "state-hermetic-iso");
    const isolatedEnv = {
      XDG_CONFIG_HOME: xdg2,
      OPENCODE_OFFLOAD_STATE_DIR: isoState,
    };
    const isoCandidates = resolveConfigCandidates(isoState, isolatedEnv);
    assert.deepEqual(isoCandidates, [path.resolve(stateConfigPath(isoState))]);
    assert.ok(!isoCandidates.includes(path.resolve(xdg2Config)));
    const loadedIso = loadBridgeConfig(isoState, isolatedEnv);
    assert.equal(loadedIso.status, "ok");
    assert.equal(loadedIso.configured, false);
    assert.deepEqual(loadedIso.allowedModels, []);
    assert.equal(loadedIso.defaultModel, null);
    assert.equal(resolveConfiguredDefaultModel(isoState, isolatedEnv), null);

    // Explicit OPENCODE_OFFLOAD_CONFIG_FILE still wins when state-dir override is set.
    const explicitEnv = { ...isolatedEnv, OPENCODE_OFFLOAD_CONFIG_FILE: xdg2Config };
    assert.deepEqual(resolveConfigCandidates(isoState, explicitEnv), [path.resolve(xdg2Config)]);
    const loadedExplicit = loadBridgeConfig(isoState, explicitEnv);
    assert.equal(loadedExplicit.status, "ok");
    assert.equal(loadedExplicit.configured, true);
    assert.equal(loadedExplicit.defaultModel, "prov-a/model-a");

    // Ambient process.env with OPENCODE_OFFLOAD_STATE_DIR set must ignore XDG config.
    process.env.OPENCODE_OFFLOAD_STATE_DIR = isoState;
    process.env.XDG_CONFIG_HOME = xdg2;
    delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    const ambientIso = loadBridgeConfig(isoState);
    assert.equal(ambientIso.status, "ok");
    assert.equal(ambientIso.configured, false);
    assert.equal(ambientIso.defaultModel, null);
    assert.equal(ambientIso.configPath, path.resolve(stateConfigPath(isoState)));
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmDir(tmpDir);
  }
});

test("m3-2 hardening: fail-closed config schema, strict slugs, env default validation, home redaction, and live listModels reload", async () => {
  const { parseModelSlug } = await import("../../../src/bridge/task-manager.ts");
  const {
    formatConfigPathLabel,
    isModelAllowed,
    isValidModelSlug,
    loadBridgeConfig,
    MAX_CONFIG_BYTES,
    resolveConfiguredDefaultModel,
    splitModelSlug,
    writeBridgeConfig,
  } = await import("../../../src/bridge/state-dir.ts");

  const tmpDir = mkTmp("oc-m32-hard-");
  const xdg = path.join(tmpDir, "xdg");
  fs.mkdirSync(xdg, { recursive: true });
  const envKeys = [
    "OPENCODE_OFFLOAD_STATE_DIR",
    "OPENCODE_OFFLOAD_CONFIG_FILE",
    "OPENCODE_OFFLOAD_DEFAULT_MODEL",
    "XDG_CONFIG_HOME",
    "HOME",
  ];
  const savedEnv = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];

  const stateDir = path.join(tmpDir, "state");
  const ws = path.join(tmpDir, "ws");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const envFor = (dir = stateDir, extra = {}) => ({
    XDG_CONFIG_HOME: xdg,
    OPENCODE_OFFLOAD_STATE_DIR: dir,
    ...extra,
  });
  const writeRaw = (dir, content) => {
    const file = path.join(dir, "config.json");
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.unlinkSync(file);
    } catch {}
    fs.writeFileSync(
      file,
      typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`,
      { mode: 0o600 },
    );
    return file;
  };
  const withEnv = (dir = stateDir, extra = {}) => {
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.OPENCODE_OFFLOAD_STATE_DIR = dir;
    delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  const catalogRaw = [
    { providerID: "prov-a", id: "model-a", variants: ["low", "high"] },
    { providerID: "prov-b", id: "model-b", variants: [] },
    { providerID: "prov-c", id: "model-c" },
  ];
  const makeFake = () => {
    const state = { listCalls: 0 };
    const fake = {
      state,
      async listModels() {
        state.listCalls += 1;
        return catalogRaw;
      },
      async createSession() {
        return { id: "ses_hard" };
      },
      async listActive() {
        return {};
      },
      async prompt() {
        return {};
      },
      async interrupt() {},
      async deleteSession() {},
      async close() {},
      async openEventStream() {
        throw new Error("hardening test no monitor");
      },
    };
    return fake;
  };

  try {
    /* strict slug parsing incl. slash-bearing ids */
    const slashSlug = "openrouter/anthropic/model-x#high";
    assert.deepEqual(splitModelSlug(slashSlug), {
      base: "openrouter/anthropic/model-x",
      provider: "openrouter",
      id: "anthropic/model-x",
      variant: "high",
    });
    assert.equal(isValidModelSlug(slashSlug), true);
    assert.deepEqual(parseModelSlug(slashSlug), {
      slug: slashSlug,
      model: { providerID: "openrouter", id: "anthropic/model-x", variant: "high" },
    });
    assert.equal(isModelAllowed(slashSlug, ["openrouter/anthropic/model-x"]), true);
    assert.equal(
      isModelAllowed("openrouter/anthropic/model-x#low", ["openrouter/anthropic/model-x#high"]),
      false,
    );
    const badSlugs = [
      "p/m#",
      "p/m#a#b",
      "p /m",
      "p/m\u0001",
      " p/m",
      "p/m ",
      "   ",
      "/p/m",
      "p/m/",
      "p//m",
      "p/m#a/b",
      "../p/m",
      "p/m#low#x",
    ];
    for (const bad of badSlugs) {
      assert.equal(isValidModelSlug(bad), false, `slug must reject ${JSON.stringify(bad)}`);
      assert.throws(
        () => parseModelSlug(bad),
        (err) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /Invalid model slug/.test(err.message),
        `parseModelSlug must reject ${JSON.stringify(bad)}`,
      );
    }
    for (const bad of [123, {}, [], true]) {
      assert.equal(isValidModelSlug(bad), false);
      assert.throws(
        () => parseModelSlug(bad),
        (err) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /Invalid model slug/.test(err.message),
      );
    }
    assert.throws(
      () => parseModelSlug(undefined, 42),
      (err) => err instanceof Error && !(err instanceof TypeError) && /default_model/.test(err.message),
    );
    const slashRc = path.join(tmpDir, "slash-config.json");
    writeBridgeConfig(slashRc, { allowed_models: [slashSlug], default_model: slashSlug });
    const slashLoaded = loadBridgeConfig(tmpDir, {
      XDG_CONFIG_HOME: xdg,
      OPENCODE_OFFLOAD_CONFIG_FILE: slashRc,
    });
    assert.equal(slashLoaded.status, "ok");
    assert.deepEqual(slashLoaded.allowedModels, [slashSlug]);
    assert.equal(slashLoaded.defaultModel, slashSlug);

    /* unknown top-level keys, empty allowlist, invalid updated_at */
    writeRaw(stateDir, { allowed_model: ["prov-a/model-a"] });
    let loaded = loadBridgeConfig(stateDir, envFor());
    assert.equal(loaded.status, "error");
    assert.match(loaded.error, /unknown top-level config key/i);
    assert.match(loaded.error, /allowed_model/);
    const validWritePath = writeRaw(stateDir, { allowed_models: ["prov-a/model-a"] });
    assert.throws(
      () => writeBridgeConfig(validWritePath, { allowed_model: ["prov-a/model-a"] }),
      /unknown top-level config key/i,
    );
    writeRaw(stateDir, { allowed_models: [] });
    loaded = loadBridgeConfig(stateDir, envFor());
    assert.equal(loaded.status, "error");
    assert.match(loaded.error, /non-empty array/);
    assert.throws(
      () => writeBridgeConfig(path.join(tmpDir, "empty.json"), { allowed_models: [] }),
      /non-empty array/,
    );
    writeRaw(stateDir, { updated_at: "not-a-date", allowed_models: ["prov-a/model-a"] });
    loaded = loadBridgeConfig(stateDir, envFor());
    assert.equal(loaded.status, "error");
    assert.match(loaded.error, /updated_at/);

    /* valid {} and routing-only remain unconfigured */
    writeRaw(stateDir, {});
    loaded = loadBridgeConfig(stateDir, envFor());
    assert.equal(loaded.status, "ok");
    assert.equal(loaded.configured, false);
    assert.equal(loaded.defaultModel, null);
    writeRaw(stateDir, { routing_instructions: "Route manually." });
    loaded = loadBridgeConfig(stateDir, envFor());
    assert.equal(loaded.status, "ok");
    assert.equal(loaded.configured, false);
    assert.equal(loaded.defaultModel, null);

    /* owner 0644 accepted; world-writable rejected with safe path label */
    const modeFile = writeRaw(stateDir, { allowed_models: ["prov-a/model-a"] });
    fs.chmodSync(modeFile, 0o644);
    assert.equal(loadBridgeConfig(stateDir, envFor()).status, "ok");
    fs.chmodSync(modeFile, 0o666);
    loaded = loadBridgeConfig(stateDir, envFor());
    assert.equal(loaded.status, "error");
    assert.match(loaded.error, /world-writable/);
    fs.chmodSync(modeFile, 0o600);

    /* OPENCODE_OFFLOAD_DEFAULT_MODEL strict validation + allowlist enforcement */
    const envCfgDir = path.join(tmpDir, "state-env");
    writeRaw(envCfgDir, { allowed_models: ["prov-a/model-a"] });
    loaded = loadBridgeConfig(envCfgDir, envFor(envCfgDir, { OPENCODE_OFFLOAD_DEFAULT_MODEL: "bad slug" }));
    assert.equal(loaded.status, "error");
    assert.match(loaded.error, /OPENCODE_OFFLOAD_DEFAULT_MODEL/);
    loaded = loadBridgeConfig(envCfgDir, envFor(envCfgDir, { OPENCODE_OFFLOAD_DEFAULT_MODEL: "prov-b/model-b" }));
    assert.equal(loaded.status, "error");
    assert.match(loaded.error, /not permitted by allowed_models/);
    assert.equal(
      resolveConfiguredDefaultModel(
        envCfgDir,
        envFor(envCfgDir, { OPENCODE_OFFLOAD_DEFAULT_MODEL: "prov-b/model-b" }),
      ),
      null,
    );

    withEnv(envCfgDir, { OPENCODE_OFFLOAD_DEFAULT_MODEL: "bad slug" });
    const daemonBadEnv = new BridgeDaemon({
      stateDir: envCfgDir,
      defaultWorkspace: ws,
      client: makeFake(),
      clientMcpTransport: null,
      buildFingerprint: "hard-badenv",
    });
    try {
      const stRes = await daemonBadEnv.dispatchTool(
        "opencode_status",
        {},
        { callerWorkspace: ws },
      );
      const stPayload = stRes.structuredContent;
      assert.equal(stPayload.configured, false);
      assert.equal(stPayload.default_model, null);
      assert.match(String(stPayload.config_error ?? ""), /OPENCODE_OFFLOAD_DEFAULT_MODEL/);
      assert.deepEqual(stPayload.allowed_models, []);
      assert.equal(stPayload.routing_instructions, null);
      const mdRes = await daemonBadEnv.dispatchTool(
        "opencode_models",
        {},
        { callerWorkspace: ws },
      );
      const mdPayload = mdRes.structuredContent;
      assert.equal(mdPayload.configured, false);
      assert.equal(mdPayload.default_model, null);
      assert.match(String(mdPayload.config_error ?? ""), /OPENCODE_OFFLOAD_DEFAULT_MODEL/);
      assert.deepEqual(mdPayload.allowed_models, []);
      assert.equal(mdPayload.routing_instructions, null);
      await assert.rejects(
        daemonBadEnv.dispatchTool(
          "opencode_status",
          { task_id: 123 },
          { callerWorkspace: ws },
        ),
        /task_id must be a string/,
      );
    } finally {
      await daemonBadEnv.shutdown().catch(() => {});
    }

    /* corrupt config: listModels fails closed in both include_all modes */
    const corruptDir = path.join(tmpDir, "state-corrupt");
    writeRaw(corruptDir, '{"allowed_models": ["prov-a/model-a"');
    withEnv(corruptDir);
    const tmCorrupt = new TaskManager(null, makeFake(), {
      stateDir: corruptDir,
      clientMcpTransport: null,
      coldEmptyRetryMs: 1,
    });
    try {
      const compact = await tmCorrupt.listModels({ include_all: false });
      assert.deepEqual(compact.models, []);
      assert.equal(compact.filtered_by_allowlist, false);
      assert.equal(compact.total_catalog_count, 3);
      assert.equal(compact.configured, false);
      assert.equal(compact.default_model, null);
      assert.deepEqual(compact.allowed_models, []);
      assert.equal(compact.routing_instructions, null);
      assert.match(String(compact.config_error ?? ""), /invalid JSON/);
      const all = await tmCorrupt.listModels({ include_all: true });
      assert.equal(all.models.length, 3);
      assert.ok(
        all.models.every((m) => m.allowed === false),
        "every model must be allowed:false on config error",
      );
      assert.equal(all.filtered_by_allowlist, false);
      assert.equal(all.total_catalog_count, 3);
      assert.equal(all.configured, false);
      assert.equal(all.default_model, null);
      assert.deepEqual(all.allowed_models, []);
      assert.equal(all.routing_instructions, null);
      assert.match(String(all.config_error ?? ""), /invalid JSON/);
    } finally {
      await tmCorrupt.shutdown().catch(() => {});
    }

    /* warm-cache listModels reflects on-disk config edits immediately */
    const liveDir = path.join(tmpDir, "state-live");
    writeBridgeConfig(path.join(liveDir, "config.json"), {
      allowed_models: ["prov-a/model-a#low"],
      default_model: "prov-a/model-a#low",
      routing_instructions: "Route A",
    });
    withEnv(liveDir);
    const fakeLive = makeFake();
    const tmLive = new TaskManager(null, fakeLive, {
      stateDir: liveDir,
      clientMcpTransport: null,
      coldEmptyRetryMs: 1,
    });
    try {
      const first = await tmLive.listModels({ refresh: true });
      assert.equal(first.cached, false);
      assert.deepEqual(first.models.map((m) => m.slug), ["prov-a/model-a"]);
      assert.deepEqual(first.allowed_models, ["prov-a/model-a#low"]);
      assert.equal(fakeLive.state.listCalls, 1);
      writeBridgeConfig(path.join(liveDir, "config.json"), {
        allowed_models: ["prov-b/model-b"],
        default_model: "prov-b/model-b",
        routing_instructions: "Route B",
      });
      const second = await tmLive.listModels();
      assert.equal(second.cached, true);
      assert.equal(fakeLive.state.listCalls, 1, "warm cache must not refetch");
      assert.deepEqual(second.models.map((m) => m.slug), ["prov-b/model-b"]);
      assert.deepEqual(second.allowed_models, ["prov-b/model-b"]);
      assert.equal(second.default_model, "prov-b/model-b");
      assert.equal(second.routing_instructions, "Route B");
      writeRaw(liveDir, "{bad json");
      const third = await tmLive.listModels();
      assert.equal(third.cached, true);
      assert.deepEqual(third.models, []);
      assert.equal(third.filtered_by_allowlist, false);
      assert.match(String(third.config_error ?? ""), /invalid JSON/);
    } finally {
      await tmLive.shutdown().catch(() => {});
    }

    /* raw home path never leaks in routing_instructions or config fs errors */
    const fakeHome = mkTmp("oc-m32-home-");
    try {
      process.env.HOME = fakeHome;
      const homeState = path.join(fakeHome, ".local", "state");
      const homeCfg = path.join(homeState, "config.json");
      writeBridgeConfig(homeCfg, {
        allowed_models: ["prov-a/model-a"],
        routing_instructions: `Use ${fakeHome}/models and ${fakeHome}/.config`,
      });
      withEnv(homeState);
      const tmHome = new TaskManager(null, makeFake(), {
        stateDir: homeState,
        clientMcpTransport: null,
        coldEmptyRetryMs: 1,
      });
      try {
        const homeModels = await tmHome.listModels({ refresh: true });
        const routing = String(homeModels.routing_instructions ?? "");
        assert.ok(!routing.includes(fakeHome), `routing must not leak raw home: ${routing}`);
        assert.ok(routing.includes("~"), `routing must use ~ placeholder: ${routing}`);
      } finally {
        await tmHome.shutdown().catch(() => {});
      }
      const homeDaemon = new BridgeDaemon({
        stateDir: homeState,
        defaultWorkspace: ws,
        client: makeFake(),
        clientMcpTransport: null,
        buildFingerprint: "hard-home",
      });
      try {
        const homeStatus = await homeDaemon.dispatchTool(
          "opencode_status",
          {},
          { callerWorkspace: ws },
        );
        const routing = String(homeStatus.structuredContent?.routing_instructions ?? "");
        assert.ok(!routing.includes(fakeHome), `status routing must not leak raw home: ${routing}`);
        assert.ok(routing.includes("~"), `status routing must use ~ placeholder: ${routing}`);
      } finally {
        await homeDaemon.shutdown().catch(() => {});
      }
      fs.chmodSync(homeCfg, 0o666);
      const homeErr = loadBridgeConfig(homeState, envFor(homeState));
      assert.equal(homeErr.status, "error");
      assert.match(homeErr.error, /world-writable/);
      assert.ok(!homeErr.error.includes(fakeHome), `fs error must not leak raw home: ${homeErr.error}`);
      assert.ok(homeErr.error.includes("~"), `fs error must use ~ path label: ${homeErr.error}`);
      const symTarget = path.join(tmpDir, "home-symlink-target.json");
      fs.writeFileSync(symTarget, "{}\n");
      try {
        fs.unlinkSync(homeCfg);
      } catch {}
      fs.symlinkSync(symTarget, homeCfg);
      assert.throws(
        () => writeBridgeConfig(homeCfg, { allowed_models: ["prov-a/model-a"] }),
        (err) =>
          err instanceof Error &&
          /symlinked config/.test(err.message) &&
          !err.message.includes(fakeHome) &&
          err.message.includes("~"),
      );

      // Path-boundary redaction: HOME prefix must not rewrite a sibling path
      // sharing the prefix, and a trailing slash in HOME must still normalize/match.
      assert.equal(
        redactSecrets(`${fakeHome}/models ${fakeHome} ${fakeHome}ice`, {
          replaceHome: true,
        }),
        `~/models ~ ${fakeHome}ice`,
      );
      assert.equal(
        redactSecrets(`x${fakeHome}/models`, { replaceHome: true }),
        `x${fakeHome}/models`,
      );
      process.env.HOME = `${fakeHome}/`;
      assert.equal(
        formatConfigPathLabel(
          path.join(fakeHome, ".config", "opencode-offload", "config.json"),
        ),
        "~/.config/opencode-offload/config.json",
      );
      assert.equal(
        redactSecrets(`${fakeHome}/models ${fakeHome}ice`, { replaceHome: true }),
        `~/models ${fakeHome}ice`,
      );
      // Root home must be skipped as a replacement target.
      process.env.HOME = path.sep;
      assert.equal(formatConfigPathLabel(path.join(fakeHome, ".config")), path.resolve(fakeHome, ".config"));
      assert.equal(
        redactSecrets(`keep ${fakeHome}/models`, { replaceHome: true }),
        `keep ${fakeHome}/models`,
      );
    } finally {
      if (savedEnv.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = savedEnv.HOME;
      rmDir(fakeHome);
    }
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmDir(tmpDir);
  }
});

test("m3-2 hardening: revoking a model blocks ask/steer/approval respond but allows reject/cancel", async () => {
  const { writeBridgeConfig } = await import("../../../src/bridge/state-dir.ts");
  const tmpDir = mkTmp("oc-m32-revoke-");
  const stateDir = path.join(tmpDir, "state");
  const ws = path.join(tmpDir, "ws");
  const xdg = path.join(tmpDir, "xdg");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  const envKeys = [
    "OPENCODE_OFFLOAD_STATE_DIR",
    "OPENCODE_OFFLOAD_CONFIG_FILE",
    "OPENCODE_OFFLOAD_DEFAULT_MODEL",
    "XDG_CONFIG_HOME",
  ];
  const savedEnv = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];
  try {
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.OPENCODE_OFFLOAD_STATE_DIR = stateDir;
    delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;

    const allowedSlug = "mock-provider/mock-model#low";
    writeBridgeConfig(path.join(stateDir, "config.json"), {
      allowed_models: [allowedSlug],
    });

    const future = new Date(Date.now() + 3600_000).toISOString();
    const createdAt = new Date().toISOString();
    const askTaskId = "oc-revoke-ask";
    const steerTaskId = "oc-revoke-steer";
    const permTaskId = "oc-revoke-perm";
    const formTaskId = "oc-revoke-form";
    const baseModel = { providerID: "mock-provider", id: "mock-model", variant: "low" };

    writeTaskFixture(ws, askTaskId, "completed", {
      session_id: "ses_revoke",
      session_ids: ["ses_revoke"],
      model_slug: allowedSlug,
      model: baseModel,
    });
    writeTaskFixture(ws, steerTaskId, "running", {
      session_id: "ses_revoke",
      session_ids: ["ses_revoke"],
      model_slug: allowedSlug,
      model: baseModel,
    });
    const permEsc = {
      kind: "permission",
      id: "perm-revoke-1",
      session_id: "ses_revoke",
      action: "shell",
      resources: ["echo hi"],
      created_at: createdAt,
      expires_at: future,
    };
    writeTaskFixture(ws, permTaskId, "needs_permission", {
      session_id: "ses_revoke",
      session_ids: ["ses_revoke"],
      model_slug: allowedSlug,
      model: baseModel,
      pending_escalation: permEsc,
      pending_escalations: [permEsc],
    });
    const formEsc = {
      kind: "form",
      id: "form-revoke-1",
      session_id: "ses_revoke",
      fields: [{ key: "q0", type: "text", label: "Answer" }],
      created_at: createdAt,
      expires_at: future,
    };
    writeTaskFixture(ws, formTaskId, "needs_input", {
      session_id: "ses_revoke",
      session_ids: ["ses_revoke"],
      model_slug: allowedSlug,
      model: baseModel,
      pending_escalation: formEsc,
      pending_escalations: [formEsc],
    });

    const state = {
      prompts: 0,
      listActiveCalls: 0,
      replyPermissions: [],
      cancelledForms: [],
    };
    const fake = {
      state,
      async listActive() {
        state.listActiveCalls += 1;
        return {};
      },
      async prompt() {
        state.prompts += 1;
        return {};
      },
      async forkSession() {
        throw new Error("fork must not be called after model revoke");
      },
      async createSession() {
        throw new Error("createSession must not be called after model revoke");
      },
      async replyPermission(sessionId, id, decision) {
        state.replyPermissions.push([sessionId, id, decision]);
      },
      async cancelForm(sessionId, id, message) {
        state.cancelledForms.push([sessionId, id, message]);
      },
      async replyForm() {
        throw new Error("replyForm must not be called after model revoke");
      },
      async listModels() {
        return [];
      },
      async interrupt() {},
      async deleteSession() {},
      async close() {},
      async openEventStream() {
        throw new Error("revoke test no monitor");
      },
    };
    const tm = new TaskManager(ws, fake, { stateDir, clientMcpTransport: null });
    try {
      // Revoke the task's model on disk.
      writeBridgeConfig(path.join(stateDir, "config.json"), {
        allowed_models: ["other-provider/other-model"],
      });

      await assert.rejects(
        tm.askQuestion(askTaskId, "still allowed?"),
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(state.prompts, 0, "revoked ask must not prompt");

      await assert.rejects(
        tm.steerTask(steerTaskId, "keep going"),
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.equal(state.prompts, 0, "revoked steer must not prompt");
      assert.equal(state.listActiveCalls, 0, "revoked steer must fail before active probe");

      await assert.rejects(
        tm.respondTask(permTaskId, { decision: "once" }),
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.deepEqual(state.replyPermissions, [], "revoked approval must not reply permission");

      await assert.rejects(
        tm.respondTask(formTaskId, { answer: "yes" }),
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
      assert.deepEqual(state.cancelledForms, [], "revoked form answer must not reply/cancel");

      // Reject and cancel remain allowed even with the model revoked.
      const rejected = await tm.respondTask(permTaskId, { decision: "reject" });
      assert.ok(rejected && typeof rejected === "object");
      assert.deepEqual(state.replyPermissions, [["ses_revoke", "perm-revoke-1", "reject"]]);

      const cancelled = await tm.respondTask(formTaskId, { cancel_message: "cancelled by orchestrator" });
      assert.ok(cancelled && typeof cancelled === "object");
      assert.deepEqual(state.cancelledForms, [
        ["ses_revoke", "form-revoke-1", "cancelled by orchestrator"],
      ]);
    } finally {
      await tm.shutdown().catch(() => {});
    }
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmDir(tmpDir);
  }
});

test("BLOCKER2 respondTask allowlist exemption is narrowed to pure native reject/cancel (no steer/widen bypass)", async () => {
  const { writeBridgeConfig } = await import("../../../src/bridge/state-dir.ts");
  const tmpDir = mkTmp("oc-m32-respond-bypass-");
  const stateDir = path.join(tmpDir, "state");
  const ws = path.join(tmpDir, "ws");
  const xdg = path.join(tmpDir, "xdg");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  const envKeys = [
    "OPENCODE_OFFLOAD_STATE_DIR",
    "OPENCODE_OFFLOAD_CONFIG_FILE",
    "OPENCODE_OFFLOAD_DEFAULT_MODEL",
    "XDG_CONFIG_HOME",
  ];
  const savedEnv = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];
  try {
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.OPENCODE_OFFLOAD_STATE_DIR = stateDir;
    delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
    delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;

    const allowedSlug = "mock-provider/mock-model#low";
    const cfgPath = path.join(stateDir, "config.json");
    writeBridgeConfig(cfgPath, { allowed_models: [allowedSlug] });

    const future = new Date(Date.now() + 3600_000).toISOString();
    const createdAt = new Date().toISOString();
    const baseModel = { providerID: "mock-provider", id: "mock-model", variant: "low" };
    const permTaskId = "oc-bypass-perm";
    const formTaskId = "oc-bypass-form";
    const ticketTaskId = "oc-bypass-ticket";
    const permEsc = {
      kind: "permission",
      id: "perm-bypass-1",
      session_id: "ses_bypass",
      action: "shell",
      resources: ["echo hi"],
      created_at: createdAt,
      expires_at: future,
    };
    const formEsc = {
      kind: "form",
      id: "form-bypass-1",
      session_id: "ses_bypass",
      fields: [{ key: "q0", type: "text", label: "Answer" }],
      created_at: createdAt,
      expires_at: future,
    };
    const ticketEsc = {
      kind: "ticket",
      id: "tkt-bypass-1",
      session_id: "ses_bypass",
      question: "Need input?",
      created_at: createdAt,
      expires_at: future,
      untrusted: true,
    };
    writeTaskFixture(ws, permTaskId, "needs_permission", {
      session_id: "ses_bypass",
      session_ids: ["ses_bypass"],
      model_slug: allowedSlug,
      model: baseModel,
      pending_escalation: permEsc,
      pending_escalations: [permEsc],
    });
    writeTaskFixture(ws, formTaskId, "needs_input", {
      session_id: "ses_bypass",
      session_ids: ["ses_bypass"],
      model_slug: allowedSlug,
      model: baseModel,
      pending_escalation: formEsc,
      pending_escalations: [formEsc],
    });
    writeTaskFixture(ws, ticketTaskId, "needs_input", {
      session_id: "ses_bypass",
      session_ids: ["ses_bypass"],
      model_slug: allowedSlug,
      model: baseModel,
      pending_escalation: ticketEsc,
      pending_escalations: [ticketEsc],
    });

    const state = {
      prompts: 0,
      injectSynthetics: 0,
      replyPermissions: [],
      cancelledForms: [],
    };
    const fake = {
      async listActive() {
        return {};
      },
      async prompt() {
        state.prompts += 1;
        return {};
      },
      async injectSynthetic() {
        state.injectSynthetics += 1;
      },
      async replyPermission(...args) {
        state.replyPermissions.push(args);
      },
      async cancelForm(...args) {
        state.cancelledForms.push(args);
      },
      async replyForm() {
        throw new Error("replyForm must not be called");
      },
      async listModels() {
        return [];
      },
      async interrupt() {},
      async deleteSession() {},
      async close() {},
      async openEventStream() {
        throw new Error("bypass test no monitor");
      },
    };
    const tm = new TaskManager(ws, fake, { stateDir, clientMcpTransport: null });
    const expectRevoked = (promise) =>
      assert.rejects(
        promise,
        (err) =>
          err instanceof Error &&
          /not allowed by allowed_models/.test(err.message) &&
          /opencode-offload-configure/.test(err.message),
      );
    try {
      // Revoke the task model on disk.
      writeBridgeConfig(cfgPath, { allowed_models: ["other-provider/other-model"] });

      // Permission reject + steer_message must NOT take the native reject
      // exemption (both loud and silent steer paths).
      await expectRevoked(
        tm.respondTask(permTaskId, {
          decision: "reject",
          steer_message: "steer after reject",
        }),
      );
      await expectRevoked(
        tm.respondTask(permTaskId, {
          decision: "reject",
          steer_message: "silent steer after reject",
          silent: true,
        }),
      );
      assert.deepEqual(state.replyPermissions, [], "bypass reject must not replyPermission");
      assert.equal(state.prompts, 0, "bypass reject+steer must not prompt");
      assert.equal(state.injectSynthetics, 0, "silent bypass reject+steer must not injectSynthetic");

      // Form cancel + steer_message must NOT take the native cancel exemption.
      await expectRevoked(
        tm.respondTask(formTaskId, {
          cancel_message: "cancel form",
          steer_message: "keep going anyway",
        }),
      );
      assert.deepEqual(state.cancelledForms, [], "bypass form cancel must not cancelForm");
      assert.equal(state.prompts, 0, "bypass form cancel+steer must not prompt");
      assert.equal(state.injectSynthetics, 0);

      // Pending Tier A ticket cancel must fail closed when the model is revoked.
      await expectRevoked(
        tm.respondTask(ticketTaskId, { cancel_message: "close the ticket" }),
      );
      assert.equal(state.prompts, 0, "revoked ticket cancel must not prompt");
      assert.equal(state.injectSynthetics, 0);
      assert.deepEqual(state.cancelledForms, []);

      // Corrupt config also fails closed for every bypass variant.
      fs.writeFileSync(cfgPath, '{"allowed_models": ["broken"', { mode: 0o600 });
      await assert.rejects(
        tm.respondTask(permTaskId, { decision: "reject", steer_message: "steer" }),
        /invalid bridge config/,
      );
      await assert.rejects(
        tm.respondTask(formTaskId, { cancel_message: "cancel", steer_message: "steer" }),
        /invalid bridge config/,
      );
      await assert.rejects(
        tm.respondTask(ticketTaskId, { cancel_message: "close ticket" }),
        /invalid bridge config/,
      );
      assert.deepEqual(state.replyPermissions, []);
      assert.deepEqual(state.cancelledForms, []);
      assert.equal(state.prompts, 0);
      assert.equal(state.injectSynthetics, 0);
    } finally {
      await tm.shutdown().catch(() => {});
    }
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmDir(tmpDir);
  }
});

test("BLOCKER1 production shim daemon with PLUGIN_DATA + XDG_CONFIG_HOME advertises and live-loads ~/.config/opencode-offload/config.json", async () => {
  const { formatConfigPathLabel, writeBridgeConfig } = await import(
    "../../../src/bridge/state-dir.ts"
  );
  const pluginData = mkTmp("oc-m32-plugin-data-");
  const xdgConfigHome = mkTmp("oc-m32-xdg-config-");
  const xdgStateHome = mkTmp("oc-m32-xdg-state-");
  const workspace = mkTmp("oc-m32-ws-");
  let client = null;
  try {
    const workspaceReal = initGitRepo(workspace);
    client = spawnShim(srcEntry, {
      cwd: workspaceReal,
      extraEnv: {
        PLUGIN_DATA: pluginData,
        XDG_CONFIG_HOME: xdgConfigHome,
        XDG_STATE_HOME: xdgStateHome,
        OPENCODE_OFFLOAD_STATE_DIR: undefined,
      },
    });
    const expectedConfigPath = path.resolve(
      xdgConfigHome,
      "opencode-offload",
      "config.json",
    );
    const expectedConfigLabel = formatConfigPathLabel(expectedConfigPath);
    const pluginDataConfigPath = path.resolve(pluginData, "config.json");
    const pluginDataConfigLabel = formatConfigPathLabel(pluginDataConfigPath);

    // (a) Unconfigured: configured:false and config_path advertises the XDG
    // config path, NOT PLUGIN_DATA/config.json.
    const statusBefore = await client.callTool("opencode_status", {});
    assert.equal(statusBefore.payload.configured, false);
    assert.equal(statusBefore.payload.config_path, expectedConfigLabel);
    assert.notEqual(statusBefore.payload.config_path, pluginDataConfigLabel);
    assert.match(String(statusBefore.payload.setup_hint ?? ""), /opencode-offload-configure/);
    const modelsBefore = await client.callTool("opencode_models", { refresh: true });
    assert.equal(modelsBefore.payload.configured, false);
    assert.equal(modelsBefore.payload.config_path, expectedConfigLabel);
    assert.notEqual(modelsBefore.payload.config_path, pluginDataConfigLabel);

    // (b) Writing allowed_models + routing_instructions to the XDG config path
    // takes effect immediately on the running daemon (no restart).
    writeBridgeConfig(expectedConfigPath, {
      allowed_models: ["mock-provider/mock-model#low"],
      routing_instructions: "Route mock work to mock-provider/mock-model#low.",
    });
    const statusAfter = await client.callTool("opencode_status", {});
    assert.equal(statusAfter.payload.configured, true);
    assert.equal(statusAfter.payload.config_path, expectedConfigLabel);
    assert.equal(statusAfter.payload.daemon_pid, statusBefore.payload.daemon_pid);
    assert.deepEqual(statusAfter.payload.allowed_models, ["mock-provider/mock-model#low"]);
    assert.match(String(statusAfter.payload.routing_instructions ?? ""), /mock-provider\/mock-model/);
    assert.equal(statusAfter.payload.setup_hint, undefined);

    const modelsAfter = await client.callTool("opencode_models", { refresh: true });
    assert.equal(modelsAfter.payload.configured, true);
    assert.equal(modelsAfter.payload.config_path, expectedConfigLabel);
    assert.equal(modelsAfter.payload.filtered_by_allowlist, true);
    assert.deepEqual(modelsAfter.payload.allowed_models, ["mock-provider/mock-model#low"]);
    assert.match(String(modelsAfter.payload.routing_instructions ?? ""), /mock-provider\/mock-model/);

    // opencode_start rejects a disallowed model fail-closed.
    const startRes = await client.request("tools/call", {
      name: "opencode_start",
      arguments: {
        goal: "disallowed model probe",
        isolation: "readonly",
        workspace: workspaceReal,
        model: "other-provider/other-model",
        task_id: "ocm32xdgdisallowed",
      },
    });
    assert.equal(startRes.error, undefined, `disallowed start must be a tool error, not JSON-RPC error: ${JSON.stringify(startRes)}`);
    assert.equal(startRes.result?.isError, true, `disallowed start must set result.isError: ${JSON.stringify(startRes)}`);
    const startText = String(startRes.result?.content?.[0]?.text ?? "");
    assert.match(startText, /not allowed by allowed_models/);
    assert.match(startText, /opencode-offload-configure/);
  } finally {
    if (client) await client.close().catch(() => {});
    await shutdownDaemon(pluginData).catch(() => {});
    rmDir(pluginData);
    rmDir(xdgConfigHome);
    rmDir(xdgStateHome);
    rmDir(workspace);
  }
});

test("cleanup: zero leaked /tmp/oc-m32-* directories and zero surviving daemon PIDs", async () => {
  // Give any async daemon-shutdown stragglers a beat, then assert.
  await sleep(250);
  if (isolatedConfigHome) {
    rmDir(isolatedConfigHome);
    isolatedConfigHome = null;
  }
  const leaked = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("oc-m32-"));
  assert.deepEqual(leaked, [], `leaked temp dirs: ${leaked.join(", ")}`);
  assert.deepEqual(createdDirs, [], "all tracked temp dirs must have been removed");
  const survivors = [...spawnedDaemonPids].filter((pid) => pid !== process.pid && isAlive(pid));
  assert.deepEqual(survivors, [], `surviving daemon PIDs spawned by this test: ${survivors.join(", ")}`);
  assert.ok(spawnedDaemonPids.size > 0, "teardown check must have tracked at least one daemon PID");
});
