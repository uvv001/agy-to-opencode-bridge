import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { redactSecrets, registerKnownSecret } from "./env.ts";
import type { PermissionRule } from "./policy.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
export const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
export const MAX_HTTP_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_SSE_ERROR_BYTES = 16 * 1024;

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface TokenBreakdown {
  input: number;
  output: number;
  reasoning: number;
  cache: {
    read: number;
    write: number;
  };
  total: number;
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

export interface ShellJobInfo {
  id: string;
  status: "running" | "exited" | "timeout" | "killed";
  command: string;
  cwd: string;
  shell: string;
  file?: string;
  pid?: number;
  exit?: number | null;
  signal?: string;
  sessionID?: string;
  sessionId?: string;
  location?: { directory?: string };
  metadata?: Record<string, unknown>;
  time?: { started: number; completed?: number };
}

/** True when `candidate` equals `directory` or is a child subdirectory of it. */
export function isPathWithinDirectory(candidate: string, directory: string): boolean {
  const resolvedDir = path.resolve(directory);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedCandidate === resolvedDir) {
    return true;
  }
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

export function shellJobDirectory(job: ShellJobInfo): string {
  return job.cwd || job.location?.directory || "";
}

export interface PendingPermission {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  source?: {
    type?: string;
    messageID?: string;
    id?: string;
  };
}

export interface FormFieldOption {
  value: string;
  label: string;
  description?: string;
}

export interface FormField {
  key: string;
  title?: string;
  label?: string;
  description?: string;
  type: string;
  options?: FormFieldOption[];
  custom?: boolean;
}

export interface FormInfo {
  id: string;
  sessionID: string;
  title?: string;
  metadata?: Record<string, unknown>;
  fields: FormField[];
}

export interface MessagePart {
  type?: string;
  text?: string;
  name?: string;
  state?: Record<string, unknown>;
}

export interface SessionMessageError {
  type?: unknown;
  status?: unknown;
  retryAfterMs?: unknown;
  message?: unknown;
  name?: unknown;
  [key: string]: unknown;
}

export interface SessionMessage {
  id?: string;
  type?: string;
  content?: MessagePart[];
  error?: SessionMessageError | unknown;
  data?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

function extractIdleErrorObject(msg: SessionMessage): Record<string, unknown> | undefined {
  if (typeof msg.error === "string" && msg.error.trim()) {
    return { message: msg.error.trim() };
  }
  const dataProps = (msg.data as Record<string, unknown> | undefined)?.properties;
  const dataPropsObj =
    dataProps && typeof dataProps === "object" && !Array.isArray(dataProps)
      ? (dataProps as Record<string, unknown>)
      : undefined;
  const candidates: unknown[] = [
    msg.error,
    msg.data?.error,
    msg.properties?.error,
    dataPropsObj?.error,
    dataPropsObj,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return { message: candidate.trim() };
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  // Some OpenCode payloads flatten error fields onto the idle message itself.
  if (
    typeof msg.error_type === "string" ||
    typeof msg.error_message === "string" ||
    typeof msg.status === "number" ||
    typeof msg.retryAfterMs === "number"
  ) {
    return msg as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Extracts a redacted one-line diagnostic from the latest `type: "idle"`
 * message when the root session ends failed/interrupted (e.g. provider
 * 429 free-limit with retryAfterMs). `order` describes the array ordering:
 * `"desc"` (default, newest first) iterates forward; `"asc"` (oldest first)
 * iterates from the end.
 */
export function extractLatestIdleError(
  messages: SessionMessage[],
  order: "desc" | "asc" = "desc",
): string | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  const start = order === "asc" ? messages.length - 1 : 0;
  const end = order === "asc" ? -1 : messages.length;
  const step = order === "asc" ? -1 : 1;
  for (let i = start; i !== end; i += step) {
    const msg = messages[i];
    if (!msg || msg.type !== "idle") {
      continue;
    }
    const err = extractIdleErrorObject(msg);
    if (!err) {
      continue;
    }
    const typeVal = err.type ?? err.error_type ?? err.name;
    const statusVal = err.status ?? err.statusCode ?? err.code;
    const retryVal = err.retryAfterMs ?? err.retryAfter ?? err.retry_after_ms;
    const messageVal = err.message ?? err.error_message;
    const parts: string[] = [];
    if (typeof typeVal === "string" && typeVal.trim()) {
      parts.push(`type=${redactSecrets(typeVal.trim()).slice(0, 80)}`);
    }
    if (typeof statusVal === "number" || (typeof statusVal === "string" && statusVal.trim())) {
      parts.push(`status=${redactSecrets(String(statusVal)).slice(0, 80)}`);
    }
    if (typeof retryVal === "number" && Number.isFinite(retryVal)) {
      parts.push(`retryAfterMs=${retryVal}`);
    } else if (typeof retryVal === "string" && retryVal.trim()) {
      parts.push(`retryAfterMs=${redactSecrets(retryVal.trim()).slice(0, 80)}`);
    }
    if (typeof messageVal === "string" && messageVal.trim()) {
      parts.push(`message=${redactSecrets(messageVal.trim()).slice(0, 240)}`);
    }
    if (parts.length === 0) {
      continue;
    }
    return `idle error: ${parts.join(" ")}`;
  }
  return undefined;
}

export interface OpenCodeEvent {
  type: string;
  id?: string;
  created?: number;
  location?: { directory?: string };
  data?: Record<string, unknown>;
}

export interface UsageTreeRollup {
  tokens_tree: TokenBreakdown;
  cost_usd_tree: number;
  session_count: number;
}

export interface ServiceInfo {
  id: string;
  version: string;
  url: string;
  pid: number;
  authHeader: string;
  statePath: string;
}

export interface DriverCaps {
  version: string;
  version_in_range: boolean;
  tested_range: string;
  worktreeApi: boolean;
  diffApi: boolean;
  silentInject: boolean;
  instructionEntries: boolean;
  durableLog: false;
  reverseMcp: boolean;
  steer: boolean;
  queue: boolean;
  fork: boolean;
  revert: boolean;
  prompt: boolean;
  sessionPatchPermissions: boolean;
  conservative_mode: boolean;
  caps_degraded: string[];
}

export const DRIVER_CAPS_TESTED_RANGE = "2.5.x-2.6.x";
export const DRIVER_CAPS_OPENAPI_TTL_MS = 5 * 60 * 1000;
export const OPENAPI_FETCH_TIMEOUT_MS = 5000;

export interface OpenApiProbe {
  paths: Set<string>;
  sessionPatchPermissions: boolean;
}

const CAP_PATHS = {
  worktreeApi: "/api/worktree",
  diffApi: "/api/session/{sessionID}/diff",
  silentInject: "/api/session/{sessionID}/synthetic",
  instructionEntries: "/api/experimental/session/{sessionID}/instructions/entries/{key}",
  reverseMcp: "/api/experimental/client-mcp",
  reverseMcpToken: "/api/experimental/client-mcp/token",
  prompt: "/api/session/{sessionID}/prompt",
  fork: "/api/session/{sessionID}/fork",
  revert: "/api/session/{sessionID}/revert",
} as const;

export function isVersionInTestedRange(version: string): boolean {
  return /^2\.[56](?:\.|$)/.test(version.trim());
}

export type DriverCapsProbeInput =
  | ReadonlySet<string>
  | OpenApiProbe
  | Record<string, unknown>
  | null;

/**
 * Derives southbound driver capabilities from the OpenCode version and the
 * cached `/openapi.json` probe (null = probe unavailable). `sessionPatchPermissions`
 * is true only when the `PATCH /api/session/{sessionID}` OpenAPI operation
 * declares a `permissions` property in its requestBody schema (path existence
 * alone is not sufficient). Only southbound experimental features degrade;
 * northbound Wake Rung R1 is never represented here and is never degraded by
 * this probe.
 */
export function deriveDriverCaps(version: string, probe: DriverCapsProbeInput): DriverCaps {
  let paths: ReadonlySet<string> | null = null;
  let sessionPatchPermissions = false;
  if (probe === null) {
    paths = null;
    sessionPatchPermissions = false;
  } else if (probe instanceof Set) {
    paths = probe as ReadonlySet<string>;
    // Backward-compatible legacy probe: a bare path set cannot confirm the
    // requestBody permissions property, so retain path-based eligibility.
    sessionPatchPermissions = paths.has("/api/session/{sessionID}");
  } else if (typeof probe === "object") {
    const maybeProbe = probe as Partial<OpenApiProbe>;
    if (maybeProbe.paths instanceof Set) {
      paths = maybeProbe.paths;
      sessionPatchPermissions =
        typeof maybeProbe.sessionPatchPermissions === "boolean"
          ? maybeProbe.sessionPatchPermissions
          : paths.has("/api/session/{sessionID}");
    } else if (
      (probe as { paths?: unknown }).paths &&
      typeof (probe as { paths?: unknown }).paths === "object"
    ) {
      const derived = openApiProbeFromDocument(probe);
      paths = derived.paths;
      sessionPatchPermissions = derived.sessionPatchPermissions;
    }
  }
  const has = (p: string): boolean => paths !== null && paths.has(p);
  const versionInRange = isVersionInTestedRange(version);
  const experimental = versionInRange;
  const caps: DriverCaps = {
    version: version || "unknown",
    version_in_range: versionInRange,
    tested_range: DRIVER_CAPS_TESTED_RANGE,
    worktreeApi: has(CAP_PATHS.worktreeApi),
    diffApi: has(CAP_PATHS.diffApi),
    silentInject: has(CAP_PATHS.silentInject),
    instructionEntries: experimental && has(CAP_PATHS.instructionEntries),
    durableLog: false,
    reverseMcp: experimental && has(CAP_PATHS.reverseMcp) && has(CAP_PATHS.reverseMcpToken),
    steer: has(CAP_PATHS.prompt),
    queue: has(CAP_PATHS.prompt),
    fork: experimental && has(CAP_PATHS.fork),
    revert: has(CAP_PATHS.revert),
    prompt: has(CAP_PATHS.prompt),
    sessionPatchPermissions: paths !== null && sessionPatchPermissions,
    conservative_mode: false,
    caps_degraded: [],
  };
  const degraded: Array<[boolean, string]> = [
    [caps.worktreeApi, "worktree_api"],
    [caps.diffApi, "diff_api"],
    [caps.silentInject, "silent_inject"],
    [caps.instructionEntries, "instruction_entries"],
    [caps.reverseMcp, "client_mcp"],
    [caps.fork, "fork"],
    [caps.revert, "revert"],
    [caps.prompt, "prompt"],
    [caps.sessionPatchPermissions, "session_patch_permissions"],
  ];
  caps.caps_degraded = degraded.filter(([ok]) => !ok).map(([, name]) => name);
  if (!versionInRange) {
    caps.caps_degraded = [...new Set(["version_out_of_range", ...caps.caps_degraded])];
  }
  caps.conservative_mode = caps.caps_degraded.length > 0;
  return caps;
}

function findOpenApiRoot(doc: unknown): Record<string, unknown> | null {
  if (!doc || typeof doc !== "object") return null;
  const obj = doc as Record<string, unknown>;
  if (obj.paths && typeof obj.paths === "object" && !Array.isArray(obj.paths)) {
    return obj;
  }
  if (Array.isArray(obj)) {
    for (const item of obj as unknown[]) {
      const found = findOpenApiRoot(item);
      if (found) return found;
    }
    return null;
  }
  if (obj.data !== undefined) return findOpenApiRoot(obj.data);
  return null;
}

function resolveLocalRef(root: Record<string, unknown>, ref: unknown): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const rawSegment of ref.slice(2).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function schemaDeclaresPermissions(
  root: Record<string, unknown>,
  schema: unknown,
  seen: Set<unknown> = new Set(),
): boolean {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return false;
  seen.add(schema);
  if (Array.isArray(schema)) {
    return schema.some((item) => schemaDeclaresPermissions(root, item, seen));
  }
  const obj = schema as Record<string, unknown>;
  if (typeof obj.$ref === "string") {
    const resolved = resolveLocalRef(root, obj.$ref);
    if (schemaDeclaresPermissions(root, resolved, seen)) return true;
  }
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    if (Object.prototype.hasOwnProperty.call(obj.properties, "permissions")) return true;
  }
  for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(obj[combinator])) {
      if ((obj[combinator] as unknown[]).some((item) => schemaDeclaresPermissions(root, item, seen))) {
        return true;
      }
    }
  }
  return false;
}

export function openApiPathsFromDocument(doc: unknown): Set<string> {
  const paths = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const obj = value as Record<string, unknown>;
    if (obj.paths && typeof obj.paths === "object" && !Array.isArray(obj.paths)) {
      for (const key of Object.keys(obj.paths as Record<string, unknown>)) paths.add(key);
    }
    if (Array.isArray(obj)) {
      for (const item of obj as unknown[]) visit(item);
      return;
    }
    if (obj.data !== undefined) visit(obj.data);
  };
  visit(doc);
  return paths;
}

/** Extracts BOTH the path set and PATCH /api/session/{sessionID} permissions schema support. */
export function openApiProbeFromDocument(doc: unknown): OpenApiProbe {
  const paths = openApiPathsFromDocument(doc);
  const root = findOpenApiRoot(doc);
  let sessionPatchPermissions = false;
  if (root) {
    const pathsObj = root.paths as Record<string, unknown>;
    const pathItem = pathsObj["/api/session/{sessionID}"];
    if (pathItem && typeof pathItem === "object" && !Array.isArray(pathItem)) {
      const pathObj = pathItem as Record<string, unknown>;
      const patchOpRaw = pathObj.patch ?? pathObj.PATCH;
      if (patchOpRaw && typeof patchOpRaw === "object" && !Array.isArray(patchOpRaw)) {
        let patchOp = patchOpRaw as Record<string, unknown>;
        if (typeof patchOp.$ref === "string") {
          const resolved = resolveLocalRef(root, patchOp.$ref);
          if (resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
            patchOp = resolved as Record<string, unknown>;
          }
        }
        let requestBody = patchOp.requestBody;
        if (requestBody && typeof requestBody === "object" && typeof (requestBody as Record<string, unknown>).$ref === "string") {
          requestBody = resolveLocalRef(root, (requestBody as Record<string, unknown>).$ref);
        }
        if (requestBody && typeof requestBody === "object" && !Array.isArray(requestBody)) {
          const content = (requestBody as Record<string, unknown>).content;
          if (content && typeof content === "object" && !Array.isArray(content)) {
            const contentObj = content as Record<string, unknown>;
            const media = contentObj["application/json"] ?? Object.values(contentObj)[0];
            if (media && typeof media === "object" && !Array.isArray(media)) {
              sessionPatchPermissions = schemaDeclaresPermissions(
                root,
                (media as Record<string, unknown>).schema,
              );
            }
          }
        }
      }
    }
  }
  return { paths, sessionPatchPermissions };
}

/* ------------------------- M2-3 model catalog ------------------------- */

export type ReviewFamily =
  | "gemini"
  | "claude"
  | "openai"
  | "deepseek"
  | "moonshot"
  | "qwen"
  | "glm"
  | "xai"
  | "muse"
  | "other";

export interface SafeModelCost {
  input: number;
  output: number;
  cache_read: number;
}

export interface SafeModel {
  slug: string;
  provider: string;
  id: string;
  name: string;
  family: string;
  review_family: ReviewFamily;
  paid: boolean;
  cost: SafeModelCost;
  context_limit: number | null;
  output_limit: number | null;
  variants: string[];
  status: string;
  enabled: boolean;
}

/**
 * Normalizes a raw OpenCode model family/provider/id into the strict
 * cross-family review-pairing tag set. Matching is substring-based on the
 * lowercased `${family} ${providerID} ${id}` haystack, in a fixed priority
 * order so e.g. `kimi-*` maps to `moonshot` and `muse-ember` to `muse`.
 */
export function normalizeReviewFamily(
  family: unknown,
  providerID?: unknown,
  id?: unknown,
): ReviewFamily {
  const haystack = `${typeof family === "string" ? family : ""} ${typeof providerID === "string" ? providerID : ""} ${typeof id === "string" ? id : ""}`.toLowerCase();
  // Token/separator-boundary matching: split on non-alphanumeric separators so
  // accidental substrings inside unrelated words (e.g. "amuse", "xglmfoo")
  // never misclassify. A keyword matches a whole token, or a token that starts
  // with the keyword followed by a digit (qwen3, glm460, gpt5).
  const tokens = haystack.split(/[^a-z0-9]+/).filter(Boolean);
  const has = (...keywords: string[]): boolean =>
    tokens.some((tok) =>
      keywords.some(
        (kw) => tok === kw || (tok.startsWith(kw) && /^\d/.test(tok.slice(kw.length))),
      ),
    );
  if (has("muse")) return "muse";
  if (has("gemini", "google")) return "gemini";
  if (has("claude", "anthropic")) return "claude";
  if (has("deepseek")) return "deepseek";
  if (has("moonshot", "kimi")) return "moonshot";
  if (has("qwen", "alibaba")) return "qwen";
  if (has("glm", "zhipu", "chatglm")) return "glm";
  if (has("grok", "xai")) return "xai";
  if (
    has("openai", "codex") ||
    tokens.some((tok) => /^gpt\d/.test(tok) || tok === "gpt") ||
    tokens.some((tok) => /^o[134](?:\d|$)/.test(tok) && tok.length <= 4)
  ) {
    return "openai";
  }
  return "other";
}

export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** Clamps a server-supplied retry delay to `[0, 24h]`; null when not finite. */
export function clampRetryAfterMs(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) : null;
  if (n === null || !Number.isFinite(n) || n < 0) return null;
  return Math.min(n, MAX_RETRY_AFTER_MS);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Projects the raw `GET /api/model` payload onto ONLY the safe public fields.
 * Sensitive/internal fields (`headers`, `settings`, credentials, variant
 * settings, compatibility/package internals) are never copied through; this
 * is the single choke point that guarantees org-id header
 * values can never reach `opencode_models` output or fixtures.
 */
export function projectModelCatalog(raw: unknown): SafeModel[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { data?: unknown } | null)?.data)
      ? ((raw as { data: unknown[] }).data as unknown[])
      : [];
  const out: SafeModel[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const m = entry as Record<string, unknown>;
    const provider = typeof m.providerID === "string" ? m.providerID : "";
    const id = typeof m.id === "string" && m.id ? m.id : typeof m.modelID === "string" ? m.modelID : "";
    if (!provider || !id) continue;
    const costEntries: unknown[] = Array.isArray(m.cost) ? m.cost : [];
    // Base (first) cost tier only: later entries may be context-tiered
    // variants of the same per-1M prices and must not be summed.
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    for (const c of costEntries) {
      if (!c || typeof c !== "object") continue;
      const co = c as Record<string, unknown>;
      input = finiteNumber(co.input) ?? 0;
      output = finiteNumber(co.output) ?? 0;
      const cache = co.cache && typeof co.cache === "object" ? (co.cache as Record<string, unknown>) : {};
      cacheRead = finiteNumber(cache.read) ?? finiteNumber(co.cache_read) ?? 0;
      break;
    }
    const limit =
      m.limit && typeof m.limit === "object" && !Array.isArray(m.limit)
        ? (m.limit as Record<string, unknown>)
        : {};
    const variants: string[] = [];
    if (Array.isArray(m.variants)) {
      for (const v of m.variants) {
        if (typeof v === "string" && v && !variants.includes(v)) variants.push(v);
        else if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") {
          const vid = (v as { id: string }).id;
          if (vid && !variants.includes(vid)) variants.push(vid);
        }
      }
    }
    const family = typeof m.family === "string" ? m.family : "";
    out.push({
      slug: `${provider}/${id}`,
      provider,
      id,
      name: typeof m.name === "string" && m.name ? m.name : id,
      family,
      review_family: normalizeReviewFamily(family, provider, id),
      paid: input > 0 || output > 0 || cacheRead > 0,
      cost: { input, output, cache_read: cacheRead },
      context_limit: finiteNumber(limit.context),
      output_limit: finiteNumber(limit.output),
      variants,
      status: typeof m.status === "string" && m.status ? m.status : "unknown",
      enabled: typeof m.enabled === "boolean" ? m.enabled : true,
    });
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

export type ProviderHealthKind = "free_limit" | "quota" | "auth" | "other";

export interface ProviderHealthClassification {
  kind: ProviderHealthKind;
  status: number | null;
  retry_after_ms: number | null;
}

/**
 * Classifies a redacted idle-error diagnostic string (as produced by
 * `extractLatestIdleError`) into per-provider health: 429 free-limit/quota
 * cooldown vs 401 auth error. Pure string parsing; never touches credentials.
 */
export function classifyProviderIdleError(text: unknown): ProviderHealthClassification | null {
  if (typeof text !== "string" || !text.trim()) return null;
  const lower = text.toLowerCase();
  const statusMatch = /status=(\d{3})/.exec(lower);
  const retryMatch = /retryafterms=(\d+)/.exec(lower);
  const status = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : null;
  const retryAfterMs = retryMatch ? clampRetryAfterMs(Number.parseInt(retryMatch[1]!, 10)) : null;
  const isGoActive = lower.includes("provider.go-active");
  const isFreeLimit = isGoActive || lower.includes("provider.free-limit") || lower.includes("free-limit") || lower.includes("free_limit");
  const isQuota = lower.includes("provider.quota") || lower.includes("quota");
  const isAuth =
    lower.includes("provider.auth") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication");
  if (status === 401 || isAuth) {
    return { kind: "auth", status: status ?? 401, retry_after_ms: retryAfterMs };
  }
  if (status === 429 || isFreeLimit || isQuota) {
    return {
      kind: isQuota && !isFreeLimit ? "quota" : "free_limit",
      status: status ?? 429,
      retry_after_ms: retryAfterMs,
    };
  }
  if (lower.includes("idle error") || status !== null) {
    return { kind: "other", status, retry_after_ms: retryAfterMs };
  }
  return null;
}

export interface CreateSessionInput {
  directory: string;
  title: string;
  agent?: string;
  model: ModelRef;
  permissions: PermissionRule[];
  taskId: string;
  metadata?: Record<string, unknown>;
}

interface RawServiceJson {
  id?: unknown;
  version?: unknown;
  url?: unknown;
  pid?: unknown;
  password?: unknown;
}

interface SseBlock {
  event?: string;
  id?: string;
  data: string;
}

export function assertLoopbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid OpenCode service URL: ${redactSecrets(rawUrl)}`);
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
      `Refusing non-loopback OpenCode service host: ${redactSecrets(parsed.hostname)}`,
    );
  }
  return parsed;
}

export function loadServiceInfo(): ServiceInfo {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const statePath = path.join(stateHome, "opencode", "service.json");
  const rawText = fs.readFileSync(statePath, "utf8");
  const raw = JSON.parse(rawText) as RawServiceJson;

  // Register secrets BEFORE any URL validation that could throw an error
  // message containing URL text.
  let encoded = "";
  let authHeader = "";
  if (typeof raw.password === "string" && raw.password) {
    encoded = Buffer.from(`opencode:${raw.password}`, "utf8").toString("base64");
    authHeader = `Basic ${encoded}`;
    registerKnownSecret(raw.password);
    registerKnownSecret(encoded);
    registerKnownSecret(authHeader);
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
    }),
    enumerable: false,
  });

  return info;
}

function parseSseBlock(block: string): SseBlock | null {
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
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function addTokens(acc: TokenBreakdown, src?: SessionInfo["tokens"]): TokenBreakdown {
  const input = src?.input ?? 0;
  const output = src?.output ?? 0;
  const reasoning = src?.reasoning ?? 0;
  const cacheRead = src?.cache?.read ?? 0;
  const cacheWrite = src?.cache?.write ?? 0;
  const nextInput = acc.input + input;
  const nextOutput = acc.output + output;
  const nextReasoning = acc.reasoning + reasoning;
  const nextRead = acc.cache.read + cacheRead;
  const nextWrite = acc.cache.write + cacheWrite;
  return {
    input: nextInput,
    output: nextOutput,
    reasoning: nextReasoning,
    cache: { read: nextRead, write: nextWrite },
    total: nextInput + nextOutput + nextReasoning + nextRead + nextWrite,
  };
}

export interface RequestSignalOpts {
  signal?: AbortSignal;
}

/** Combines caller + timeout signals into one (AbortSignal.any when available). */
export function combineAbortSignals(
  signals: Array<AbortSignal | undefined>,
): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => Boolean(s));
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const anyFn = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn(present);
  const controller = new AbortController();
  for (const s of present) {
    if (s.aborted) {
      controller.abort();
      break;
    }
    s.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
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
  agent: http.Agent,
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
        agent,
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
    req.on("timeout", () => {
      // timeout: 0 disables socket timeouts; this should never fire.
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
    // 'aborted' is deprecated in favour of 'close'/'error' but harmless to listen for.
    res.on("aborted", () => {
      if (signal?.aborted) {
        fail(abortErrorFor(signal));
      } else {
        fail(new Error("Premature close: HTTP response aborted before completion"));
      }
    });
    res.on("error", (err: Error) => {
      if (signal?.aborted) {
        fail(abortErrorFor(signal));
      } else {
        fail(err);
      }
    });
    res.on("close", () => {
      if (signal?.aborted) {
        fail(abortErrorFor(signal));
      } else if (!ended && !res.complete) {
        fail(new Error("Premature close: HTTP response closed before completion"));
      } else if (!ended) {
        succeed();
      }
    });
  });
}

/** Reads at most `maxBytes` of an error body, destroying `res` once capped. */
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
    res.on("aborted", () => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      finish();
    });
    res.on("error", finish);
    res.on("close", finish);
  });
}

export interface OpenCodeClientOptions {
  serviceInfo?: ServiceInfo | (() => ServiceInfo);
  baseUrl?: string;
  url?: string;
  authHeader?: string;
  maxBytes?: number;
  maxResponseBytes?: number;
  maxHttpResponseBytes?: number;
}

export class OpenCodeClient {
  private agent: http.Agent | null = null;
  private closed = false;
  private readonly serviceInfoOverride?: ServiceInfo | (() => ServiceInfo);
  private readonly baseUrlOverride?: string;
  private readonly authHeaderOverride?: string;
  private readonly maxBytesOverride?: number;

  constructor(opts: OpenCodeClientOptions = {}) {
    this.serviceInfoOverride = opts.serviceInfo;
    this.baseUrlOverride = opts.baseUrl ?? opts.url;
    this.authHeaderOverride = opts.authHeader;
    this.maxBytesOverride = opts.maxBytes ?? opts.maxResponseBytes ?? opts.maxHttpResponseBytes;
  }

  private resolveServiceInfo(): ServiceInfo {
    if (this.serviceInfoOverride) {
      return typeof this.serviceInfoOverride === "function"
        ? (this.serviceInfoOverride as () => ServiceInfo)()
        : this.serviceInfoOverride;
    }
    if (this.baseUrlOverride !== undefined) {
      assertLoopbackUrl(this.baseUrlOverride);
      return {
        id: "",
        version: "",
        url: this.baseUrlOverride,
        pid: 0,
        authHeader: this.authHeaderOverride ?? "",
        statePath: "",
      };
    }
    return loadServiceInfo();
  }

  private getAgent(): http.Agent {
    if (this.closed) {
      throw new Error("OpenCodeClient is closed");
    }
    if (!this.agent) {
      this.agent = new http.Agent({ keepAlive: true, timeout: 0 });
    }
    return this.agent;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.agent) {
      const target = this.agent;
      this.agent = null;
      target.destroy();
    }
  }

  private async request<T = unknown>(
    method: string,
    apiPath: string,
    opts: {
      directory?: string;
      body?: unknown;
      signal?: AbortSignal;
      headers?: Record<string, string>;
      maxBytes?: number;
      maxResponseBytes?: number;
      maxHttpResponseBytes?: number;
    } = {},
  ): Promise<{ status: number; data: T; text: string }> {
    if (this.closed) {
      throw new Error("OpenCodeClient is closed");
    }
    if (opts.signal?.aborted) {
      throw abortErrorFor(opts.signal);
    }
    const service = this.resolveServiceInfo();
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
        headers["content-type"] = "application/json";
      }
      headers["content-length"] = String(bodyBytes.length);
    }

    const { res, cleanup } = await openHttpResponse(this.getAgent(), targetUrl, {
      method: method.toUpperCase(),
      headers,
      body: bodyBytes,
      signal: opts.signal,
    });
    try {
      const status = res.statusCode ?? 0;
      const maxBytes = opts.maxBytes ?? opts.maxResponseBytes ?? opts.maxHttpResponseBytes ?? this.maxBytesOverride;
      let text: string;
      try {
        text = await readAllText(res, maxBytes, opts.signal);
      } catch (err) {
        if (opts.signal?.aborted) {
          throw abortErrorFor(opts.signal);
        }
        throw err;
      }
      let data: unknown = undefined;
      if (text.length > 0 && (text.startsWith("{") || text.startsWith("["))) {
        try {
          data = JSON.parse(text);
        } catch {
          data = undefined;
        }
      }
      return { status, data: data as T, text };
    } finally {
      cleanup();
    }
  }

  private assertOk(
    op: string,
    res: { status: number; text: string },
  ): void {
    if (res.status < 200 || res.status >= 300) {
      const snippet = redactSecrets(res.text.slice(0, 300));
      throw new Error(`${op} failed (${res.status}): ${snippet}`);
    }
  }

  async createSession(input: CreateSessionInput, opts: RequestSignalOpts = {}): Promise<SessionInfo> {
    const res = await this.request<{ data: SessionInfo }>("POST", "/api/session", {
      signal: opts.signal,
      directory: input.directory,
      body: {
        title: input.title,
        agent: input.agent ?? "build",
        model: input.model,
        permissions: input.permissions,
        location: { directory: input.directory },
        metadata: {
          offload: true,
          task_id: input.taskId,
          ...(input.metadata ?? {}),
        },
      },
    });
    this.assertOk("POST /api/session", res);
    const session = res.data?.data;
    if (!session?.id) {
      throw new Error("POST /api/session returned no session id");
    }

    await this.request("PATCH", `/api/session/${encodeURIComponent(session.id)}`, {
      body: { archived: true },
      signal: opts.signal,
    }).catch(() => undefined);

    return session;
  }

  async setContractInstruction(
    sessionId: string,
    key: string,
    value: string,
  ): Promise<void> {
    const res = await this.request(
      "PUT",
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${encodeURIComponent(key)}`,
      { body: { value } },
    );
    this.assertOk(`PUT instructions/entries/${key}`, res);
  }

  async prompt(
    sessionId: string,
    text: string,
    delivery: "steer" | "queue" = "steer",
    opts: RequestSignalOpts = {},
  ): Promise<void> {
    const res = await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      { body: { text, delivery }, signal: opts.signal },
    );
    this.assertOk("POST /prompt", res);
  }

  async injectSynthetic(
    sessionId: string,
    text: string,
    description: string,
  ): Promise<void> {
    const res = await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/synthetic`,
      { body: { text, description, resume: false } },
    );
    this.assertOk("POST /synthetic", res);
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    const body: Record<string, unknown> = { decision };
    if (message !== undefined) {
      body.message = message;
    }
    const res = await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { body },
    );
    this.assertOk("POST /permission/reply", res);
  }

  async replyForm(
    sessionId: string,
    formId: string,
    answer: Record<string, unknown>,
  ): Promise<void> {
    const res = await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
      { body: { answer } },
    );
    this.assertOk("POST /form/reply", res);
  }

  async cancelForm(
    sessionId: string,
    formId: string,
    message: string,
  ): Promise<void> {
    const res = await this.request(
      "DELETE",
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}?message=${encodeURIComponent(message)}`,
    );
    this.assertOk("DELETE /form", res);
  }

  async interrupt(sessionId: string, opts: RequestSignalOpts = {}): Promise<void> {
    const res = await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
      { signal: opts.signal },
    );
    if (res.status !== 404) {
      this.assertOk("POST /interrupt", res);
    }
  }

  async deleteSession(sessionId: string, opts: RequestSignalOpts = {}): Promise<boolean> {
    const res = await this.request(
      "DELETE",
      `/api/session/${encodeURIComponent(sessionId)}`,
      { signal: opts.signal },
    );
    return res.status === 204 || res.status === 200 || res.status === 404;
  }

  async listActive(opts: RequestSignalOpts = {}): Promise<Record<string, unknown>> {
    const res = await this.request<{ data?: Record<string, unknown> }>(
      "GET",
      "/api/session/active",
      { signal: opts.signal },
    );
    this.assertOk("GET /api/session/active", res);
    return res.data?.data ?? {};
  }

  async listRunningShells(
    directory: string,
    opts: { sessionIds?: Iterable<string>; startedAtMs?: number; readonly?: boolean } = {},
  ): Promise<ShellJobInfo[]> {
    const res = await this.request<{ data?: ShellJobInfo[] }>(
      "GET",
      `/api/shell?location[directory]=${encodeURIComponent(directory)}`,
      { directory },
    );
    this.assertOk("GET /api/shell", res);
    const list = Array.isArray(res.data?.data) ? res.data.data : [];
    const sessionIdSet = opts.sessionIds ? new Set(opts.sessionIds) : undefined;
    return list.filter((job) => {
      if (job.status !== "running") {
        return false;
      }
      // Match shells in `directory` itself or any child subdirectory of it
      // (the server-side location filter may be exact-only).
      const jobDir = shellJobDirectory(job);
      if (!jobDir || !isPathWithinDirectory(jobDir, directory)) {
        return false;
      }
      // If the job positively identifies its owning session, it must belong
      // to this task tree; unrelated sessions' shells must not stall it.
      const owner =
        (typeof job.sessionID === "string" ? job.sessionID : undefined) ??
        (typeof job.sessionId === "string" ? job.sessionId : undefined) ??
        (typeof job.metadata?.sessionID === "string" ? job.metadata.sessionID : undefined) ??
        (typeof job.metadata?.sessionId === "string" ? job.metadata.sessionId : undefined);
      if (owner && sessionIdSet && !sessionIdSet.has(owner)) {
        return false;
      }
      if (owner && sessionIdSet) {
        return true;
      }
      // In readonly mode the working dir is the shared main checkout, so a
      // shell provably started before this task (and not owned by its tree)
      // is unrelated and must not block completion.
      if (
        opts.readonly &&
        !owner &&
        opts.startedAtMs !== undefined &&
        typeof job.time?.started === "number" &&
        job.time.started < opts.startedAtMs - 2_000
      ) {
        return false;
      }
      return true;
    });
  }

  async listPendingPermissions(sessionId: string, opts: RequestSignalOpts = {}): Promise<PendingPermission[]> {
    const res = await this.request<{ data?: PendingPermission[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/permission`,
      { signal: opts.signal },
    );
    if (res.status === 404) {
      return [];
    }
    this.assertOk("GET /permission", res);
    return Array.isArray(res.data?.data) ? res.data.data : [];
  }

  async listPendingForms(sessionId: string, opts: RequestSignalOpts = {}): Promise<FormInfo[]> {
    const res = await this.request<{ data?: FormInfo[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/form`,
      { signal: opts.signal },
    );
    if (res.status === 404) {
      return [];
    }
    this.assertOk("GET /form", res);
    return Array.isArray(res.data?.data) ? res.data.data : [];
  }

  async listChildSessions(rootSessionId: string): Promise<SessionInfo[]> {
    const seen = new Set<string>([rootSessionId]);
    const queue: string[] = [rootSessionId];
    const children: SessionInfo[] = [];

    while (queue.length > 0) {
      const parentId = queue.shift()!;
      const res = await this.request<{ data?: SessionInfo[] }>(
        "GET",
        `/api/session?parentID=${encodeURIComponent(parentId)}`,
      );
      if (res.status >= 200 && res.status < 300 && Array.isArray(res.data?.data)) {
        for (const child of res.data.data) {
          if (!seen.has(child.id)) {
            seen.add(child.id);
            children.push(child);
            queue.push(child.id);
          }
        }
      }
    }

    return children;
  }

  private async fetchOpenApiDocument(): Promise<unknown> {
    const res = await this.request<unknown>("GET", "/openapi.json", {
      signal: AbortSignal.timeout(OPENAPI_FETCH_TIMEOUT_MS),
    });
    this.assertOk("GET /openapi.json", res);
    return res.data ?? res.text;
  }

  async fetchOpenApiPaths(): Promise<Set<string>> {
    return openApiPathsFromDocument(await this.fetchOpenApiDocument());
  }

  async fetchOpenApiProbe(): Promise<OpenApiProbe> {
    return openApiProbeFromDocument(await this.fetchOpenApiDocument());
  }

  async patchSessionPermissions(sessionId: string, permissions: PermissionRule[], opts: RequestSignalOpts = {}): Promise<void> {
    const res = await this.request(
      "PATCH",
      `/api/session/${encodeURIComponent(sessionId)}`,
      { body: { permissions }, signal: opts.signal },
    );
    this.assertOk("PATCH /api/session/{id} permissions", res);
  }

  /**
   * M2-3: forks `sessionId` via `POST /api/session/{id}/fork` (body `{}` —
   * the route does not accept `permissions` directly; callers MUST PATCH
   * permissions on the fork before prompting). Tolerates both wrapped
   * `{data: {...}}` and bare session payloads.
   */
  async forkSession(sessionId: string, opts: RequestSignalOpts = {}): Promise<SessionInfo> {
    const res = await this.request<{ data?: SessionInfo } & SessionInfo>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/fork`,
      { body: {}, signal: opts.signal },
    );
    this.assertOk("POST /api/session/{id}/fork", res);
    const session = (res.data?.data ?? res.data) as SessionInfo | undefined;
    if (!session?.id) {
      throw new Error("POST /api/session/{id}/fork returned no session id");
    }
    return session;
  }

  /** M2-3: archives a disposable session (`PATCH { archived: true }`). */
  async archiveSession(sessionId: string, opts: RequestSignalOpts = {}): Promise<void> {
    const res = await this.request(
      "PATCH",
      `/api/session/${encodeURIComponent(sessionId)}`,
      { body: { archived: true }, signal: opts.signal },
    );
    this.assertOk("PATCH /api/session/{id} archived", res);
  }

  /** M2-3: raw `GET /api/model` payload (bounded timeout). Callers MUST project via `projectModelCatalog`. */
  async listModels(opts: RequestSignalOpts = {}): Promise<unknown> {
    const res = await this.request<unknown>("GET", "/api/model", {
      signal: combineAbortSignals([opts.signal, AbortSignal.timeout(5000)]),
    });
    this.assertOk("GET /api/model", res);
    return res.data ?? res.text;
  }

  async getSession(sessionId: string, opts: RequestSignalOpts = {}): Promise<SessionInfo> {
    const res = await this.request<{ data: SessionInfo }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}`,
      { signal: opts.signal },
    );
    this.assertOk("GET /api/session/{id}", res);
    if (!res.data?.data?.id) {
      throw new Error(`Session ${sessionId} not found`);
    }
    return res.data.data;
  }

  /**
   * Mints a single-use reverse-WS client-mcp ticket for `location` (`agy-bridge`
   * server name) with the required `x-opencode-ticket: "1"` header.
   */
  async mintClientMcpTicket(
    location: string,
  ): Promise<{ ticket: string; expires_in?: number }> {
    const encoded = encodeURIComponent(location);
    const res = await this.request<{
      data?: { ticket?: unknown; expires_in?: unknown };
    }>(
      "POST",
      `/api/experimental/client-mcp/token?name=agy-bridge&location[directory]=${encoded}`,
      {
        directory: location,
        headers: { "x-opencode-ticket": "1" },
      },
    );
    this.assertOk("POST /api/experimental/client-mcp/token", res);
    const ticket = res.data?.data?.ticket;
    if (typeof ticket !== "string" || !ticket) {
      throw new Error("POST /api/experimental/client-mcp/token returned no ticket");
    }
    const expiresIn = res.data?.data?.expires_in;
    return {
      ticket,
      ...(typeof expiresIn === "number" && Number.isFinite(expiresIn)
        ? { expires_in: expiresIn }
        : {}),
    };
  }

  /**
   * Opens the outbound loopback client-mcp WebSocket for `location`/`ticket`
   * and returns the socket plus an `opened` promise (resolves on open, rejects
   * on error/timeout). No TCP listener is ever created (ToS R4).
   */
  createClientMcpConnection(
    location: string,
    ticket: string,
  ): { ws: WebSocket; opened: Promise<void> } {
    if (this.closed) {
      throw new Error("OpenCodeClient is closed");
    }
    const service = this.resolveServiceInfo();
    const parsed = assertLoopbackUrl(service.url);
    const wsOrigin = parsed.origin.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
    const encoded = encodeURIComponent(location);
    const wsUrl = `${wsOrigin}/api/experimental/client-mcp?name=agy-bridge&ticket=${encodeURIComponent(ticket)}&location[directory]=${encoded}`;
    const ws = new WebSocket(wsUrl);
    const opened = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error("client-mcp WebSocket open timed out"));
      }, 8000);
      timer.unref?.();
      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const errMessage =
          (event as unknown as { message?: unknown })?.message ?? "WebSocket error";
        reject(new Error(`client-mcp WebSocket error: ${String(errMessage)}`));
      });
    });
    return { ws, opened };
  }

  /**
   * Most-recent messages first (O1): ascending listing defaults to the first
   * 50 messages, so long sessions must be read descending to reach the true
   * final assistant response.
   */
  async listRecentMessagesDesc(
    sessionId: string,
    limit = 50,
    type?: "assistant" | "user",
    opts: RequestSignalOpts = {},
  ): Promise<SessionMessage[]> {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    const typeQuery = type ? `&type=${encodeURIComponent(type)}` : "";
    const res = await this.request<{ data?: SessionMessage[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${safeLimit}${typeQuery}`,
      { signal: opts.signal },
    );
    this.assertOk("GET /message?order=desc", res);
    return Array.isArray(res.data?.data) ? res.data.data : [];
  }

  /** Latest assistant text via the descending listing (O1 helper). */
  async getLatestAssistantText(sessionId: string, limit = 50, opts: RequestSignalOpts = {}): Promise<string> {
    const desc = await this.listRecentMessagesDesc(sessionId, limit, "assistant", opts);
    for (const msg of desc) {
      if (msg?.type !== "assistant" || !Array.isArray(msg.content)) {
        continue;
      }
      const texts = msg.content
        .filter((p) => p?.type === "text" && typeof p.text === "string" && p.text.trim())
        .map((p) => p.text!.trim());
      if (texts.length > 0) {
        return texts.join("\n\n");
      }
    }
    return "";
  }

  async listMessagesAsc(sessionId: string): Promise<SessionMessage[]> {
    const res = await this.request<{ data?: SessionMessage[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
    );
    this.assertOk("GET /message?order=asc", res);
    return Array.isArray(res.data?.data) ? res.data.data : [];
  }

  async computeUsageTree(rootSessionId: string): Promise<UsageTreeRollup> {
    const [root, children] = await Promise.all([
      this.getSession(rootSessionId),
      this.listChildSessions(rootSessionId),
    ]);
    const all = [root, ...children];
    let tokensTree: TokenBreakdown = {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      total: 0,
    };
    let costUsdTree = 0;

    for (const session of all) {
      tokensTree = addTokens(tokensTree, session.tokens);
      costUsdTree += typeof session.cost === "number" ? session.cost : 0;
    }

    return {
      tokens_tree: tokensTree,
      cost_usd_tree: Number(costUsdTree.toFixed(6)),
      session_count: all.length,
    };
  }

  /**
   * Subscribes to `GET /api/event` with automatic reconnect and exponential backoff.
   */
  async *openEventStream(
    signal: AbortSignal,
    onReconnect?: () => void,
  ): AsyncGenerator<OpenCodeEvent> {
    let backoffMs = 500;
    let hasConnectedOnce = false;

    while (!signal.aborted && !this.closed) {
      try {
        if (this.closed) return;
        const service = this.resolveServiceInfo();
        assertLoopbackUrl(service.url);
        const targetUrl = new URL("/api/event", service.url);
        assertLoopbackUrl(targetUrl.toString());
        const { req, res, cleanup } = await openHttpResponse(this.getAgent(), targetUrl, {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            authorization: service.authHeader,
          },
          signal,
        });

        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        try {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const errText = await readBoundedPrefix(res, MAX_SSE_ERROR_BYTES, signal).catch(() => "");
            throw new Error(
              `SSE /api/event failed with HTTP ${status}${errText ? `: ${redactSecrets(errText.slice(0, 300))}` : ""}`,
            );
          }
          for await (const chunk of res) {
            if (signal.aborted || this.closed) {
              break;
            }
            buffer += decoder.decode(chunk as Buffer, { stream: true });

            // Bound the line buffer: discard an oversized incomplete block
            // (no complete event within the cap) instead of growing forever.
            if (buffer.length > MAX_SSE_BUFFER_CHARS && !/\r?\n\r?\n/.test(buffer)) {
              process.stderr.write(
                `[opencode-offload] SSE buffer exceeded ${MAX_SSE_BUFFER_CHARS} chars without a complete event; discarding oversized block\n`,
              );
              buffer = "";
              continue;
            }

            while (true) {
              if (signal.aborted) return;
              if (this.closed) return;
              const match = /\r?\n\r?\n/.exec(buffer);
              if (!match || match.index === undefined) {
                break;
              }
              if (match.index > MAX_SSE_BUFFER_CHARS) {
                process.stderr.write(
                  `[opencode-offload] SSE buffer exceeded ${MAX_SSE_BUFFER_CHARS} chars; discarding oversized block\n`,
                );
                buffer = buffer.slice(match.index + match[0].length);
                continue;
              }
              const block = buffer.slice(0, match.index);
              buffer = buffer.slice(match.index + match[0].length);
              const parsed = parseSseBlock(block);
              if (!parsed || !parsed.data) {
                continue;
              }
              let payload: OpenCodeEvent;
              try {
                payload = JSON.parse(parsed.data) as OpenCodeEvent;
              } catch {
                continue;
              }
              if (!payload.type && parsed.event) {
                payload.type = parsed.event;
              }
              if (payload.type === "server.connected") {
                backoffMs = 500;
                if (hasConnectedOnce) {
                  onReconnect?.();
                }
                hasConnectedOnce = true;
              }
              if (signal.aborted) return;
              yield payload;
              if (signal.aborted) return;
              if (this.closed) return;
            }
            if (buffer.length > MAX_SSE_BUFFER_CHARS) {
              process.stderr.write(
                `[opencode-offload] SSE buffer exceeded ${MAX_SSE_BUFFER_CHARS} chars; discarding oversized remainder\n`,
              );
              buffer = "";
            }
          }
          buffer += decoder.decode();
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
      } catch (err) {
        if (signal.aborted || this.closed) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[opencode-offload] SSE stream error: ${redactSecrets(msg)}\n`);
      }

      if (!signal.aborted && !this.closed) {
        await sleepAbortable(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    }
  }
}
