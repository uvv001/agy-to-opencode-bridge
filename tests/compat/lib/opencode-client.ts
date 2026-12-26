import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { resolveConfiguredDefaultModel } from "../../../src/bridge/state-dir.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
/** Ignored local scratch directory for compat probe outputs (never committed to git). */
export const FIXTURES_DIR = path.join(REPO_ROOT, ".ai", "compat-runs");
export const RAW_RUNS_DIR = path.join(REPO_ROOT, ".ai", "compat-runs", "raw");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
export const MAX_HTTP_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_SSE_ERROR_BYTES = 16 * 1024;
export const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
const SAFE_METRIC_KEY_RE = /^(?:progressToken|(?:.*_)?tokens(?:_tree)?)$/i;
const SECRET_KEY_RE =
  /pass(word|phrase)?|secret|api[_-]?key|auth(orization)?|cookie|credential|bearer|(?:^|[_-])(?:token|ticket)$|(?:access|refresh|id|csrf|session|bearer|oauth|pty)Token$/i;
const AUTH_SCHEME_RE = /\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{6,}/gi;

const knownSecrets = new Set<string>();
let sharedAgent: http.Agent | null = null;

export interface ServiceInfo {
  id: string;
  version: string;
  url: string;
  pid: number;
  authHeader: string;
  statePath: string;
}

export interface ApiRequestOptions {
  directory?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  serviceInfo?: ServiceInfo;
  maxBytes?: number;
  maxResponseBytes?: number;
  maxHttpResponseBytes?: number;
}

export interface ApiResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  data: T;
  text: string;
}

export interface SseEvent {
  event?: string;
  id?: string;
  data: string;
  raw: string;
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface CreateArchivedSessionOptions {
  title?: string;
  directory?: string;
  agent?: string;
  model?: ModelRef;
  permissions?: PermissionRule[];
  metadata?: Record<string, unknown>;
  /** Defaults to true: patches `archived: true` immediately after creation. */
  archive?: boolean;
}

interface RawServiceJson {
  id?: unknown;
  version?: unknown;
  url?: unknown;
  pid?: unknown;
  password?: unknown;
}

export function getAgent(): http.Agent {
  if (!sharedAgent) {
    sharedAgent = new http.Agent({ keepAlive: true, timeout: 0 });
  }
  return sharedAgent;
}

export async function closeAgent(): Promise<void> {
  if (sharedAgent) {
    const agent = sharedAgent;
    sharedAgent = null;
    agent.destroy();
  }
}

function abortErrorFor(signal?: AbortSignal): Error {
  const reason = (signal as { reason?: unknown } | undefined)?.reason;
  if (
    reason &&
    typeof reason === "object" &&
    "message" in reason &&
    typeof (reason as { message?: unknown }).message === "string" &&
    (reason as { message: string }).message
  ) {
    const err = new Error((reason as { message: string }).message);
    const name = (reason as { name?: unknown }).name;
    err.name = typeof name === "string" && name ? name : "AbortError";
    return err;
  }
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

interface OpenHttpResult {
  req: http.ClientRequest;
  res: http.IncomingMessage;
  cleanup: () => void;
}

async function openHttpResponse(
  targetUrl: URL,
  opts: {
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    signal?: AbortSignal;
  },
): Promise<OpenHttpResult> {
  assertLoopbackUrl(targetUrl.toString());
  if (opts.signal?.aborted) {
    throw abortErrorFor(opts.signal);
  }
  const hostname = targetUrl.hostname.replace(/^\[|\]$/g, "");
  const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
  return new Promise<OpenHttpResult>((resolve, reject) => {
    let settled = false;
    let reqRef: http.ClientRequest | undefined;
    let resRef: http.IncomingMessage | undefined;
    const cleanup = () => {
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      const err = abortErrorFor(opts.signal);
      try {
        resRef?.destroy(err);
      } catch {
        // ignore
      }
      try {
        reqRef?.destroy(err);
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let req: http.ClientRequest;
    try {
      req = http.request({
        protocol: targetUrl.protocol,
        hostname,
        port,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: opts.method.toUpperCase(),
        headers: opts.headers,
        agent: getAgent(),
        timeout: 0,
      });
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    reqRef = req;
    req.setTimeout(0);
    req.on("response", (res) => {
      resRef = res;
      try {
        (res as unknown as { setTimeout?: (ms: number) => void }).setTimeout?.(0);
      } catch {
        // ignore
      }
      if (settled) {
        try {
          res.destroy();
        } catch {
          // ignore
        }
        return;
      }
      settled = true;
      resolve({ req, res, cleanup });
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(opts.signal?.aborted ? abortErrorFor(opts.signal) : err);
      }
    });
    req.on("close", () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(
          opts.signal?.aborted
            ? abortErrorFor(opts.signal)
            : new Error("Premature close before HTTP response headers"),
        );
      }
    });
    try {
      if (opts.body && opts.body.length > 0) {
        req.write(opts.body);
      }
      req.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

export function readAllText(
  res: http.IncomingMessage,
  maxBytes: number = MAX_HTTP_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  const limit =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes >= 0
      ? maxBytes
      : MAX_HTTP_RESPONSE_BYTES;
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let ended = false;
    let done = false;
    const cleanupSignal = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (!done) {
        done = true;
        cleanupSignal();
        reject(err);
      }
    };
    const succeed = () => {
      if (!done) {
        done = true;
        cleanupSignal();
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    };
    const onAbort = () => {
      fail(abortErrorFor(signal));
      try {
        res.destroy();
      } catch {
        // ignore
      }
    };
    if (signal?.aborted) {
      fail(abortErrorFor(signal));
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    res.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > limit) {
        fail(new Error(`HTTP response body exceeded ${limit} bytes`));
        try {
          res.destroy();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(buf);
    });
    res.on("end", () => {
      ended = true;
      succeed();
    });
    res.on("aborted", () => {
      if (signal?.aborted) fail(abortErrorFor(signal));
      else fail(new Error("Premature close: HTTP response aborted before completion"));
    });
    res.on("error", (err: Error) => {
      if (signal?.aborted) fail(abortErrorFor(signal));
      else fail(err);
    });
    res.on("close", () => {
      if (signal?.aborted) fail(abortErrorFor(signal));
      else if (!ended && !res.complete) {
        fail(new Error("Premature close: HTTP response closed before completion"));
      } else if (!ended) {
        succeed();
      }
    });
  });
}

export function readBoundedPrefix(
  res: http.IncomingMessage,
  maxBytes: number = MAX_SSE_ERROR_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  const limit =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes >= 0
      ? maxBytes
      : MAX_SSE_ERROR_BYTES;
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let done = false;
    const cleanupSignal = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = () => {
      if (!done) {
        done = true;
        cleanupSignal();
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    };
    const onAbort = () => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      finish();
    };
    if (signal?.aborted) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      finish();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    res.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > limit) {
        const remaining = limit - (totalBytes - buf.length);
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        try {
          res.destroy();
        } catch {
          // ignore
        }
        finish();
        return;
      }
      chunks.push(buf);
    });
    res.on("end", finish);
    res.on("aborted", finish);
    res.on("error", finish);
    res.on("close", finish);
  });
}

function headersToRecord(
  headers: http.IncomingHttpHeaders,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export function assertLoopbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid OpenCode service URL: ${redactString(rawUrl, false)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Refusing OpenCode service URL with embedded userinfo credentials (username/password)",
    );
  }
  if (parsed.protocol !== "http:") {
    throw new Error(`Refusing non-http OpenCode service URL scheme: ${parsed.protocol}`);
  }
  const normalizedHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new Error(
      `Refusing non-loopback OpenCode service host: ${redactString(parsed.hostname, false)}`,
    );
  }
  return parsed;
}

export function loadServiceInfo(): ServiceInfo {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const statePath = path.join(stateHome, "opencode", "service.json");
  const rawText = fs.readFileSync(statePath, "utf8");
  const raw = JSON.parse(rawText) as RawServiceJson;

  let encoded = "";
  let authHeader = "";
  if (typeof raw.password === "string" && raw.password) {
    encoded = Buffer.from(`opencode:${raw.password}`, "utf8").toString("base64");
    authHeader = `Basic ${encoded}`;
    knownSecrets.add(raw.password);
    knownSecrets.add(encoded);
    knownSecrets.add(authHeader);
  }

  if (typeof raw.url !== "string" || !raw.url) {
    throw new Error(`Missing url in ${statePath}`);
  }
  assertLoopbackUrl(raw.url);

  if (typeof raw.password !== "string" || !raw.password) {
    throw new Error(`Missing password in ${statePath}`);
  }

  const info: ServiceInfo = {
    id: typeof raw.id === "string" ? raw.id : "",
    version: typeof raw.version === "string" ? raw.version : "",
    url: raw.url,
    pid: typeof raw.pid === "number" ? raw.pid : 0,
    authHeader,
    statePath,
  };

  // Prevent accidental leakage if info is passed to JSON.stringify or console.log.
  Object.defineProperty(info, "authHeader", {
    value: authHeader,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(info, "toJSON", {
    value: () => ({
      id: info.id,
      version: info.version,
      url: info.url,
      pid: info.pid,
      statePath: redactString(info.statePath, true),
    }),
    enumerable: false,
  });

  return info;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactString(input: string, replaceHome: boolean): string {
  let out = input.replace(AUTH_SCHEME_RE, (_m, scheme: string) => `${scheme} [REDACTED]`);
  for (const secret of knownSecrets) {
    if (secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  if (replaceHome) {
    const home = os.homedir();
    if (home) {
      const homeRe = new RegExp(escapeRegExp(home), "g");
      out = out.replace(homeRe, "<HOME>");
    }
  }
  return out;
}

function sanitizeInternal<T>(val: T, replaceHome: boolean, seen = new WeakSet<object>()): T {
  if (val === null || val === undefined) {
    return val;
  }
  if (typeof val === "string") {
    return redactString(val, replaceHome) as T;
  }
  if (typeof val !== "object") {
    return val;
  }
  if (seen.has(val)) {
    return "[Circular]" as T;
  }
  seen.add(val);

  if (Array.isArray(val)) {
    return val.map((item) => sanitizeInternal(item, replaceHome, seen)) as T;
  }

  if (val instanceof Error) {
    return {
      name: val.name,
      message: redactString(val.message, replaceHome),
    } as T;
  }

  const out: Record<string, unknown> = {};
  for (const [key, rawChild] of Object.entries(val as Record<string, unknown>)) {
    if (!SAFE_METRIC_KEY_RE.test(key) && SECRET_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = sanitizeInternal(rawChild, replaceHome, seen);
    }
  }
  return out as T;
}

export function redactObject<T = unknown>(val: T): T {
  return sanitizeInternal(val, true);
}

function redactSecretsOnly<T = unknown>(val: T): T {
  return sanitizeInternal(val, false);
}

function resolveSafeChildPath(baseDir: string, filename: string): string {
  const target = path.resolve(baseDir, filename);
  const rel = path.relative(baseDir, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Invalid target path outside ${baseDir}: ${filename}`);
  }
  return target;
}

export function writeSanitizedFixture(filename: string, payload: unknown): string {
  const target = resolveSafeChildPath(FIXTURES_DIR, filename);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const sanitized = redactObject(payload);
  const content = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized, null, 2) + "\n";
  fs.writeFileSync(target, content, "utf8");
  return target;
}

export function writeRawRunLog(filename: string, payload: unknown): string {
  const target = resolveSafeChildPath(RAW_RUNS_DIR, filename);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const sanitized = redactSecretsOnly(payload);
  const content = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized, null, 2) + "\n";
  fs.writeFileSync(target, content, "utf8");
  return target;
}

export function resolveTestModel(): ModelRef {
  const override =
    process.env.OPENCODE_E2E_MODEL?.trim() ||
    process.env.PHASE0_MODEL?.trim() ||
    resolveConfiguredDefaultModel() ||
    "";
  if (override) {
    const [modelSlug, variant] = override.split("#", 2);
    const slashIdx = modelSlug.indexOf("/");
    if (slashIdx > 0 && slashIdx < modelSlug.length - 1) {
      return {
        providerID: modelSlug.slice(0, slashIdx),
        id: modelSlug.slice(slashIdx + 1),
        ...(variant ? { variant } : {}),
      };
    }
    throw new Error(`Invalid test model format "${override}"; expected providerID/modelID[#variant]`);
  }
  throw new Error(
    `No OpenCode test model configured. Set OPENCODE_E2E_MODEL="provider/model[#variant]" (or configure ~/.config/opencode-offload/config.json via the "opencode-offload-configure" skill) before running live OpenCode compatibility tests.`,
  );
}

export async function apiRequest<T = unknown>(
  method: string,
  apiPath: string,
  opts: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  if (opts.signal?.aborted) {
    throw abortErrorFor(opts.signal);
  }
  const service = opts.serviceInfo ?? loadServiceInfo();
  assertLoopbackUrl(service.url);
  const targetUrl = new URL(apiPath, service.url);
  assertLoopbackUrl(targetUrl.toString());
  const headers: Record<string, string> = {
    ...(opts.headers ?? {}),
    authorization: service.authHeader,
  };
  if (opts.directory) {
    headers["x-opencode-directory"] = encodeURIComponent(opts.directory);
  }

  let bodyBytes: Buffer | undefined;
  if (opts.body !== undefined) {
    if (typeof opts.body === "string") {
      bodyBytes = Buffer.from(opts.body, "utf8");
    } else if (opts.body instanceof Uint8Array) {
      bodyBytes = Buffer.from(opts.body);
    } else {
      bodyBytes = Buffer.from(JSON.stringify(opts.body), "utf8");
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
    headers["content-length"] = String(bodyBytes.length);
  }

  const { res, cleanup } = await openHttpResponse(targetUrl, {
    method: method.toUpperCase(),
    headers,
    body: bodyBytes,
    signal: opts.signal,
  });
  try {
    const status = res.statusCode ?? 0;
    const responseHeaders = headersToRecord(res.headers);
    let text: string;
    try {
      text = await readAllText(res, opts.maxBytes ?? opts.maxResponseBytes ?? opts.maxHttpResponseBytes, opts.signal);
    } catch (err) {
      if (opts.signal?.aborted) throw abortErrorFor(opts.signal);
      throw err;
    }
    const contentType = responseHeaders["content-type"] ?? "";
    let data: unknown = undefined;
    if (text.length > 0 && (contentType.includes("json") || text.startsWith("{") || text.startsWith("["))) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    return {
      status,
      headers: responseHeaders,
      data: data as T,
      text,
    };
  } finally {
    cleanup();
  }
}

function parseSseBlock(block: string): SseEvent | null {
  const lines = block.split(/\r?\n/);
  let event: string | undefined;
  let id: string | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      event = value;
    } else if (field === "id") {
      id = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (event === undefined && id === undefined && dataLines.length === 0) {
    return null;
  }
  return {
    ...(event !== undefined ? { event } : {}),
    ...(id !== undefined ? { id } : {}),
    data: dataLines.join("\n"),
    raw: block,
  };
}

export async function* openSseStream(
  apiPath: string,
  opts: { directory?: string; signal?: AbortSignal; serviceInfo?: ServiceInfo } = {},
): AsyncGenerator<SseEvent> {
  if (opts.signal?.aborted) {
    throw abortErrorFor(opts.signal);
  }
  const service = opts.serviceInfo ?? loadServiceInfo();
  assertLoopbackUrl(service.url);
  const targetUrl = new URL(apiPath, service.url);
  assertLoopbackUrl(targetUrl.toString());
  const headers: Record<string, string> = {
    accept: "text/event-stream",
    authorization: service.authHeader,
  };
  if (opts.directory) {
    headers["x-opencode-directory"] = encodeURIComponent(opts.directory);
  }

  const { req, res, cleanup } = await openHttpResponse(targetUrl, {
    method: "GET",
    headers,
    signal: opts.signal,
  });
  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    const errBody = await readBoundedPrefix(res, MAX_SSE_ERROR_BYTES, opts.signal)
      .catch(() => "")
      .finally(() => cleanup());
    throw new Error(
      `SSE stream ${targetUrl.pathname} failed with HTTP ${status}: ${redactString(errBody.slice(0, 200), false)}`,
    );
  }

  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    for await (const chunk of res) {
      if (opts.signal?.aborted) {
        break;
      }
      buffer += decoder.decode(chunk as Buffer, { stream: true });

      while (true) {
        if (opts.signal?.aborted) return;
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match || match.index === undefined) {
          break;
        }
        if (match.index > MAX_SSE_BUFFER_CHARS) {
          buffer = buffer.slice(match.index + match[0].length);
          continue;
        }
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseBlock(block);
        if (parsed) {
          if (opts.signal?.aborted) return;
          yield parsed;
          if (opts.signal?.aborted) return;
        }
      }
    }

    if (buffer.trim().length > 0) {
      const parsed = parseSseBlock(buffer);
      if (parsed) {
        yield parsed;
      }
    }
  } finally {
    cleanup();
    try {
      req.destroy();
    } catch {
      // ignore
    }
    if (!res.complete) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }
}

export interface SessionInfo {
  id: string;
  parentID?: string;
  projectID: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  outcome?: "succeeded" | "failed" | "interrupted";
  time: {
    created: number;
    updated: number;
    busy?: number;
    idle?: number;
    viewed?: number;
    archived?: number;
  };
  metadata?: Record<string, unknown>;
  permissions?: PermissionRule[];
  location: { directory: string };
}

export async function createArchivedSession(opts: CreateArchivedSessionOptions = {}): Promise<SessionInfo> {
  const createBody: Record<string, unknown> = {
    title: opts.title ?? `phase0-disposable-${Date.now()}`,
    model: opts.model ?? resolveTestModel(),
    metadata: {
      phase0: true,
      ...(opts.metadata ?? {}),
    },
  };
  if (opts.directory) {
    createBody.location = { directory: opts.directory };
  }
  if (opts.agent) {
    createBody.agent = opts.agent;
  }
  if (opts.permissions) {
    createBody.permissions = opts.permissions;
  }

  const createRes = await apiRequest<{ data: SessionInfo }>("POST", "/api/session", {
    directory: opts.directory,
    body: createBody,
  });
  if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.data?.id) {
    throw new Error(
      `POST /api/session failed (${createRes.status}): ${redactString(createRes.text.slice(0, 300), false)}`,
    );
  }

  const session = createRes.data.data;
  if (opts.archive !== false) {
    await archiveSessionSafe(session.id);
  }
  return session;
}

export async function archiveSessionSafe(sessionId: string): Promise<boolean> {
  try {
    const res = await apiRequest("PATCH", `/api/session/${encodeURIComponent(sessionId)}`, {
      body: { archived: true },
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

export async function deleteSessionSafe(sessionId: string): Promise<boolean> {
  try {
    const res = await apiRequest("DELETE", `/api/session/${encodeURIComponent(sessionId)}`);
    return res.status === 204 || res.status === 200 || res.status === 404;
  } catch {
    return false;
  }
}
