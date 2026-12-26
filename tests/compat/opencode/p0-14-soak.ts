import assert from "node:assert/strict";
import { execFile as execFileCb, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { redactSecrets, scrubbedEnv } from "../../../src/bridge/env.ts";
import {
  RAW_RUNS_DIR,
  REPO_ROOT,
  apiRequest,
  closeAgent,
  writeRawRunLog,
  writeSanitizedFixture,
} from "../lib/opencode-client.ts";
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
const MODEL_SLUG = resolveCompatTestModel("SOAK_MODEL");
const CONV_A = "conv-soak-A";
const CONV_B = "conv-soak-B";
const CONV_PROBE = "conv-soak-probe";
const CONV_COMPANION = "conv-soak-companion";

/* ------------------------------------------------------------------ args */

interface SoakConfig {
  smoke: boolean;
  writeFixtureFlag: boolean;
  durationMinutes: number;
  phase1Sec: number;
  phase2Sec: number;
  maxWallSeconds: number;
  maxIdleSeconds: number;
  mainEscalationTtlSeconds: number;
  companionEscalationTtlSeconds: number;
}

function parseDurationMinutes(argv: string[]): number {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--duration-minutes") {
      const raw = argv[i + 1] ?? "";
      const n = Number.parseFloat(raw);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--duration-minutes requires a positive number, got "${raw}"`);
      }
      return n;
    }
    if (arg.startsWith("--duration-minutes=")) {
      const n = Number.parseFloat(arg.slice("--duration-minutes=".length));
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--duration-minutes requires a positive number, got "${arg}"`);
      }
      return n;
    }
  }
  const envRaw = process.env.P0_14_DURATION_MINUTES?.trim();
  if (envRaw) {
    const n = Number.parseFloat(envRaw);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`P0_14_DURATION_MINUTES must be positive, got "${envRaw}"`);
    }
    return n;
  }
  return 35;
}

function parseConfig(argv: string[]): SoakConfig {
  const smoke = argv.includes("--smoke");
  const writeFixtureFlag = argv.includes("--write-fixture");
  const durationMinutes = parseDurationMinutes(argv);
  if (smoke) {
    return {
      smoke,
      writeFixtureFlag,
      // Effective sleep-only duration (12 s + 12 s); --duration-minutes is a
      // full-mode parameter and does not rescale smoke timings. 12 s each is
      // long enough for the background-shell state machine to empty
      // /api/session/active while /api/shell stays "running".
      durationMinutes: Math.round(((12 + 12) / 60) * 100) / 100,
      phase1Sec: 12,
      phase2Sec: 12,
      maxWallSeconds: 900,
      maxIdleSeconds: 60,
      mainEscalationTtlSeconds: 600,
      companionEscalationTtlSeconds: 5,
    };
  }
  // Full mode: 1080 s (18 min, > 15 min max_idle_seconds 900) + 960 s
  // (16 min, > 5 min undici cliff) of shell sleep = 34 min of pure soak,
  // plus model/restart overhead, targeting ~35-36 min wall time at the
  // default --duration-minutes 35. Other durations scale linearly.
  const factor = durationMinutes / 35;
  const phase1Sec = Math.max(5, Math.round(1080 * factor));
  const phase2Sec = Math.max(5, Math.round(960 * factor));
  const isDefaultFull = durationMinutes >= 31;
  return {
    smoke,
    writeFixtureFlag,
    durationMinutes,
    phase1Sec,
    phase2Sec,
    maxWallSeconds: 3600,
    maxIdleSeconds: isDefaultFull ? 900 : Math.max(60, Math.round(durationMinutes * 60 * 0.45)),
    mainEscalationTtlSeconds: 1800,
    companionEscalationTtlSeconds: 5,
  };
}

/* ------------------------------------------------------------- utilities */

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Deep-sanitize for stdout/fixture output: secrets + host path tokens. */
function makeSanitizer(extraPaths: string[]): <T>(val: T) => T {
  const home = os.homedir();
  const replacements: Array<[string, string]> = [
    [REPO_ROOT, "<REPO_ROOT>"],
    ...extraPaths.filter(Boolean).map((p) => [p, "<ISOLATED_STATE_DIR>"] as [string, string]),
    ...(home ? [[home, "<HOME>"] as [string, string]] : []),
  ];
  const walk = (val: unknown, seen: WeakSet<object>): unknown => {
    if (typeof val === "string") {
      let out = val;
      for (const [raw, token] of replacements) {
        if (raw) {
          out = out.split(raw).join(token);
        }
      }
      return out;
    }
    if (val === null || typeof val !== "object") {
      return val;
    }
    if (seen.has(val)) {
      return "[Circular]";
    }
    seen.add(val);
    try {
      const redacted = redactSecrets(val, { replaceHome: true });
      if (Array.isArray(redacted)) {
        return redacted.map((item) => walk(item, seen));
      }
      if (redacted instanceof Error) {
        return { name: redacted.name, message: walk(redacted.message, seen) };
      }
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(redacted as Record<string, unknown>)) {
        out[key] = walk(child, seen);
      }
      return out;
    } finally {
      seen.delete(val);
    }
  };
  return <T>(val: T): T => walk(val, new WeakSet<object>()) as T;
}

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

/** Stdio MCP shim client (conventions copied from m1-1-daemon-e2e.ts). */
class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly stderrLines: string[] = [];
  private nextId = 1;
  readonly pid: number | undefined;
  exited = false;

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
      this.exited = true;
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

  stderrText(): string {
    return this.stderrLines.join("\n");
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
      clientInfo: { name: "p0-14-soak", version: "0.1.0" },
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
      return { _raw_text: text };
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
    if (this.exited) {
      return;
    }
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => this.child.once("exit", () => resolve(true))),
      sleepMs(3_000).then(() => false),
    ]);
    if (!exited && !this.exited) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const exited2 = await Promise.race([
        new Promise<boolean>((resolve) => this.child.once("exit", () => resolve(true))),
        sleepMs(2_000).then(() => false),
      ]);
      if (!exited2 && !this.exited) {
        this.kill("SIGKILL");
        await sleepMs(500);
      }
    }
  }
}

function readDaemonPid(stateDir: string): number {
  const lock = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.lock"), "utf8")) as { pid: number };
  return lock.pid;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/).filter(Boolean)[0];
    if (state === "Z" || state === "X") {
      return false;
    }
  } catch {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await sleepMs(200);
  }
  return !isPidAlive(pid);
}

async function runGitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, env: scrubbedEnv(), encoding: "utf8" });
  return stdout;
}

async function runHook(
  scriptName: string,
  stdin: Record<string, unknown>,
  stateDir: string,
): Promise<Record<string, unknown>> {
  const scriptPath = path.join(PLUGIN_ROOT, "scripts", scriptName);
  const env = { ...scrubbedEnv({ OPENCODE_OFFLOAD_STATE_DIR: stateDir }) };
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

function countInjections(hookOut: Record<string, unknown>): number {
  return Array.isArray(hookOut.injectSteps) ? hookOut.injectSteps.length : 0;
}

function readStatusEntry(stateDir: string, taskId: string): Record<string, unknown> | null {
  try {
    const sj = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
      tasks?: Array<Record<string, unknown>>;
    };
    return (sj.tasks ?? []).find((t) => t.task_id === taskId) ?? null;
  } catch {
    return null;
  }
}

async function pollStatusUntil(
  shim: StdioMcpClient,
  taskId: string,
  wanted: string[],
  timeoutMs: number,
  intervalMs = 1000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    last = await shim.callTool("opencode_status", { task_id: taskId }, 60_000).catch(() => last);
    if (wanted.includes(String(last.status))) {
      return last;
    }
    await sleepMs(intervalMs);
  }
  throw new Error(`Timed out waiting for status in ${wanted.join("|")}; last=${JSON.stringify(last).slice(0, 1000)}`);
}

async function waitForFileContains(
  filePath: string,
  needle: string,
  timeoutMs: number,
  intervalMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.readFileSync(filePath, "utf8").includes(needle)) {
        return true;
      }
    } catch {
      // not written yet
    }
    await sleepMs(intervalMs);
  }
  return false;
}

/* ------------------------------------------------- direct REST observer */

/** One reconciliation snapshot via direct OpenCode REST (D-2 path). */
async function restSnapshot(
  sessionId: string,
  workdir: string,
): Promise<{
  pending_permissions: number;
  pending_forms: number;
  messages: number;
  session_active: boolean;
  session_in_active: boolean;
  running_shells: number;
  errors: string[];
}> {
  const errors: string[] = [];
  let pendingPermissions = 0;
  let pendingForms = 0;
  let messages = 0;
  let sessionInActive = false;
  let runningShells = 0;
  try {
    const res = await apiRequest<{ data?: unknown[] }>("GET", `/api/session/${encodeURIComponent(sessionId)}/permission`);
    pendingPermissions = Array.isArray(res.data?.data) ? res.data.data.length : 0;
  } catch (err) {
    errors.push(String(err));
  }
  try {
    const res = await apiRequest<{ data?: unknown[] }>("GET", `/api/session/${encodeURIComponent(sessionId)}/form`);
    pendingForms = Array.isArray(res.data?.data) ? res.data.data.length : 0;
  } catch (err) {
    errors.push(String(err));
  }
  try {
    const res = await apiRequest<{ data?: unknown[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
    );
    messages = Array.isArray(res.data?.data) ? res.data.data.length : 0;
  } catch (err) {
    errors.push(String(err));
  }
  try {
    const res = await apiRequest<{ data?: Record<string, unknown> }>("GET", "/api/session/active");
    const active = res.data?.data ?? {};
    sessionInActive = sessionId in active;
  } catch (err) {
    errors.push(String(err));
  }
  try {
    const res = await apiRequest<{ data?: Array<{ status?: string }> }>(
      "GET",
      `/api/shell?location[directory]=${encodeURIComponent(workdir)}`,
      { directory: workdir },
    );
    const list = Array.isArray(res.data?.data) ? res.data.data : [];
    runningShells = list.filter((j) => j.status === "running").length;
  } catch (err) {
    errors.push(String(err));
  }
  return {
    pending_permissions: pendingPermissions,
    pending_forms: pendingForms,
    messages,
    session_active: sessionInActive,
    session_in_active: sessionInActive,
    running_shells: runningShells,
    errors,
  };
}

interface ObserverStats {
  label: string;
  polls: number;
  active_empty_polls: number;
  shell_running_polls: number;
  active_empty_while_shell_running_polls: number;
  budget_exceeded_polls: number;
  errors: number;
  und_err_errors: number;
}

interface Observer {
  stop: () => ObserverStats;
  stats: ObserverStats;
}

/** Polls /api/session/active + /api/shell + daemon status.json in background. */
function startObserver(opts: {
  label: string;
  sessionId: string;
  workdir: string;
  stateDir: string;
  taskId: string;
  intervalMs: number;
}): Observer {
  const stats: ObserverStats = {
    label: opts.label,
    polls: 0,
    active_empty_polls: 0,
    shell_running_polls: 0,
    active_empty_while_shell_running_polls: 0,
    budget_exceeded_polls: 0,
    errors: 0,
    und_err_errors: 0,
  };
  let stopped = false;
  const loop = async (): Promise<void> => {
    while (!stopped) {
      stats.polls += 1;
      try {
        const snap = await restSnapshot(opts.sessionId, opts.workdir);
        if (snap.errors.length > 0) {
          stats.errors += snap.errors.length;
          for (const e of snap.errors) {
            if (e.includes("UND_ERR_BODY_TIMEOUT") || e.includes("UND_ERR_HEADERS_TIMEOUT")) {
              stats.und_err_errors += 1;
            }
          }
        } else {
          if (!snap.session_in_active) {
            stats.active_empty_polls += 1;
          }
          if (snap.running_shells > 0) {
            stats.shell_running_polls += 1;
          }
          if (!snap.session_in_active && snap.running_shells > 0) {
            stats.active_empty_while_shell_running_polls += 1;
          }
        }
      } catch (err) {
        stats.errors += 1;
        const msg = String(err);
        if (msg.includes("UND_ERR_BODY_TIMEOUT") || msg.includes("UND_ERR_HEADERS_TIMEOUT")) {
          stats.und_err_errors += 1;
        }
      }
      try {
        const entry = readStatusEntry(opts.stateDir, opts.taskId);
        if (entry && String(entry.status) === "budget_exceeded") {
          stats.budget_exceeded_polls += 1;
        }
      } catch {
        // status.json is best-effort telemetry for the observer
      }
      await sleepMs(opts.intervalMs);
    }
  };
  void loop();
  return {
    stats,
    stop: () => {
      stopped = true;
      return stats;
    },
  };
}

/* ------------------------------------------------------------------ main */

async function main(): Promise<number> {
  const cfg = parseConfig(process.argv.slice(2));
  const startedAtMs = Date.now();
  const stateDir = makeIsolatedStateDir("oc-p014-");
  assert.ok(
    path.resolve(stateDir).startsWith(path.resolve(os.tmpdir())),
    `isolated state dir must be under os.tmpdir(): ${stateDir}`,
  );
  const sanitize = makeSanitizer([stateDir]);
  const log = (step: string, data: Record<string, unknown> = {}): void => {
    const line = sanitize({
      ts: new Date().toISOString(),
      elapsed_ms: Date.now() - startedAtMs,
      step,
      mode: cfg.smoke ? "smoke" : "full",
      ...data,
    });
    process.stdout.write(`${JSON.stringify(line)}\n`);
  };

  const runSuffix = Date.now().toString(36).slice(-6);
  const mainTaskId = `oc-p014${runSuffix}`;
  const companionTaskId = `oc-p014ttl${runSuffix}`;

  const summary: Record<string, unknown> = {
    probe: "P0-14",
    mode: cfg.smoke ? "smoke" : "full",
    write_fixture: cfg.writeFixtureFlag || !cfg.smoke,
    started_at: new Date(startedAtMs).toISOString(),
    duration_minutes_target: cfg.durationMinutes,
    phase1_sleep_seconds: cfg.phase1Sec,
    phase2_sleep_seconds: cfg.phase2Sec,
    model: MODEL_SLUG,
    budgets: {
      max_wall_seconds: cfg.maxWallSeconds,
      max_idle_seconds: cfg.maxIdleSeconds,
      escalation_ttl_seconds: cfg.mainEscalationTtlSeconds,
      companion_escalation_ttl_seconds: cfg.companionEscalationTtlSeconds,
    },
    allow_shell: false,
    task_id: mainTaskId,
    companion_task_id: companionTaskId,
    verdict: "pending",
    daemon: {} as Record<string, unknown>,
  };

  const shims: StdioMcpClient[] = [];
  const track = (s: StdioMcpClient): StdioMcpClient => {
    shims.push(s);
    return s;
  };

  let artDir = "";
  let shimA: StdioMcpClient | null = null;
  let shimB: StdioMcpClient | null = null;
  let sessionId = "";
  let workdir = "";
  let branchName = "";
  let eventsPath = "";
  let mainCleaned = false;
  let companionCleaned = false;
  let completedPayload: Record<string, unknown> | null = null;
  let zeroShimsConnected = false;
  const observers: Observer[] = [];
  let failure: unknown = null;

  const writeSummaries = (): void => {
    summary.ended_at = new Date().toISOString();
    summary.elapsed_ms = Date.now() - startedAtMs;
    summary.fixture_written = cfg.writeFixtureFlag || !cfg.smoke;
    const sanitized = sanitize(summary);
    const serialized = JSON.stringify(sanitized);
    const home = os.homedir();
    assert.ok(!home || !serialized.includes(home), "sanitized summary still contains raw home path");
    assert.ok(!serialized.includes(REPO_ROOT), "sanitized summary still contains raw repo root");
    assert.ok(!serialized.includes(stateDir), "sanitized summary still contains raw isolated state dir");
    assert.ok(!serialized.includes("UND_ERR_BODY_TIMEOUT") || summary.verdict === "fail", "und_err leak in summary");
    // Always: raw (secret-scrubbed) run log under .ai/phase0/runs/.
    fs.mkdirSync(RAW_RUNS_DIR, { recursive: true });
    writeRawRunLog("p0-14-soak-run.json", sanitized);
    log("summary_written", { path: path.join(RAW_RUNS_DIR, "p0-14-soak-run.json") });
    // Tracked fixture only in full mode or with --write-fixture.
    if (cfg.writeFixtureFlag || !cfg.smoke) {
      const fixturePath = writeSanitizedFixture("p0-14-soak-summary.json", sanitized);
      log("fixture_written", { path: fixturePath });
    }
  };

  try {
    log("soak_start", {
      phase1_sec: cfg.phase1Sec,
      phase2_sec: cfg.phase2Sec,
      max_idle_seconds: cfg.maxIdleSeconds,
      max_wall_seconds: cfg.maxWallSeconds,
      state_dir: stateDir,
    });

    /* ---- Shim A + daemon boot -------------------------------------- */
    shimA = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: CONV_A }));
    await shimA.init();
    const bootStatus = await shimA.callTool("opencode_status", {});
    const daemonPidBefore = Number(bootStatus.daemon_pid);
    assert.ok(daemonPidBefore > 0, `daemon_pid missing at boot: ${JSON.stringify(bootStatus)}`);
    assert.equal(readDaemonPid(stateDir), daemonPidBefore);
    (summary.daemon as Record<string, unknown>).initial_pid = daemonPidBefore;
    log("daemon_booted", { daemon_pid: daemonPidBefore });

    const goal = [
      "You are the soak worker. Follow these steps EXACTLY in order, sequentially, with no other shell commands and no parallel tool calls:",
      `Step A: Call the \`shell\` tool with \`background: true\` to run \`sleep ${cfg.phase1Sec} && echo PHASE1_OK > phase1.txt\`. As soon as the background shell starts, DO NOT poll, DO NOT read \`phase1.txt\`, and DO NOT run Step B yet — STOP your turn immediately and wait for OpenCode's automatic background-shell completion notification.`,
      `Step B: ONLY AFTER OpenCode delivers the completion notification for Step A's background shell, call the \`shell\` tool with \`background: true\` to run \`sleep ${cfg.phase2Sec} && echo PHASE2_OK > phase2.txt\`. Again, as soon as the background shell starts, STOP your turn immediately and wait for its completion notification.`,
      "Final step: Only after Step B's background shell finishes, reply with a concise final summary (under 500 characters) stating PHASE1_OK and PHASE2_OK. Do not run any other shell commands.",
    ].join("\n");

    const started = await shimA.callTool("opencode_start", {
      task_id: mainTaskId,
      isolation: "worktree",
      model: MODEL_SLUG,
      goal,
      allow_shell: false,
      max_wall_seconds: cfg.maxWallSeconds,
      max_idle_seconds: cfg.maxIdleSeconds,
      escalation_ttl_seconds: cfg.mainEscalationTtlSeconds,
    });
    assert.equal(String(started.task_id ?? ""), mainTaskId, `main task start failed: ${JSON.stringify(started).slice(0, 1000)}`);
    sessionId = String(started.session_id ?? "");
    workdir = String(started.working_dir ?? "");
    assert.ok(sessionId, `session_id missing: ${JSON.stringify(started)}`);
    assert.ok(workdir, `working_dir missing: ${JSON.stringify(started)}`);
    const startedArtifacts = started.artifacts as { events_path?: string } | undefined;
    eventsPath =
      startedArtifacts?.events_path ||
      path.join(REPO_ROOT, ".ai", "opencode-offload", "tasks", mainTaskId, "events.jsonl");
    summary.session_id = sessionId;
    summary.working_dir = workdir;
    log("task_started", { task_id: mainTaskId, session_id: sessionId, working_dir: workdir });

    /* ---- Phase 1: Step A escalation -> approve once -> long shell -- */
    const escalationTimeoutMs = cfg.smoke ? 180_000 : 900_000;
    const escA = await pollStatusUntil(shimA, mainTaskId, ["needs_permission", "needs_input"], escalationTimeoutMs, cfg.smoke ? 1000 : 3000);
    assert.ok(
      Number(escA.pending_escalation_count ?? 0) > 0,
      `expected pending escalation for Step A: ${JSON.stringify(escA)}`,
    );
    log("phase1_escalated", { status: escA.status, pending: escA.pending_escalation_count });

    const phase1ReplyTimeoutMs = (cfg.phase1Sec + (cfg.smoke ? 180 : 600)) * 1000;
    const phase1ReplyPromise = shimA.callTool(
      "opencode_reply_await",
      { task_id: mainTaskId, decision: "once" },
      phase1ReplyTimeoutMs,
    );
    // Avoid an unhandled rejection if the shim is killed later on a slow path.
    phase1ReplyPromise.catch(() => undefined);

    const observer1 = startObserver({
      label: "phase1",
      sessionId,
      workdir,
      stateDir,
      taskId: mainTaskId,
      intervalMs: cfg.smoke ? 500 : 15_000,
    });
    observers.push(observer1);
    const stepBWake = await phase1ReplyPromise;
    const phase1Obs = observer1.stop();
    summary.phase1_observation = { ...phase1Obs };
    log("phase1_observer_done", { ...phase1Obs });
    assert.equal(phase1Obs.budget_exceeded_polls, 0, "max_idle_seconds must stay paused (no budget_exceeded) during Phase 1 shell");
    // Both modes: the model explicitly starts a background shell and stops
    // its turn, so the session goes idle (absent from /api/session/active)
    // while the shell keeps running (P0-11 pattern). --smoke uses the exact
    // same background-shell state machine (12 s sleeps), so this is asserted
    // in smoke AND full mode.
    assert.ok(
      phase1Obs.active_empty_while_shell_running_polls > 0,
      `must empirically observe /api/session/active empty while /api/shell running: ${JSON.stringify(phase1Obs)}`,
    );
    assert.ok(
      ["needs_permission", "needs_input"].includes(String(stepBWake.status)),
      `expected Step B escalation wake after Phase 1, got status=${String(stepBWake.status)}: ${JSON.stringify(stepBWake).slice(0, 1500)}`,
    );
    assert.ok(
      Number(stepBWake.pending_escalation_count ?? 0) > 0,
      `expected pending Step B escalation: ${JSON.stringify(stepBWake).slice(0, 1000)}`,
    );
    // Deterministic barrier: Step A canary must be on disk before Step B is
    // treated as parked (guards against shell auto-backgrounding races).
    const phase1FileOk = await waitForFileContains(
      path.join(workdir, "phase1.txt"),
      "PHASE1_OK",
      cfg.smoke ? 60_000 : (cfg.phase1Sec + 600) * 1000,
      cfg.smoke ? 500 : 10_000,
    );
    assert.ok(phase1FileOk, "phase1.txt with PHASE1_OK never appeared in the worktree");
    summary.phase1_canary = "PHASE1_OK";
    log("phase1_barrier", { status: stepBWake.status, phase1_txt: true });

    /* ---- Phase 2/3: SIGKILL shim A + daemon, restart, reconcile ---- */
    const eventsBeforeKill = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
    const eventsBeforeLines = eventsBeforeKill.split("\n").filter(Boolean);
    const statusBeforeKill = await shimA.callTool("opencode_status", { task_id: mainTaskId }, 60_000);
    const daemonPidPreKill = Number(statusBeforeKill.daemon_pid) || daemonPidBefore;
    summary.before_kill = {
      daemon_pid: daemonPidPreKill,
      status: String(statusBeforeKill.status),
      pending_escalation_count: Number(statusBeforeKill.pending_escalation_count ?? 0),
      events_lines: eventsBeforeLines.length,
    };
    log("pre_kill_snapshot", { daemon_pid: daemonPidPreKill, events_lines: eventsBeforeLines.length });

    shimA.kill("SIGKILL");
    await sleepMs(1000);
    assert.ok(shimA.exited, "Shim A must be exited after SIGKILL");
    process.kill(daemonPidPreKill, "SIGKILL");
    await sleepMs(2000);
    const daemonDead = await waitPidDead(daemonPidPreKill, 15_000);
    assert.ok(daemonDead, `daemon ${daemonPidPreKill} must be dead after SIGKILL`);
    log("daemon_killed", { daemon_pid: daemonPidPreKill, shim_a_killed: true });

    // Restart via a probe shim: its first status call spawns the daemon on
    // the SAME isolated state dir; boot must restore + reconcile the task.
    const probe = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: CONV_PROBE }));
    await probe.init();
    const probeList = await probe.callTool("opencode_status", {}, 60_000);
    const daemonPidAfter = Number(probeList.daemon_pid);
    assert.ok(daemonPidAfter > 0 && daemonPidAfter !== daemonPidPreKill, `restarted daemon pid must differ: ${daemonPidAfter} vs ${daemonPidPreKill}`);
    assert.equal(readDaemonPid(stateDir), daemonPidAfter);
    (summary.daemon as Record<string, unknown>).restarted_pid = daemonPidAfter;
    log("daemon_restarted", { old_pid: daemonPidPreKill, new_pid: daemonPidAfter });

    const restored = await pollStatusUntil(
      probe,
      mainTaskId,
      ["needs_permission", "needs_input", "running"],
      cfg.smoke ? 60_000 : 300_000,
      cfg.smoke ? 1000 : 3000,
    );
    const eventsAfterRestart = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
    const eventsAfterLines = eventsAfterRestart.split("\n").filter(Boolean);
    const lostLines = eventsBeforeLines.filter((line) => !eventsAfterRestart.includes(line));
    assert.equal(lostLines.length, 0, `zero lost events across daemon SIGKILL restart; lost=${lostLines.length}`);
    const restAfterRestart = await restSnapshot(sessionId, workdir);
    summary.restart_reconciliation = {
      restored_status: String(restored.status),
      pending_permission_count_rest: restAfterRestart.pending_permissions,
      pending_forms_rest: restAfterRestart.pending_forms,
      messages_rest: restAfterRestart.messages,
      session_in_active_rest: restAfterRestart.session_in_active,
      running_shells_rest: restAfterRestart.running_shells,
      events_before_lines: eventsBeforeLines.length,
      events_after_lines: eventsAfterLines.length,
      lost_event_lines: lostLines.length,
      rest_errors: restAfterRestart.errors.length,
    };
    log("restart_reconciled", {
      ...(summary.restart_reconciliation as Record<string, unknown>),
      restored_status: restored.status,
    });
    assert.ok(
      restAfterRestart.pending_permissions > 0 || String(restored.status).startsWith("needs_"),
      `REST reconciliation must restore the parked Step B permission: ${JSON.stringify(restAfterRestart)} status=${String(restored.status)}`,
    );

    // Probe shim dies -> zero shims connected from here until Shim B.
    probe.kill("SIGKILL");
    await sleepMs(1000);
    assert.ok(probe.exited, "probe shim must be exited (zero-shim window)");

    /* ---- Phase 3a: real PreInvocation hook debounce ---------------- */
    artDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-p014-art-"));
    // Wait for a stable status.json digest (parked Step B must not flap
    // between hook calls, or a digest change would legitimately re-inject).
    {
      const deadline = Date.now() + 60_000;
      let prevDigest = "";
      let stableReads = 0;
      while (Date.now() < deadline) {
        const entry = readStatusEntry(stateDir, mainTaskId);
        const digest = entry ? `${String(entry.status)}:${String(entry.pending_escalation_id ?? "")}` : "";
        if (digest && digest === prevDigest) {
          stableReads += 1;
          if (stableReads >= 2) break;
        } else {
          stableReads = 0;
          prevDigest = digest;
        }
        await sleepMs(cfg.smoke ? 500 : 2000);
      }
      assert.ok(prevDigest, "main task entry must be present and stable in status.json before hook checks");
      log("status_json_stable", { digest: prevDigest });
    }
    const hookBase = {
      workspacePaths: [REPO_ROOT],
      conversationId: CONV_B,
      artifactDirectoryPath: artDir,
      invocationNum: 1,
      initialNumSteps: 50,
    };
    const hook1 = await runHook("pre-invocation.sh", hookBase, stateDir);
    const hook2 = await runHook("pre-invocation.sh", { ...hookBase, invocationNum: 2 }, stateDir);
    // Normal next turn: invocationNum resets to 1 (live agy behavior on every
    // new turn) while initialNumSteps rises 50 -> 55. Must NOT inject.
    const hook3 = await runHook("pre-invocation.sh", { ...hookBase, invocationNum: 1, initialNumSteps: 55 }, stateDir);
    // Simulated /compact: initialNumSteps drops 55 -> 5. Must inject.
    const hook4 = await runHook("pre-invocation.sh", { ...hookBase, invocationNum: 1, initialNumSteps: 5 }, stateDir);
    const hook5 = await runHook("pre-invocation.sh", { ...hookBase, invocationNum: 1, initialNumSteps: 8 }, stateDir);
    const hookCounts = [
      countInjections(hook1),
      countInjections(hook2),
      countInjections(hook3),
      countInjections(hook4),
      countInjections(hook5),
    ];
    summary.preinvocation = {
      counts: hookCounts,
      initial: hookCounts[0],
      repeat: hookCounts[1],
      normal_next_turn: hookCounts[2],
      after_compact_reset: hookCounts[3],
      repeat_after_compact: hookCounts[4],
    };
    log("preinvocation_checked", { counts: hookCounts });
    assert.deepEqual(hookCounts, [1, 0, 0, 1, 0], `PreInvocation debounce must be [1,0,0,1,0], got ${JSON.stringify(hookCounts)}`);
    assert.deepEqual(hook2, {}, `PreInvocation repeat must emit {}: ${JSON.stringify(hook2)}`);
    assert.deepEqual(hook3, {}, `PreInvocation normal next turn must emit {}: ${JSON.stringify(hook3)}`);
    assert.deepEqual(hook5, {}, `PreInvocation post-compact repeat must emit {}: ${JSON.stringify(hook5)}`);

    /* ---- Phase 3b: autonomous companion TTL with 0 shims ----------- */
    const shimC = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: CONV_COMPANION }));
    await shimC.init();
    await shimC.callTool("opencode_start", {
      task_id: companionTaskId,
      isolation: "worktree",
      model: MODEL_SLUG,
      goal: "Run shell command 'cat P014_TTL_MARKER.txt' and reply with its output.",
      allow_shell: false,
      max_wall_seconds: 900,
      max_idle_seconds: cfg.maxIdleSeconds,
      escalation_ttl_seconds: cfg.companionEscalationTtlSeconds,
    });
    const companionEsc = await pollStatusUntil(
      shimC,
      companionTaskId,
      ["needs_permission", "needs_input"],
      180_000,
      500,
    );
    assert.ok(Number(companionEsc.pending_escalation_count ?? 0) > 0, `companion must escalate: ${JSON.stringify(companionEsc)}`);
    const companionEventsPath = path.join(
      REPO_ROOT,
      ".ai",
      "opencode-offload",
      "tasks",
      companionTaskId,
      "events.jsonl",
    );
    shimC.kill("SIGKILL");
    await sleepMs(1000);
    assert.ok(shimC.exited, "companion shim must be exited before TTL wait (zero shims)");
    // Shim B has not been spawned yet and A/probe/C are all dead.
    zeroShimsConnected = shims.every((s) => s.exited);
    assert.ok(zeroShimsConnected, "0 shims must be connected during the companion TTL wait");
    let ttlExpiredSeen = false;
    const ttlDeadline = Date.now() + 90_000;
    while (Date.now() < ttlDeadline) {
      if (fs.existsSync(companionEventsPath) && fs.readFileSync(companionEventsPath, "utf8").includes("escalation.ttl_expired")) {
        ttlExpiredSeen = true;
        break;
      }
      await sleepMs(1000);
    }
    assert.ok(ttlExpiredSeen, "daemon must fire escalation.ttl_expired autonomously with 0 shims connected");
    assert.ok(isPidAlive(daemonPidAfter), "daemon must survive companion TTL expiry");
    summary.companion_ttl = {
      task_id: companionTaskId,
      ttl_seconds: cfg.companionEscalationTtlSeconds,
      ttl_expired_with_zero_shims: zeroShimsConnected,
      companion_shim_exited_before_expiry: shimC.exited,
      daemon_pid_still_alive: isPidAlive(daemonPidAfter),
    };
    log("companion_ttl_expired", { task_id: companionTaskId });

    const shimC2 = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: CONV_COMPANION }));
    await shimC2.init();
    const companionAfter = await shimC2.callTool("opencode_status", { task_id: companionTaskId }, 60_000);
    assert.ok(
      !["needs_permission", "needs_input"].includes(String(companionAfter.status)),
      `expired companion escalation must clear waiting status: ${JSON.stringify(companionAfter)}`,
    );
    await shimC2.callToolRaw("opencode_cancel", { task_id: companionTaskId, cleanup_worktree: true }, 60_000);
    await shimC2.callToolRaw("opencode_cleanup", { task_id: companionTaskId, delete_branch: true }, 60_000);
    companionCleaned = true;
    await shimC2.kill("SIGKILL");
    await sleepMs(500);
    log("companion_cleaned", { task_id: companionTaskId, status_after_expiry: String(companionAfter.status) });

    /* ---- Phase 3c: Shim B attach + Phase 4 continuous await -------- */
    shimB = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: CONV_B }));
    await shimB.init();
    const attached = await shimB.callTool("opencode_attach", { task_id: mainTaskId }, 120_000);
    const attachEvents = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
    assert.ok(attachEvents.includes("task.attached"), `audited takeover event missing: ${attachEvents.slice(-1500)}`);
    assert.ok(attachEvents.includes(CONV_A) && attachEvents.includes(CONV_B), "attach event must record previous and new owner");
    assert.equal(String(attached.previous_owner_conversation_id ?? ""), CONV_A, `attach previous owner must be ${CONV_A}: ${JSON.stringify(attached).slice(0, 1000)}`);
    assert.equal(String(attached.owner_conversation_id ?? attached.conversation_id ?? ""), CONV_B, `attach new owner must be ${CONV_B}`);
    assert.ok(
      Array.isArray(attached.pending_escalations) && (attached.pending_escalations as unknown[]).length > 0,
      `attach must reconcile pending Step B escalation: ${JSON.stringify(attached).slice(0, 1000)}`,
    );
    summary.attach = {
      previous_owner_conversation_id: CONV_A,
      owner_conversation_id: CONV_B,
      pending_escalations: (attached.pending_escalations as unknown[]).length,
      audited: true,
    };
    log("attached_takeover", { previous: CONV_A, owner: CONV_B });

    const observer2 = startObserver({
      label: "phase4",
      sessionId,
      workdir,
      stateDir,
      taskId: mainTaskId,
      intervalMs: cfg.smoke ? 500 : 15_000,
    });
    observers.push(observer2);
    const phase2ReplyTimeoutMs = (cfg.phase2Sec + (cfg.smoke ? 300 : 900)) * 1000;
    completedPayload = await shimB.callTool(
      "opencode_reply_await",
      { task_id: mainTaskId, decision: "once" },
      phase2ReplyTimeoutMs,
    );
    const phase4Obs = observer2.stop();
    summary.phase4_observation = { ...phase4Obs };
    log("phase4_observer_done", { ...phase4Obs });
    assert.equal(phase4Obs.budget_exceeded_polls, 0, "no budget_exceeded during Phase 4 long wait");
    assert.equal(
      String(completedPayload.status),
      "completed",
      `expected completed after single continuous reply_await, got ${JSON.stringify(completedPayload).slice(0, 2000)}`,
    );

    const doneGit = completedPayload.git as { branch?: string; changed_files?: string[] } | undefined;
    branchName = doneGit?.branch ?? "";
    assert.ok(doneGit?.changed_files?.includes("phase1.txt"), `changed_files must include phase1.txt: ${JSON.stringify(doneGit)}`);
    assert.ok(doneGit?.changed_files?.includes("phase2.txt"), `changed_files must include phase2.txt: ${JSON.stringify(doneGit)}`);
    const phase2FileOk = await waitForFileContains(path.join(workdir, "phase2.txt"), "PHASE2_OK", 30_000, 500);
    assert.ok(phase2FileOk, "phase2.txt with PHASE2_OK never appeared in the worktree");
    summary.phase2_canary = "PHASE2_OK";

    /* ---- Receipt / output assertions ------------------------------- */
    const summaryText = String(completedPayload.summary ?? "");
    assert.ok(summaryText.length <= 600, `receipt summary must be <=600 chars, got ${summaryText.length}`);
    const receiptRes = await shimB.callTool("opencode_read_artifact", {
      task_id: mainTaskId,
      kind: "receipt",
      offset: 0,
      limit: 64_000,
    });
    const receiptText = String(receiptRes.content ?? "");
    const receipt = JSON.parse(receiptText) as Record<string, unknown>;
    assert.equal(String(receipt.status), "completed");
    assert.ok(String(receipt.summary ?? "").length <= 600, "persisted receipt summary must be <=600 chars");
    const outputRes = await shimB.callTool("opencode_read_artifact", {
      task_id: mainTaskId,
      kind: "output",
      offset: 0,
      limit: 64_000,
    });
    const outputText = String(outputRes.content ?? "");
    assert.ok(outputText.trim().length > 0, "output.md must be readable and non-empty");
    assert.equal(outputRes.truncated, false, "output.md read at 64k limit must be untruncated");
    assert.equal(Number(outputRes.total_length), outputText.length, "output.md must be fully readable (total_length == content length)");

    const compactReceipt = {
      task_id: String(receipt.task_id ?? mainTaskId),
      status: String(receipt.status),
      summary: String(receipt.summary ?? ""),
    };
    const compactBytes = Buffer.byteLength(JSON.stringify(compactReceipt), "utf8");
    const compactEstTokens = Math.ceil(JSON.stringify(compactReceipt).length / 4);
    assert.ok(compactEstTokens <= 600, `compact receipt estimate must be <=600 tokens, got ${compactEstTokens}`);
    const fullReceiptBytes = Buffer.byteLength(receiptText, "utf8");

    // Completion gate honored both REST surfaces (post-finalize check).
    const gateSnap = await restSnapshot(sessionId, workdir);
    assert.equal(gateSnap.session_in_active, false, "completion gate: session must be absent from /api/session/active after completion");
    assert.equal(gateSnap.running_shells, 0, "completion gate: no running shells for the worktree after completion");
    assert.equal(gateSnap.pending_permissions, 0, "completion gate: no pending permissions after completion");
    assert.equal(gateSnap.pending_forms, 0, "completion gate: no pending forms after completion");

    // ---- UND_ERR scan across everything we can observe -------------
    const finalEventsText = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
    const companionEventsText = fs.existsSync(companionEventsPath)
      ? fs.readFileSync(companionEventsPath, "utf8")
      : "";
    const scanTexts = [
      finalEventsText,
      companionEventsText,
      receiptText,
      outputText,
      ...shims.map((s) => s.stderrText()),
    ];
    const undBody = scanTexts.filter((t) => t.includes("UND_ERR_BODY_TIMEOUT")).length;
    const undHeaders = scanTexts.filter((t) => t.includes("UND_ERR_HEADERS_TIMEOUT")).length;
    summary.und_err_scan = {
      und_err_body_timeout_texts: undBody,
      und_err_headers_timeout_texts: undHeaders,
      sources: ["main events.jsonl", "companion events.jsonl", "receipt.json", "output.md", "shim stderr"],
      observer_errors: phase1Obs.errors + phase4Obs.errors,
      observer_und_err_errors: phase1Obs.und_err_errors + phase4Obs.und_err_errors,
    };
    assert.equal(undBody + undHeaders, 0, "zero UND_ERR_BODY_TIMEOUT / UND_ERR_HEADERS_TIMEOUT required");
    assert.equal(phase1Obs.und_err_errors + phase4Obs.und_err_errors, 0, "observer must see zero UND_ERR timeouts");

    summary.receipt = {
      status: "completed",
      summary_length: String(receipt.summary ?? "").length,
      compact_receipt_bytes: compactBytes,
      compact_receipt_estimated_tokens: compactEstTokens,
      full_receipt_bytes: fullReceiptBytes,
      full_receipt_estimated_tokens: Math.ceil(fullReceiptBytes / 4),
      output_md_length: Number(outputRes.total_length),
      output_md_truncated: false,
      changed_files: doneGit?.changed_files ?? [],
      branch: branchName,
      duration_ms: typeof receipt.duration_ms === "number" ? receipt.duration_ms : null,
    };
    summary.completion_gate = {
      session_in_active_after: gateSnap.session_in_active,
      running_shells_after: gateSnap.running_shells,
      pending_permissions_after: gateSnap.pending_permissions,
      pending_forms_after: gateSnap.pending_forms,
    };
    log("receipt_checked", { ...(summary.receipt as Record<string, unknown>) });

    /* ---- Cleanup main task ------------------------------------------ */
    const cleaned = await shimB.callTool("opencode_cleanup", { task_id: mainTaskId, delete_branch: true }, 120_000);
    assert.equal(cleaned.cleaned_up, true, `cleanup must report cleaned_up: ${JSON.stringify(cleaned)}`);
    mainCleaned = true;
    if (workdir) {
      assert.equal(fs.existsSync(workdir), false, `worktree must be removed: ${workdir}`);
    }
    if (branchName) {
      const branchList = (await runGitIn(REPO_ROOT, ["branch", "--list", branchName])).trim();
      assert.equal(branchList, "", `branch must be deleted: ${branchList}`);
    }
    summary.cleanup = { main_cleaned_up: true, companion_cleaned_up: companionCleaned, worktree_removed: true, branch_deleted: true };
    log("main_cleaned", { branch: branchName });
  } catch (err) {
    failure = err;
    summary.verdict = "fail";
    summary.error = err instanceof Error ? err.message : String(err);
    log("soak_failed", { error: summary.error });
  } finally {
    for (const obs of observers) {
      try {
        obs.stop();
      } catch {
        // ignore
      }
    }
    // Best-effort rescue: if a task was not cleaned (failure path), try to
    // cancel+cleanup it via a fresh shim before daemon shutdown.
    const rescueTasks: Array<{ taskId: string; conv: string; done: boolean }> = [];
    if (mainTaskId && !mainCleaned) {
      rescueTasks.push({ taskId: mainTaskId, conv: CONV_B, done: false });
    }
    if (companionTaskId && !companionCleaned) {
      rescueTasks.push({ taskId: companionTaskId, conv: CONV_COMPANION, done: false });
    }
    for (const rescue of rescueTasks) {
      try {
        const rescueShim = track(new StdioMcpClient({ cwd: REPO_ROOT, stateDir, conversationId: rescue.conv }));
        await rescueShim.init();
        await rescueShim.callToolRaw("opencode_attach", { task_id: rescue.taskId }, 30_000);
        await rescueShim.callToolRaw("opencode_cancel", { task_id: rescue.taskId, cleanup_worktree: true }, 60_000);
        await rescueShim.callToolRaw("opencode_cleanup", { task_id: rescue.taskId, delete_branch: true }, 60_000);
        if (rescue.taskId === mainTaskId) mainCleaned = true;
        if (rescue.taskId === companionTaskId) companionCleaned = true;
        await rescueShim.close();
      } catch {
        // ignore; daemon shutdown below still proceeds
      }
    }
    for (const shim of shims) {
      await shim.close().catch(() => undefined);
    }
    let daemonPidFinal = 0;
    try {
      daemonPidFinal = readDaemonPid(stateDir);
    } catch {
      // lock may already be gone
    }
    await shutdownTestDaemon(stateDir).catch(() => undefined);
    if (artDir) {
      try {
        fs.rmSync(artDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    // No leaked marker files in the main checkout (worktree tasks should
    // never write there; this is a belt-and-braces removal of known names).
    const removedMarkers: string[] = [];
    for (const marker of ["phase1.txt", "phase2.txt", "P014_TTL_MARKER.txt"]) {
      const p = path.join(REPO_ROOT, marker);
      if (fs.existsSync(p)) {
        try {
          fs.rmSync(p, { force: true });
          removedMarkers.push(marker);
        } catch {
          // ignore
        }
      }
    }
    // Teardown verification: task session gone from /api/session/active.
    let sessionGone = true;
    let globalActiveCount: number | null = null;
    try {
      const res = await apiRequest<{ data?: Record<string, unknown> }>("GET", "/api/session/active");
      const active = res.data?.data ?? {};
      globalActiveCount = Object.keys(active).length;
      sessionGone = !sessionId || !(sessionId in active);
    } catch {
      sessionGone = false;
    }
    let gitStatusShort = "";
    try {
      gitStatusShort = await runGitIn(REPO_ROOT, ["status", "--short"]);
    } catch {
      gitStatusShort = "";
    }
    const markerLines = gitStatusShort
      .split("\n")
      .filter((l) => l.includes("phase1.txt") || l.includes("phase2.txt") || l.includes("P014_TTL"));
    const daemonGone = daemonPidFinal > 0 ? !isPidAlive(daemonPidFinal) : true;
    summary.teardown = {
      main_cleaned_up: mainCleaned,
      companion_cleaned_up: companionCleaned,
      state_dir_removed: !fs.existsSync(stateDir),
      daemon_pid_final: daemonPidFinal,
      daemon_gone: daemonGone,
      session_gone_from_active: sessionGone,
      global_active_session_count: globalActiveCount,
      removed_main_checkout_markers: removedMarkers,
      git_status_marker_lines: markerLines,
      worktree_removed: workdir ? !fs.existsSync(workdir) : null,
    };
    if (!failure) {
      if (!sessionGone) {
        failure = new Error("task session still present in /api/session/active after teardown");
        summary.verdict = "fail";
        summary.error = failure instanceof Error ? failure.message : String(failure);
      } else if (markerLines.length > 0) {
        failure = new Error(`marker files leaked into main checkout git status: ${markerLines.join(", ")}`);
        summary.verdict = "fail";
        summary.error = failure instanceof Error ? failure.message : String(failure);
      } else if (!daemonGone) {
        failure = new Error(`test daemon ${daemonPidFinal} still alive after shutdown`);
        summary.verdict = "fail";
        summary.error = failure instanceof Error ? failure.message : String(failure);
      }
    }
    if (!failure) {
      summary.verdict = "pass";
      log("soak_pass", { elapsed_ms: Date.now() - startedAtMs });
    }
    try {
      writeSummaries();
    } catch (writeErr) {
      if (!failure) {
        failure = writeErr;
        summary.verdict = "fail";
        summary.error = writeErr instanceof Error ? writeErr.message : String(writeErr);
      }
      process.stderr.write(`failed to write soak summary: ${String(writeErr)}\n`);
    }
    await closeAgent().catch(() => undefined);
  }
  return failure ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
