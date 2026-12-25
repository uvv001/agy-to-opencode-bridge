import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SERVER_NAME = "phase0-probe";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const SERVER_STARTED_AT = new Date().toISOString();
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
}

interface RawServiceJson {
  version?: unknown;
  url?: unknown;
  pid?: unknown;
  password?: unknown;
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const activeTimers = new Set<NodeJS.Timeout>();

function writeMessage(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeResult(id: JsonRpcId, result: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    result,
  });
}

function writeError(id: JsonRpcId, code: number, message: string): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function findGitRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

function resolveWorkspaceRoot(): string {
  const cwdRoot = findGitRoot(process.cwd());
  if (cwdRoot) {
    return cwdRoot;
  }
  if (process.env.PLUGIN_ROOT) {
    const pluginGitRoot = findGitRoot(process.env.PLUGIN_ROOT);
    if (pluginGitRoot) {
      return pluginGitRoot;
    }
    const pluginRoot = path.resolve(process.env.PLUGIN_ROOT);
    const pluginsDir = path.dirname(pluginRoot);
    const agentsDir = path.dirname(pluginsDir);
    if (path.basename(pluginsDir) === "plugins" && path.basename(agentsDir) === ".agents") {
      return path.dirname(agentsDir);
    }
  }
  return path.resolve(process.cwd());
}

function resolveSafeLatchPath(rawPath: unknown, requireAiSubdir: boolean): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.includes("\0")) {
    throw new Error("latch_path must be a non-empty path string");
  }
  const workspaceRoot = resolveWorkspaceRoot();
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(workspaceRoot, rawPath);
  const relative = path.relative(workspaceRoot, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("latch_path must resolve inside the workspace root");
  }
  if (requireAiSubdir) {
    if (relative !== ".ai" && !relative.startsWith(`.ai${path.sep}`)) {
      throw new Error("start_latch latch_path must resolve inside .ai/ under the workspace");
    }
  }
  return resolved;
}

function readJsonFileIfPresent(filePath: string): unknown {
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function assertLoopbackServiceUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const normalizedHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new Error(`Refusing non-loopback OpenCode service host: ${parsed.hostname}`);
  }
  return parsed;
}

async function handleProbe(): Promise<ToolCallResult> {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const servicePath = path.join(stateHome, "opencode", "service.json");
  const serviceRaw = JSON.parse(fs.readFileSync(servicePath, "utf8")) as RawServiceJson;

  if (typeof serviceRaw.url !== "string" || !serviceRaw.url) {
    throw new Error("service.json is missing a valid url");
  }
  if (typeof serviceRaw.password !== "string" || !serviceRaw.password) {
    throw new Error("service.json is missing a valid password");
  }

  const parsedUrl = assertLoopbackServiceUrl(serviceRaw.url);
  const authHeader = `Basic ${Buffer.from(`opencode:${serviceRaw.password}`, "utf8").toString("base64")}`;
  const openapiUrl = new URL("/openapi.json", parsedUrl).toString();

  const response = await fetch(openapiUrl, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
    },
  });

  const bodyText = await response.text();
  let openapiPathCount = 0;
  if (response.ok) {
    const openapiDoc = JSON.parse(bodyText) as { paths?: Record<string, unknown> };
    if (openapiDoc.paths && typeof openapiDoc.paths === "object") {
      openapiPathCount = Object.keys(openapiDoc.paths).length;
    }
  }

  const allEnvKeys = Object.keys(process.env);
  const antigravityEnvKeys = allEnvKeys.filter((key) => key.startsWith("ANTIGRAVITY_")).sort();

  const result: Record<string, unknown> = {
    ok: response.ok,
    serviceUrlHost: parsedUrl.host,
    serviceVersion: typeof serviceRaw.version === "string" ? serviceRaw.version : null,
    servicePid: typeof serviceRaw.pid === "number" ? serviceRaw.pid : null,
    openapiStatus: response.status,
    openapiPathCount,
    bridgePid: process.pid,
    bridgePpid: process.ppid,
    startedAt: SERVER_STARTED_AT,
    envKeyCount: allEnvKeys.length,
    antigravityEnvKeys,
    pluginRootSet: Boolean(process.env.PLUGIN_ROOT),
    pluginDataSet: Boolean(process.env.PLUGIN_DATA),
  };

  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

async function handleSleepThenReturn(args: Record<string, unknown>): Promise<ToolCallResult> {
  const requestedSeconds = clampInt(args.seconds, 1, 3600, 240);
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const deadlineMs = startMs + requestedSeconds * 1000;

  let resolvedLatch: string | null = null;
  if (typeof args.latch_path === "string" && args.latch_path.trim().length > 0) {
    resolvedLatch = resolveSafeLatchPath(args.latch_path, false);
  }

  let trigger: "latch" | "timer" = "timer";
  let latchPayload: unknown;

  if (resolvedLatch) {
    while (true) {
      if (fs.existsSync(resolvedLatch)) {
        trigger = "latch";
        latchPayload = readJsonFileIfPresent(resolvedLatch);
        break;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      await sleep(Math.min(1000, remainingMs));
    }
  } else {
    await sleep(requestedSeconds * 1000);
  }

  const result: Record<string, unknown> = {
    status: "completed",
    trigger,
    requestedSeconds,
    elapsedMs: Date.now() - startMs,
    startedAt,
    completedAt: new Date().toISOString(),
    bridgePid: process.pid,
    ...(latchPayload !== undefined ? { latchPayload } : {}),
  };

  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

async function handleStartLatch(args: Record<string, unknown>): Promise<ToolCallResult> {
  const latchPath = resolveSafeLatchPath(args.latch_path, true);
  const seconds = clampInt(args.seconds, 1, 3600, 240);

  fs.mkdirSync(path.dirname(latchPath), { recursive: true });
  fs.rmSync(latchPath, { force: true });

  const scheduledAt = new Date().toISOString();
  const timer = setTimeout(() => {
    activeTimers.delete(timer);
    try {
      fs.mkdirSync(path.dirname(latchPath), { recursive: true });
      const payload = {
        ready: true,
        writtenAt: new Date().toISOString(),
        bridgePid: process.pid,
        scheduledSeconds: seconds,
      };
      const tmpPath = `${latchPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, "utf8");
      fs.renameSync(tmpPath, latchPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[phase0-probe] start_latch timer write failed: ${message}\n`);
    }
  }, seconds * 1000);
  activeTimers.add(timer);

  const result: Record<string, unknown> = {
    status: "scheduled",
    latchPath,
    seconds,
    scheduledAt,
    bridgePid: process.pid,
  };

  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

async function handlePollNoop(args: Record<string, unknown>): Promise<ToolCallResult> {
  const latchPath = resolveSafeLatchPath(args.latch_path, false);
  const waitMs = clampInt(args.wait_ms, 100, 45000, 30000);
  const startMs = Date.now();
  const deadlineMs = startMs + waitMs;

  while (true) {
    if (fs.existsSync(latchPath)) {
      const payload = readJsonFileIfPresent(latchPath);
      const result: Record<string, unknown> = {
        ready: true,
        elapsedMs: Date.now() - startMs,
        payload,
        bridgePid: process.pid,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(500, remainingMs));
  }

  const result: Record<string, unknown> = {
    ready: false,
    elapsedMs: Date.now() - startMs,
    bridgePid: process.pid,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "probe",
    description:
      "Inspect OpenCode loopback service health (/openapi.json) and report process/env key-name metadata without exposing secrets.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "sleep_then_return",
    description:
      "Sleep for up to `seconds` (1..3600) or until optional `latch_path` appears, then return completion metadata.",
    inputSchema: {
      type: "object",
      properties: {
        seconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          default: 240,
          description: "Duration to sleep in seconds (clamped to 1..3600).",
        },
        latch_path: {
          type: "string",
          description: "Optional latch file path inside the workspace; completes early if present.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "start_latch",
    description:
      "Schedule an atomic latch JSON write inside .ai/ after `seconds` (1..3600) and return immediately.",
    inputSchema: {
      type: "object",
      properties: {
        latch_path: {
          type: "string",
          description: "Target latch file path under .ai/ in the workspace.",
        },
        seconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          default: 240,
          description: "Delay in seconds before writing the latch file (clamped to 1..3600).",
        },
      },
      required: ["latch_path", "seconds"],
      additionalProperties: false,
    },
  },
  {
    name: "poll_noop",
    description:
      "Poll `latch_path` every 500ms up to `wait_ms` (100..45000, default 30000) and report whether it is ready.",
    inputSchema: {
      type: "object",
      properties: {
        latch_path: {
          type: "string",
          description: "Latch file path inside the workspace to poll.",
        },
        wait_ms: {
          type: "integer",
          minimum: 100,
          maximum: 45000,
          default: 30000,
          description: "Maximum wait time in milliseconds (clamped to 100..45000).",
        },
      },
      required: ["latch_path"],
      additionalProperties: false,
    },
  },
];

async function dispatchToolCall(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  switch (name) {
    case "probe":
      return handleProbe();
    case "sleep_then_return":
      return handleSleepThenReturn(args);
    case "start_latch":
      return handleStartLatch(args);
    case "poll_noop":
      return handlePollNoop(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRequest(msg: JsonRpcRequest): Promise<void> {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined || msg.id === null;
  const method = typeof msg.method === "string" ? msg.method : "";

  if (!method) {
    if (!isNotification) {
      writeError(id, -32600, "Invalid Request: missing method");
    }
    return;
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return;
  }

  if (isNotification) {
    return;
  }

  if (method === "initialize") {
    const params =
      msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
    const protocolVersion =
      typeof params.protocolVersion === "string" && params.protocolVersion.length > 0
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
    writeResult(id, {
      protocolVersion,
      capabilities: {
        tools: {},
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
    });
    return;
  }

  if (method === "ping") {
    writeResult(id, {});
    return;
  }

  if (method === "tools/list") {
    writeResult(id, { tools: TOOL_DEFINITIONS });
    return;
  }

  if (method === "tools/call") {
    const params =
      msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (!toolName) {
      writeError(id, -32602, "Invalid params: missing tool name");
      return;
    }

    try {
      const result = await dispatchToolCall(toolName, toolArgs);
      writeResult(id, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errorResult: ToolCallResult = {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
      };
      writeResult(id, errorResult);
    }
    return;
  }

  writeError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let parsed: JsonRpcRequest;
  try {
    parsed = JSON.parse(trimmed) as JsonRpcRequest;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[phase0-probe] JSON parse error: ${message}\n`);
    writeError(null, -32700, "Parse error");
    return;
  }
  void handleRequest(parsed).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[phase0-probe] unhandled request error: ${message}\n`);
    if (parsed.id !== undefined && parsed.id !== null) {
      writeError(parsed.id, -32603, message);
    }
  });
});

rl.on("close", () => {
  for (const timer of activeTimers) {
    clearTimeout(timer);
  }
  activeTimers.clear();
  process.exit(0);
});
