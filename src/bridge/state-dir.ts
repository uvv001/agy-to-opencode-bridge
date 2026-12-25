import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DAEMON_VERSION = "0.1.4";
export const SOCKET_FILENAME = "bridge.sock";
export const LOCK_FILENAME = "daemon.lock";
export const STATUS_FILENAME = "status.json";
export const SERVICE_FILENAME = "service.json";
export const BUILD_INFO_FILENAME = "build-info.json";
export const WORKSPACES_FILENAME = "workspaces.json";
export const CONFIG_FILENAME = "config.json";

/** Env override for default OpenCode model slug (`provider/model[#variant]`). */
export const DEFAULT_MODEL_ENV = "OPENCODE_OFFLOAD_DEFAULT_MODEL";
/** Env override for user configuration file path (`config.json`). */
export const CONFIG_FILE_ENV = "OPENCODE_OFFLOAD_CONFIG_FILE";

/** Env override for a process's build fingerprint (tests / upgrade probes). */
export const BUILD_FINGERPRINT_ENV = "OPENCODE_OFFLOAD_BUILD_FINGERPRINT";
/** Shim-only env override; wins over the generic fingerprint env. */
export const SHIM_BUILD_FINGERPRINT_ENV = "OPENCODE_OFFLOAD_SHIM_BUILD_FINGERPRINT";
export const DAEMON_VERSION_ENV = "OPENCODE_OFFLOAD_DAEMON_VERSION";

let cachedBuildFingerprint: string | null = null;

/**
 * Deterministic SHA-256 over sorted files in `dir` (relative path + bytes).
 * Used for both `src/bridge/*.ts` source hashing and `dist/*.js` hashing.
 */
export function hashDirectoryFiles(dir: string, extension: string): string | null {
  try {
    const names = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(extension))
      .sort();
    if (names.length === 0) return null;
    const hash = crypto.createHash("sha256");
    for (const name of names) {
      hash.update(name);
      hash.update("\0");
      hash.update(fs.readFileSync(path.join(dir, name)));
      hash.update("\0");
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/**
 * Resolve the current process's build fingerprint:
 * explicit override > shim/generic env > sibling `build-info.json`
 * (dist mode) > deterministic hash of sibling sources (src mode).
 */
export function resolveBuildFingerprint(opts: { shim?: boolean; override?: string } = {}): string {
  if (opts.override && opts.override.trim()) return opts.override.trim();
  const env = process.env;
  const fromEnv =
    (opts.shim ? env[SHIM_BUILD_FINGERPRINT_ENV]?.trim() : undefined) ||
    env[BUILD_FINGERPRINT_ENV]?.trim();
  if (fromEnv) {
    if (!opts.shim) cachedBuildFingerprint = fromEnv;
    return fromEnv;
  }
  if (cachedBuildFingerprint && !opts.shim) return cachedBuildFingerprint;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(moduleDir, BUILD_INFO_FILENAME), "utf8")) as {
      build_fingerprint?: unknown;
    };
    if (typeof parsed.build_fingerprint === "string" && parsed.build_fingerprint.trim()) {
      const fp = parsed.build_fingerprint.trim();
      if (!opts.shim) cachedBuildFingerprint = fp;
      return fp;
    }
  } catch {
    // not running from dist/: fall through to source hashing
  }
  const hashed = hashDirectoryFiles(moduleDir, ".ts") ?? hashDirectoryFiles(moduleDir, ".js");
  const fallback = hashed ?? `src-sha256-unavailable:${DAEMON_VERSION}`;
  if (!opts.shim) cachedBuildFingerprint = fallback;
  return fallback;
}

export function resolveDaemonVersion(override?: string): string {
  if (override && override.trim()) return override.trim();
  const fromEnv = process.env[DAEMON_VERSION_ENV]?.trim();
  return fromEnv || DAEMON_VERSION;
}

export function servicePathFor(stateDir: string): string {
  return path.join(stateDir, SERVICE_FILENAME);
}

export function buildInfoPathFor(dir: string): string {
  return path.join(dir, BUILD_INFO_FILENAME);
}

export interface DaemonLockInfo {
  pid: number;
  procStartTime: string | null;
  startedAt: string;
  version: string;
  build_fingerprint?: string;
}

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCODE_OFFLOAD_STATE_DIR;
  if (typeof override === "string" && override.length > 0) {
    return path.resolve(override);
  }
  const pluginData = env.PLUGIN_DATA;
  if (typeof pluginData === "string" && pluginData.length > 0) {
    return path.resolve(pluginData);
  }
  const xdg = env.XDG_STATE_HOME;
  const base =
    typeof xdg === "string" && xdg.length > 0
      ? xdg
      : path.join(os.homedir(), ".local", "state");
  return path.join(path.resolve(base), "opencode-offload");
}

export function socketPathFor(stateDir: string): string {
  const sockPath = path.join(stateDir, SOCKET_FILENAME);
  const len = Buffer.byteLength(sockPath, "utf8");
  if (len >= 104) {
    throw new Error(
      `Unix socket path too long (${len} bytes, limit <104 for Linux sun_path): ${sockPath}`,
    );
  }
  return sockPath;
}

export function lockPathFor(stateDir: string): string {
  return path.join(stateDir, LOCK_FILENAME);
}

export function statusPathFor(stateDir: string): string {
  return path.join(stateDir, STATUS_FILENAME);
}

export function workspacesPathFor(stateDir: string): string {
  return path.join(stateDir, WORKSPACES_FILENAME);
}

/** Read the persisted workspace registry (canonical roots that created tasks). */
export function readWorkspaceRegistry(stateDir: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(workspacesPathFor(stateDir), "utf8")) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { workspaces?: unknown }).workspaces)
        ? ((parsed as { workspaces: unknown[] }).workspaces)
        : [];
    return list.filter((v): v is string => typeof v === "string" && v.length > 0);
  } catch {
    return [];
  }
}

/** Atomically write the workspace registry (0600). */
export function writeWorkspaceRegistry(stateDir: string, roots: string[]): void {
  const payload = { workspaces: roots, updated_at: new Date().toISOString() };
  const registryPath = workspacesPathFor(stateDir);
  const tmpPath = `${registryPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // best effort
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // best effort
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, registryPath);
    try {
      fs.chmodSync(registryPath, 0o600);
    } catch {
      // ignore
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Prunes nonexistent / deleted entries (including stale `.offload/*`
 * sibling paths) from workspaces.json on daemon load. Only paths that
 * return ENOENT/ENOTDIR (or resolve to a non-directory) are pruned;
 * transient stat errors keep the entry. Written atomically 0600 only when
 * something actually changed.
 */
export function pruneWorkspaceRegistry(stateDir: string): string[] {
  const existing = readWorkspaceRegistry(stateDir);
  const kept = existing.filter((root) => {
    try {
      return fs.statSync(root).isDirectory();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
      return true;
    }
  });
  if (kept.length !== existing.length) {
    try {
      writeWorkspaceRegistry(stateDir, kept);
    } catch {
      // best effort at boot; return the pruned in-memory view regardless
    }
  }
  return kept;
}

export const STATUS_MAX_CLEANED_HISTORY = 50;

/**
 * Bounds status.json growth: retains every non-cleaned entry (active,
 * escalated, running) plus completed-but-unlanded tasks even when
 * cleaned_up (unless their branch was deleted or they were explicitly
 * abandoned), and at most `STATUS_MAX_CLEANED_HISTORY` most-recent prunable
 * cleaned-up entries.
 */
export function pruneStatusPayload<T extends Record<string, unknown>>(payload: T): T {
  const tasks = Array.isArray(payload.tasks) ? (payload.tasks as Array<Record<string, unknown>>) : null;
  if (!tasks) return payload;
  const stamp = (t: Record<string, unknown>): number => {
    const raw = t.cleaned_up_at ?? t.updated_at;
    const ms = typeof raw === "string" ? Date.parse(raw) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  };
  const shouldRetain = (t: Record<string, unknown>): boolean => {
    if (t.cleaned_up !== true) return true;
    const unlandedCompleted = t.status === "completed" && t.landed !== true;
    const branchGone =
      t.branch_deleted === true ||
      t.branchDeleted === true ||
      t.abandoned === true ||
      t.abandoned_at !== undefined;
    return unlandedCompleted && !branchGone;
  };
  const active = tasks.filter(shouldRetain);
  const cleaned = tasks
    .filter((t) => !shouldRetain(t))
    .sort((a, b) => stamp(b) - stamp(a))
    .slice(0, STATUS_MAX_CLEANED_HISTORY);
  return { ...payload, tasks: [...active, ...cleaned] };
}

/** Atomically record a canonical workspace root in workspaces.json (0600). */
export function recordWorkspaceInRegistry(stateDir: string, root: string): void {
  const canonicalRoot = (() => {
    try {
      return fs.realpathSync(path.resolve(root));
    } catch {
      return path.resolve(root);
    }
  })();
  const existing = readWorkspaceRegistry(stateDir);
  if (existing.includes(canonicalRoot)) {
    return;
  }
  const payload = { workspaces: [...existing, canonicalRoot], updated_at: new Date().toISOString() };
  const registryPath = workspacesPathFor(stateDir);
  const tmpPath = `${registryPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {
      // best effort
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, registryPath);
    try {
      fs.chmodSync(registryPath, 0o600);
    } catch {
      // ignore
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

export function ensureStateDir(stateDir: string): string {
  const resolved = path.resolve(stateDir);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`State dir is not a plain directory: ${resolved}`);
  }
  if (currentUid() >= 0 && st.uid !== currentUid()) {
    throw new Error(`State dir owned by uid ${st.uid}, expected ${currentUid()}: ${resolved}`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    try {
      fs.chmodSync(resolved, 0o700);
    } catch {
      // Re-check below via a fresh stat; if still wrong we throw.
    }
    const after = fs.lstatSync(resolved);
    if ((after.mode & 0o777) !== 0o700) {
      throw new Error(`State dir mode ${(after.mode & 0o777).toString(8)} is not 0700: ${resolved}`);
    }
  }
  // Validate socket path length early.
  socketPathFor(resolved);
  return resolved;
}

/** Read /proc/<pid>/stat field 22 (starttime). Returns null when unavailable. */
export function readProcStartTime(pid: number): string | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen === -1 || closeParen + 2 >= raw.length) {
      return null;
    }
    const rest = raw.slice(closeParen + 2).split(/\s+/).filter(Boolean);
    // rest[0] is field 3 (state); field 22 is rest[19].
    const field22 = rest[19];
    return typeof field22 === "string" && field22.length > 0 ? field22 : null;
  } catch {
    return null;
  }
}

/** Field 3 (state) from /proc/<pid>/stat, right after the last ")". */
export function readProcState(pid: number): string | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen === -1 || closeParen + 2 >= raw.length) {
      return null;
    }
    const rest = raw.slice(closeParen + 2).split(/\s+/).filter(Boolean);
    return typeof rest[0] === "string" && rest[0].length > 0 ? rest[0] : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const state = readProcState(pid);
  if (state === "Z" || state === "X") {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM: process exists but owned by someone else -> alive.
    return code === "EPERM";
  }
}

/** True when the lock describes a live daemon (alive + starttime matches). */
export function isLockLive(info: DaemonLockInfo | null): boolean {
  if (!info || !isPidAlive(info.pid)) {
    return false;
  }
  const current = readProcStartTime(info.pid);
  if (current === null) {
    // /proc unavailable (non-Linux) or pid vanished between checks:
    // re-check liveness; dead (incl. zombie) means not live.
    return isPidAlive(info.pid);
  }
  if (info.procStartTime !== null && info.procStartTime !== undefined) {
    return current === String(info.procStartTime);
  }
  return true;
}

export function readDaemonLock(stateDir: string): DaemonLockInfo | null {
  try {
    const raw = fs.readFileSync(lockPathFor(stateDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonLockInfo>;
    if (typeof parsed.pid !== "number") {
      return null;
    }
    return {
      pid: parsed.pid,
      procStartTime:
        typeof parsed.procStartTime === "string" || parsed.procStartTime === null
          ? (parsed.procStartTime as string | null)
          : null,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      version: typeof parsed.version === "string" ? parsed.version : "",
      ...(typeof parsed.build_fingerprint === "string" && parsed.build_fingerprint
        ? { build_fingerprint: parsed.build_fingerprint }
        : {}),
    };
  } catch {
    return null;
  }
}

function verifyOwnedPath(filePath: string): fs.Stats {
  const st = fs.lstatSync(filePath);
  if (currentUid() >= 0 && st.uid !== currentUid()) {
    throw new Error(`Refusing to touch path owned by uid ${st.uid}: ${filePath}`);
  }
  return st;
}

/** Remove a stale socket only after verifying it is a socket owned by us. */
export function removeStaleSocket(stateDir: string): boolean {
  const sockPath = socketPathFor(stateDir);
  try {
    const st = verifyOwnedPath(sockPath);
    if (!st.isSocket()) {
      return false;
    }
    fs.unlinkSync(sockPath);
    return true;
  } catch {
    return false;
  }
}

export function removeStaleLock(stateDir: string): boolean {
  const lockPath = lockPathFor(stateDir);
  try {
    verifyOwnedPath(lockPath);
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pre-connect socket verification (defeats socket squatting): the path must
 * be a socket, owned by our uid, with no group/other permission bits.
 */
export function verifySocketPath(sockPath: string): { ok: boolean; reason?: string } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(sockPath);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!st.isSocket()) {
    return { ok: false, reason: "not-a-socket" };
  }
  if (currentUid() >= 0 && st.uid !== currentUid()) {
    return { ok: false, reason: `uid-mismatch:${st.uid}` };
  }
  if ((st.mode & 0o077) !== 0) {
    return { ok: false, reason: `mode-too-open:${(st.mode & 0o777).toString(8)}` };
  }
  return { ok: true };
}

/**
 * Try to acquire the daemon lockfile exclusively. Returns the lock info on
 * success, or null when a live daemon already holds it. Stale lockfiles
 * (dead pid / reused pid) are replaced.
 */
function tryAcquireElectionMutex(stateDir: string): string | null {
  const electionDir = path.join(stateDir, ".election.d");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.mkdirSync(electionDir, { mode: 0o700 });
      return electionDir;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        return null;
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(electionDir);
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        return null;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
      }
      if (currentUid() >= 0 && st.uid !== currentUid()) {
        return null;
      }
      if (Date.now() - st.mtimeMs <= 5000) {
        return null;
      }
      // Stale election dir owned by us: recover it, then retry.
      try {
        fs.rmdirSync(electionDir);
      } catch {
        try {
          fs.rmSync(electionDir, { recursive: true, force: true });
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function tryAcquireDaemonLock(
  stateDir: string,
  opts: { buildFingerprint?: string; daemonVersion?: string } = {},
): DaemonLockInfo | null {
  ensureStateDir(stateDir);
  const lockPath = lockPathFor(stateDir);
  // Serialize the stale check-unlink-link path exclusively under the
  // short-lived election directory mutex; daemon election is the ONLY
  // place that may unlink stale locks/sockets.
  const electionDir = tryAcquireElectionMutex(stateDir);
  if (!electionDir) {
    return null;
  }
  try {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const fingerprint = opts.buildFingerprint?.trim() || resolveBuildFingerprint();
    const info: DaemonLockInfo = {
      pid: process.pid,
      procStartTime: readProcStartTime(process.pid),
      startedAt: new Date().toISOString(),
      version: opts.daemonVersion?.trim() || resolveDaemonVersion(),
      build_fingerprint: fingerprint,
    };
    // Publish atomically: write the complete payload to a unique temp file,
    // fsync/close, then hard-link it into place. link(2) fails with EEXIST
    // when a competitor won, and readers only ever see no lockfile or a
    // complete JSON payload (never an empty/truncated election file).
    const tmpPath = `${lockPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    try {
      const fd = fs.openSync(
        tmpPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        try {
          fs.fchmodSync(fd, 0o600);
        } catch {
          // best effort; mode was requested at creation too
        }
        fs.writeFileSync(fd, `${JSON.stringify(info)}\n`, "utf8");
        try {
          fs.fsyncSync(fd);
        } catch {
          // best effort
        }
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.linkSync(tmpPath, lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
        const existing = readDaemonLock(stateDir);
        if (isLockLive(existing)) {
          return null;
        }
        if (existing === null) {
          // Corrupt/truncated lockfile on disk: only treat as stale when it
          // is older than 2000ms; never unlink a freshly created lock whose
          // writer may be mid-publish (legacy writers) / racing election.
          // ENOENT means it vanished (holder released/replaced): retry the
          // election loop, never treat as infinitely old and unlink.
          let mtimeMs: number;
          try {
            mtimeMs = fs.lstatSync(lockPath).mtimeMs;
          } catch {
            continue;
          }
          if (Date.now() - mtimeMs <= 2000) {
            return null;
          }
        }
        // Stale or corrupt-and-old: replace (ownership verified inside).
        removeStaleLock(stateDir);
        removeStaleSocket(stateDir);
        continue;
      }
      return info;
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // already linked away or never created
      }
    }
  }
  return null;
  } finally {
    try {
      fs.rmdirSync(electionDir);
    } catch {
      // already removed / replaced by stale recovery
    }
  }
}

export function releaseDaemonLock(stateDir: string, expectedLock: DaemonLockInfo | number): void {
  const expected: DaemonLockInfo =
    typeof expectedLock === "number"
      ? {
          pid: expectedLock,
          procStartTime: expectedLock === process.pid ? readProcStartTime(process.pid) : null,
          startedAt: "",
          version: "",
        }
      : expectedLock;
  const lock = readDaemonLock(stateDir);
  if (!lock) {
    return;
  }
  // Verify BOTH pid and procStartTime (never PID alone: PIDs are reused).
  if (lock.pid === expected.pid && lock.procStartTime === expected.procStartTime) {
    removeStaleLock(stateDir);
  }
}

export function writeStatusFileAtomic(stateDir: string, payload: Record<string, unknown>): void {
  ensureStateDir(stateDir);
  const statusPath = statusPathFor(stateDir);
  const tmpPath = `${statusPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // ignore
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // best effort
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, statusPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  try {
    fs.chmodSync(statusPath, 0o600);
  } catch {
    // ignore
  }
}

/** Atomically persist daemon identity (`service.json`, 0600) in the state dir. */
export function writeServiceFileAtomic(stateDir: string, payload: Record<string, unknown>): void {
  ensureStateDir(stateDir);
  const servicePath = servicePathFor(stateDir);
  const tmpPath = `${servicePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // ignore
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // best effort
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, servicePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  try {
    fs.chmodSync(servicePath, 0o600);
  } catch {
    // ignore
  }
}

export interface BridgeUserConfig {
  default_model?: string;
  review_model?: string;
  fallback_models?: string[];
  updated_at?: string;
}

/** Default user config path (`$XDG_CONFIG_HOME/opencode-offload/config.json` or `~/.config/opencode-offload/config.json`). */
export function resolveDefaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CONFIG_FILE_ENV]?.trim();
  if (override) {
    return path.resolve(override);
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const base =
    xdgConfig && xdgConfig.length > 0
      ? path.resolve(xdgConfig)
      : path.join(os.homedir(), ".config");
  return path.join(base, "opencode-offload", CONFIG_FILENAME);
}

export function configPathFor(stateDir: string): string {
  return path.join(stateDir, CONFIG_FILENAME);
}

/**
 * Candidate config.json paths in precedence order:
 * 1. `OPENCODE_OFFLOAD_CONFIG_FILE` (exclusive when explicitly set).
 * 2. `<stateDir>/config.json` (when `stateDir` is provided).
 * 3. `$XDG_CONFIG_HOME/opencode-offload/config.json` (default `~/.config/opencode-offload/config.json`),
 *    only when `OPENCODE_OFFLOAD_STATE_DIR` is NOT set so isolated test runs stay hermetic.
 */
export function resolveConfigCandidates(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const explicit = env[CONFIG_FILE_ENV]?.trim();
  if (explicit) {
    return [path.resolve(explicit)];
  }
  const out: string[] = [];
  if (stateDir && stateDir.trim()) {
    out.push(configPathFor(path.resolve(stateDir)));
  }
  const isolatedStateOverride = env.OPENCODE_OFFLOAD_STATE_DIR?.trim();
  if (!isolatedStateOverride) {
    const xdgPath = resolveDefaultConfigPath(env);
    if (!out.includes(xdgPath)) {
      out.push(xdgPath);
    }
  }
  return out;
}

function readSingleConfigFile(filePath: string): BridgeUserConfig | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024) {
      return null;
    }
    const raw = fs.readFileSync(fd, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: BridgeUserConfig = {};
    if (typeof parsed.default_model === "string" && parsed.default_model.trim()) {
      out.default_model = parsed.default_model.trim();
    }
    if (typeof parsed.review_model === "string" && parsed.review_model.trim()) {
      out.review_model = parsed.review_model.trim();
    }
    if (Array.isArray(parsed.fallback_models)) {
      const cleaned = parsed.fallback_models
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim());
      if (cleaned.length > 0) {
        out.fallback_models = [...new Set(cleaned)];
      }
    }
    if (typeof parsed.updated_at === "string" && parsed.updated_at.trim()) {
      out.updated_at = parsed.updated_at.trim();
    }
    return out;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** Read user bridge configuration from the highest-precedence existing candidate (fail-safe `{}`). */
export function readBridgeConfig(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): BridgeUserConfig {
  for (const candidate of resolveConfigCandidates(stateDir, env)) {
    const parsed = readSingleConfigFile(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }
  return {};
}

/** Resolve configured default model slug (`OPENCODE_OFFLOAD_DEFAULT_MODEL` > `config.json` > `null`). */
export function resolveConfiguredDefaultModel(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const fromEnv = env[DEFAULT_MODEL_ENV]?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const fromConfig = readBridgeConfig(stateDir, env).default_model?.trim();
  return fromConfig || null;
}

/** Atomically write user bridge configuration (`0600`, zero symlinks). */
export function writeBridgeConfig(targetPath: string, config: BridgeUserConfig): string {
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked config file: ${resolved}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  const payload: BridgeUserConfig = {
    ...(config.default_model?.trim() ? { default_model: config.default_model.trim() } : {}),
    ...(config.review_model?.trim() ? { review_model: config.review_model.trim() } : {}),
    ...(Array.isArray(config.fallback_models) && config.fallback_models.length > 0
      ? { fallback_models: [...new Set(config.fallback_models.map((s) => s.trim()).filter(Boolean))] }
      : {}),
    updated_at: config.updated_at ?? new Date().toISOString(),
  };
  const tmpPath = `${resolved}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // ignore
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // best effort
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // ignore
  }
  return resolved;
}
