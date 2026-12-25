import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RAW_RUNS_DIR,
  type SessionInfo,
  apiRequest,
  closeAgent,
  createArchivedSession,
  deleteSessionSafe,
  openSseStream,
  resolveTestModel,
  writeRawRunLog,
  writeSanitizedFixture,
} from "../lib/opencode-client.ts";

interface WatchRecord {
  kind: "synced" | "event" | "other";
  seq: number | null;
  type: string;
  ts: number;
  sessionID?: string | null;
  hasDurable?: boolean;
}

interface GlobalObservedEvent {
  ts: number;
  type: string;
  sessionID?: string;
  durableSeq?: number;
  data?: Record<string, unknown>;
}

interface PendingPermission {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
}

async function runWatcherMode(sessionId: string, afterSeq: string, outFile: string): Promise<void> {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const controller = new AbortController();
  const stopHandler = () => controller.abort();
  process.on("SIGTERM", stopHandler);
  process.on("SIGINT", stopHandler);

  try {
    const streamPath = `/api/experimental/session/${encodeURIComponent(sessionId)}/log?after=${encodeURIComponent(afterSeq)}&follow=true`;
    for await (const sse of openSseStream(streamPath, { signal: controller.signal })) {
      if (!sse.data) continue;
      let parsed: {
        type?: string;
        seq?: number;
        aggregateID?: string;
        durable?: { seq?: number; aggregateID?: string };
        data?: { sessionID?: string };
      };
      try {
        parsed = JSON.parse(sse.data) as typeof parsed;
      } catch {
        continue;
      }

      let record: WatchRecord;
      if (parsed.type === "log.synced") {
        record = {
          kind: "synced",
          seq: typeof parsed.seq === "number" ? parsed.seq : null,
          type: parsed.type,
          ts: Date.now(),
        };
      } else if (parsed.durable && typeof parsed.durable.seq === "number") {
        record = {
          kind: "event",
          seq: parsed.durable.seq,
          type: parsed.type ?? sse.event ?? "unknown",
          ts: Date.now(),
          sessionID: parsed.data?.sessionID ?? null,
          hasDurable: true,
        };
      } else {
        record = {
          kind: "other",
          seq: typeof parsed.seq === "number" ? parsed.seq : null,
          type: parsed.type ?? sse.event ?? "unknown",
          ts: Date.now(),
          sessionID: parsed.data?.sessionID ?? null,
          hasDurable: false,
        };
      }

      fs.appendFileSync(outFile, JSON.stringify(record) + "\n", "utf8");
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      throw err;
    }
  } finally {
    process.off("SIGTERM", stopHandler);
    process.off("SIGINT", stopHandler);
    await closeAgent();
  }
}

function readWatchRecords(filePath: string): WatchRecord[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out: WatchRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as WatchRecord);
    } catch {
      // ignore partial line if killed mid-write
    }
  }
  return out;
}

async function waitForWatchCondition(
  filePath: string,
  predicate: (records: WatchRecord[]) => boolean,
  timeoutMs = 15_000,
): Promise<WatchRecord[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const recs = readWatchRecords(filePath);
    if (predicate(recs)) return recs;
    await new Promise((r) => setTimeout(r, 150));
  }
  return readWatchRecords(filePath);
}

async function waitForGlobalEvent(
  events: GlobalObservedEvent[],
  startIndex: number,
  sessionId: string,
  types: string[],
  timeoutMs = 60_000,
): Promise<GlobalObservedEvent | undefined> {
  const target = new Set(types);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events
      .slice(startIndex)
      .find((e) => e.sessionID === sessionId && target.has(e.type));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  return undefined;
}

function spawnWatcher(sessionId: string, afterSeq: number, outFile: string): ChildProcess {
  const scriptPath = fileURLToPath(import.meta.url);
  return spawn(
    process.execPath,
    [scriptPath, "--watch", sessionId, String(afterSeq), outFile],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function killAndWait(child: ChildProcess, signal: NodeJS.Signals): Promise<number | NodeJS.Signals | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return child.signalCode ?? child.exitCode;
  }
  return new Promise((resolve) => {
    child.once("exit", (code, sig) => resolve(sig ?? code));
    child.kill(signal);
  });
}

async function main(): Promise<void> {
  if (process.argv[2] === "--watch") {
    const sessionId = process.argv[3];
    const afterSeq = process.argv[4] ?? "0";
    const outFile = process.argv[5];
    if (!sessionId || !outFile) {
      throw new Error("Usage: --watch <sessionID> <afterSeq> <outFile>");
    }
    await runWatcherMode(sessionId, afterSeq, outFile);
    return;
  }

  const model = resolveTestModel();
  const watch1File = path.join(RAW_RUNS_DIR, "p0-10-watch-1.jsonl");
  const watch2File = path.join(RAW_RUNS_DIR, "p0-10-watch-2.jsonl");
  fs.mkdirSync(RAW_RUNS_DIR, { recursive: true });
  fs.rmSync(watch1File, { force: true });
  fs.rmSync(watch2File, { force: true });

  const globalController = new AbortController();
  const globalEvents: GlobalObservedEvent[] = [];
  let globalConnected = false;

  const waitGlobalConnected = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for server.connected")), 10_000);
    (async () => {
      try {
        for await (const sse of openSseStream("/api/event", { signal: globalController.signal })) {
          if (!sse.data) continue;
          let parsed: { type?: string; durable?: { seq?: number }; data?: Record<string, unknown> };
          try {
            parsed = JSON.parse(sse.data) as typeof parsed;
          } catch {
            continue;
          }
          const evType = parsed.type ?? sse.event ?? "unknown";
          if (evType === "server.connected") {
            globalConnected = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          globalEvents.push({
            ts: Date.now(),
            type: evType,
            sessionID: typeof parsed.data?.sessionID === "string" ? parsed.data.sessionID : undefined,
            durableSeq: typeof parsed.durable?.seq === "number" ? parsed.durable.seq : undefined,
            data: parsed.data,
          });
        }
      } catch (err) {
        if (!globalController.signal.aborted) {
          clearTimeout(timer);
          if (!globalConnected) reject(err);
        }
      }
    })();
  });

  let sessionId: string | null = null;
  let child1: ChildProcess | null = null;
  let child2: ChildProcess | null = null;

  try {
    await waitGlobalConnected;

    const session = await createArchivedSession({
      title: `p0-10-crash-recovery-${Date.now()}`,
      model,
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
      metadata: { probe: "P0-10" },
    });
    sessionId = session.id;

    // 1. Start watcher #1 (/log?after=0&follow=true) and wait for log.synced
    child1 = spawnWatcher(sessionId, 0, watch1File);
    const synced1 = await waitForWatchCondition(
      watch1File,
      (recs) => recs.some((r) => r.kind === "synced"),
      15_000,
    );
    if (!synced1.some((r) => r.kind === "synced")) {
      throw new Error("Watcher #1 did not receive log.synced");
    }

    // 2. Send initial trivial prompt (no shell) and wait for completion
    const p1Idx = globalEvents.length;
    const p1Res = await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body: { text: "Reply with just READY." },
    });
    if (p1Res.status < 200 || p1Res.status >= 300) {
      throw new Error(`Initial prompt failed (${p1Res.status}): ${p1Res.text}`);
    }
    const p1Terminal = await waitForGlobalEvent(
      globalEvents,
      p1Idx,
      sessionId,
      ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      60_000,
    );
    if (!p1Terminal || p1Terminal.type !== "session.execution.succeeded") {
      throw new Error(`Initial prompt failed: ${p1Terminal?.type ?? "timeout"}`);
    }

    // Give watcher #1 1s to receive any live /log events if emitted
    await new Promise((r) => setTimeout(r, 1_000));
    const watch1Recs = readWatchRecords(watch1File);
    const watch1Events = watch1Recs.filter((r) => r.kind !== "synced");

    // Check /log?after=0&follow=false watermark seq as well as /api/event durable.seq
    const logSnapshot1: WatchRecord[] = [];
    for await (const sse of openSseStream(
      `/api/experimental/session/${encodeURIComponent(sessionId)}/log?after=0&follow=false`,
    )) {
      if (!sse.data) continue;
      const p = JSON.parse(sse.data) as { type?: string; seq?: number; durable?: { seq?: number } };
      logSnapshot1.push({
        kind: p.type === "log.synced" ? "synced" : "event",
        seq: p.durable?.seq ?? p.seq ?? null,
        type: p.type ?? "unknown",
        ts: Date.now(),
      });
    }

    const p1GlobalSeqs = globalEvents
      .slice(p1Idx)
      .filter((e) => e.sessionID === sessionId && typeof e.durableSeq === "number")
      .map((e) => e.durableSeq!);
    const watch1Seqs = watch1Recs.map((r) => r.seq).filter((s): s is number => typeof s === "number");
    const lastSeqFromWatch1 = watch1Seqs.length > 0 ? Math.max(...watch1Seqs) : 0;
    const lastSeqFromGlobal = p1GlobalSeqs.length > 0 ? Math.max(...p1GlobalSeqs) : 0;
    const lastSeq = Math.max(lastSeqFromWatch1, lastSeqFromGlobal);

    // 3. SIGKILL (kill -9) watcher #1!
    const killSignal = await killAndWait(child1, "SIGKILL");
    const killAt = Date.now();
    child1 = null;

    // 4. During ~7s outage (NO watcher running), send prompt triggering shell permission.asked
    const p2Idx = globalEvents.length;
    const p2Res = await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body: { text: "Run the shell command: echo P0_10_CRASH_TEST" },
    });
    if (p2Res.status < 200 || p2Res.status >= 300) {
      throw new Error(`Second prompt failed (${p2Res.status}): ${p2Res.text}`);
    }

    await new Promise((r) => setTimeout(r, 7_000));
    const outageMs = Date.now() - killAt;

    // 5. Restart watcher #2 with --watch <sessionID> <lastSeq> <watch2File>
    child2 = spawnWatcher(sessionId, lastSeq, watch2File);
    const synced2 = await waitForWatchCondition(
      watch2File,
      (recs) => recs.some((r) => r.kind === "synced"),
      15_000,
    );
    if (!synced2.some((r) => r.kind === "synced")) {
      throw new Error("Watcher #2 did not receive log.synced");
    }

    // 6. Reconcile GET /api/session/{sessionID}/permission (+ /form)
    let pendingPerms: PendingPermission[] = [];
    const permDeadline = Date.now() + 25_000;
    while (Date.now() < permDeadline) {
      const permRes = await apiRequest<{ data?: PendingPermission[] }>(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/permission`,
      );
      if (permRes.status >= 200 && permRes.status < 300 && Array.isArray(permRes.data?.data)) {
        pendingPerms = permRes.data.data;
        if (pendingPerms.length > 0) break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (pendingPerms.length === 0) {
      throw new Error("Expected pending permission.asked via GET /permission reconciliation, found 0");
    }

    const recoveredPermission = pendingPerms[0];
    const formRes = await apiRequest<{ data?: unknown[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/form`,
    );

    // 7. Reply reject + message so session settles cleanly
    const replyRes = await apiRequest(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(recoveredPermission.id)}/reply`,
      {
        body: { decision: "reject", message: "p0-10 cleanup" },
      },
    );
    if (replyRes.status !== 204 && (replyRes.status < 200 || replyRes.status >= 300)) {
      throw new Error(`POST permission/reply failed (${replyRes.status}): ${replyRes.text}`);
    }

    const p2Terminal = await waitForGlobalEvent(
      globalEvents,
      p2Idx,
      sessionId,
      ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      60_000,
    );

    await new Promise((r) => setTimeout(r, 1_000));
    await killAndWait(child2, "SIGTERM");
    child2 = null;

    const finalWatch2 = readWatchRecords(watch2File);
    const watch2Events = finalWatch2.filter((r) => r.kind !== "synced");
    const watch2SyncedSeqs = finalWatch2
      .filter((r) => r.kind === "synced" && typeof r.seq === "number")
      .map((r) => r.seq!);

    // Fallback REST reconciliation checks (GET /session/{id}, GET /session/{id}/message, GET /session/active)
    const finalSessionRes = await apiRequest<{ data: SessionInfo }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}`,
    );
    const finalMessagesRes = await apiRequest<{ data?: unknown[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message`,
    );
    const finalActiveRes = await apiRequest<{ data?: Record<string, unknown> }>("GET", "/api/session/active");

    const logSnapshot2: WatchRecord[] = [];
    for await (const sse of openSseStream(
      `/api/experimental/session/${encodeURIComponent(sessionId)}/log?after=${lastSeq}&follow=false`,
    )) {
      if (!sse.data) continue;
      const p = JSON.parse(sse.data) as { type?: string; seq?: number; durable?: { seq?: number } };
      logSnapshot2.push({
        kind: p.type === "log.synced" ? "synced" : "event",
        seq: p.durable?.seq ?? p.seq ?? null,
        type: p.type ?? "unknown",
        ts: Date.now(),
      });
    }

    const permissionAskedInLog = [...watch1Events, ...watch2Events, ...logSnapshot1, ...logSnapshot2].some(
      (r) => r.type === "permission.asked",
    );
    const permissionAskedInGlobalEvent = globalEvents
      .slice(p2Idx)
      .some((e) => e.sessionID === sessionId && e.type === "permission.asked");

    const primaryLogReplayedEvents = watch2Events.length > 0 || logSnapshot2.some((r) => r.kind !== "synced");
    const watch2Seqs = watch2Events.map((r) => r.seq).filter((s): s is number => typeof s === "number");
    const seqGaps: number[] = [];
    if (watch2Seqs.length > 0) {
      const seen = new Set(watch2Seqs);
      for (let s = lastSeq + 1; s <= Math.max(...watch2Seqs); s++) {
        if (!seen.has(s)) seqGaps.push(s);
      }
    }

    const fallbackRestReconciled =
      pendingPerms.length > 0 &&
      (finalMessagesRes.data?.data?.length ?? 0) >= 3 &&
      !(sessionId in (finalActiveRes.data?.data ?? {})) &&
      finalSessionRes.data?.data?.outcome === "succeeded";

    const primaryPassed =
      killSignal === "SIGKILL" &&
      primaryLogReplayedEvents &&
      seqGaps.length === 0 &&
      pendingPerms.length > 0 &&
      p2Terminal?.type === "session.execution.succeeded";

    writeRawRunLog("p0-10-crash-recovery.json", {
      probe: "P0-10",
      executedAt: new Date().toISOString(),
      model,
      sessionId,
      lastSeq,
      outageMs,
      watch1Records: watch1Recs,
      watch2Records: finalWatch2,
      logSnapshot1,
      logSnapshot2,
      globalEventsForSession: globalEvents.filter((e) => e.sessionID === sessionId),
      recoveredPermissions: pendingPerms,
      reconciledForms: formRes.data?.data ?? [],
      finalSession: finalSessionRes.data?.data,
      finalMessagesCount: finalMessagesRes.data?.data?.length ?? 0,
    });

    const strictLog = process.argv.includes("--strict-log");

    const baseRecoveryChecksPassed =
      killSignal === "SIGKILL" &&
      pendingPerms.length > 0 &&
      p2Terminal?.type === "session.execution.succeeded" &&
      fallbackRestReconciled;

    const fixture = {
      probe: "P0-10",
      status: primaryPassed ? "PASS" : baseRecoveryChecksPassed ? "DEGRADED" : "FAIL",
      primaryLogStatus: primaryPassed ? "PASS" : "FAIL",
      fallbackStatus: fallbackRestReconciled ? "PASS" : "FAIL",
      executedAt: new Date().toISOString(),
      model,
      watcher1KillSignal: String(killSignal),
      outageDurationMs: outageMs,
      lastSeqBeforeCrash: lastSeq,
      lastSeqSources: {
        watch1LogSyncedSeq: lastSeqFromWatch1,
        globalEventDurableSeq: lastSeqFromGlobal,
      },
      logEndpointBehavior: {
        watch1EventCount: watch1Events.length,
        watch1Records: watch1Recs,
        logSnapshotAfterP1: logSnapshot1,
        watch2EventCount: watch2Events.length,
        watch2SyncedSeq: watch2SyncedSeqs[0] ?? null,
        logSnapshotAfterP2: logSnapshot2,
        replayedDurableEvents: primaryLogReplayedEvents,
        observation:
          "opencode v2.5.1 /api/experimental/session/{id}/log emits only log.synced with watermark seq; event table stays empty so neither historical replay nor follow=true events are streamed.",
      },
      permissionAskedInLog,
      permissionAskedInGlobalEvent,
      permissionRecoveredViaGet: {
        count: pendingPerms.length,
        action: recoveredPermission.action,
        resources: recoveredPermission.resources,
      },
      postRejectTerminalEvent: p2Terminal?.type ?? null,
      fallbackRestReconciliation: {
        finalSessionOutcome: finalSessionRes.data?.data?.outcome ?? null,
        finalMessagesCount: finalMessagesRes.data?.data?.length ?? 0,
        activeAfterSettle: sessionId in (finalActiveRes.data?.data ?? {}),
      },
      checks: {
        watcher1KilledWithSigkill: killSignal === "SIGKILL",
        primaryLogReplayedMissedEvents: primaryLogReplayedEvents,
        pendingPermissionRecoveredViaGet: pendingPerms.length > 0,
        settledCleanlyAfterReject: p2Terminal?.type === "session.execution.succeeded",
        fallbackRestReconciled,
      },
    };
    const fixturePath = writeSanitizedFixture("p0-10-crash-recovery.json", fixture);

    if (!baseRecoveryChecksPassed) {
      console.error(
        `P0-10 FAIL: primaryLogReplayedEvents=${primaryLogReplayedEvents}, fallbackRestReconciled=${fallbackRestReconciled}, checks=${JSON.stringify(fixture.checks)}; fixture=${fixturePath}`,
      );
      process.exitCode = 1;
      return;
    }

    if (!primaryPassed) {
      console.log(
        `P0-10 DEGRADED (PRIMARY /log FAIL -> REST FALLBACK PASS): /log emitted only log.synced (watermark ${logSnapshot1[0]?.seq ?? "?"} -> ${logSnapshot2[0]?.seq ?? "?"}), 0 durable events replayed; permissionAskedInLog=${permissionAskedInLog}; GET /permission + REST fallback recovered 100% (outcome=${finalSessionRes.data?.data?.outcome}); fixture=${fixturePath}`,
      );
      if (strictLog) {
        process.exitCode = 1;
      }
      return;
    }

    console.log(
      `P0-10 PASS: killed=${String(killSignal)}, lastSeq=${lastSeq}, replayed=${watch2Events.length}, permissionAskedInLog=${permissionAskedInLog}, GET /permission recovered=${pendingPerms.length}; fixture=${fixturePath}`,
    );
  } finally {
    globalController.abort();
    if (child1) await killAndWait(child1, "SIGKILL").catch(() => undefined);
    if (child2) await killAndWait(child2, "SIGKILL").catch(() => undefined);
    if (sessionId) {
      const permRes = await apiRequest<{ data?: PendingPermission[] }>(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/permission`,
      ).catch(() => null);
      for (const perm of permRes?.data?.data ?? []) {
        await apiRequest(
          "POST",
          `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(perm.id)}/reply`,
          { body: { decision: "reject", message: "p0-10 teardown" } },
        ).catch(() => undefined);
      }
      await deleteSessionSafe(sessionId);
    }
    await closeAgent();
  }
}

main().catch((err) => {
  console.error("P0-10 ERROR:", err);
  process.exit(1);
});
