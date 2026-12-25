import assert from "node:assert/strict";
import { execFile as execFileCb, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { scrubbedEnv } from "../../../src/bridge/env.ts";
import { EXPECTED_TOOL_NAMES } from "../../../src/bridge/tools.ts";
import { REPO_ROOT, apiRequest, closeAgent } from "../lib/opencode-client.ts";
import {
  makeIsolatedStateDir,
  resolveBridgeServerPath,
  resolveCompatTestModel,
  resolvePluginRoot,
  shutdownTestDaemon,
} from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);

const EXPECTED_TOOLS = EXPECTED_TOOL_NAMES;

interface JsonRpcResponse {
  jsonrpc: string;
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly stderrLines: string[] = [];
  private nextId = 1;

  constructor(
    entryScriptAbs: string,
    opts: { cwd?: string; stateDir?: string; conversationId?: string; extraEnv?: Record<string, string> } = {},
  ) {
    const absScript = entryScriptAbs;
    const pluginRoot = resolvePluginRoot();
    this.child = spawn("node", [absScript], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: {
        ...scrubbedEnv({
          PLUGIN_ROOT: pluginRoot,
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

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 120_000,
  ): Promise<Record<string, unknown>> {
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

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 120_000,
  ): Promise<Record<string, unknown>> {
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

  async close(): Promise<void> {
    this.child.stdin.end();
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

async function runGit(args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd: REPO_ROOT,
    env: scrubbedEnv(),
    encoding: "utf8",
  });
  return stdout;
}

async function main(): Promise<void> {
  const stateDir = makeIsolatedStateDir();
  const mcp = new StdioMcpClient(resolveBridgeServerPath(), { cwd: REPO_ROOT, stateDir });
  let taskId: string | undefined;
  let taskSessionId: string | undefined;
  let worktreeDir: string | undefined;
  let branchName: string | undefined;

  try {
    const init = await mcp.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "v01-bridge-e2e", version: "0.1.0" },
    });
    assert.equal((init.serverInfo as { name?: string })?.name, "opencode-offload");
    mcp.notify("notifications/initialized", {});

    const listRes = await mcp.request("tools/list", {});
    const toolNames = ((listRes.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(toolNames.includes(expected), `Missing tool in tools/list: ${expected}`);
    }
    assert.equal(toolNames.length, EXPECTED_TOOLS.length);

    console.log(JSON.stringify({ step: "tools/list", count: toolNames.length, tools: toolNames }));

    const runRes = await mcp.callTool("opencode_run", {
      isolation: "worktree",
      model: resolveCompatTestModel(),
      goal: "Create a file named DOGFOOD_SMOKE.txt containing 'DOGFOOD_V01_OK', then run shell command 'cat DOGFOOD_SMOKE.txt' and reply with its contents. Do not invoke any skills.",
    });

    taskId = String(runRes.task_id ?? "");
    assert.ok(taskId.startsWith("oc-"), `Unexpected task_id: ${taskId}`);
    worktreeDir = String(runRes.working_dir ?? "");
    const escalation = runRes.escalation as
      | { kind?: string; action?: string; resources?: string[] }
      | undefined;

    console.log(
      JSON.stringify({
        step: "opencode_run",
        task_id: taskId,
        status: runRes.status,
        escalation_kind: escalation?.kind,
        escalation_action: escalation?.action,
        escalation_resources: escalation?.resources,
      }),
    );

    assert.equal(
      runRes.status,
      "needs_permission",
      `Expected needs_permission, got ${JSON.stringify(runRes)}`,
    );
    assert.equal(escalation?.kind, "permission");
    assert.equal(escalation?.action, "shell");

    const completed = await mcp.callTool("opencode_reply_await", {
      task_id: taskId,
      decision: "once",
    });

    const gitInfo = completed.git as
      | { branch?: string; base_sha?: string; head_sha?: string; changed_files?: string[]; diff_stat?: string }
      | undefined;
    const usage = completed.usage as
      | { tokens_tree?: { total?: number }; cost_usd_tree?: number; session_count?: number }
      | undefined;
    const artifacts = completed.artifacts as
      | { patch_path?: string; events_path?: string }
      | undefined;

    branchName = gitInfo?.branch;
    taskSessionId = String(completed.session_id ?? runRes.session_id ?? "");

    console.log(
      JSON.stringify({
        step: "opencode_reply_await",
        task_id: taskId,
        status: completed.status,
        branch: branchName,
        changed_files: gitInfo?.changed_files,
        tokens_tree: usage?.tokens_tree,
        cost_usd_tree: usage?.cost_usd_tree,
        patch_path: artifacts?.patch_path,
        summary: completed.summary,
      }),
    );

    assert.equal(
      completed.status,
      "completed",
      `Expected completed, got ${JSON.stringify(completed)}`,
    );
    assert.ok(branchName?.startsWith("agent/"), `Expected agent/ branch, got ${branchName}`);
    assert.ok(
      gitInfo?.changed_files?.includes("DOGFOOD_SMOKE.txt"),
      `Expected DOGFOOD_SMOKE.txt in changed_files: ${JSON.stringify(gitInfo?.changed_files)}`,
    );
    assert.ok((usage?.tokens_tree?.total ?? 0) > 0, "Expected non-zero usage.tokens_tree.total");
    assert.ok(artifacts?.patch_path && fs.existsSync(artifacts.patch_path), "Expected patch_path on disk");

    const patchRes = await mcp.callTool("opencode_read_artifact", {
      task_id: taskId,
      kind: "patch",
      offset: 0,
      limit: 8000,
    });
    const patchContent = String(patchRes.content ?? "");
    assert.ok(patchContent.includes("DOGFOOD_V01_OK"), "Expected DOGFOOD_V01_OK in changes.patch");

    console.log(
      JSON.stringify({
        step: "opencode_read_artifact",
        kind: "patch",
        total_length: patchRes.total_length,
        contains_marker: patchContent.includes("DOGFOOD_V01_OK"),
      }),
    );
  } finally {
    if (taskId) {
      const cleanupRes = await mcp
        .callTool("opencode_cleanup", { task_id: taskId, delete_branch: true })
        .catch((err) => ({ cleanup_error: String(err) }));
      console.log(JSON.stringify({ step: "opencode_cleanup", ...cleanupRes }));

      if (worktreeDir) {
        assert.equal(fs.existsSync(worktreeDir), false, `Worktree still exists: ${worktreeDir}`);
      }
      if (branchName) {
        const branchList = (await runGit(["branch", "--list", branchName])).trim();
        assert.equal(branchList, "", `Branch still exists: ${branchList}`);
      }
    }

    await mcp.close();
    await shutdownTestDaemon(stateDir);

    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, "DOGFOOD_SMOKE.txt")),
      false,
      "DOGFOOD_SMOKE.txt leaked into main checkout",
    );
    const gitStatus = await runGit(["status", "--short"]);
    assert.equal(
      gitStatus.includes("DOGFOOD_SMOKE.txt"),
      false,
      `DOGFOOD_SMOKE.txt appeared in git status: ${gitStatus}`,
    );

    // The task's own session must be gone. Other sessions (e.g. the host
    // orchestrator session driving this very e2e via offload) may legitimately
    // remain active, so do not assert a globally-empty active map.
    let activeMap: Record<string, unknown> = {};
    const activeDeadline = Date.now() + 15_000;
    for (;;) {
      const activeRes = await apiRequest<{ data?: Record<string, unknown> }>(
        "GET",
        "/api/session/active",
      );
      assert.equal(activeRes.status, 200);
      activeMap = activeRes.data?.data ?? {};
      if (!taskSessionId || !(taskSessionId in activeMap)) {
        break;
      }
      if (Date.now() >= activeDeadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(
      !taskSessionId || !(taskSessionId in activeMap),
      `Task session ${taskSessionId} still active after cleanup: ${JSON.stringify(activeMap)}`,
    );

    console.log(
      JSON.stringify({
        step: "teardown_verified",
        active_sessions: activeMap,
        main_checkout_clean: true,
      }),
    );

    await closeAgent();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
