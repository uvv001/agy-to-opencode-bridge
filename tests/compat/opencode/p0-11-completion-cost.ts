import {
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

interface ObservedEvent {
  ts: number;
  type: string;
  sessionID?: string;
  data?: Record<string, unknown>;
}

interface ShellJobInfo {
  id: string;
  status: "running" | "exited" | "timeout" | "killed";
  command: string;
  cwd: string;
  shell: string;
  file: string;
  pid?: number;
  exit?: number;
  signal?: string;
  metadata?: Record<string, unknown>;
  time: { started: number; completed?: number };
}

interface TokenBreakdown {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

function zeroTokens(): TokenBreakdown {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

function addTokens(acc: TokenBreakdown, next?: Partial<TokenBreakdown>): TokenBreakdown {
  return {
    input: acc.input + (next?.input ?? 0),
    output: acc.output + (next?.output ?? 0),
    reasoning: acc.reasoning + (next?.reasoning ?? 0),
    cache: {
      read: acc.cache.read + (next?.cache?.read ?? 0),
      write: acc.cache.write + (next?.cache?.write ?? 0),
    },
  };
}

function sumAllTokenFields(t: TokenBreakdown): number {
  return t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
}

async function discoverDescendantSessions(rootId: string): Promise<SessionInfo[]> {
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  const children: SessionInfo[] = [];

  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const res = await apiRequest<{ data?: SessionInfo[] }>(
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

async function main(): Promise<void> {
  const baseModel = resolveTestModel();
  // Use medium variant (or override if user set PHASE0_MODEL) for reliable dual subagent+shell tool use
  const model = process.env.PHASE0_MODEL
    ? baseModel
    : { ...baseModel, variant: "medium" };

  const sseController = new AbortController();
  const events: ObservedEvent[] = [];
  let rootSessionId: string | null = null;
  let serverConnected = false;

  const waitConnected = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for server.connected on /api/event")), 10_000);
    (async () => {
      try {
        for await (const sse of openSseStream("/api/event", { signal: sseController.signal })) {
          if (!sse.data) continue;
          let parsed: { type?: string; data?: Record<string, unknown> };
          try {
            parsed = JSON.parse(sse.data) as { type?: string; data?: Record<string, unknown> };
          } catch {
            continue;
          }
          const eventType = parsed.type ?? sse.event ?? "unknown";
          if (eventType === "server.connected") {
            serverConnected = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          const evSessionId = typeof parsed.data?.sessionID === "string" ? parsed.data.sessionID : undefined;
          events.push({
            ts: Date.now(),
            type: eventType,
            sessionID: evSessionId,
            data: parsed.data,
          });
        }
      } catch (err) {
        if (!sseController.signal.aborted) {
          clearTimeout(timer);
          if (!serverConnected) reject(err);
        }
      }
    })();
  });

  const discoveredChildIds: string[] = [];

  try {
    await waitConnected;

    const rootSession = await createArchivedSession({
      title: `p0-11-completion-cost-${Date.now()}`,
      agent: "build",
      model,
      metadata: { probe: "P0-11" },
    });
    rootSessionId = rootSession.id;

    const sessionDir = rootSession.location.directory;
    const baselineShellRes = await apiRequest<{ data?: ShellJobInfo[] }>(
      "GET",
      `/api/shell?location[directory]=${encodeURIComponent(sessionDir)}`,
      { directory: sessionDir },
    );
    const baselineShellIds = new Set(
      (Array.isArray(baselineShellRes.data?.data) ? baselineShellRes.data.data : []).map((s) => s.id),
    );

    const promptText = [
      "Perform BOTH of these actions in this task before giving your final summary:",
      "1. Call the `shell` tool with `background: true` to run `sleep 12 && echo P0_11_BG_DONE`.",
      "2. Call the `subagent` tool with agent `general` asking it to summarize this prompt in one sentence.",
      "Once both finish, report the results concisely.",
    ].join("\n");

    const promptStartTs = Date.now();
    const promptRes = await apiRequest(
      "POST",
      `/api/session/${encodeURIComponent(rootSessionId)}/prompt`,
      { body: { text: promptText } },
    );
    if (promptRes.status < 200 || promptRes.status >= 300) {
      throw new Error(`POST /prompt failed (${promptRes.status}): ${promptRes.text}`);
    }

    // Poll BOTH GET /api/session/active AND GET /api/shell until full tree settles
    const activeSnapshots: Array<{
      tsOffsetMs: number;
      activeTreeIds: string[];
      runningShellIds: string[];
      runShellStatuses: Array<{ id: string; status: ShellJobInfo["status"] }>;
      childCount: number;
      rootTerminalCount: number;
    }> = [];

    let consecutiveIdlePolls = 0;
    const deadline = Date.now() + 150_000;
    let settled = false;
    const observedShellJobsMap = new Map<
      string,
      { info: ShellJobInfo; firstSeenOffsetMs: number; lastSeenOffsetMs: number }
    >();

    const filterRunShells = (allShells: ShellJobInfo[], treeIdSet: Set<string>, knownShellIds: Set<string>): ShellJobInfo[] =>
      allShells.filter((job) => {
        if (knownShellIds.has(job.id)) return true;
        const metaSid = typeof job.metadata?.sessionID === "string" ? job.metadata.sessionID : undefined;
        if (metaSid && treeIdSet.has(metaSid)) return true;
        return !baselineShellIds.has(job.id) && (job.time?.started ?? 0) >= promptStartTs - 2_000;
      });

    const recordRunShells = (runShells: ShellJobInfo[], offsetMs: number) => {
      for (const job of runShells) {
        const existing = observedShellJobsMap.get(job.id);
        if (existing) {
          existing.info = job;
          existing.lastSeenOffsetMs = offsetMs;
        } else {
          observedShellJobsMap.set(job.id, {
            info: job,
            firstSeenOffsetMs: offsetMs,
            lastSeenOffsetMs: offsetMs,
          });
        }
      }
    };

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1_500));

      const children = await discoverDescendantSessions(rootSessionId);
      for (const c of children) {
        if (!discoveredChildIds.includes(c.id)) discoveredChildIds.push(c.id);
      }

      const [activeRes, shellRes] = await Promise.all([
        apiRequest<{ data?: Record<string, unknown> }>("GET", "/api/session/active"),
        apiRequest<{ data?: ShellJobInfo[] }>(
          "GET",
          `/api/shell?location[directory]=${encodeURIComponent(sessionDir)}`,
          { directory: sessionDir },
        ),
      ]);

      const activeMap = activeRes.data?.data ?? {};
      const treeIds = [rootSessionId, ...children.map((c) => c.id)];
      const activeTreeIds = treeIds.filter((id) => id in activeMap);

      const treeEventSet = new Set(treeIds);
      const treeEvents = events.filter((e) => e.sessionID && treeEventSet.has(e.sessionID));
      const knownShellIds = new Set<string>();
      for (const ev of treeEvents) {
        const meta = ev.data?.metadata as Record<string, unknown> | undefined;
        if (typeof meta?.shellID === "string") knownShellIds.add(meta.shellID);
        if (typeof ev.data?.shellID === "string") knownShellIds.add(ev.data.shellID);
      }

      const offsetMs = Date.now() - promptStartTs;
      const allShells = Array.isArray(shellRes.data?.data) ? shellRes.data.data : [];
      const runShells = filterRunShells(allShells, treeEventSet, knownShellIds);
      recordRunShells(runShells, offsetMs);
      const runningShellIds = runShells.filter((s) => s.status === "running").map((s) => s.id);

      const rootTerminalCount = treeEvents.filter(
        (e) =>
          e.sessionID === rootSessionId &&
          (e.type === "session.execution.succeeded" ||
            e.type === "session.execution.failed" ||
            e.type === "session.execution.interrupted"),
      ).length;

      activeSnapshots.push({
        tsOffsetMs: offsetMs,
        activeTreeIds,
        runningShellIds,
        runShellStatuses: runShells.map((s) => ({ id: s.id, status: s.status })),
        childCount: children.length,
        rootTerminalCount,
      });

      // Tree is settled only when root & children are absent from /api/session/active
      // AND zero GET /api/shell jobs for this run are "running", confirmed across
      // consecutive post-idle polls so post-shell wakeups are not missed.
      if (
        rootTerminalCount > 0 &&
        children.length > 0 &&
        activeTreeIds.length === 0 &&
        runningShellIds.length === 0
      ) {
        consecutiveIdlePolls++;
        if (consecutiveIdlePolls >= 2) {
          // Short post-idle settle check to confirm no new wakeups occur
          await new Promise((r) => setTimeout(r, 2_000));
          const [recheckActiveRes, recheckShellRes] = await Promise.all([
            apiRequest<{ data?: Record<string, unknown> }>("GET", "/api/session/active"),
            apiRequest<{ data?: ShellJobInfo[] }>(
              "GET",
              `/api/shell?location[directory]=${encodeURIComponent(sessionDir)}`,
              { directory: sessionDir },
            ),
          ]);
          const recheckActiveMap = recheckActiveRes.data?.data ?? {};
          const recheckActiveIds = treeIds.filter((id) => id in recheckActiveMap);
          const recheckShells = filterRunShells(
            Array.isArray(recheckShellRes.data?.data) ? recheckShellRes.data.data : [],
            treeEventSet,
            knownShellIds,
          );
          recordRunShells(recheckShells, Date.now() - promptStartTs);
          const recheckRunningIds = recheckShells.filter((s) => s.status === "running").map((s) => s.id);
          if (recheckActiveIds.length === 0 && recheckRunningIds.length === 0) {
            settled = true;
            break;
          }
          consecutiveIdlePolls = 0;
        }
      } else {
        consecutiveIdlePolls = 0;
      }
    }

    if (!settled) {
      throw new Error("Timed out waiting for root + subagent + background shell tree to settle");
    }

    // Fetch final root + child Session.Info objects
    const rootInfoRes = await apiRequest<{ data: SessionInfo }>(
      "GET",
      `/api/session/${encodeURIComponent(rootSessionId)}`,
    );
    const rootInfo = rootInfoRes.data.data;
    const childInfos = await discoverDescendantSessions(rootSessionId);
    for (const c of childInfos) {
      if (!discoveredChildIds.includes(c.id)) discoveredChildIds.push(c.id);
    }

    // Final active + shell check
    const [finalActiveRes, finalShellRes] = await Promise.all([
      apiRequest<{ data?: Record<string, unknown> }>("GET", "/api/session/active"),
      apiRequest<{ data?: ShellJobInfo[] }>(
        "GET",
        `/api/shell?location[directory]=${encodeURIComponent(sessionDir)}`,
        { directory: sessionDir },
      ),
    ]);
    const finalActiveMap = finalActiveRes.data?.data ?? {};
    const finalActiveTreeIds = [rootSessionId, ...childInfos.map((c) => c.id)].filter(
      (id) => id in finalActiveMap,
    );

    const treeIdSet = new Set([rootSessionId, ...childInfos.map((c) => c.id)]);
    const treeEvents = events.filter((e) => e.sessionID && treeIdSet.has(e.sessionID));
    const finalKnownShellIds = new Set<string>();
    for (const ev of treeEvents) {
      const meta = ev.data?.metadata as Record<string, unknown> | undefined;
      if (typeof meta?.shellID === "string") finalKnownShellIds.add(meta.shellID);
      if (typeof ev.data?.shellID === "string") finalKnownShellIds.add(ev.data.shellID);
    }
    const finalRunShells = filterRunShells(
      Array.from(finalShellRes.data?.data ?? []),
      treeIdSet,
      finalKnownShellIds,
    );
    recordRunShells(finalRunShells, Date.now() - promptStartTs);
    const observedShellJobs = Array.from(observedShellJobsMap.values());
    const finalRunningShellIds = finalRunShells.filter((s) => s.status === "running").map((s) => s.id);
    const pollsWithEmptyActiveAndRunningShell = activeSnapshots.filter(
      (s) => s.activeTreeIds.length === 0 && s.runningShellIds.length > 0,
    ).length;
    const activeWentEmptyDuringBgShell = pollsWithEmptyActiveAndRunningShell > 0;

    const rootTokensTotal = sumAllTokenFields(rootInfo.tokens);
    let childrenTokens = zeroTokens();
    let childrenCost = 0;
    for (const child of childInfos) {
      childrenTokens = addTokens(childrenTokens, child.tokens);
      childrenCost += child.cost;
    }
    const tokensTree = addTokens(rootInfo.tokens, childrenTokens);
    const tokensTreeTotal = sumAllTokenFields(tokensTree);
    const childrenTokensTotal = sumAllTokenFields(childrenTokens);
    const costUsdTree = rootInfo.cost + childrenCost;

    const rootSuccessEvents = treeEvents.filter(
      (e) => e.sessionID === rootSessionId && e.type === "session.execution.succeeded",
    );
    const childSuccessEvents = treeEvents.filter(
      (e) => e.sessionID !== rootSessionId && e.type === "session.execution.succeeded",
    );
    const shellEvents = treeEvents.filter(
      (e) =>
        e.type === "session.shell.started" ||
        e.type === "session.shell.ended" ||
        e.type === "session.tool.called" ||
        e.type === "session.tool.success" ||
        e.type === "session.tool.failed",
    );

    const passed =
      childInfos.length > 0 &&
      observedShellJobs.length > 0 &&
      finalActiveTreeIds.length === 0 &&
      finalRunningShellIds.length === 0 &&
      rootTokensTotal > 0 &&
      childrenTokensTotal > 0 &&
      tokensTreeTotal === rootTokensTotal + childrenTokensTotal &&
      Number.isFinite(costUsdTree);

    writeRawRunLog("p0-11-completion-cost.json", {
      probe: "P0-11",
      executedAt: new Date().toISOString(),
      model,
      rootInfo,
      childInfos,
      activeSnapshots,
      observedShellJobs,
      finalRunShells,
      treeEvents,
    });

    const fixture = {
      probe: "P0-11",
      status: passed ? "PASS" : "FAIL",
      executedAt: new Date().toISOString(),
      model,
      rootSession: {
        id: rootInfo.id,
        outcome: rootInfo.outcome ?? null,
        cost: rootInfo.cost,
        usage: rootInfo.tokens,
        usageTotal: rootTokensTotal,
      },
      childSessions: childInfos.map((c) => ({
        id: c.id,
        parentID: c.parentID ?? null,
        agent: c.agent ?? null,
        outcome: c.outcome ?? null,
        cost: c.cost,
        usage: c.tokens,
        usageTotal: sumAllTokenFields(c.tokens),
      })),
      rollup: {
        formula: "tokens_tree = root.tokens + sum(child.tokens)",
        usageTree: tokensTree,
        usageTreeTotal: tokensTreeTotal,
        childrenUsageTotal: childrenTokensTotal,
        cost_usd_tree: costUsdTree,
      },
      timeline: {
        rootExecutionSucceededOffsetsMs: rootSuccessEvents.map((e) => e.ts - promptStartTs),
        childExecutionSucceededOffsetsMs: childSuccessEvents.map((e) => e.ts - promptStartTs),
        toolAndShellEvents: shellEvents.map((e) => ({
          type: e.type,
          sessionID: e.sessionID,
          offsetMs: e.ts - promptStartTs,
        })),
        activeWentEmptyDuringBgShell,
        pollsWithEmptyActiveAndRunningShell,
        activePollsWithNonEmptyTree: activeSnapshots.filter((s) => s.activeTreeIds.length > 0).length,
        pollsWithRunningShells: activeSnapshots.filter((s) => s.runningShellIds.length > 0).length,
        snapshots: activeSnapshots.map((s) => ({
          tsOffsetMs: s.tsOffsetMs,
          activeCount: s.activeTreeIds.length,
          runningShellCount: s.runningShellIds.length,
          childCount: s.childCount,
          rootTerminalCount: s.rootTerminalCount,
        })),
        observedShellJobs: observedShellJobs.map(({ info, firstSeenOffsetMs, lastSeenOffsetMs }) => ({
          id: info.id,
          status: info.status,
          command: info.command,
          exit: info.exit ?? null,
          firstSeenOffsetMs,
          lastSeenOffsetMs,
          startedAt: info.time?.started ?? null,
          completedAt: info.time?.completed ?? null,
        })),
        finalActiveTreeIds,
        finalRunningShellIds,
      },
      checks: {
        childSessionsDiscoveredViaParentID: childInfos.length > 0,
        shellJobsObservedViaApi: observedShellJobs.length > 0,
        activeEmptyAfterCompletion: finalActiveTreeIds.length === 0,
        shellsEmptyAfterCompletion: finalRunningShellIds.length === 0,
        rootUsagePositive: rootTokensTotal > 0,
        childUsagePositive: childrenTokensTotal > 0,
        usageTreeRollupExact: tokensTreeTotal === rootTokensTotal + childrenTokensTotal,
        costUsdTreeFinite: Number.isFinite(costUsdTree),
      },
    };
    const fixturePath = writeSanitizedFixture("p0-11-completion-cost.json", fixture);

    if (!passed) {
      console.error(`P0-11 FAIL: checks=${JSON.stringify(fixture.checks)} fixture=${fixturePath}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-11 PASS: children=${childInfos.length}, rootTokens=${rootTokensTotal}, childTokens=${childrenTokensTotal}, tokens_tree=${tokensTreeTotal}, cost_usd_tree=${costUsdTree}; fixture=${fixturePath}`,
    );
  } finally {
    sseController.abort();
    for (const cid of discoveredChildIds) {
      await deleteSessionSafe(cid);
    }
    if (rootSessionId) {
      await deleteSessionSafe(rootSessionId);
    }
    await closeAgent();
  }
}

main().catch((err) => {
  console.error("P0-11 ERROR:", err);
  process.exit(1);
});
