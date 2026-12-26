import assert from "node:assert/strict";
import { execFile as execFileCb, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { scrubbedEnv } from "../../../src/bridge/env.ts";
import {
  deriveDriverCaps,
  isVersionInTestedRange,
  openApiPathsFromDocument,
  openApiProbeFromDocument,
  OpenCodeClient,
  type SessionInfo,
} from "../../../src/bridge/opencode.ts";
import {
  applyWidenGlobs,
  compilePermissions,
  globMatches,
  validateWidenGlobs,
  type PermissionRule,
} from "../../../src/bridge/policy.ts";
import {
  pruneStatusPayload,
  pruneWorkspaceRegistry,
  STATUS_MAX_CLEANED_HISTORY,
} from "../../../src/bridge/state-dir.ts";
import { TaskManager } from "../../../src/bridge/task-manager.ts";
import { BridgeDaemon } from "../../../src/bridge/daemon.ts";
import { buildVerificationEnv, runVerificationGate } from "../../../src/bridge/verify.ts";
import { resolveCanonicalMainCheckoutRoot } from "../../../src/bridge/worktree.ts";
import {
  apiRequest,
  closeAgent,
  createArchivedSession,
  loadServiceInfo,
  REPO_ROOT,
  writeSanitizedFixture,
  type SessionInfo as LiveSessionInfo,
} from "../lib/opencode-client.ts";

const execFile = promisify(execFileCb);
const UNIT_ONLY = process.argv.includes("--unit-only") || process.env.M2_1_E2E_UNIT_ONLY === "1";
const RUN_SUFFIX = Date.now().toString(36).slice(-6);
const STOP_GATE = path.join(REPO_ROOT, "plugins", "opencode-offload", "scripts", "stop-gate.sh");

const TEMP_DIRS: string[] = [];
const REPO_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/**
 * Hermetic unit config isolation: an empty XDG_CONFIG_HOME with no
 * OPENCODE_OFFLOAD_CONFIG_FILE override so a host
 * ~/.config/opencode-offload/config.json can never restrict unit tests.
 */
function isolateUnitConfigEnv(): () => void {
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const previousConfigFile = process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  const isolatedConfigHome = makeTempDir("oc-m21-xdg-config-");
  process.env.XDG_CONFIG_HOME = isolatedConfigHome;
  delete process.env.OPENCODE_OFFLOAD_CONFIG_FILE;
  return () => {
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000, intervalMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

function listOcTmpDirs(): string[] {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith("oc-"))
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
  await runGitIn(dir, ["config", "user.email", "m21@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m21-test"]);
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

class FakeClient {
  openApiPaths: Set<string> = new Set(FULL_PATHS);
  openApiError = false;
  openApiFetchCount = 0;
  contractInstructionError: Error | null = null;
  contractAttempts = 0;
  sessionOutcome?: "succeeded" | "failed" | "interrupted";
  prompts: Array<{ sessionId: string; text: string; delivery?: string }> = [];
  synthetics: Array<{ sessionId: string; text: string; description?: string }> = [];
  contracts: Array<{ sessionId: string; key: string; value: string }> = [];
  interrupted: string[] = [];
  deleted: string[] = [];
  replies: Array<{ sessionId: string; id: string; decision: string }> = [];
  patched: Array<{ sessionId: string; permissions: unknown }> = [];
  pendingPerms: Array<Record<string, unknown>> = [];
  private permissionsBySession = new Map<string, unknown[]>();

  setLivePermissions(sessionId: string, permissions: unknown[]): void {
    this.permissionsBySession.set(sessionId, permissions);
  }

  async fetchOpenApiPaths(): Promise<Set<string>> {
    this.openApiFetchCount += 1;
    if (this.openApiError) throw new Error("openapi unavailable");
    return new Set(this.openApiPaths);
  }

  async createSession(input: {
    directory: string;
    permissions: unknown[];
    taskId: string;
  }): Promise<SessionInfo> {
    const id = `ses-${input.taskId}`;
    this.permissionsBySession.set(id, input.permissions);
    return {
      id,
      projectID: "proj",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      location: { directory: input.directory },
    } as SessionInfo;
  }

  async setContractInstruction(sessionId: string, key: string, value: string): Promise<void> {
    this.contractAttempts += 1;
    if (this.contractInstructionError) throw this.contractInstructionError;
    this.contracts.push({ sessionId, key, value });
  }

  async injectSynthetic(sessionId: string, text: string, description?: string): Promise<void> {
    this.synthetics.push({ sessionId, text, description });
  }

  async prompt(sessionId: string, text: string, delivery?: string): Promise<void> {
    this.prompts.push({ sessionId, text, delivery });
  }

  async patchSessionPermissions(sessionId: string, permissions: unknown[]): Promise<void> {
    this.patched.push({ sessionId, permissions });
    this.permissionsBySession.set(sessionId, permissions);
  }

  async replyPermission(
    sessionId: string,
    id: string,
    decision: string,
  ): Promise<void> {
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
    return {};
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

  async listChildSessions(): Promise<unknown[]> {
    return [];
  }

  async getSession(sessionId: string): Promise<SessionInfo> {
    return {
      id: sessionId,
      projectID: "proj",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      ...(this.sessionOutcome ? { outcome: this.sessionOutcome } : {}),
      permissions: (this.permissionsBySession.get(sessionId) ??
        compilePermissions({ isolation: "worktree" })) as SessionInfo["permissions"],
      location: { directory: "/" },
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

function asClient(fake: FakeClient): OpenCodeClient {
  return fake as unknown as OpenCodeClient;
}

async function reconcile(tm: TaskManager, taskId: string): Promise<void> {
  const task = (tm as unknown as { tasks: Map<string, unknown> }).tasks.get(taskId);
  assert.ok(task, `task ${taskId} must be loaded for reconcile`);
  await (tm as unknown as { reconcileTask(t: unknown): Promise<void> }).reconcileTask(task);
}

function readStateJson(root: string, taskId: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(root, ".ai", "opencode-offload", "tasks", taskId, "state.json"), "utf8"),
  ) as Record<string, unknown>;
}

/* ------------------------------- unit: caps -------------------------------- */

function unitDriverCaps(): void {
  const full = deriveDriverCaps("2.5.1", FULL_PATHS);
  assert.equal(full.version_in_range, true);
  assert.equal(full.instructionEntries, true);
  assert.equal(full.reverseMcp, true);
  assert.equal(full.durableLog, false);
  assert.equal(full.conservative_mode, false);
  assert.deepEqual(full.caps_degraded, []);

  const missingInstr = new Set(FULL_PATHS);
  missingInstr.delete("/api/experimental/session/{sessionID}/instructions/entries/{key}");
  const degraded = deriveDriverCaps("2.5.1", missingInstr);
  assert.equal(degraded.instructionEntries, false);
  assert.equal(degraded.conservative_mode, true);
  assert.ok(degraded.caps_degraded.includes("instruction_entries"));
  // Northbound R1 is not a southbound cap: nothing here may claim to degrade it.
  assert.ok(!degraded.caps_degraded.some((n) => /wake|r1|northbound/i.test(n)));

  const missingForkMcp = new Set(FULL_PATHS);
  missingForkMcp.delete("/api/session/{sessionID}/fork");
  missingForkMcp.delete("/api/experimental/client-mcp");
  const dm = deriveDriverCaps("2.5.1", missingForkMcp);
  assert.ok(dm.caps_degraded.includes("fork"));
  assert.ok(dm.caps_degraded.includes("client_mcp"));

  const outOfRange = deriveDriverCaps("2.9.0", FULL_PATHS);
  assert.equal(outOfRange.version_in_range, false);
  assert.equal(outOfRange.instructionEntries, false, "experimental caps degrade out of range");
  assert.equal(outOfRange.conservative_mode, true);
  assert.ok(outOfRange.caps_degraded.includes("version_out_of_range"));

  const noProbe = deriveDriverCaps("2.5.1", null);
  assert.equal(noProbe.conservative_mode, true);
  assert.ok(noProbe.caps_degraded.length >= 5);

  // Session PATCH capability requires the requestBody schema `permissions`
  // property, not just path existence.
  const pathOnlyCaps = deriveDriverCaps("2.5.1", {
    paths: new Set(FULL_PATHS),
    sessionPatchPermissions: false,
  });
  assert.equal(pathOnlyCaps.sessionPatchPermissions, false);
  assert.ok(pathOnlyCaps.caps_degraded.includes("session_patch_permissions"));
  assert.equal(pathOnlyCaps.conservative_mode, true);

  const docNoPermissions = {
    paths: {
      "/api/session/{sessionID}": {
        patch: {
          requestBody: {
            content: {
              "application/json": {
                schema: { type: "object", properties: { archived: { type: "boolean" } } },
              },
            },
          },
        },
      },
    },
  };
  const probeNoPermissions = openApiProbeFromDocument(docNoPermissions);
  assert.equal(probeNoPermissions.sessionPatchPermissions, false);
  const capsNoPermissions = deriveDriverCaps("2.5.1", probeNoPermissions);
  assert.equal(capsNoPermissions.sessionPatchPermissions, false);
  assert.ok(capsNoPermissions.caps_degraded.includes("session_patch_permissions"));

  const docWithPermissions = {
    paths: {
      "/api/session/{sessionID}": {
        patch: {
          requestBody: {
            content: {
              "application/json": {
                schema: { anyOf: [{ $ref: "#/components/schemas/SessionPatch" }, { type: "null" }] },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        SessionPatch: {
          anyOf: [
            { type: "object", properties: { permissions: { type: "array" } } },
            { type: "null" },
          ],
        },
      },
    },
  };
  const probeWithPermissions = openApiProbeFromDocument(docWithPermissions);
  assert.equal(probeWithPermissions.sessionPatchPermissions, true);
  const capsWithPermissions = deriveDriverCaps("2.5.1", probeWithPermissions);
  assert.equal(capsWithPermissions.sessionPatchPermissions, true);
  assert.ok(!capsWithPermissions.caps_degraded.includes("session_patch_permissions"));

  const docPaths = openApiPathsFromDocument({
    paths: { "/api/worktree": {}, "/openapi.json": {} },
  });
  assert.ok(docPaths.has("/api/worktree"));
  const wrapped = openApiPathsFromDocument({ data: { paths: { "/api/session": {} } } });
  assert.ok(wrapped.has("/api/session"));
  console.log(JSON.stringify({ step: "m2-1-driver-caps", degraded: degraded.caps_degraded }));
}

async function capsIntegration(): Promise<void> {
  const repo = await makeTempRepo("oc-m21caps-", { "README.md": "caps\n" });

  // Missing instructionEntries -> synthetic contract injection, plain goal prompt.
  const fake = new FakeClient();
  fake.openApiPaths.delete("/api/experimental/session/{sessionID}/instructions/entries/{key}");
  const tm = new TaskManager(repo, asClient(fake));
  try {
    const started = await tm.startTask({
      goal: "Reply DONE.",
      workspace: repo,
      isolation: "readonly",
      task_id: `oc-m21cap1${RUN_SUFFIX}`,
    });
    assert.equal(started.conservative_mode, true);
    assert.ok((started.caps_degraded as string[]).includes("instruction_entries"));
    assert.equal(fake.contracts.length, 0, "instructionEntries missing: no PUT contract");
    assert.equal(fake.synthetics.length, 1, "contract delivered via synthetic resume:false");
    assert.ok(fake.synthetics[0]!.text.includes("Offloaded Task Contract"));
    assert.equal(fake.prompts[0]!.text, "Reply DONE.");
    const state = readStateJson(repo, `oc-m21cap1${RUN_SUFFIX}`);
    assert.equal(state.contract_delivery, "synthetic");
    assert.ok((state.caps_degraded as string[]).includes("instruction_entries"));
  } finally {
    await tm.shutdown().catch(() => undefined);
  }

  // Missing instructionEntries AND synthetic -> prepend contract to first prompt.
  const fake2 = new FakeClient();
  fake2.openApiPaths.delete("/api/experimental/session/{sessionID}/instructions/entries/{key}");
  fake2.openApiPaths.delete("/api/session/{sessionID}/synthetic");
  const tm2 = new TaskManager(repo, asClient(fake2));
  try {
    await tm2.startTask({
      goal: "Reply DONE2.",
      workspace: repo,
      isolation: "readonly",
      task_id: `oc-m21cap2${RUN_SUFFIX}`,
    });
    assert.ok(fake2.prompts[0]!.text.startsWith("# Offloaded Task Contract"));
    assert.ok(fake2.prompts[0]!.text.endsWith("Reply DONE2."));
    assert.equal(fake2.synthetics.length, 0);
  } finally {
    await tm2.shutdown().catch(() => undefined);
  }

  // Full caps -> instruction entries used, no synthetic contract.
  const fake3 = new FakeClient();
  const tm3 = new TaskManager(repo, asClient(fake3));
  try {
    const started = await tm3.startTask({
      goal: "Reply DONE3.",
      workspace: repo,
      isolation: "readonly",
      task_id: `oc-m21cap3${RUN_SUFFIX}`,
    });
    assert.equal(started.conservative_mode, false);
    assert.equal(fake3.contracts.length, 1);
    assert.equal(fake3.synthetics.length, 0);
    assert.equal(fake3.prompts[0]!.text, "Reply DONE3.");
  } finally {
    await tm3.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-caps-integration" }));
}

async function driverCapsResilience(): Promise<void> {
  const repo = await makeTempRepo("oc-m21capsres-", { "README.md": "caps res\n" });

  // B5: a hung /openapi.json probe is bounded and degrades conservatively
  // instead of wedging startTask()/status.
  const fakeHung = new FakeClient();
  (fakeHung as unknown as { fetchOpenApiPaths: () => Promise<Set<string>> }).fetchOpenApiPaths =
    () => new Promise<Set<string>>(() => {});
  const tmHung = new TaskManager(repo, asClient(fakeHung), { driverCapsProbeTimeoutMs: 60 });
  try {
    const startedAt = Date.now();
    const caps = await tmHung.getDriverCaps();
    assert.ok(Date.now() - startedAt < 2000, "hung OpenAPI probe must time out quickly");
    assert.equal(caps.conservative_mode, true);
    assert.ok(caps.caps_degraded.includes("session_patch_permissions"));
    const started = await tmHung.startTask({
      goal: "Reply DONE despite hung probe.",
      workspace: repo,
      isolation: "readonly",
      task_id: `oc-m21hung${RUN_SUFFIX}`,
    });
    assert.equal(started.conservative_mode, true);
    assert.ok(Date.now() - startedAt < 3000, "startTask must not wedge on hung OpenAPI probe");
  } finally {
    await tmHung.shutdown().catch(() => undefined);
  }

  // B5: setContractInstruction 404 despite cached caps invalidates the cache
  // and falls back to prompt-prepended contract instead of failing the task.
  const fake404 = new FakeClient();
  fake404.contractInstructionError = new Error(
    "PUT instructions/entries/task.contract failed (404): route not found",
  );
  const tm404 = new TaskManager(repo, asClient(fake404));
  const id404 = `oc-m21cap404${RUN_SUFFIX}`;
  try {
    const started = await tm404.startTask({
      goal: "Reply DONE404.",
      workspace: repo,
      isolation: "readonly",
      task_id: id404,
    });
    assert.equal(started.conservative_mode, true);
    assert.ok((started.caps_degraded as string[]).includes("instruction_entries"));
    assert.equal(fake404.contractAttempts, 1);
    assert.equal(fake404.contracts.length, 0);
    assert.equal(fake404.synthetics.length, 0);
    assert.ok(fake404.prompts[0]!.text.startsWith("# Offloaded Task Contract"));
    assert.ok(fake404.prompts[0]!.text.endsWith("Reply DONE404."));
    const state = readStateJson(repo, id404);
    assert.equal(state.contract_delivery, "prompt_prepend");
    const fetchesBefore = fake404.openApiFetchCount;
    await tm404.getDriverCaps();
    assert.ok(
      fake404.openApiFetchCount > fetchesBefore,
      "404 from setContractInstruction must invalidate the caps cache",
    );
  } finally {
    await tm404.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-caps-resilience" }));
}

/* ------------------------- detached + live-status -------------------------- */

async function detachedAndLiveStatus(): Promise<void> {
  const repo = await makeTempRepo("oc-m21det-", { "README.md": "det\n" });
  const fake = new FakeClient();
  const tm = new TaskManager(repo, asClient(fake), { liveStatusIntervalMs: 40 });
  const taskId = `oc-m21det${RUN_SUFFIX}`;
  try {
    const started = await tm.startTask({
      goal: `Reply DONE. Authorization: Bearer m21TopSecretToken${RUN_SUFFIX}`,
      workspace: repo,
      isolation: "readonly",
      task_id: taskId,
      detached: true,
    });
    assert.equal(started.detached, true);
    assert.equal(started.status, "running");
    assert.equal(started.task_id, taskId);
    assert.ok(started.session_id, "detached start returns session_id promptly");
    assert.equal(started.max_escalations, 2, "default max_escalations is 2");

    const state = readStateJson(repo, taskId);
    assert.equal(state.detached, true);
    assert.equal(state.max_escalations, 2);

    const livePath = path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "live-status.md");
    assert.ok(fs.existsSync(livePath), "live-status.md written on start");
    assert.equal(
      fs.lstatSync(livePath).mode & 0o777,
      0o600,
      "live-status.md must be written with mode 0600",
    );
    let content = fs.readFileSync(livePath, "utf8");
    assert.ok(content.includes(`task_id: ${taskId}`));
    assert.ok(content.includes("detached: true"));
    assert.ok(!content.includes(`m21TopSecretToken${RUN_SUFFIX}`), "live-status must redact secrets");

    // NB2/NB3: non-vacuous redaction through summary/error fields that are
    // actually rendered, proven by the short-interval periodic timer (no
    // explicit writeLiveStatusNow call here).
    const summarySecret = `m21LiveSecretSummary${RUN_SUFFIX}`;
    const errorSecret = `m21LiveSecretError${RUN_SUFFIX}`;
    const internalTask = (
      tm as unknown as { tasks: Map<string, { state: Record<string, unknown> }> }
    ).tasks.get(taskId);
    assert.ok(internalTask);
    internalTask.state.last_summary = `Summary Authorization: Bearer ${summarySecret}`;
    internalTask.state.error = `Error Authorization: Bearer ${errorSecret}`;
    const periodicOk = await waitFor(() => {
      const current = fs.readFileSync(livePath, "utf8");
      return current.includes("## Summary") && current.includes("## Error");
    }, 2000);
    assert.ok(periodicOk, "short liveStatusIntervalMs must periodically write snapshots");
    content = fs.readFileSync(livePath, "utf8");
    assert.ok(content.includes("## Summary"), "summary section rendered");
    assert.ok(content.includes("## Error"), "error section rendered");
    assert.ok(!content.includes(summarySecret), "summary secret must be redacted in live-status");
    assert.ok(!content.includes(errorSecret), "error secret must be redacted in live-status");
    assert.ok(content.includes("Bearer [REDACTED]"), "auth scheme redacted in live-status");
    assert.equal(fs.lstatSync(livePath).mode & 0o777, 0o600, "periodic writes keep mode 0600");

    // opencode_read_artifact(kind: "live_status") path.
    const art = tm.readArtifact(taskId, "live_status", 0, 8000);
    assert.ok(String(art.content).includes("Live status"));
    assert.equal(art.kind, "live_status");

    // Explicit transition snapshot refresh.
    assert.equal(tm.writeLiveStatusNow(taskId), true);
    content = fs.readFileSync(livePath, "utf8");
    assert.match(content, /updated_at:/);

    // Default max_escalations validation rejects bad values.
    await assert.rejects(
      tm.startTask({ goal: "x", workspace: repo, isolation: "readonly", task_id: `oc-m21bad1${RUN_SUFFIX}`, max_escalations: -1 }),
      /max_escalations/,
    );
    await assert.rejects(
      tm.startTask({ goal: "x", workspace: repo, isolation: "readonly", task_id: `oc-m21bad2${RUN_SUFFIX}`, max_escalations: 1.5 }),
      /max_escalations/,
    );
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-detached-live-status" }));
}

async function daemonDispatchDetached(): Promise<void> {
  const repo = await makeTempRepo("oc-m21dmn-", { "README.md": "daemon\n" });
  const stateDir = makeTempDir("oc-m21state-");
  const fake = new FakeClient();
  const daemon = new BridgeDaemon({ stateDir, defaultWorkspace: repo, client: asClient(fake) });
  const ctx = { callerWorkspace: repo, callerConversationId: "m21-conv" };
  const taskId = `oc-m21dmn${RUN_SUFFIX}`;
  try {
    const started = await daemon.dispatchTool(
      "opencode_start",
      { goal: "Reply DONE.", isolation: "readonly", task_id: taskId, detached: true },
      ctx,
    );
    const sc = started.structuredContent ?? {};
    assert.equal(sc.detached, true);
    assert.equal(sc.status, "running");
    assert.equal(sc.task_id, taskId);

    daemon.writeStatus();
    const statusJson = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
      tasks: Array<Record<string, unknown>>;
    };
    const entry = statusJson.tasks.find((t) => t.task_id === taskId);
    assert.ok(entry, "status.json must contain the detached task");
    assert.equal(entry.detached, true);
    assert.equal(entry.conversationId, "m21-conv");

    const statusRes = await daemon.dispatchTool("opencode_status", { task_id: taskId }, ctx);
    const ssc = statusRes.structuredContent ?? {};
    assert.equal(ssc.detached, true);
    assert.equal(ssc.conservative_mode, false);
    assert.deepEqual(ssc.caps_degraded, []);

    const artRes = await daemon.dispatchTool(
      "opencode_read_artifact",
      { task_id: taskId, kind: "live_status" },
      ctx,
    );
    assert.ok(String((artRes.structuredContent ?? {}).content ?? "").includes("Live status"));

    // Attach preserves detached ownership cleanly for a new conversation.
    const attachRes = await daemon.dispatchTool(
      "opencode_attach",
      { task_id: taskId },
      { callerWorkspace: repo, callerConversationId: "m21-conv-2" },
    );
    assert.equal((attachRes.structuredContent ?? {}).detached, true);
    assert.equal((attachRes.structuredContent ?? {}).owner_conversation_id, "m21-conv-2");
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-daemon-detached" }));
}

/* ------------------------------ stop-gate hook ----------------------------- */

function runStopGate(input: Record<string, unknown>, stateDir: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [STOP_GATE], {
      env: { ...process.env, OPENCODE_OFFLOAD_STATE_DIR: stateDir },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`stop-gate exited ${code}: ${out}`));
        return;
      }
      try {
        resolve(JSON.parse(out.trim() || "{}") as Record<string, unknown>);
      } catch {
        reject(new Error(`stop-gate produced invalid JSON: ${out}`));
      }
    });
    child.stdin.write(`${JSON.stringify(input)}\n`);
    child.stdin.end();
  });
}

async function stopGateTests(): Promise<void> {
  const repo = await makeTempRepo("oc-m21gate-", { "README.md": "gate\n" });
  const realRepo = fs.realpathSync(repo);
  const gitCommonDir = fs.realpathSync(path.join(realRepo, ".git"));
  const stateDir = makeTempDir("oc-m21gate-state-");
  const base = {
    // Deliberately distinct from the caller workspace path: matching must
    // work through gitCommonDir as well (NB8 3-case test).
    workspacePath: path.join(path.dirname(realRepo), `oc-m21-gate-other-${RUN_SUFFIX}`),
    gitCommonDir,
    conversationId: "gate-conv",
    pending_escalation_id: null,
    pending_escalation_count: 0,
    landed: false,
    cleaned_up: false,
  };
  const writeStatus = (tasks: Array<Record<string, unknown>>): void => {
    fs.writeFileSync(path.join(stateDir, "status.json"), `${JSON.stringify({ tasks })}\n`, "utf8");
  };
  const input = {
    terminationReason: "NO_TOOL_CALL",
    continuationActive: false,
    fullyIdle: true,
    workspacePaths: [realRepo],
    conversationId: "gate-conv",
  };

  // Case 1: plain-running detached task -> skipped ({}).
  writeStatus([{ ...base, task_id: "gate-detached", status: "running", detached: true }]);
  const r1 = await runStopGate(input, stateDir);
  assert.deepEqual(r1, {}, "plain-running detached task must be skipped by stop-gate");

  // Case 1b: plain-running NON-detached task still nudges (regression guard).
  writeStatus([{ ...base, task_id: "gate-attached", status: "running", detached: false }]);
  const r1b = await runStopGate(input, stateDir);
  assert.equal(r1b.decision, "continue");

  // Case 2: escalated detached task still nudges.
  writeStatus([
    {
      ...base,
      task_id: "gate-escalated",
      status: "needs_permission",
      detached: true,
      pending_escalation_id: "permission:ses:perm1",
      pending_escalation_count: 1,
    },
  ]);
  const r2 = await runStopGate(input, stateDir);
  assert.equal(r2.decision, "continue");
  assert.ok(String(r2.reason).includes("gate-escalated"));

  // Case 3: completed + unlanded detached task still nudges.
  writeStatus([{ ...base, task_id: "gate-unlanded", status: "completed", detached: true, landed: false }]);
  const r3 = await runStopGate(input, stateDir);
  assert.equal(r3.decision, "continue");
  assert.ok(String(r3.reason).includes("gate-unlanded"));
  console.log(JSON.stringify({ step: "m2-1-stop-gate-3case" }));
}

/* --------------------- canonical root + sibling readonly ------------------- */

async function canonicalSibling(): Promise<void> {
  const main = await makeTempRepo("oc-m21main-", { "README.md": "main\n" });
  const realMain = fs.realpathSync(main);
  const sibling = path.join(path.dirname(realMain), `oc-m21sib-${RUN_SUFFIX}`);
  TEMP_DIRS.push(sibling);
  await runGitIn(main, ["worktree", "add", "-q", sibling, "HEAD"]);

  const canonical = await resolveCanonicalMainCheckoutRoot(sibling);
  assert.equal(canonical, realMain, "canonical resolver must return the main checkout from a sibling");

  const fake = new FakeClient();
  const tm = new TaskManager(main, asClient(fake));
  const taskId = `oc-m21sibtask${RUN_SUFFIX}`;
  try {
    await tm.startTask({
      goal: "Review only.",
      workspace: sibling,
      isolation: "readonly",
      task_id: taskId,
    });
    const state = readStateJson(realMain, taskId);
    assert.equal(state.artifact_root, realMain);
    assert.ok(
      fs.existsSync(path.join(realMain, ".ai", "opencode-offload", "tasks", taskId, "live-status.md")),
      "readonly artifacts anchor under main .ai/",
    );
    assert.ok(
      !fs.existsSync(path.join(sibling, ".ai")),
      "sibling worktree must gain zero .ai/ residue",
    );
    const art = tm.readArtifact(taskId, "live_status", 0, 4000);
    assert.ok(String(art.content).includes(taskId));
  } finally {
    await tm.shutdown().catch(() => undefined);
  }

  // Removing the sibling leaves the main-checkout task dir intact.
  await runGitIn(main, ["worktree", "remove", "--force", sibling]).catch(() => undefined);
  assert.ok(fs.existsSync(path.join(realMain, ".ai", "opencode-offload", "tasks", taskId, "state.json")));

  // NB4: symlinked directory resolves to canonical real path.
  const symlinkParent = makeTempDir("oc-m21sym-");
  const symlinkMain = path.join(symlinkParent, "link-main");
  fs.symlinkSync(realMain, symlinkMain, "dir");
  assert.equal(await resolveCanonicalMainCheckoutRoot(symlinkMain), realMain);

  // NB4: non-git workspace falls back to realpathSync.
  const nongitParent = makeTempDir("oc-m21nongit-");
  const nongitReal = path.join(nongitParent, "real-ws");
  fs.mkdirSync(nongitReal, { recursive: true });
  const nongitLink = path.join(nongitParent, "ws-link");
  fs.symlinkSync(nongitReal, nongitLink, "dir");
  assert.equal(
    await resolveCanonicalMainCheckoutRoot(nongitLink),
    fs.realpathSync(nongitReal),
  );
  console.log(JSON.stringify({ step: "m2-1-canonical-sibling" }));
}

async function worktreeTaskFromLinkedCheckoutPatchAnchoring(): Promise<void> {
  const main = await makeTempRepo("oc-m21wtmain-", { "README.md": "main\n" });
  const realMain = fs.realpathSync(main);
  const linked = path.join(path.dirname(realMain), `oc-m21wtlinked-${RUN_SUFFIX}`);
  TEMP_DIRS.push(linked);
  REPO_DIRS.push(linked);
  await runGitIn(main, ["worktree", "add", "-q", linked, "HEAD"]);

  const fake = new FakeClient();
  const tm = new TaskManager(realMain, asClient(fake));
  const taskId = `oc-m21wtlink${RUN_SUFFIX}`;
  try {
    await tm.startTask({
      goal: "Edit in worktree launched from linked checkout.",
      workspace: linked,
      isolation: "worktree",
      task_id: taskId,
    });
    const task = (
      tm as unknown as {
        tasks: Map<string, { state: Record<string, unknown> }>;
        finalizeTerminalTask: (t: unknown, status: string, extra?: unknown) => Promise<void>;
      }
    ).tasks.get(taskId);
    assert.ok(task);
    assert.equal(task.state.artifact_root, realMain);
    const wtDir = String(task.state.working_dir);
    fs.writeFileSync(path.join(wtDir, "linked-new-file.txt"), "hello\n", "utf8");
    await (
      tm as unknown as {
        finalizeTerminalTask: (t: unknown, status: string, extra?: unknown) => Promise<void>;
      }
    ).finalizeTerminalTask(task, "completed", { commitWorktree: true });

    const patchPath = path.join(
      realMain,
      ".ai",
      "opencode-offload",
      "tasks",
      taskId,
      "changes.patch",
    );
    assert.ok(fs.existsSync(patchPath), "changes.patch anchored under main checkout .ai/");
    assert.ok(fs.readFileSync(patchPath, "utf8").includes("linked-new-file.txt"));
    assert.equal(task.state.patch_path, patchPath);
    assert.ok(
      !fs.existsSync(path.join(linked, ".ai")),
      "linked checkout worktree must gain zero .ai/ residue",
    );
    assert.ok(
      !fs.existsSync(path.join(wtDir, ".ai")),
      "task worktree must gain zero .ai/ residue",
    );
  } finally {
    await tm.shutdown().catch(() => undefined);
    await runGitIn(realMain, ["worktree", "remove", "--force", linked]).catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-worktree-linked-patch-anchor" }));
}

/* --------------------------- pruning (workspaces) -------------------------- */

function pruneTests(): void {
  const stateDir = makeTempDir("oc-m21prune-");
  const existing = makeTempDir("oc-m21exists-");
  const missingOffload = path.join(os.tmpdir(), `oc-m21gone-${RUN_SUFFIX}`, ".offload", "gone");
  // NB5: ENOTDIR path (under a regular file) is pruned.
  const blockerDir = makeTempDir("oc-m21blocker-");
  const blockerFile = path.join(blockerDir, "not-a-dir");
  fs.writeFileSync(blockerFile, "x\n", "utf8");
  const notDirPath = path.join(blockerFile, "workspace");
  const registryPath = path.join(stateDir, "workspaces.json");
  fs.writeFileSync(
    registryPath,
    `${JSON.stringify({ workspaces: [existing, missingOffload, notDirPath], updated_at: new Date().toISOString() })}\n`,
    "utf8",
  );
  fs.chmodSync(registryPath, 0o600);
  const kept = pruneWorkspaceRegistry(stateDir);
  assert.deepEqual(kept, [existing]);
  const after = JSON.parse(fs.readFileSync(registryPath, "utf8")) as { workspaces: string[] };
  assert.deepEqual(after.workspaces, [existing]);
  assert.equal(fs.lstatSync(registryPath).mode & 0o777, 0o600, "workspaces.json stays 0600");

  // NB5: transient errors (EACCES/EIO) must NOT prune workspace entries.
  const transientPath = path.join(os.tmpdir(), `oc-m21transient-${RUN_SUFFIX}`);
  fs.writeFileSync(
    registryPath,
    `${JSON.stringify({ workspaces: [existing, transientPath], updated_at: new Date().toISOString() })}\n`,
    "utf8",
  );
  const originalStatSync = fs.statSync;
  try {
    (fs as unknown as { statSync: typeof fs.statSync }).statSync = ((p: fs.PathLike, ...args: unknown[]) => {
      if (String(p) === transientPath) {
        const err = new Error("transient EACCES") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return (originalStatSync as (...a: unknown[]) => fs.Stats)(p, ...args);
    }) as typeof fs.statSync;
    const keptTransient = pruneWorkspaceRegistry(stateDir);
    assert.deepEqual(keptTransient, [existing, transientPath]);
    const afterTransient = JSON.parse(fs.readFileSync(registryPath, "utf8")) as { workspaces: string[] };
    assert.deepEqual(afterTransient.workspaces, [existing, transientPath]);
  } finally {
    (fs as unknown as { statSync: typeof fs.statSync }).statSync = originalStatSync;
  }

  // status.json bounding: active always retained, cleaned history capped.
  // NB1: completed && !landed entries are retained even when cleaned_up,
  // unless branch_deleted / explicitly abandoned.
  const tasks: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 120; i += 1) {
    tasks.push({
      task_id: `clean-${i}`,
      status: "completed",
      landed: true,
      cleaned_up: true,
      cleaned_up_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    });
  }
  tasks.push({ task_id: "active-run", status: "running", cleaned_up: false, updated_at: "2025-01-01T00:00:00.000Z" });
  tasks.push({ task_id: "active-esc", status: "needs_input", cleaned_up: false, updated_at: "2025-01-01T00:00:00.000Z" });
  tasks.push({ task_id: "active-unlanded", status: "completed", cleaned_up: false, landed: false, updated_at: "2025-01-01T00:00:00.000Z" });
  tasks.push({
    task_id: "cleaned-unlanded-retained",
    status: "completed",
    landed: false,
    cleaned_up: true,
    branch: "agent/cleaned-unlanded-retained",
    cleaned_up_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
  });
  tasks.push({
    task_id: "cleaned-branch-deleted-prunable",
    status: "completed",
    landed: false,
    cleaned_up: true,
    branch_deleted: true,
    cleaned_up_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
  });
  tasks.push({
    task_id: "cleaned-abandoned-prunable",
    status: "completed",
    landed: false,
    cleaned_up: true,
    abandoned: true,
    cleaned_up_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
  });
  const pruned = pruneStatusPayload({ tasks });
  const ids = (pruned.tasks as Array<Record<string, unknown>>).map((t) => t.task_id);
  assert.ok(ids.includes("active-run") && ids.includes("active-esc") && ids.includes("active-unlanded"));
  assert.ok(
    ids.includes("cleaned-unlanded-retained"),
    "completed && !landed retained even when cleaned_up",
  );
  assert.ok(
    !ids.includes("cleaned-branch-deleted-prunable"),
    "branch_deleted unlanded completed entry is prunable",
  );
  assert.ok(
    !ids.includes("cleaned-abandoned-prunable"),
    "explicitly abandoned unlanded completed entry is prunable",
  );
  assert.ok(ids.includes("clean-119"), "most recent cleaned entry retained");
  assert.ok(!ids.includes("clean-0"), "oldest cleaned entry pruned");
  assert.equal(ids.length, 4 + STATUS_MAX_CLEANED_HISTORY);
  console.log(JSON.stringify({ step: "m2-1-pruning", kept_cleaned: STATUS_MAX_CLEANED_HISTORY }));
}

/* -------------------------------- widen_globs ------------------------------ */

function widenPolicyTests(): void {
  const forbidden = [".env*", "**/.env*", "**/*.pem"];
  assert.throws(() => validateWidenGlobs(["*"], forbidden, "worktree"), /wildcard-all/);
  assert.throws(() => validateWidenGlobs(["**"], forbidden, "worktree"), /wildcard-all/);
  assert.throws(() => validateWidenGlobs([], forbidden, "worktree"), /non-empty/);
  assert.throws(() => validateWidenGlobs(["src/**"], forbidden, "readonly"), /readonly/);
  assert.throws(() => validateWidenGlobs([".env"], forbidden, "worktree"), /forbidden/);
  assert.throws(() => validateWidenGlobs(["**/.env*"], forbidden, "worktree"), /forbidden/);
  assert.throws(() => validateWidenGlobs(["keys/*.pem"], forbidden, "worktree"), /forbidden/);
  assert.throws(() => validateWidenGlobs(["../outside/**"], forbidden, "worktree"), /unsafe/);
  // B1: glob-smuggling syntax is rejected.
  for (const smuggled of ["{*,.*}", "[!a]*", "./*", "/etc/**", "src/./**", "src//gen/**", "src /x", "src\\gen/**"]) {
    assert.throws(
      () => validateWidenGlobs([smuggled], forbidden, "worktree"),
      /unsafe|wildcard-all/,
      `glob ${smuggled} must be rejected`,
    );
  }
  // B2: broad manifest-matching globs are rejected unless allow_manifests.
  assert.throws(
    () => validateWidenGlobs(["*.json"], forbidden, "worktree"),
    /protected manifest/,
  );
  assert.deepEqual(validateWidenGlobs(["*.json"], forbidden, "worktree", { allowManifests: true }), [
    "*.json",
  ]);
  assert.deepEqual(validateWidenGlobs(["package.json"], forbidden, "worktree"), ["package.json"]);
  assert.deepEqual(validateWidenGlobs(["src/gen/**", "docs/*.md"], forbidden, "worktree"), [
    "src/gen/**",
    "docs/*.md",
  ]);

  const live = compilePermissions({ isolation: "worktree", forbiddenGlobs: forbidden });
  const widened = applyWidenGlobs(live, ["src/gen/**"], forbidden);
  const widenIdx = widened.findIndex(
    (r) => r.action === "edit" && r.resource === "src/gen/**" && r.effect === "allow",
  );
  assert.ok(widenIdx >= 0, "narrow edit allow appended");
  const lastForbiddenEditDeny = widened.reduce(
    (acc, r, i) => (r.action === "edit" && r.resource === "**/*.pem" && r.effect === "deny" ? i : acc),
    -1,
  );
  assert.ok(lastForbiddenEditDeny > widenIdx, "forbidden denies re-asserted after widen allows");
  // B2: manifest ask rules are re-asserted after widen allows even for a
  // broad pattern applied directly to applyWidenGlobs.
  const broadManifestWidened = applyWidenGlobs(live, ["*.json"], forbidden);
  const broadAllowIdx = broadManifestWidened.findIndex(
    (r) => r.action === "edit" && r.resource === "*.json" && r.effect === "allow",
  );
  const lastPkgAskIdx = broadManifestWidened.reduce(
    (acc, r, i) =>
      r.action === "edit" &&
      r.resource === "**/package.json" &&
      r.effect === "ask"
        ? i
        : acc,
    -1,
  );
  assert.ok(
    lastPkgAskIdx > broadAllowIdx,
    "manifest ask rule re-asserted after broad widen allow",
  );
  // B2: ALL existing live server deny rules are preserved after appended allows.
  const customLive: PermissionRule[] = [
    ...live,
    { action: "edit", resource: "secrets/**", effect: "deny" },
    { action: "read", resource: "secrets/**", effect: "deny" },
  ];
  const customWidened = applyWidenGlobs(customLive, ["secrets/**"], forbidden);
  const lastSecretsEditIdx = customWidened.reduce(
    (acc, r, i) =>
      r.action === "edit" && r.resource === "secrets/**" && r.effect === "deny" ? i : acc,
    -1,
  );
  const secretsAllowIdx = customWidened.findIndex(
    (r) => r.action === "edit" && r.resource === "secrets/**" && r.effect === "allow",
  );
  assert.ok(
    lastSecretsEditIdx > secretsAllowIdx,
    "existing live deny suppresses appended allow for same resource",
  );
  const lastSecretsReadDenyIdx = customWidened.reduce(
    (acc, r, i) =>
      r.action === "read" && r.resource === "secrets/**" && r.effect === "deny" ? i : acc,
    -1,
  );
  assert.ok(lastSecretsReadDenyIdx >= 0);
  assert.ok(
    !widened.some((r) => r.action === "shell" && r.resource === "*" && r.effect === "allow"),
    "widen must never introduce shell allow *",
  );
  assert.throws(() => applyWidenGlobs([], ["src/**"], forbidden), /unsupported/);
  console.log(JSON.stringify({ step: "m2-1-widen-policy" }));
}

async function widenIntegration(): Promise<void> {
  const repo = await makeTempRepo("oc-m21wid-", { "README.md": "wid\n", "src/gen/x.ts": "x\n" });
  const fake = new FakeClient();
  const tm = new TaskManager(repo, asClient(fake));
  const taskId = `oc-m21wid${RUN_SUFFIX}`;
  const rootSession = `ses-${taskId}`;
  try {
    await tm.startTask({
      goal: "Edit generated files.",
      workspace: repo,
      isolation: "worktree",
      task_id: taskId,
    });
    fake.pendingPerms = [
      { id: "perm-w1", sessionID: rootSession, action: "edit", resources: ["src/gen/x.ts"] },
    ];
    await reconcile(tm, taskId);
    assert.equal(tm.getTaskInfoSync(taskId)?.pending_escalation_count, 1);

    // Reject decision + widen -> fail closed, escalation stays queued.
    await assert.rejects(
      tm.respondTask(taskId, { decision: "reject", widen_globs: ["src/gen/**"] }),
      /widen_globs/,
    );
    assert.equal(fake.patched.length, 0);
    assert.equal(tm.getTaskInfoSync(taskId)?.pending_escalation_count, 1);

    // Wildcard-all widen -> fail closed.
    await assert.rejects(
      tm.respondTask(taskId, { decision: "once", widen_globs: ["**"] }),
      /wildcard-all/,
    );
    assert.equal(fake.patched.length, 0);
    assert.equal(tm.getTaskInfoSync(taskId)?.pending_escalation_count, 1);

    // Forbidden glob -> fail closed.
    await assert.rejects(
      tm.respondTask(taskId, { decision: "once", widen_globs: ["**/.env*"] }),
      /forbidden/,
    );
    assert.equal(fake.patched.length, 0);

    // Happy path: live rules fetched, narrow allows appended, denies last.
    const payload = await tm.respondTask(taskId, {
      decision: "once",
      widen_globs: ["src/gen/**"],
    });
    assert.deepEqual(payload.widen_globs_applied, ["src/gen/**"]);
    assert.equal(fake.patched.length, 1);
    const rules = fake.patched[0]!.permissions as Array<Record<string, unknown>>;
    const widenIdx = rules.findIndex((r) => r.resource === "src/gen/**" && r.effect === "allow");
    const denyIdx = rules.reduce(
      (acc, r, i) => (r.resource === "**/*.pem" && r.effect === "deny" ? i : acc),
      -1,
    );
    assert.ok(widenIdx >= 0 && denyIdx > widenIdx, "forbidden denies must be last after widen allows");
    const events = fs.readFileSync(
      path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "events.jsonl"),
      "utf8",
    );
    assert.ok(events.includes("permission.widened"), "widen audited in events");
  } finally {
    await tm.shutdown().catch(() => undefined);
  }

  // Readonly tasks reject widen_globs outright.
  const repo2 = await makeTempRepo("oc-m21widro-", { "README.md": "ro\n" });
  const fake2 = new FakeClient();
  const tm2 = new TaskManager(repo2, asClient(fake2));
  const roId = `oc-m21widro${RUN_SUFFIX}`;
  try {
    await tm2.startTask({
      goal: "Read only.",
      workspace: repo2,
      isolation: "readonly",
      task_id: roId,
    });
    fake2.pendingPerms = [
      { id: "perm-ro1", sessionID: `ses-${roId}`, action: "shell", resources: ["ls"] },
    ];
    await reconcile(tm2, roId);
    await assert.rejects(
      tm2.respondTask(roId, { decision: "once", widen_globs: ["src/**"] }),
      /readonly/,
    );
    assert.equal(fake2.patched.length, 0);
  } finally {
    await tm2.shutdown().catch(() => undefined);
  }

  // B3: capability gate refusal is structured with unsupported_reason and
  // performs zero PATCH calls while leaving the escalation queued.
  const repo3 = await makeTempRepo("oc-m21widcap-", {
    "README.md": "cap\n",
    "src/gen/x.ts": "x\n",
  });
  const fake3 = new FakeClient();
  (fake3 as unknown as { fetchOpenApiProbe: () => Promise<unknown> }).fetchOpenApiProbe =
    async () => ({ paths: new Set(FULL_PATHS), sessionPatchPermissions: false });
  const tm3 = new TaskManager(repo3, asClient(fake3));
  const capId = `oc-m21widcap${RUN_SUFFIX}`;
  try {
    await tm3.startTask({
      goal: "Edit generated files without capability.",
      workspace: repo3,
      isolation: "worktree",
      task_id: capId,
    });
    fake3.pendingPerms = [
      { id: "perm-cap1", sessionID: `ses-${capId}`, action: "edit", resources: ["src/gen/x.ts"] },
    ];
    await reconcile(tm3, capId);
    const refusal = await tm3.respondTask(capId, {
      decision: "once",
      widen_globs: ["src/gen/**"],
    });
    assert.equal(refusal.refused, true);
    assert.equal(refusal.unsupported_reason, "session_patch_permissions_unavailable");
    assert.equal(fake3.patched.length, 0, "no unguarded PATCH when capability absent");
    assert.equal(tm3.getTaskInfoSync(capId)?.pending_escalation_count, 1);
  } finally {
    await tm3.shutdown().catch(() => undefined);
  }

  // B2: restored legacy task with custom live server deny `secrets/**` (state
  // forbidden_globs only has defaults) cannot override that live deny.
  const repo4 = await makeTempRepo("oc-m21widlegacy-", {
    "README.md": "legacy\n",
    "src/gen/x.ts": "x\n",
  });
  const fake4 = new FakeClient();
  const tm4 = new TaskManager(repo4, asClient(fake4));
  const legacyId = `oc-m21widlegacy${RUN_SUFFIX}`;
  const legacySession = `ses-${legacyId}`;
  try {
    await tm4.startTask({
      goal: "Edit generated files in restored legacy task.",
      workspace: repo4,
      isolation: "worktree",
      task_id: legacyId,
    });
    const legacyLive = [
      ...compilePermissions({ isolation: "worktree" }),
      { action: "edit", resource: "secrets/**", effect: "deny" as const },
      { action: "read", resource: "secrets/**", effect: "deny" as const },
    ];
    fake4.setLivePermissions(legacySession, legacyLive);
    fake4.pendingPerms = [
      { id: "perm-legacy1", sessionID: legacySession, action: "edit", resources: ["src/gen/x.ts"] },
    ];
    await reconcile(tm4, legacyId);
    const payload = await tm4.respondTask(legacyId, {
      decision: "once",
      widen_globs: ["secrets/**"],
    });
    assert.deepEqual(payload.widen_globs_applied, ["secrets/**"]);
    const rules = fake4.patched[0]!.permissions as PermissionRule[];
    let lastEffect: string | undefined;
    for (const r of rules) {
      if (r.action === "edit" && globMatches(r.resource, "secrets/x")) {
        lastEffect = r.effect;
      }
    }
    assert.equal(lastEffect, "deny", "live server deny secrets/** must remain last-match deny");
  } finally {
    await tm4.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-widen-integration" }));
}

/* ------------------------------ max_escalations ---------------------------- */

async function maxEscalationsTests(): Promise<void> {
  const repo = await makeTempRepo("oc-m21esc-", { "README.md": "esc\n" });
  const fake = new FakeClient();
  const tm = new TaskManager(repo, asClient(fake));
  const taskId = `oc-m21esc${RUN_SUFFIX}`;
  const rootSession = `ses-${taskId}`;
  const inject = async (id: string): Promise<void> => {
    fake.pendingPerms = [{ id, sessionID: rootSession, action: "shell", resources: ["ls"] }];
    await reconcile(tm, taskId);
  };
  try {
    await tm.startTask({
      goal: "Needs shells.",
      workspace: repo,
      isolation: "readonly",
      task_id: taskId,
      max_escalations: 2,
    });
    await inject("perm-e1");
    assert.equal(tm.getTaskInfoSync(taskId)?.escalation_count, 1);
    assert.equal(tm.getTaskInfoSync(taskId)?.status, "needs_permission");
    await tm.respondTask(taskId, { decision: "once" });

    // Same escalation re-delivered dedupes (count unchanged).
    await inject("perm-e1");
    assert.equal(tm.getTaskInfoSync(taskId)?.escalation_count, 1, "dedup: same key counts once");
    await tm.respondTask(taskId, { decision: "once" });

    await inject("perm-e2");
    assert.equal(tm.getTaskInfoSync(taskId)?.escalation_count, 2);
    await tm.respondTask(taskId, { decision: "once" });
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  const persisted = readStateJson(repo, taskId);
  assert.equal(persisted.escalation_count, 2, "count persists across restart");

  // Restart with a fresh manager/client: the next new escalation breaches.
  const fake2 = new FakeClient();
  const tm2 = new TaskManager(repo, asClient(fake2));
  try {
    const info = await tm2.getTaskInfo(taskId, repo);
    assert.equal(info?.escalation_count, 2, "restart-safe persisted count");
    fake2.pendingPerms = [
      { id: "perm-e3", sessionID: rootSession, action: "shell", resources: ["ls"] },
    ];
    await reconcile(tm2, taskId);
    const after = tm2.getTaskInfoSync(taskId);
    assert.equal(after?.status, "budget_exceeded", "breach finalizes budget_exceeded immediately");
    assert.equal(after?.escalation_count, 3);
    assert.ok(
      fake2.interrupted.includes(rootSession),
      "breach interrupts the session tree immediately",
    );
    const state2 = readStateJson(repo, taskId);
    assert.equal(state2.escalation_count, 3);
    assert.ok(String(state2.budget_breach_reason).includes("max_escalations"));
  } finally {
    await tm2.shutdown().catch(() => undefined);
  }

  // null = unbounded.
  const fake3 = new FakeClient();
  const tm3 = new TaskManager(repo, asClient(fake3));
  const unbId = `oc-m21unb${RUN_SUFFIX}`;
  try {
    const started = await tm3.startTask({
      goal: "Unbounded escalations.",
      workspace: repo,
      isolation: "readonly",
      task_id: unbId,
      max_escalations: null,
    });
    assert.equal(started.max_escalations, null);
  } finally {
    await tm3.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-max-escalations" }));
}

async function escalationBreachDuringUnlockedVerification(): Promise<void> {
  const repo = await makeTempRepo("oc-m21b6-", {
    "README.md": "b6\n",
    "slow.test.mjs":
      "import test from 'node:test';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 5000)); });\n",
  });
  const fake = new FakeClient();
  fake.sessionOutcome = "succeeded";
  const tm = new TaskManager(repo, asClient(fake), { liveStatusIntervalMs: 60_000 });
  const taskId = `oc-m21b6${RUN_SUFFIX}`;
  const rootSession = `ses-${taskId}`;
  try {
    await tm.startTask({
      goal: "Run slow verification.",
      workspace: repo,
      isolation: "worktree",
      task_id: taskId,
      max_escalations: 0,
      verification: {
        commands: [{ argv: ["node", "--test", "slow.test.mjs"] }],
        timeout_seconds: 30,
      },
    });
    const task = (
      tm as unknown as {
        tasks: Map<string, {
          state: Record<string, unknown>;
          finalizing: boolean;
          verifyAbortController?: AbortController;
          verifyAbortReason?: string;
          verifyAbortBudgetReason?: string;
          pendingBudgetBreachReason?: string;
        }>;
        verifyAndCompleteIfIdle: (t: unknown) => Promise<void>;
        withTaskLock: (t: unknown, fn: () => Promise<unknown>) => Promise<unknown>;
        handlePermissionRequest: (t: unknown, perm: Record<string, unknown>) => Promise<void>;
      }
    ).tasks.get(taskId);
    assert.ok(task);
    task.state.seen_active_or_outcome = true;
    const livePath = path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "live-status.md");
    fs.rmSync(livePath, { force: true });

    const verifyPromise = (
      tm as unknown as { verifyAndCompleteIfIdle: (t: unknown) => Promise<void> }
    ).verifyAndCompleteIfIdle(task);
    const gateStarted = await waitFor(() => {
      const t = (tm as unknown as { tasks: Map<string, { finalizing: boolean }> }).tasks.get(taskId);
      return Boolean(t?.finalizing);
    }, 8000, 25);
    assert.ok(gateStarted, "unlocked verification gate must start");
    assert.ok(
      fs.existsSync(livePath),
      "verification.started must trigger a live-status snapshot",
    );

    // Simulate an escalation arriving while task.finalizing === true. With
    // max_escalations=0 this is an immediate budget breach.
    fake.pendingPerms = [
      { id: "perm-b6", sessionID: rootSession, action: "shell", resources: ["ls"] },
    ];
    const tmInternal = tm as unknown as {
      withTaskLock: (t: unknown, fn: () => Promise<unknown>) => Promise<unknown>;
      handlePermissionRequest: (t: unknown, perm: Record<string, unknown>) => Promise<void>;
    };
    await tmInternal.withTaskLock(task, () =>
      tmInternal.handlePermissionRequest(task, fake.pendingPerms[0]!),
    );
    assert.equal(task.verifyAbortReason, "budget");
    assert.ok(task.verifyAbortController?.signal.aborted, "active verification must be aborted");
    await verifyPromise;

    const info = tm.getTaskInfoSync(taskId);
    assert.equal(info?.status, "budget_exceeded", "Phase 3b must not overwrite breach with completed");
    const state = readStateJson(repo, taskId);
    assert.equal(state.status, "budget_exceeded");
    assert.ok(String(state.budget_breach_reason ?? "").includes("max_escalations"));
    const events = fs.readFileSync(
      path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "events.jsonl"),
      "utf8",
    );
    assert.ok(events.includes("budget.escalation_exceeded"));
    assert.ok(events.includes("task.budget_exceeded"));
    assert.ok(!events.includes("task.completed"), "no completed finalization after breach");
    assert.equal(
      (tm as unknown as { liveStatusTimer: NodeJS.Timeout | null }).liveStatusTimer,
      null,
      "stopMonitorIfIdle clears liveStatusTimer once terminal",
    );
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-escalation-breach-during-verify" }));
}

/* ------------------------------ NB4 / NB5 / NB6 ---------------------------- */

function nb4BudgetStages(): void {
  const tm = new TaskManager(REPO_ROOT, asClient(new FakeClient()));
  const enforce = (
    tm as unknown as {
      enforceCompactPayloadBudget<T extends Record<string, unknown>>(p: T, t?: number): T;
    }
  ).enforceCompactPayloadBudget.bind(tm) as <T extends Record<string, unknown>>(p: T, t?: number) => T;

  // Stage 1: verification tails tightened 60 -> 24 (still over -> 0).
  const p1 = enforce(
    { verification: { commands: [{ tail: "x".repeat(400) }] }, pad: "p".repeat(120) },
    20,
  ) as { verification: { commands: Array<{ tail: string }> } };
  assert.ok(p1.verification.commands[0]!.tail.length <= 24, `stage1 tail cap 24, got ${p1.verification.commands[0]!.tail.length}`);

  // Intermediate 60-char branch: payload fits after capping tail to 60, so
  // the loop stops before the 24/0 passes.
  const p1c = enforce(
    { verification: { commands: [{ tail: "x".repeat(400) }] } },
    40,
  ) as { verification: { commands: Array<{ tail: string }> } };
  assert.equal(
    p1c.verification.commands[0]!.tail.length,
    60,
    "stage1 intermediate 60-char trim branch preserves 60-char tail",
  );

  const p1b = enforce(
    { verification: { commands: [{ tail: "x".repeat(400) }] }, pad: "p".repeat(600) },
    20,
  ) as { verification: { commands: Array<{ tail: string }> } };
  assert.equal(p1b.verification.commands[0]!.tail, "", "stage1 final cap empties tail");

  // Stage 2: diff_stat tightened (<=60 or emptied).
  const p2 = enforce({ git: { diff_stat: "y".repeat(600) }, pad: "p".repeat(600) }, 20) as {
    git: { diff_stat: string };
  };
  assert.ok(p2.git.diff_stat.length <= 60, `stage2 diff_stat cap, got ${p2.git.diff_stat.length}`);

  // Stage 3: redundant conversation_id dropped when working_dir/workspace_path present.
  const p3 = enforce(
    {
      working_dir: "/w",
      workspace_path: "/ws",
      conversation_id: "conv-x",
      owner_conversation_id: "conv-x",
      summary: "z".repeat(500),
    },
    20,
  ) as Record<string, unknown>;
  assert.ok(!("conversation_id" in p3), "stage3 drops conversation_id copy");
  assert.equal(p3.owner_conversation_id, "conv-x");

  // Stage 4: inline summary trimmed proportionally.
  const p4 = enforce({ summary: "a".repeat(1000) }, 20) as { summary: string };
  assert.ok(p4.summary.length < 200, `stage4 summary trimmed, got ${p4.summary.length}`);
  assert.ok(JSON.stringify(p4).length <= 80 + 40);

  // Under-budget payloads pass through unchanged.
  const small = { summary: "ok", verification: { commands: [{ tail: "short" }] } };
  const p5 = enforce(small, 600) as typeof small;
  assert.equal(p5.summary, "ok");
  assert.equal(p5.verification.commands[0]!.tail, "short");
  console.log(JSON.stringify({ step: "m2-1-nb4-budget-stages" }));
}

async function nb5RejectedReceipt(): Promise<void> {
  const repo = await makeTempRepo("oc-m21rej-", { "README.md": "rej\n" });
  const tm = new TaskManager(repo, asClient(new FakeClient()));
  const taskId = `oc-m21rej${RUN_SUFFIX}`;
  try {
    const payload = await tm.startTask({
      goal: "Implement without verification.",
      workspace: repo,
      isolation: "worktree",
      task_id: taskId,
      mode: "implement",
    });
    assert.equal(payload.status, "rejected");
    const receipt = JSON.parse(
      fs.readFileSync(
        path.join(repo, ".ai", "opencode-offload", "tasks", taskId, "receipt.json"),
        "utf8",
      ),
    ) as { artifacts: Record<string, unknown> };
    assert.ok(!("receipt_path" in receipt.artifacts), "NB5: rejected receipt omits stale receipt_path");
    assert.ok("events_path" in receipt.artifacts);
    assert.ok("task_dir" in receipt.artifacts);
    const payloadArtifacts = payload.artifacts as Record<string, unknown>;
    assert.ok(!("receipt_path" in payloadArtifacts), "NB5: wake payload omits receipt_path");
  } finally {
    await tm.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-nb5-rejected-receipt" }));
}

async function nb6PnpmProbe(): Promise<void> {
  const env = buildVerificationEnv(makeTempDir("oc-m21envhome-"));
  assert.equal(env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN, "false");
  assert.equal(env.pnpm_config_verify_deps_before_run, "false");
  assert.equal(env.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS, "false");
  assert.equal(env.pnpm_config_manage_package_manager_versions, "false");

  const repo = await makeTempRepo("oc-m21pnpm-", {
    "package.json": `${JSON.stringify({ name: "m21-pnpm-probe", private: true, scripts: { probe: "node probe.mjs" } })}\n`,
    "probe.mjs":
      "console.log([process.env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN, process.env.pnpm_config_verify_deps_before_run, process.env.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS, process.env.pnpm_config_manage_package_manager_versions].join('|'));\n",
    "README.md": "pnpm probe\n",
  });
  const taskDir = makeTempDir("oc-m21pnpm-task-");
  const result = await runVerificationGate({
    taskId: `oc-m21pnpm${RUN_SUFFIX}`,
    taskDir,
    worktree: repo,
    repoRoot: repo,
    readonlyWorktree: false,
    verification: {
      commands: [
        { argv: ["pnpm", "--version"] },
        { argv: ["pnpm", "run", "probe"] },
      ],
      timeout_seconds: 120,
    },
    overallTimeoutMs: 120_000,
  });
  assert.equal(result.passed, true, `real pnpm probe must pass in sandbox: ${JSON.stringify(result)}`);
  const bwrapExpected =
    process.platform === "linux" && fs.existsSync("/usr/bin/bwrap");
  if (bwrapExpected && !process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX) {
    assert.equal(
      result.sandbox,
      "bwrap",
      `B8: Linux host with /usr/bin/bwrap must run pnpm in bwrap, got ${result.sandbox}`,
    );
    assert.equal(result.residual_exposures.length, 0);
  }
  assert.equal(result.commands.length, 2);
  for (const cmd of result.commands) {
    assert.equal(cmd.exit_code, 0, `command ${cmd.cmd} must exit 0: ${JSON.stringify(cmd)}`);
    assert.equal(cmd.passed, true);
    assert.equal(cmd.timed_out, false, `command ${cmd.cmd} must not hang/timeout`);
  }
  assert.ok(
    result.commands[0]!.cmd.includes("pnpm --version"),
    `expected real pnpm --version command, got ${result.commands[0]!.cmd}`,
  );
  assert.ok(
    JSON.stringify(result).includes("false|false|false|false"),
    `pnpm must observe standardized PNPM_CONFIG_* env: ${JSON.stringify(result).slice(0, 1200)}`,
  );
  console.log(
    JSON.stringify({
      step: "m2-1-nb6-pnpm-bwrap",
      sandbox: result.sandbox,
      bwrap_expected: bwrapExpected,
      commands: result.commands.map((c) => ({ cmd: c.cmd, exit_code: c.exit_code, passed: c.passed })),
    }),
  );
}

/* ------------------------------ live daemon -------------------------------- */

async function detachedRestartPersistence(): Promise<void> {
  const repo = await makeTempRepo("oc-m21restart-", { "README.md": "restart\n" });
  const stateDir = makeTempDir("oc-m21restart-state-");
  const taskId = `oc-m21restart${RUN_SUFFIX}`;
  const ctx = { callerWorkspace: repo, callerConversationId: "restart-conv" };
  const fake1 = new FakeClient();
  const daemon1 = new BridgeDaemon({ stateDir, defaultWorkspace: repo, client: asClient(fake1) });
  try {
    const started = await daemon1.dispatchTool(
      "opencode_start",
      { goal: "Reply DONE detached.", isolation: "readonly", task_id: taskId, detached: true },
      ctx,
    );
    const sc = started.structuredContent ?? {};
    assert.equal(sc.detached, true);
    assert.equal(sc.task_id, taskId);
    assert.equal(sc.status, "running");
    daemon1.writeStatus();
    const statusJson = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
      tasks: Array<Record<string, unknown>>;
    };
    assert.ok(statusJson.tasks.some((t) => t.task_id === taskId && t.detached === true));
  } finally {
    await daemon1.shutdown().catch(() => undefined);
  }

  // Fresh daemon + client restores the detached task from disk.
  const fake2 = new FakeClient();
  const daemon2 = new BridgeDaemon({ stateDir, defaultWorkspace: repo, client: asClient(fake2) });
  try {
    const statusRes = await daemon2.dispatchTool("opencode_status", { task_id: taskId }, ctx);
    const sc = statusRes.structuredContent ?? {};
    assert.equal(sc.task_id, taskId);
    assert.equal(sc.detached, true);
    assert.equal(sc.conservative_mode, false);
    const listRes = await daemon2.dispatchTool("opencode_status", {}, ctx);
    const listed = ((listRes.structuredContent ?? {}).tasks ?? []) as Array<Record<string, unknown>>;
    const entry = listed.find((t) => t.task_id === taskId);
    assert.ok(entry, "restarted daemon status must include restored detached task");
    assert.equal(entry.detached, true);
    assert.equal(entry.owner_conversation_id, "restart-conv");
    assert.equal(entry.conversation_id, "restart-conv");
    assert.equal(entry.status, "running");
    daemon2.writeStatus();
    const statusJson2 = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as {
      tasks: Array<Record<string, unknown>>;
    };
    const persistedEntry = statusJson2.tasks.find((t) => t.task_id === taskId);
    assert.ok(persistedEntry, "restarted status.json must persist detached task");
    assert.equal(persistedEntry.conversationId, "restart-conv");
    assert.equal(persistedEntry.detached, true);
  } finally {
    await daemon2.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-detached-restart-persistence" }));
}

async function liveCapabilitiesProbe(): Promise<void> {
  const service = loadServiceInfo();
  assert.ok(
    isVersionInTestedRange(service.version),
    `live capabilities probe expects OpenCode in tested range, got ${service.version}`,
  );
  const client = new OpenCodeClient();
  const repo = await makeTempRepo("oc-m21livecap-", {
    "README.md": "live caps\n",
    "src/gen/x.ts": "export const x = 1;\n",
  });
  let sessionId: string | undefined;
  try {
    const probe = await client.fetchOpenApiProbe();
    assert.equal(
      probe.sessionPatchPermissions,
      true,
      `real OpenCode ${service.version} PATCH /api/session/{id} schema must expose permissions`,
    );
    const caps = deriveDriverCaps(service.version, probe);
    assert.equal(caps.sessionPatchPermissions, true);
    assert.ok(!caps.caps_degraded.includes("session_patch_permissions"));

    const forbidden = [".env*", "**/.env*", "**/*.pem"];
    const initialRules = compilePermissions({ isolation: "worktree", forbiddenGlobs: forbidden });
    const widenGlobs = validateWidenGlobs(["src/gen/**"], forbidden, "worktree", {
      allowManifests: false,
    });
    const widenedRules = applyWidenGlobs(initialRules, widenGlobs, forbidden, {
      allowManifests: false,
    });

    const session = await createArchivedSession({
      title: `m2-1-cap-probe-${RUN_SUFFIX}`,
      directory: repo,
      permissions: initialRules,
      archive: true,
    });
    sessionId = session.id;
    const patchRes = await apiRequest(
      "PATCH",
      `/api/session/${encodeURIComponent(session.id)}`,
      { body: { permissions: widenedRules } },
    );
    assert.ok(
      patchRes.status >= 200 && patchRes.status < 300,
      `PATCH /api/session/{id} permissions failed (${patchRes.status}): ${patchRes.text.slice(0, 200)}`,
    );
    const getRes = await apiRequest<{ data?: LiveSessionInfo }>(
      "GET",
      `/api/session/${encodeURIComponent(session.id)}`,
    );
    assert.ok(
      getRes.status >= 200 && getRes.status < 300,
      `GET /api/session/{id} failed (${getRes.status}): ${getRes.text.slice(0, 200)}`,
    );
    const persisted = getRes.data?.data;
    assert.ok(persisted?.id === session.id, "GET /api/session/{id} must return the session");
    const persistedRules = Array.isArray(persisted.permissions) ? persisted.permissions : [];
    assert.ok(persistedRules.length > 0, "GET /api/session/{id} must return persisted permissions");
    const widenAllowIdx = persistedRules.findIndex(
      (r) => r.action === "edit" && r.resource === "src/gen/**" && r.effect === "allow",
    );
    assert.ok(widenAllowIdx >= 0, "persisted permissions must include widened edit allow");
    assert.ok(
      persistedRules.some(
        (r) => r.action === "write" && r.resource === "src/gen/**" && r.effect === "allow",
      ),
      "persisted permissions must include widened write allow",
    );
    const lastForbiddenDenyIdx = persistedRules.reduce(
      (acc, r, i) => (r.action === "edit" && r.resource === "**/*.pem" && r.effect === "deny" ? i : acc),
      -1,
    );
    assert.ok(
      lastForbiddenDenyIdx > widenAllowIdx,
      "forbidden denies must persist after widened allows",
    );

    const fixturePath = writeSanitizedFixture("m2-1-capabilities-probe.json", {
      probe: "M2-1-capabilities",
      verified_at: new Date().toISOString(),
      service_version: service.version,
      driver_caps: caps,
      openapi: {
        path_set_includes_session: probe.paths.has("/api/session/{sessionID}"),
        instruction_entries_path: probe.paths.has(
          "/api/experimental/session/{sessionID}/instructions/entries/{key}",
        ),
        sessionPatchPermissions: probe.sessionPatchPermissions,
      },
      widen_globs: widenGlobs,
      patch_persistence: {
        patch_status: patchRes.status,
        get_status: getRes.status,
        patch_method: "PATCH /api/session/{sessionID} { permissions }",
        get_method: "GET /api/session/{sessionID}",
        initial_rule_count: initialRules.length,
        widened_rule_count: widenedRules.length,
        persisted_rule_count: persistedRules.length,
        persisted_widen_edit_allow: true,
        persisted_widen_write_allow: true,
        persisted_forbidden_deny_last: true,
      },
    });
    console.log(
      JSON.stringify({
        step: "m2-1-live-capabilities-probe",
        fixture: fixturePath,
        version: service.version,
        persisted_rules: persistedRules.length,
      }),
    );
  } finally {
    if (sessionId) {
      await client.deleteSession(sessionId).catch(() => undefined);
    }
    await client.close().catch(() => undefined);
    await closeAgent().catch(() => undefined);
  }
}

async function liveDaemonSection(): Promise<void> {
  const repo = await makeTempRepo("oc-m21live-", { "README.md": "live\n" });
  const stateDir = makeTempDir("oc-m21live-state-");
  const fake = new FakeClient();
  const daemon = new BridgeDaemon({ stateDir, defaultWorkspace: repo, client: asClient(fake) });
  await daemon.listen();
  try {
    const sockPath = path.join(stateDir, "bridge.sock");
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const sock = net.createConnection(sockPath);
      let buf = "";
      sock.setTimeout(10_000);
      sock.on("connect", () => {
        sock.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            callerWorkspace: repo,
            callerConversationId: "live-conv",
            params: {
              name: "opencode_start",
              arguments: {
                goal: "Reply DONE.",
                isolation: "readonly",
                task_id: `oc-m21live${RUN_SUFFIX}`,
                detached: true,
              },
            },
          })}\n`,
        );
      });
      sock.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const parsed = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          sock.destroy();
          resolve(parsed);
        }
      });
      sock.on("error", reject);
      sock.on("timeout", () => {
        sock.destroy();
        reject(new Error("live daemon socket timeout"));
      });
    });
    const result = response.result as { structuredContent?: Record<string, unknown> };
    assert.equal(result.structuredContent?.detached, true, `live detached start: ${JSON.stringify(response).slice(0, 600)}`);
    assert.equal(result.structuredContent?.status, "running");
  } finally {
    await daemon.shutdown().catch(() => undefined);
  }
  console.log(JSON.stringify({ step: "m2-1-live-daemon-detached" }));
}

/* ---------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  const ocBefore = new Set(listOcTmpDirs());
  const prevDefaultModel = process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
  process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = "mock-provider/mock-model#low";
  let restoreConfigEnv: (() => void) | null = isolateUnitConfigEnv();
  const restoreConfigEnvOnce = () => {
    if (restoreConfigEnv) {
      restoreConfigEnv();
      restoreConfigEnv = null;
    }
  };
  try {
    unitDriverCaps();
    await capsIntegration();
    await driverCapsResilience();
    await detachedAndLiveStatus();
    await daemonDispatchDetached();
    await stopGateTests();
    await canonicalSibling();
    await worktreeTaskFromLinkedCheckoutPatchAnchoring();
    pruneTests();
    widenPolicyTests();
    await widenIntegration();
    await maxEscalationsTests();
    await escalationBreachDuringUnlockedVerification();
    nb4BudgetStages();
    await nb5RejectedReceipt();
    await nb6PnpmProbe();
    await detachedRestartPersistence();
    restoreConfigEnvOnce();
    if (!UNIT_ONLY) {
      await liveCapabilitiesProbe();
      await liveDaemonSection();
    }
    console.log(JSON.stringify({ step: "m2-1-e2e-pass", unit_only: UNIT_ONLY }));
  } finally {
    restoreConfigEnvOnce();
    if (prevDefaultModel === undefined) {
      delete process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL;
    } else {
      process.env.OPENCODE_OFFLOAD_DEFAULT_MODEL = prevDefaultModel;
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
  const leaked = listOcTmpDirs().filter((n) => !ocBefore.has(n));
  assert.deepEqual(leaked, [], `zero new /tmp/oc-* dirs after run, leaked: ${leaked.join(", ")}`);
  console.log(JSON.stringify({ step: "m2-1-no-tmp-leaks", leaked: leaked.length }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
