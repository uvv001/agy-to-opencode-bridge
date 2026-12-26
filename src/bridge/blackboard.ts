import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./env.ts";
import { resolveCanonicalMainCheckoutRoot } from "./worktree.ts";

export const BLACKBOARD_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const BLACKBOARD_MAX_RAW_BYTES = 1024 * 1024;
export const BLACKBOARD_MAX_JSON_BYTES = 2 * 1024 * 1024;
export const BLACKBOARD_TRUNCATION_NOTICE =
  "\n[truncated for MCP resource read; use bridge_read_blackboard for pagination]\n";

export type BlackboardErrorCode = "invalid_key" | "not_found" | "confinement";

export class BlackboardError extends Error {
  readonly code: BlackboardErrorCode;
  constructor(code: BlackboardErrorCode, message: string) {
    super(message);
    this.name = "BlackboardError";
    this.code = code;
  }
}

/**
 * Strict blackboard key validation: `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`,
 * additionally rejecting any `..` sequence, `.`, NUL, and separators.
 */
export function validateBlackboardKey(key: unknown): string {
  if (typeof key !== "string") {
    throw new BlackboardError("invalid_key", "blackboard key must be a string");
  }
  if (
    key.length === 0 ||
    key === "." ||
    key.includes("\0") ||
    key.includes("..") ||
    key.includes("/") ||
    key.includes("\\") ||
    !BLACKBOARD_KEY_RE.test(key)
  ) {
    throw new BlackboardError(
      "invalid_key",
      `Invalid blackboard key "${key}"; expected ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$ without '..', slashes, or NUL`,
    );
  }
  return key;
}

function lstatOrThrow(target: string, code: "not_found" | "confinement", label: string): fs.Stats {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException)?.code;
    if (errCode === "ENOENT" || errCode === "ENOTDIR") {
      throw new BlackboardError("not_found", `Blackboard ${label} not found`);
    }
    throw new BlackboardError("confinement", `Blackboard ${label} unavailable`);
  }
  return st;
}

/**
 * Verifies `target` is a real directory (not a symlink), canonicalizes it,
 * and ensures its realpath equals the expected lexical path so no ancestor
 * component inside the validated chain can be a symlink alias.
 */
function assertRealDirectory(target: string, expectedCanonical: string, label: string): string {
  const st = lstatOrThrow(target, target.endsWith(".ai") || target.endsWith("blackboard") ? "not_found" : "confinement", label);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BlackboardError("confinement", `Refusing blackboard access: ${label} is not a plain directory`);
  }
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    throw new BlackboardError("confinement", `Refusing blackboard access: unable to canonicalize ${label}`);
  }
  if (real !== expectedCanonical) {
    throw new BlackboardError(
      "confinement",
      `Refusing blackboard access: ${label} resolves outside its expected canonical path`,
    );
  }
  return real;
}

function openValidatedDirectory(target: string, label: string): number {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd = -1;
  try {
    fd = fs.openSync(target, flags);
    let st: fs.Stats;
    try {
      st = fs.fstatSync(fd);
    } catch (err) {
      throw err;
    }
    if (!st.isDirectory()) {
      throw new BlackboardError("confinement", `Refusing blackboard access: ${label} is not a directory`);
    }
    return fd;
  } catch (err) {
    // Guarantee fd closure on any throw after open (including fstatSync).
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort cleanup
      }
    }
    if (err instanceof BlackboardError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new BlackboardError("not_found", `Blackboard ${label} not found`);
    }
    throw new BlackboardError("confinement", `Refusing blackboard access: cannot open ${label}`);
  }
}

interface ResolvedBlackboardFile {
  root: string;
  blackboardDir: string;
  filePath: string;
  /**
   * Open fd for the validated blackboard directory inode (O_DIRECTORY |
   * O_NOFOLLOW). The caller MUST close it in a `finally` block; the entry is
   * always opened relative to this fd (B2) so a directory swap after
   * validation cannot redirect the open.
   */
  bbFd: number;
}

async function resolveBlackboardFile(
  workspaceDir: string,
  key: string,
): Promise<ResolvedBlackboardFile> {
  validateBlackboardKey(key);
  const mainRootRaw = await resolveCanonicalMainCheckoutRoot(workspaceDir).catch(() => null);
  if (!mainRootRaw) {
    throw new BlackboardError("not_found", "Blackboard workspace root unavailable");
  }
  let mainRoot: string;
  try {
    mainRoot = fs.realpathSync(path.resolve(mainRootRaw));
  } catch {
    throw new BlackboardError("not_found", "Blackboard workspace root not found");
  }
  // The canonical root itself must be a real directory (not a symlink).
  const rootStat = lstatOrThrow(mainRoot, "not_found", "workspace root");
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BlackboardError("confinement", "Refusing blackboard access: non-directory workspace root");
  }

  const aiDir = path.join(mainRoot, ".ai");
  const aiStat = lstatOrThrow(aiDir, "not_found", ".ai directory");
  if (aiStat.isSymbolicLink() || !aiStat.isDirectory()) {
    throw new BlackboardError("confinement", "Refusing blackboard access: .ai is a symlink or not a directory");
  }
  const expectedAi = path.join(mainRoot, ".ai");
  const realAi = assertRealDirectory(aiDir, expectedAi, ".ai directory");

  const blackboardDir = path.join(realAi, "blackboard");
  const bbStat = lstatOrThrow(blackboardDir, "not_found", "blackboard directory");
  if (bbStat.isSymbolicLink() || !bbStat.isDirectory()) {
    throw new BlackboardError(
      "confinement",
      "Refusing blackboard access: .ai/blackboard is a symlink or not a directory",
    );
  }
  const expectedBb = path.join(realAi, "blackboard");
  const realBb = assertRealDirectory(blackboardDir, expectedBb, "blackboard directory");

  // Hold open directory descriptors with O_DIRECTORY | O_NOFOLLOW through
  // resolution, then keep `bbFd` open and open `<key>.md` relative to that
  // validated directory inode (/proc/self/fd/<bbFd>/<key>.md, B2).
  const rootFd = openValidatedDirectory(mainRoot, "workspace root");
  let aiFd = -1;
  let bbFd = -1;
  try {
    // Walk step-by-step relative to each validated parent fd so a path swap
    // between validation and open cannot redirect either component.
    const aiTarget =
      process.platform === "linux" ? `/proc/self/fd/${rootFd}/.ai` : aiDir;
    aiFd = openValidatedDirectory(aiTarget, ".ai directory");
    const bbTarget =
      process.platform === "linux" ? `/proc/self/fd/${aiFd}/blackboard` : blackboardDir;
    bbFd = openValidatedDirectory(bbTarget, "blackboard directory");
    // Verify the opened blackboard fd still identifies the expected canonical
    // directory inode (defeats a path swap between realpath validation and open).
    if (process.platform === "linux") {
      let openedReal: string;
      try {
        openedReal = fs.realpathSync(`/proc/self/fd/${bbFd}`);
      } catch {
        throw new BlackboardError(
          "confinement",
          "Refusing blackboard access: unable to verify opened blackboard directory",
        );
      }
      if (openedReal !== realBb) {
        throw new BlackboardError(
          "confinement",
          "Refusing blackboard access: blackboard directory changed during validation",
        );
      }
    }
    const result: ResolvedBlackboardFile = {
      root: mainRoot,
      blackboardDir: realBb,
      filePath: path.join(realBb, `${key}.md`),
      bbFd,
    };
    bbFd = -1;
    return result;
  } finally {
    if (bbFd >= 0) {
      try {
        fs.closeSync(bbFd);
      } catch {
        // best-effort cleanup on validation failure
      }
    }
    if (aiFd >= 0) {
      try {
        fs.closeSync(aiFd);
      } catch {
        // best-effort cleanup
      }
    }
    try {
      fs.closeSync(rootFd);
    } catch {
      // best-effort cleanup
    }
  }
}

function readFileBounded(
  resolved: ResolvedBlackboardFile,
  key: string,
  maxRawBytes: number,
): { rawText: string; truncated: boolean } {
  // B2: resolve the entry relative to the validated directory fd rather than
  // reopening by full path. O_NOFOLLOW rejects symlinks atomically; O_NONBLOCK
  // prevents a swapped FIFO from hanging before fstat rejects non-files.
  const relativeTarget =
    process.platform === "linux"
      ? `/proc/self/fd/${resolved.bbFd}/${key}.md`
      : path.join(resolved.blackboardDir, `${key}.md`);
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(relativeTarget, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new BlackboardError("not_found", `Blackboard entry "${key}.md" not found`);
    }
    if (code === "ELOOP" || code === "EMLINK") {
      throw new BlackboardError(
        "confinement",
        `Refusing blackboard access: entry "${key}.md" is a symlink`,
      );
    }
    throw new BlackboardError("confinement", `Refusing blackboard access: cannot open "${key}.md"`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new BlackboardError(
        "confinement",
        `Refusing blackboard access: entry "${key}.md" is not a regular file`,
      );
    }
    const truncated = stat.size > maxRawBytes;
    const readLen = Math.min(stat.size, maxRawBytes);
    const buf = Buffer.alloc(readLen);
    let total = 0;
    while (total < readLen) {
      const n = fs.readSync(fd, buf, total, readLen - total, total);
      if (n <= 0) break;
      total += n;
    }
    return { rawText: buf.subarray(0, total).toString("utf8"), truncated };
  } finally {
    fs.closeSync(fd);
  }
}

function capPostJson(
  text: string,
  notice: string,
  maxJsonBytes: number,
): string {
  const jsonByteLength = (value: string): number => Buffer.byteLength(JSON.stringify(value), "utf8");
  if (jsonByteLength(text) <= maxJsonBytes) {
    return text;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonByteLength(`${text.slice(0, mid)}${notice}`) <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${text.slice(0, lo)}${notice}`;
}

export interface BlackboardSliceResult {
  key: string;
  offset: number;
  limit: number;
  total_length: number;
  truncated: boolean;
  next_offset: number | null;
  content: string;
  untrusted: true;
}

export interface BlackboardReadOptions {
  offset?: number;
  limit?: number;
}

/**
 * Reads a paginated slice of `<main-workspace>/.ai/blackboard/<key>.md`.
 * Resolves the canonical main checkout root (never `git rev-parse
 * --show-toplevel`) so workers in sibling worktrees read the main checkout
 * blackboard and never create `.ai/` in the worktree. Secrets are redacted
 * over the full 1 MiB raw prefix BEFORE slicing.
 */
export async function readBlackboardSlice(
  workspaceDir: string,
  key: string,
  opts: BlackboardReadOptions = {},
): Promise<BlackboardSliceResult> {
  const rawOffset = opts.offset ?? 0;
  const rawLimit = opts.limit ?? 8000;
  if (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0) {
    throw new BlackboardError("invalid_key", "offset must be a non-negative integer");
  }
  if (
    typeof rawLimit !== "number" ||
    !Number.isInteger(rawLimit) ||
    rawLimit < 1 ||
    rawLimit > 64_000
  ) {
    throw new BlackboardError("invalid_key", "limit must be an integer between 1 and 64000");
  }
  const validatedKey = validateBlackboardKey(key);
  const resolved = await resolveBlackboardFile(workspaceDir, validatedKey);
  let rawText: string;
  let rawTruncated: boolean;
  try {
    ({ rawText, truncated: rawTruncated } = readFileBounded(
      resolved,
      validatedKey,
      BLACKBOARD_MAX_RAW_BYTES,
    ));
  } finally {
    try {
      fs.closeSync(resolved.bbFd);
    } catch {
      // best-effort fd cleanup
    }
  }
  const rawWithNotice = rawTruncated ? `${rawText}\n[truncated at 1 MiB]\n` : rawText;
  // Redact ONCE over the full raw text before slicing so a secret can never
  // straddle a slice boundary and leak as a partial token.
  const redacted = redactSecrets(rawWithNotice) as string;
  const safeOffset = Math.max(0, Math.min(redacted.length, rawOffset));
  const safeLimit = Math.max(1, Math.min(64_000, rawLimit));
  const slice = redacted.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  const sliceTruncated = nextOffset < redacted.length;
  return {
    key: validatedKey,
    offset: safeOffset,
    limit: safeLimit,
    total_length: redacted.length,
    truncated: rawTruncated || sliceTruncated,
    next_offset: sliceTruncated ? nextOffset : null,
    content: slice,
    untrusted: true,
  };
}

/**
 * Full blackboard entry text for MCP resource reads: 1 MiB raw cap and 2 MiB
 * post-JSON cap (matching task artifact resource reads under 4 MiB UDS frames).
 */
export async function readBlackboardFull(
  workspaceDir: string,
  key: string,
): Promise<{ text: string; truncated: boolean }> {
  const validatedKey = validateBlackboardKey(key);
  const resolved = await resolveBlackboardFile(workspaceDir, validatedKey);
  let rawText: string;
  let truncated: boolean;
  try {
    ({ rawText, truncated } = readFileBounded(
      resolved,
      validatedKey,
      BLACKBOARD_MAX_RAW_BYTES,
    ));
  } finally {
    try {
      fs.closeSync(resolved.bbFd);
    } catch {
      // best-effort fd cleanup
    }
  }
  const redacted = redactSecrets(rawText) as string;
  const notice = BLACKBOARD_TRUNCATION_NOTICE;
  const candidate = truncated ? `${redacted}${notice}` : redacted;
  const text = capPostJson(candidate, notice, BLACKBOARD_MAX_JSON_BYTES);
  return { text, truncated: truncated || text !== candidate };
}

