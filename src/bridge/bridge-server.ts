import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { startDaemon, type BridgeDaemon } from "./daemon.ts";
import { redactSecrets, scrubbedEnv } from "./env.ts";
import {
  ensureStateDir,
  resolveBuildFingerprint,
  resolveDaemonVersion,
  resolveStateDir,
  socketPathFor,
  verifySocketPath,
} from "./state-dir.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_DEFINITIONS,
} from "./tools.ts";

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryGit(args: string[], cwd: string): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd,
      env: scrubbedEnv(),
      encoding: "utf8",
      timeout: 5000,
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function findGitRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let i = 0; i < 16; i += 1) {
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

function canonical(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

interface CallerIdentity {
  workspace: string;
  gitCommonDir?: string;
}

function resolveCallerIdentityForDir(dir: string): CallerIdentity {
  const top = tryGit(["rev-parse", "--show-toplevel"], dir);
  const workspaceRaw = top ?? findGitRoot(dir) ?? dir;
  const workspace = canonical(workspaceRaw);
  const commonRaw = tryGit(["rev-parse", "--git-common-dir"], workspace);
  let gitCommonDir: string | undefined;
  if (commonRaw) {
    const abs = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(workspace, commonRaw);
    gitCommonDir = canonical(abs);
  }
  return { workspace, ...(gitCommonDir ? { gitCommonDir } : {}) };
}

function resolveCallerIdentity(): CallerIdentity {
  return resolveCallerIdentityForDir(process.cwd());
}

/* ------------------------------ daemon mode ------------------------------ */

async function runDaemonMode(): Promise<void> {
  try {
    process.umask(0o077);
  } catch {
    // ignore
  }
  const stateDir = resolveStateDir();
  ensureStateDir(stateDir);
  const daemon: BridgeDaemon | null = await startDaemon({ stateDir });
  if (!daemon) {
    // Another live daemon already holds the election.
    process.exit(0);
  }
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      await daemon.shutdown().catch(() => undefined);
      process.exit(0);
    })();
    return shutdownPromise;
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // Keep the event loop alive via the listening server; idle timer handles exit.
  await new Promise<void>(() => undefined);
}

/* -------------------------------- shim mode ------------------------------ */

interface DaemonMismatchInfo {
  running_version: string;
  running_build_fingerprint: string;
  shim_version: string;
  shim_build_fingerprint: string;
}

type PendingCall = {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
};

class UdsClient {
  private socket: net.Socket | null = null;
  // Per-socket pending waiters: a torn-down socket's close/error rejects
  // ONLY its own waiters, never a replacement socket's in-flight calls.
  private readonly pendingBySocket = new WeakMap<net.Socket, Map<number, PendingCall>>();
  private nextId = 1;
  private connecting: Promise<net.Socket> | null = null;
  private readonly stateDir: string;
  private readonly sockPath: string;
  private lastSpawnAt = 0;
  private readonly shimBuildFingerprint: string;
  private readonly shimVersion: string;
  private mismatch: DaemonMismatchInfo | null = null;

  constructor(stateDir: string, opts: { buildFingerprint?: string; version?: string } = {}) {
    this.stateDir = stateDir;
    this.sockPath = socketPathFor(stateDir);
    this.shimBuildFingerprint = resolveBuildFingerprint({ shim: true, override: opts.buildFingerprint });
    this.shimVersion = opts.version?.trim() || resolveDaemonVersion();
  }

  getMismatch(): DaemonMismatchInfo | null {
    return this.mismatch;
  }

  getShimBuildFingerprint(): string {
    return this.shimBuildFingerprint;
  }

  private spawnDaemon(): void {
    const now = Date.now();
    if (now - this.lastSpawnAt < 400) {
      return;
    }
    this.lastSpawnAt = now;
    try {
      ensureStateDir(this.stateDir);
      const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
      // Only override OPENCODE_OFFLOAD_STATE_DIR when the caller set it
      // explicitly or when this shim's resolved state dir differs from the
      // inherited environment's resolution. In production, letting the daemon
      // resolve the state dir itself from PLUGIN_DATA/XDG_STATE_HOME/HOME
      // avoids entering the isolated-state-dir mode that masks the user's
      // ~/.config/opencode-offload/config.json.
      const explicitStateOverride = process.env.OPENCODE_OFFLOAD_STATE_DIR?.trim();
      const stateDirEnv =
        explicitStateOverride || this.stateDir !== resolveStateDir()
          ? this.stateDir
          : undefined;
      const child = spawn(process.execPath, [selfPath, "--daemon"], {
        detached: true,
        stdio: "ignore",
        // Do NOT inject this shim's derived fingerprint: scrubbedEnv already
        // forwards OPENCODE_OFFLOAD_BUILD_FINGERPRINT only when explicitly
        // set in this shim's environment, so a daemon spawned from an
        // in-place-upgraded dist/ reads its own fresh build-info.json.
        env: scrubbedEnv({
          OPENCODE_OFFLOAD_STATE_DIR: stateDirEnv,
        }),
        cwd: this.stateDir,
      });
      child.unref();
    } catch {
      // poll loop will retry / surface a connection error
    }
  }

  private tryConnectOnce(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.sockPath);
      sock.setTimeout(0);
      const onError = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once("error", onError);
      sock.once("connect", () => {
        sock.removeListener("error", onError);
        resolve(sock);
      });
    });
  }

  private pendingFor(sock: net.Socket): Map<number, PendingCall> {
    let pending = this.pendingBySocket.get(sock);
    if (!pending) {
      pending = new Map<number, PendingCall>();
      this.pendingBySocket.set(sock, pending);
    }
    return pending;
  }

  private attachSocket(sock: net.Socket): void {
    // NOTE: deliberately does NOT publish this socket here. Publication
    // happens only at the end of ensureConnected(), after handshake and
    // any recycle have validated this socket, so concurrent callers wait
    // on `this.connecting` instead of bypassing the upgrade handshake
    // onto a stale daemon.
    const pending = this.pendingFor(sock);
    // Bounded 4 MiB line framing on the UDS (no unbounded readline buffering).
    const MAX_BYTES = 4 * 1024 * 1024;
    let buffer = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
      for (;;) {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) {
          if (buffer.length > MAX_BYTES) {
            buffer = Buffer.alloc(0);
            sock.destroy();
          }
          break;
        }
        const lineBuf = buffer.subarray(0, nl);
        buffer = Buffer.from(buffer.subarray(nl + 1));
        if (lineBuf.length > MAX_BYTES) {
          sock.destroy();
          break;
        }
        const trimmed = lineBuf.toString("utf8").trim();
        if (!trimmed) {
          continue;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id === null) {
          continue;
        }
        const waiter = pending.get(id);
        if (!waiter) {
          continue;
        }
        pending.delete(id);
        if (msg.error && typeof msg.error === "object") {
          const errObj = msg.error as { code?: unknown; message?: unknown };
          const err = new Error(
            typeof errObj.message === "string" ? errObj.message : "daemon error",
          ) as Error & { code?: number };
          if (typeof errObj.code === "number") {
            err.code = errObj.code;
          }
          waiter.reject(err);
        } else {
          waiter.resolve((msg.result as Record<string, unknown>) ?? {});
        }
      }
    });
    const onGone = () => {
      if (this.socket === sock) {
        this.socket = null;
      }
      // Per-socket isolation: reject ONLY this socket's waiters.
      for (const [, waiter] of pending) {
        waiter.reject(new Error("daemon connection closed"));
      }
      pending.clear();
      this.pendingBySocket.delete(sock);
    };
    sock.on("close", onGone);
    sock.on("error", onGone);
  }

  private callOnSocket(
    sock: net.Socket,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const pending = this.pendingFor(sock);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pending.delete(id);
        const err = new Error(`internal RPC ${method} timed out`) as Error & {
          code?: number;
          timeout?: boolean;
        };
        err.code = -32099;
        err.timeout = true;
        reject(err);
      }, 5_000);
      timer.unref?.();
      const settleResolve = (v: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const settleReject = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      };
      pending.set(id, { resolve: settleResolve, reject: settleReject });
      const payload = { jsonrpc: "2.0", id, method, params };
      sock.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          pending.delete(id);
          settleReject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private async ensureConnected(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return this.socket;
    }
    if (this.socket && (this.socket.destroyed || !this.socket.writable)) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = (async () => {
      ensureStateDir(this.stateDir);
      const deadline = Date.now() + 20_000;
      let lastErr: Error | null = null;
      let recycleAttempted = false;
      while (Date.now() < deadline) {
        // Shims NEVER unlink lockfiles or sockets: daemon election handles
        // stale cleanup exclusively. On any failure (connect refused or
        // socket verification failed) simply spawn a daemon candidate and
        // retry while election settles.
        const verification = verifySocketPath(this.sockPath);
        if (verification.ok) {
          let sock: net.Socket | null = null;
          try {
            sock = await this.tryConnectOnce();
            this.attachSocket(sock);
            // Internal UDS-only upgrade check (never via MCP stdio). At
            // most one recycle attempt per connect cycle.
            let handshake: Record<string, unknown> | null = null;
            let handshakeError: (Error & { code?: number }) | null = null;
            try {
              handshake = await this.callOnSocket(sock, "__bridge_handshake", {
                shim_build_fingerprint: this.shimBuildFingerprint,
                shim_version: this.shimVersion,
              });
            } catch (err) {
              handshakeError = err instanceof Error ? (err as Error & { code?: number }) : new Error(String(err));
            }
            const isPreM32Daemon = handshakeError?.code === -32601;
            const isRecyclingOrTransport =
              handshakeError !== null &&
              !isPreM32Daemon &&
              (handshakeError.code === -32099 ||
                (handshakeError as Error & { timeout?: boolean }).timeout === true ||
                sock.destroyed ||
                !sock.writable ||
                /connection closed|timed out|socket/i.test(handshakeError.message));
            if (isRecyclingOrTransport) {
              // Never return a destroyed/dead socket after concurrent recycle:
              // tear down and continue the connect loop toward the replacement.
              try {
                sock.destroy();
              } catch {
                // ignore
              }
              if (this.socket === sock) this.socket = null;
              this.lastSpawnAt = 0;
              this.spawnDaemon();
              await sleep(150);
              continue;
            }
            if (sock.destroyed || !sock.writable) {
              try {
                sock.destroy();
              } catch {
                // ignore
              }
              if (this.socket === sock) this.socket = null;
              this.lastSpawnAt = 0;
              this.spawnDaemon();
              await sleep(150);
              continue;
            }
            if (isPreM32Daemon) {
              handshake = null; // pre-M3-2 daemon: no fingerprint surface
            }
            const runningFp =
              handshake && typeof handshake.build_fingerprint === "string"
                ? handshake.build_fingerprint
                : null;
            if (handshake && runningFp && runningFp !== this.shimBuildFingerprint) {
              const runningVersion =
                typeof handshake.daemon_version === "string"
                  ? handshake.daemon_version
                  : typeof handshake.version === "string"
                    ? handshake.version
                    : "unknown";
              this.mismatch = {
                running_version: runningVersion,
                running_build_fingerprint: runningFp,
                shim_version: this.shimVersion,
                shim_build_fingerprint: this.shimBuildFingerprint,
              };
              if (!recycleAttempted) {
                recycleAttempted = true;
                let recycled = false;
                let recycleError: (Error & { code?: number }) | null = null;
                try {
                  const rec = await this.callOnSocket(sock, "__bridge_recycle_if_idle", {
                    shim_build_fingerprint: this.shimBuildFingerprint,
                  });
                  recycled = rec.recycled === true;
                } catch (err) {
                  recycleError = err instanceof Error ? (err as Error & { code?: number }) : new Error(String(err));
                }
                if (
                  recycleError !== null &&
                  (recycleError.code === -32099 ||
                    sock.destroyed ||
                    !sock.writable)
                ) {
                  try {
                    sock.destroy();
                  } catch {
                    // ignore
                  }
                  if (this.socket === sock) this.socket = null;
                  this.lastSpawnAt = 0;
                  this.spawnDaemon();
                  await sleep(150);
                  continue;
                }
                if (sock.destroyed || !sock.writable) {
                  try {
                    sock.destroy();
                  } catch {
                    // ignore
                  }
                  if (this.socket === sock) this.socket = null;
                  this.lastSpawnAt = 0;
                  this.spawnDaemon();
                  await sleep(150);
                  continue;
                }
                if (recycled) {
                  this.mismatch = null;
                  try {
                    sock.destroy();
                  } catch {
                    // ignore
                  }
                  if (this.socket === sock) this.socket = null;
                  this.lastSpawnAt = 0;
                  this.spawnDaemon();
                  await sleep(150);
                  continue;
                }
              }
              if (sock.destroyed || !sock.writable) {
                try {
                  sock.destroy();
                } catch {
                  // ignore
                }
                this.lastSpawnAt = 0;
                this.spawnDaemon();
                await sleep(150);
                continue;
              }
              // Publish only now that handshake (and any recycle refusal)
              // has validated this socket as live and writable.
              this.socket = sock;
              return sock;
            }
            if (sock.destroyed || !sock.writable) {
              try {
                sock.destroy();
              } catch {
                // ignore
              }
              this.lastSpawnAt = 0;
              this.spawnDaemon();
              await sleep(150);
              continue;
            }
            this.mismatch = null;
            // Publish only now that the handshake has validated this socket.
            this.socket = sock;
            return sock;
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error(String(err));
            // Never return an un-handshaken socket on error: tear down any
            // partially-attached candidate and let the loop retry/spawn.
            if (sock) {
              try {
                sock.destroy();
              } catch {
                // ignore
              }
            }
          }
        }
        this.spawnDaemon();
        await sleep(100 + Math.floor(Math.random() * 200));
      }
      throw lastErr ?? new Error("timed out connecting to bridge daemon");
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private callOnEstablishedSocket(
    sock: net.Socket,
    method: string,
    params: Record<string, unknown>,
    envelope: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const pending = this.pendingFor(sock);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      const payload = { jsonrpc: "2.0", id, method, params, ...envelope };
      sock.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    envelope: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sock = await this.ensureConnected();
    try {
      return await this.callOnEstablishedSocket(sock, method, params, envelope);
    } catch (err) {
      const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
      if (code !== -32099) {
        // Never auto-retry generic post-dispatch transport failures.
        throw err;
      }
      // Pre-dispatch daemon_recycling: tear down, reconnect once to the
      // replacement daemon, and retry the call cleanly exactly once.
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      if (this.socket === sock) {
        this.socket = null;
      }
      const replacement = await this.ensureConnected();
      return this.callOnEstablishedSocket(replacement, method, params, envelope);
    }
  }

  close(): void {
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    this.socket = null;
  }
}

function writeMessage(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeResult(id: JsonRpcId, result: unknown): void {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function writeError(id: JsonRpcId, code: number, message: string): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message: redactSecrets(message) as string },
  });
}

function enrichStatusMismatch(
  result: Record<string, unknown>,
  mismatch: DaemonMismatchInfo,
): void {
  const extra: Record<string, unknown> = {
    daemon_version_mismatch: true,
    running_version: mismatch.running_version,
    running_build_fingerprint: mismatch.running_build_fingerprint,
    shim_version: mismatch.shim_version,
    shim_build_fingerprint: mismatch.shim_build_fingerprint,
  };
  const structured = result.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    Object.assign(structured as Record<string, unknown>, extra);
  }
  const content = result.content;
  if (Array.isArray(content)) {
    for (const item of content as Array<Record<string, unknown>>) {
      if (item && item.type === "text" && typeof item.text === "string") {
        try {
          const parsed = JSON.parse(item.text) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            item.text = JSON.stringify({ ...parsed, ...extra });
          }
        } catch {
          // non-JSON text: leave untouched
        }
      }
    }
  }
}

async function runShimMode(): Promise<void> {
  // Read ONLY locally in memory; never logged, never forwarded to OpenCode.
  // Every shim has a non-empty identity: fall back to a deterministic
  // per-shim-process id so an empty caller can never bypass ownership.
  const fallbackConversationId =
    process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
    `shim-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const fallbackCaller = resolveCallerIdentityForDir(process.cwd());
  const stateDir = ensureStateDir(resolveStateDir());
  const client = new UdsClient(stateDir);

  // ---- MCP roots/list state (standard server->client request) ----
  let clientSupportsRoots = false;
  let activeRoots: CallerIdentity[] = [];
  let rootsDirty = true;
  let rootsRefreshPromise: Promise<void> | null = null;
  let rootsRequestSeq = 0;
  type PendingRootsRequest = {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  const pendingRootsRequests = new Map<string, PendingRootsRequest>();

  function settleAllPendingRootsRequests(err: Error): void {
    for (const [reqId, pending] of [...pendingRootsRequests.entries()]) {
      pendingRootsRequests.delete(reqId);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  function requestRootsFromClient(): Promise<unknown> {
    rootsRequestSeq += 1;
    const reqId = `bridge-roots-${rootsRequestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingRootsRequests.delete(reqId)) {
          reject(new Error("roots/list timed out"));
        }
      }, 2000);
      timer.unref?.();
      pendingRootsRequests.set(reqId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        timer,
      });
      try {
        writeMessage({ jsonrpc: "2.0", id: reqId, method: "roots/list", params: {} });
      } catch (err) {
        pendingRootsRequests.delete(reqId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function validateRootsResult(result: unknown): CallerIdentity[] {
    let list: unknown[] = [];
    if (Array.isArray(result)) {
      list = result;
    } else if (result && typeof result === "object") {
      const roots = (result as Record<string, unknown>).roots;
      if (Array.isArray(roots)) list = roots;
    }
    const out: CallerIdentity[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const uri = (entry as Record<string, unknown>).uri;
      if (typeof uri !== "string" || !uri) continue;
      if (uri.includes("\0")) continue;
      if (/%00/i.test(uri)) continue;
      if (!uri.startsWith("file://")) continue;
      try {
        const parsedUrl = new URL(uri);
        if (parsedUrl.hostname && parsedUrl.hostname !== "localhost") continue;
      } catch {
        continue;
      }
      let p: string;
      try {
        p = fileURLToPath(uri);
      } catch {
        continue;
      }
      if (!p || p.includes("\0")) continue;
      try {
        if (!fs.statSync(p).isDirectory()) continue;
      } catch {
        continue;
      }
      out.push(resolveCallerIdentityForDir(p));
    }
    return out;
  }

  function refreshClientRoots(): Promise<void> {
    if (!clientSupportsRoots) return Promise.resolve();
    if (rootsRefreshPromise) {
      rootsDirty = true;
      return rootsRefreshPromise;
    }
    const run = async (): Promise<void> => {
      for (;;) {
        rootsDirty = false;
        try {
          const result = await requestRootsFromClient();
          const validated = validateRootsResult(result);
          activeRoots = validated;
        } catch {
          // Empty on failure; roots-capable callers fail closed downstream.
          activeRoots = [];
        }
        if (!rootsDirty) break;
      }
    };
    rootsRefreshPromise = run().finally(() => {
      rootsRefreshPromise = null;
    });
    return rootsRefreshPromise;
  }

  async function ensureClientRootsReady(): Promise<void> {
    if (!clientSupportsRoots) return;
    if (!rootsRefreshPromise && !rootsDirty) return;
    const p = rootsRefreshPromise ?? refreshClientRoots();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        p.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function findRootForWorkspaceArg(targetRaw: string): CallerIdentity | undefined {
    if (!targetRaw || targetRaw.includes("\0")) return undefined;
    let targetIdentity: CallerIdentity;
    try {
      targetIdentity = resolveCallerIdentityForDir(targetRaw);
    } catch {
      return undefined;
    }
    for (const root of activeRoots) {
      if (root.gitCommonDir && targetIdentity.gitCommonDir) {
        if (canonical(root.gitCommonDir) === canonical(targetIdentity.gitCommonDir)) {
          return root;
        }
        continue;
      }
      // Non-git root (or non-git target): exact/subpath inside root dir.
      const canonRoot = canonical(root.workspace);
      const canonTarget = canonical(targetRaw);
      if (canonTarget === canonRoot || canonTarget.startsWith(canonRoot + path.sep)) {
        return root;
      }
      // Target may be a subdir whose git top is the root: already covered
      // by gitCommonDir above; also handle targetIdentity workspace match.
      if (canonical(targetIdentity.workspace) === canonRoot) {
        return root;
      }
    }
    // Second pass: gitCommonDir match even if first root is non-git etc.
    // (handled above per-root; keep for clarity with mixed roots)
    for (const root of activeRoots) {
      if (
        root.gitCommonDir &&
        targetIdentity.gitCommonDir &&
        canonical(root.gitCommonDir) === canonical(targetIdentity.gitCommonDir)
      ) {
        return root;
      }
    }
    return undefined;
  }

  function effectiveCallerForWorkspaceArg(workspaceArg?: unknown): CallerIdentity {
    if (activeRoots.length === 0) return fallbackCaller;
    if (typeof workspaceArg === "string" && workspaceArg.trim().length > 0) {
      const matched = findRootForWorkspaceArg(workspaceArg.trim());
      if (matched) return matched;
    }
    return activeRoots[0] as CallerIdentity;
  }

  function effectiveCaller(): CallerIdentity {
    return activeRoots.length > 0 ? (activeRoots[0] as CallerIdentity) : fallbackCaller;
  }

  const NO_ACTIVE_ROOT_MESSAGE =
    "No active MCP workspace root available from client roots/list; refusing to fall back to plugin/startup cwd";
  const CROSS_WORKSPACE_ROOT_MESSAGE =
    "Cross-workspace access denied: workspace is outside authorized MCP roots";

  function failClosedNoActiveRoot(): boolean {
    return clientSupportsRoots && activeRoots.length === 0;
  }

  function extractMetaConversationId(params: unknown): string | undefined {
    if (!params || typeof params !== "object") return undefined;
    const meta = (params as Record<string, unknown>)._meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
    const raw = (meta as Record<string, unknown>)["antigravity.google/conversation_id"];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 256) return undefined;
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(trimmed)) return undefined;
    return trimmed;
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
    if (method.startsWith("notifications/") || isNotification) {
      if (clientSupportsRoots && method === "notifications/initialized") {
        void refreshClientRoots().catch(() => undefined);
      } else if (clientSupportsRoots && method === "notifications/roots/list_changed") {
        void refreshClientRoots().catch(() => undefined);
      }
      return;
    }
    if (method === "initialize") {
      const params =
        msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
      clientSupportsRoots = Boolean(
        params.capabilities &&
          typeof params.capabilities === "object" &&
          (params.capabilities as Record<string, unknown>).roots,
      );
      const protocolVersion =
        typeof params.protocolVersion === "string" && params.protocolVersion.length > 0
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      writeResult(id, {
        protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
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
    if (
      method === "resources/templates/list" ||
      method === "resources/list" ||
      method === "resources/read"
    ) {
      const params =
        msg.params && typeof msg.params === "object"
          ? (msg.params as Record<string, unknown>)
          : {};
      const rpcParams =
        method === "resources/read"
          ? { uri: typeof params.uri === "string" ? params.uri : "" }
          : {};
      if (method === "resources/list" || method === "resources/read") {
        await ensureClientRootsReady();
        if (failClosedNoActiveRoot()) {
          writeError(id, -32001, NO_ACTIVE_ROOT_MESSAGE);
          return;
        }
      }
      const callerForRpc = effectiveCaller();
      const callerConversationIdForRpc =
        method === "resources/list" || method === "resources/read"
          ? (extractMetaConversationId(params) ?? fallbackConversationId)
          : fallbackConversationId;
      try {
        const result = await client.call(method, rpcParams, {
          callerWorkspace: callerForRpc.workspace,
          // Deliberately no callerGitCommonDir: the daemon derives it
          // server-side from callerWorkspace and never trusts the client.
          callerConversationId: callerConversationIdForRpc,
        });
        writeResult(id, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          err instanceof Error && typeof (err as Error & { code?: unknown }).code === "number"
            ? (err as Error & { code: number }).code
            : -32000;
        writeError(id, code, message);
      }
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
      await ensureClientRootsReady();
      if (failClosedNoActiveRoot()) {
        writeError(id, -32001, NO_ACTIVE_ROOT_MESSAGE);
        return;
      }
      if (
        clientSupportsRoots &&
        typeof toolArgs.workspace === "string" &&
        toolArgs.workspace.trim().length > 0 &&
        !findRootForWorkspaceArg(toolArgs.workspace.trim())
      ) {
        writeError(id, -32001, CROSS_WORKSPACE_ROOT_MESSAGE);
        return;
      }
      const callerForRpc = effectiveCallerForWorkspaceArg(toolArgs.workspace);
      const callerConversationIdForRpc =
        extractMetaConversationId(params) ?? fallbackConversationId;
      try {
        const result = await client.call("tools/call", { name: toolName, arguments: toolArgs }, {
          callerWorkspace: callerForRpc.workspace,
          // Deliberately no callerGitCommonDir: the daemon derives it
          // server-side from callerWorkspace and never trusts the client.
          callerConversationId: callerConversationIdForRpc,
        });
        if (toolName === "opencode_status") {
          const mismatch = client.getMismatch();
          if (mismatch) {
            enrichStatusMismatch(result, mismatch);
          }
        }
        writeResult(id, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const safeErr = redactSecrets(message) as string;
        writeResult(id, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: safeErr }) }],
        });
      }
      return;
    }
    // M4: only standard MCP methods are handled above. Unknown/internal
    // methods (incl. __shutdown) are NEVER forwarded to the daemon.
    writeError(id, -32601, `Method not found: ${method}`);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const message = "JSON parse error";
      process.stderr.write(`[opencode-offload] ${message}\n`);
      writeError(null, -32700, "Parse error");
      return;
    }
    // Server->client response (e.g. roots/list result): no method, id matches pending.
    if (!parsed.method && typeof parsed.id === "string") {
      const pending = pendingRootsRequests.get(parsed.id);
      if (pending) {
        pendingRootsRequests.delete(parsed.id);
        const raw = parsed as unknown as Record<string, unknown>;
        if (raw.error && typeof raw.error === "object") {
          const errObj = raw.error as { message?: unknown };
          pending.reject(
            new Error(typeof errObj.message === "string" ? errObj.message : "roots/list error"),
          );
        } else {
          pending.resolve(raw.result);
        }
        return;
      }
    }
    void handleRequest(parsed).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[opencode-offload] unhandled error: ${redactSecrets(message)}\n`);
      if (parsed.id !== undefined && parsed.id !== null) {
        writeError(parsed.id, -32603, message);
      }
    });
  });

  let exiting = false;
  const exitClean = () => {
    if (exiting) {
      return;
    }
    exiting = true;
    settleAllPendingRootsRequests(new Error("stdio closed"));
    client.close();
    process.exit(0);
  };
  rl.on("close", exitClean);
  process.on("SIGINT", exitClean);
  process.on("SIGTERM", exitClean);
}

async function main(): Promise<void> {
  if (process.argv.includes("--daemon")) {
    await runDaemonMode();
    return;
  }
  await runShimMode();
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[opencode-offload] fatal: ${redactSecrets(message)}\n`);
  process.exit(1);
});
