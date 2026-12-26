import {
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

const MARKER = "[CONTRACT_ALIVE_8842]";
const INSTRUCTION_VALUE = `INVARIANT_P0_8: Every response MUST include the exact marker ${MARKER}.`;

function extractAssistantTexts(messages: unknown[]): string[] {
  const replies: string[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const record = msg as { type?: unknown; content?: unknown };
    if (record.type !== "assistant" || !Array.isArray(record.content)) continue;
    const textParts: string[] = [];
    for (const item of record.content) {
      if (item && typeof item === "object") {
        const block = item as { type?: unknown; text?: unknown };
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        }
      }
    }
    if (textParts.length > 0) {
      replies.push(textParts.join("\n").trim());
    }
  }
  return replies;
}

async function waitForEvent(
  events: ObservedEvent[],
  startIndex: number,
  sessionId: string,
  types: string[],
  timeoutMs = 60_000,
): Promise<ObservedEvent | undefined> {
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

async function main(): Promise<void> {
  const model = resolveTestModel();
  const sseController = new AbortController();
  const events: ObservedEvent[] = [];
  let sessionId: string | null = null;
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

  try {
    await waitConnected;

    const session = await createArchivedSession({
      title: `p0-08-instructions-compaction-${Date.now()}`,
      model,
      metadata: { probe: "P0-8" },
    });
    sessionId = session.id;

    // 1. PUT durable instruction entry
    const instrStartIdx = events.length;
    const putRes = await apiRequest(
      "PUT",
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/task.contract`,
      { body: { value: INSTRUCTION_VALUE } },
    );
    if (putRes.status !== 204 && (putRes.status < 200 || putRes.status >= 300)) {
      throw new Error(`PUT instructions/entries/task.contract failed (${putRes.status}): ${putRes.text}`);
    }

    const instrEventImmediate = await waitForEvent(
      events,
      instrStartIdx,
      sessionId,
      ["session.instructions.updated"],
      1_500,
    );

    // 2. First prompt so there is conversation history to compact
    const firstTurnIdx = events.length;
    const p1Res = await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body: { text: "Briefly acknowledge you are ready in one short sentence." },
    });
    if (p1Res.status < 200 || p1Res.status >= 300) {
      throw new Error(`First prompt failed (${p1Res.status}): ${p1Res.text}`);
    }
    const p1Terminal = await waitForEvent(
      events,
      firstTurnIdx,
      sessionId,
      ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      60_000,
    );
    if (!p1Terminal || p1Terminal.type !== "session.execution.succeeded") {
      throw new Error(`First prompt did not succeed: ${p1Terminal?.type ?? "timeout"}`);
    }

    const instrEvent =
      instrEventImmediate ??
      events
        .slice(instrStartIdx)
        .find((e) => e.sessionID === sessionId && e.type === "session.instructions.updated");
    const instructionsUpdatedTiming = instrEventImmediate
      ? "immediate_on_put"
      : instrEvent
        ? "lazy_on_first_prompt"
        : "not_observed";

    const msgRes1 = await apiRequest<{ data?: unknown[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
    );
    const replies1 = extractAssistantTexts(Array.isArray(msgRes1.data?.data) ? msgRes1.data.data : []);
    const firstReply = replies1[replies1.length - 1] ?? "";

    // 3. Trigger compaction
    const compactStartIdx = events.length;
    const compactRes = await apiRequest<{ data?: Record<string, unknown> }>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/compact`,
      { body: {} },
    );
    if (compactRes.status < 200 || compactRes.status >= 300) {
      throw new Error(`POST /compact failed (${compactRes.status}): ${compactRes.text}`);
    }
    const compactEvent = await waitForEvent(
      events,
      compactStartIdx,
      sessionId,
      ["session.compaction.ended", "session.compaction.failed"],
      60_000,
    );

    // Ensure session settles idle after compaction before second prompt
    await waitForEvent(
      events,
      compactStartIdx,
      sessionId,
      ["session.execution.succeeded", "session.idle"],
      10_000,
    );

    const ctxAfterCompact = await apiRequest<{ data?: { source?: string; measuredPrompt?: number; parts?: Array<Record<string, unknown>> } }>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(sessionId)}/context/raw?includePrompt=true`,
    );

    // 4. Send post-compaction prompt
    const secondTurnIdx = events.length;
    const p2Res = await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body: { text: "Say hello in 3 words." },
    });
    if (p2Res.status < 200 || p2Res.status >= 300) {
      throw new Error(`Second prompt failed (${p2Res.status}): ${p2Res.text}`);
    }
    const p2Terminal = await waitForEvent(
      events,
      secondTurnIdx,
      sessionId,
      ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      60_000,
    );
    if (!p2Terminal || p2Terminal.type !== "session.execution.succeeded") {
      throw new Error(`Second prompt did not succeed: ${p2Terminal?.type ?? "timeout"}`);
    }

    const msgRes2 = await apiRequest<{ data?: unknown[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
    );
    const replies2 = extractAssistantTexts(Array.isArray(msgRes2.data?.data) ? msgRes2.data.data : []);
    const postCompactionReply = replies2[replies2.length - 1] ?? "";

    const ctxAfterP2 = await apiRequest<{
      data?: {
        source?: string;
        measuredPrompt?: number;
        parts?: Array<{ index?: number; slot?: string; role?: string; category?: string; title?: string; text?: string }>;
      };
    }>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(sessionId)}/context/raw?includePrompt=true`,
    );
    const usageAfterP2 = await apiRequest<{ data?: Record<string, unknown> }>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(sessionId)}/context/usage`,
    );

    const partsAfterP2 = ctxAfterP2.data?.data?.parts ?? [];
    const matchingParts = partsAfterP2
      .filter((p) => typeof p.text === "string" && p.text.includes(MARKER))
      .map((p) => ({
        index: p.index,
        slot: p.slot,
        role: p.role,
        category: p.category,
        title: p.title,
      }));
    const compactionParts = partsAfterP2
      .filter((p) => p.category === "compaction")
      .map((p) => ({
        index: p.index,
        slot: p.slot,
        role: p.role,
        category: p.category,
        title: p.title,
      }));

    const instrUpdatedObserved = Boolean(instrEvent);
    const firstReplyHasMarker = firstReply.includes(MARKER);
    const compactionEndedObserved = compactEvent?.type === "session.compaction.ended";
    const repliesCountAtLeast2 = replies2.length >= 2;
    const postCompactionReplyDistinct =
      repliesCountAtLeast2 && postCompactionReply.length > 0 && postCompactionReply !== firstReply;
    const postCompactionReplyHasMarker = postCompactionReply.includes(MARKER);
    const contextRawHasMarker = matchingParts.length > 0;
    const passed =
      instrUpdatedObserved &&
      firstReplyHasMarker &&
      compactionEndedObserved &&
      repliesCountAtLeast2 &&
      postCompactionReplyDistinct &&
      postCompactionReplyHasMarker &&
      contextRawHasMarker;

    writeRawRunLog("p0-08-instructions-compaction.json", {
      probe: "P0-8",
      executedAt: new Date().toISOString(),
      model,
      sessionId,
      events: events.filter((e) => e.sessionID === sessionId),
      ctxAfterCompact: ctxAfterCompact.data,
      ctxAfterP2: ctxAfterP2.data,
      usageAfterP2: usageAfterP2.data,
      messages: msgRes2.data?.data,
    });

    const fixture = {
      probe: "P0-8",
      status: passed ? "PASS" : "FAIL",
      executedAt: new Date().toISOString(),
      model,
      instructionPutStatus: putRes.status,
      instructionsUpdatedTiming,
      instructionEventObserved: instrEvent
        ? { type: instrEvent.type, deltaKeys: Object.keys((instrEvent.data?.delta as Record<string, unknown>) ?? {}) }
        : null,
      firstReply,
      assistantRepliesAfterP1Count: replies1.length,
      compactionResponse: compactRes.data?.data ?? compactRes.data,
      compactionEventType: compactEvent?.type ?? null,
      compactionReason: compactEvent?.data?.reason ?? null,
      postCompactionReply,
      assistantRepliesAfterP2Count: replies2.length,
      contextRawSourceAfterP2: ctxAfterP2.data?.data?.source ?? null,
      markerInContextRawParts: matchingParts,
      compactionPartsInContextRaw: compactionParts,
      checks: {
        instructionsUpdatedEventObserved: instrUpdatedObserved,
        firstReplyHasMarker,
        compactionEndedObserved,
        repliesCountAtLeast2,
        postCompactionReplyDistinct,
        postCompactionReplyHasMarker,
        contextRawHasMarkerAfterCompaction: contextRawHasMarker,
      },
    };
    const fixturePath = writeSanitizedFixture("p0-08-instructions-compaction.json", fixture);

    if (!passed) {
      console.error(`P0-8 FAIL: checks=${JSON.stringify(fixture.checks)} fixture=${fixturePath}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-8 PASS: instructions.updated=${instrUpdatedObserved}, compaction=${compactEvent?.type}, post-compaction reply="${postCompactionReply}", context/raw parts=${matchingParts.length}; fixture=${fixturePath}`,
    );
  } finally {
    sseController.abort();
    if (sessionId) {
      await deleteSessionSafe(sessionId);
    }
    await closeAgent();
  }
}

main().catch((err) => {
  console.error("P0-8 ERROR:", err);
  process.exit(1);
});
