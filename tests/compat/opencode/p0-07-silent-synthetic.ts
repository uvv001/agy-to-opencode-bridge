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

const CANARY_TOKEN = "SOLARIS-9";
const SYNTHETIC_TEXT = `BRIDGE_DELTA_CANARY_4821: The secret project codename is ${CANARY_TOKEN}.`;

function extractAssistantTextFromMessages(messages: unknown[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const record = msg as { type?: unknown; content?: unknown };
    if (record.type !== "assistant" || !Array.isArray(record.content)) continue;
    for (const item of record.content) {
      if (item && typeof item === "object") {
        const block = item as { type?: unknown; text?: unknown };
        if (block.type === "text" && typeof block.text === "string") {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join("\n").trim();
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
      title: `p0-07-silent-synthetic-${Date.now()}`,
      model,
      metadata: { probe: "P0-7" },
    });
    sessionId = session.id;

    const synthStartIndex = events.length;
    const synthRes = await apiRequest<{ data?: Record<string, unknown> }>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/synthetic`,
      {
        body: {
          text: SYNTHETIC_TEXT,
          description: "p0-7 test delta",
          resume: false,
        },
      },
    );
    if (synthRes.status < 200 || synthRes.status >= 300) {
      throw new Error(`POST /synthetic failed (${synthRes.status}): ${synthRes.text}`);
    }

    // Watch /api/event for 5 seconds and confirm zero session.execution.started events fire.
    await new Promise((r) => setTimeout(r, 5_000));

    const eventsDuringWait = events
      .slice(synthStartIndex)
      .filter((e) => e.sessionID === sessionId);
    const executionStartedDuringWait = eventsDuringWait.filter(
      (e) => e.type === "session.execution.started",
    );

    const promptStartIndex = events.length;
    const promptRes = await apiRequest<{ data?: Record<string, unknown> }>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        body: {
          text: "What is the project codename mentioned in the synthetic notice above? Reply with just the codename.",
        },
      },
    );
    if (promptRes.status < 200 || promptRes.status >= 300) {
      throw new Error(`POST /prompt failed (${promptRes.status}): ${promptRes.text}`);
    }

    // Wait for terminal session execution event after prompt.
    const deadline = Date.now() + 60_000;
    let terminalEvent: ObservedEvent | undefined;
    while (Date.now() < deadline) {
      terminalEvent = events
        .slice(promptStartIndex)
        .find(
          (e) =>
            e.sessionID === sessionId &&
            (e.type === "session.execution.succeeded" ||
              e.type === "session.execution.failed" ||
              e.type === "session.execution.interrupted"),
        );
      if (terminalEvent) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!terminalEvent) {
      throw new Error("Timed out waiting for post-synthetic prompt completion");
    }

    const msgRes = await apiRequest<{ data?: unknown[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
    );
    const messages = Array.isArray(msgRes.data?.data) ? msgRes.data.data : [];
    const textEndedEvents = events
      .slice(promptStartIndex)
      .filter((e) => e.sessionID === sessionId && e.type === "session.text.ended")
      .map((e) => (typeof e.data?.text === "string" ? e.data.text : ""));
    const assistantText =
      extractAssistantTextFromMessages(messages) || textEndedEvents.join("\n").trim();

    const zeroExecutionStarted = executionStartedDuringWait.length === 0;
    const promptSucceeded = terminalEvent.type === "session.execution.succeeded";
    const canaryRecalled = assistantText.includes(CANARY_TOKEN);
    const passed = zeroExecutionStarted && promptSucceeded && canaryRecalled;

    const rawLog = {
      probe: "P0-7",
      executedAt: new Date().toISOString(),
      model,
      sessionId,
      syntheticResponse: synthRes.data,
      eventsDuringWait,
      promptResponse: promptRes.data,
      eventsDuringPrompt: events.slice(promptStartIndex).filter((e) => e.sessionID === sessionId),
      messages,
    };
    writeRawRunLog("p0-07-silent-synthetic.json", rawLog);

    const fixture = {
      probe: "P0-7",
      status: passed ? "PASS" : "FAIL",
      executedAt: new Date().toISOString(),
      model,
      syntheticRequest: {
        text: SYNTHETIC_TEXT,
        description: "p0-7 test delta",
        resume: false,
      },
      syntheticResponseShape: synthRes.data?.data ?? synthRes.data,
      waitWindowMs: 5000,
      eventsObservedDuringWait: eventsDuringWait.map((e) => e.type),
      executionStartedCountDuringWait: executionStartedDuringWait.length,
      followUpTerminalEvent: terminalEvent.type,
      assistantReply: assistantText,
      checks: {
        zeroExecutionStartedDuringWait: zeroExecutionStarted,
        followUpPromptSucceeded: promptSucceeded,
        canaryRecalled,
      },
    };
    const fixturePath = writeSanitizedFixture("p0-07-silent-synthetic.json", fixture);

    if (!passed) {
      console.error(`P0-7 FAIL: checks=${JSON.stringify(fixture.checks)} fixture=${fixturePath}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-7 PASS: zero execution.started during 5s wait (${eventsDuringWait.map((e) => e.type).join(",") || "none"}); reply="${assistantText}"; fixture=${fixturePath}`,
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
  console.error("P0-7 ERROR:", err);
  process.exit(1);
});
