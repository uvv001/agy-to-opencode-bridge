import {
  apiRequest,
  archiveSessionSafe,
  closeAgent,
  deleteSessionSafe,
  loadServiceInfo,
  openSseStream,
  resolveTestModel,
  writeRawRunLog,
  writeSanitizedFixture,
  type ModelRef,
  type SessionInfo,
} from "../lib/opencode-client.ts";

interface LiveSseEnvelope {
  type: string;
  id?: string;
  created?: number;
  location?: { directory?: string };
  data?: Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface MessageListResponse {
  data: Array<{
    id: string;
    type: string;
    content?: Array<Record<string, unknown>>;
  }>;
}

interface ContextRawResponse {
  data: {
    sessionID: string;
    throughSeq: number;
    source: string;
    measuredPrompt: number;
    parts: Array<{
      index: number;
      slot: string;
      wire: string;
      role: string;
      category: string;
      title: string;
      chars: number;
      tokens: number;
      meta?: string;
      ref?: Record<string, unknown>;
      text?: string;
    }>;
  };
}

const STEP_TIMEOUT_MS = 90_000;
const CANARY_INSTRUCTION =
  "PHASE0_CANARY_INSTRUCTION_7391: Always use p0_ping when asked to ping the bridge.";

class SseCollector {
  private readonly controller = new AbortController();
  private readonly events: LiveSseEnvelope[] = [];
  private readonly waiters: Array<{
    predicate: (ev: LiveSseEnvelope) => boolean;
    resolve: (ev: LiveSseEnvelope) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private loopPromise: Promise<void> | null = null;
  private streamError: Error | null = null;

  start(directory: string): Promise<void> {
    return new Promise((resolveReady, rejectReady) => {
      let settled = false;
      this.loopPromise = (async () => {
        try {
          for await (const raw of openSseStream("/api/event", {
            directory,
            signal: this.controller.signal,
          })) {
            let parsed: Record<string, unknown> | undefined;
            try {
              parsed = JSON.parse(raw.data) as Record<string, unknown>;
            } catch {
              parsed = undefined;
            }
            const envelope: LiveSseEnvelope = {
              type: typeof parsed?.type === "string" ? parsed.type : (raw.event ?? "unknown"),
              ...(typeof parsed?.id === "string" ? { id: parsed.id } : {}),
              ...(typeof parsed?.created === "number" ? { created: parsed.created } : {}),
              ...(parsed?.location && typeof parsed.location === "object"
                ? { location: parsed.location as { directory?: string } }
                : {}),
              ...(parsed?.data && typeof parsed.data === "object"
                ? { data: parsed.data as Record<string, unknown> }
                : {}),
            };
            this.events.push(envelope);
            if (!settled) {
              settled = true;
              resolveReady();
            }
            for (let i = this.waiters.length - 1; i >= 0; i--) {
              const waiter = this.waiters[i];
              if (waiter.predicate(envelope)) {
                clearTimeout(waiter.timer);
                this.waiters.splice(i, 1);
                waiter.resolve(envelope);
              }
            }
          }
          if (!settled) {
            settled = true;
            resolveReady();
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (!this.controller.signal.aborted) {
            this.streamError = error;
            for (const waiter of this.waiters.splice(0)) {
              clearTimeout(waiter.timer);
              waiter.reject(error);
            }
            if (!settled) {
              settled = true;
              rejectReady(error);
            }
          } else if (!settled) {
            settled = true;
            resolveReady();
          }
        }
      })();
    });
  }

  waitFor(
    label: string,
    predicate: (ev: LiveSseEnvelope) => boolean,
    fromIndex = 0,
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<LiveSseEnvelope> {
    for (let i = fromIndex; i < this.events.length; i++) {
      if (predicate(this.events[i])) {
        return Promise.resolve(this.events[i]);
      }
    }
    if (this.streamError) {
      return Promise.reject(this.streamError);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE event: ${label}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  count(): number {
    return this.events.length;
  }

  slice(fromIndex = 0): LiveSseEnvelope[] {
    return this.events.slice(fromIndex);
  }

  async stop(): Promise<void> {
    this.controller.abort();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
    }
    await this.loopPromise?.catch(() => undefined);
  }
}

function getEventSessionId(ev: LiveSseEnvelope): string | undefined {
  const data = ev.data;
  if (!data) {
    return undefined;
  }
  if (typeof data.sessionID === "string") {
    return data.sessionID;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function extractAssistantText(messages: MessageListResponse["data"]): string {
  const assistantMsgs = messages.filter((m) => m.type === "assistant");
  const last = assistantMsgs[assistantMsgs.length - 1];
  if (!last || !Array.isArray(last.content)) {
    return "";
  }
  return last.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function extractToolParts(messages: MessageListResponse["data"]): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.type === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === "tool") {
          parts.push(part);
        }
      }
    }
  }
  return parts;
}

function createIdAnonymizer(cwd: string) {
  const map = new Map<string, string>();
  let sessIdx = 0;
  let evtIdx = 0;
  let msgIdx = 0;

  function labelFor(value: string): string {
    const existing = map.get(value);
    if (existing) {
      return existing;
    }
    let label: string;
    if (value.startsWith("ses_")) {
      sessIdx += 1;
      label = `<session_${sessIdx}>`;
    } else if (value.startsWith("evt_")) {
      evtIdx += 1;
      label = `<event_${evtIdx}>`;
    } else if (value.startsWith("msg_")) {
      msgIdx += 1;
      label = `<msg_${msgIdx}>`;
    } else {
      label = value;
    }
    map.set(value, label);
    return label;
  }

  function scrub(val: unknown): unknown {
    if (val === null || val === undefined) {
      return val;
    }
    if (typeof val === "string") {
      let out = val;
      if (cwd && out.includes(cwd)) {
        out = out.split(cwd).join("<REPO_ROOT>");
      }
      for (const [raw, anon] of map.entries()) {
        if (out.includes(raw)) {
          out = out.split(raw).join(anon);
        }
      }
      if (/^(ses_|evt_|msg_)/.test(out)) {
        return labelFor(out);
      }
      return out;
    }
    if (Array.isArray(val)) {
      return val.map((item) => scrub(item));
    }
    if (typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (typeof v === "string" && /^(ses_|evt_|msg_)/.test(v)) {
          out[k] = labelFor(v);
        } else {
          out[k] = scrub(v);
        }
      }
      return out;
    }
    return val;
  }

  return { scrub, register: labelFor };
}

async function cleanupSessionTree(sessionIds: Set<string>): Promise<void> {
  for (const sid of sessionIds) {
    try {
      await apiRequest("POST", `/api/session/${encodeURIComponent(sid)}/interrupt`).catch(() => undefined);
      await archiveSessionSafe(sid);
      await deleteSessionSafe(sid);
    } catch {
      // Best-effort cleanup
    }
  }
}

async function runProbe(): Promise<void> {
  const cwd = process.cwd();
  const service = loadServiceInfo();
  const baseModel = resolveTestModel();
  let currentModel: ModelRef = { ...baseModel };
  const trackedSessions = new Set<string>();
  const sse = new SseCollector();

  let ws: WebSocket | null = null;
  const capturedFrames: Array<{ direction: "in" | "out"; frame: unknown }> = [];
  const toolCallParamsList: Array<Record<string, unknown>> = [];
  let wsConnected = false;
  let initializeDone = false;
  let toolsListDone = false;

  try {
    await sse.start(cwd);

    // 1. Mint single-use client-mcp ticket
    const encodedCwd = encodeURIComponent(cwd);
    const tokenRes = await apiRequest<{
      location: { directory: string };
      data: { ticket: string; expires_in: number };
    }>("POST", `/api/experimental/client-mcp/token?name=p0-bridge&location[directory]=${encodedCwd}`, {
      directory: cwd,
      headers: {
        "x-opencode-ticket": "1",
      },
    });
    if (tokenRes.status !== 200 || !tokenRes.data?.data?.ticket) {
      throw new Error(`POST /api/experimental/client-mcp/token failed (${tokenRes.status}): ${tokenRes.text.slice(0, 300)}`);
    }

    const ticket = tokenRes.data.data.ticket;
    const httpUrl = new URL(service.url);
    const wsProtocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProtocol}//${httpUrl.host}/api/experimental/client-mcp?name=p0-bridge&ticket=${encodeURIComponent(ticket)}&location[directory]=${encodedCwd}`;

    // 2. Connect WebSocket & handle MCP JSON-RPC frames
    let resolveInitialized!: () => void;
    const initializedPromise = new Promise<void>((resolve) => {
      resolveInitialized = resolve;
    });
    let resolveToolCalled!: () => void;
    const toolCalledPromise = new Promise<void>((resolve) => {
      resolveToolCalled = resolve;
    });

    ws = new WebSocket(wsUrl);
    const openPromise = new Promise<void>((resolveOpen, rejectOpen) => {
      if (!ws) {
        rejectOpen(new Error("WebSocket not initialized"));
        return;
      }
      const timer = setTimeout(() => rejectOpen(new Error("WebSocket open timed out")), 15_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        wsConnected = true;
        resolveOpen();
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        rejectOpen(new Error(`WebSocket error: ${String(err)}`));
      });
    });

    ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : String(event.data);
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(text) as JsonRpcRequest;
      } catch {
        return;
      }
      capturedFrames.push({ direction: "in", frame: msg });

      const sendReply = (payload: unknown) => {
        capturedFrames.push({ direction: "out", frame: payload });
        ws?.send(JSON.stringify(payload));
      };

      if (msg.method === "initialize") {
        const reqProto =
          typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-11-25";
        const result = {
          protocolVersion: reqProto,
          capabilities: { tools: {} },
          serverInfo: { name: "p0-bridge", version: "0.0.1" },
          instructions: CANARY_INSTRUCTION,
        };
        sendReply({ jsonrpc: "2.0", id: msg.id ?? null, result });
        initializeDone = true;
      } else if (msg.method === "notifications/initialized") {
        resolveInitialized();
      } else if (msg.method === "tools/list") {
        const result = {
          tools: [
            {
              name: "p0_ping",
              description: "Ping the Phase 0 client-mcp bridge and return the echoed message.",
              inputSchema: {
                type: "object",
                properties: {
                  msg: { type: "string", description: "Message to echo" },
                },
                required: ["msg"],
              },
            },
          ],
        };
        sendReply({ jsonrpc: "2.0", id: msg.id ?? null, result });
        toolsListDone = true;
      } else if (msg.method === "ping") {
        sendReply({ jsonrpc: "2.0", id: msg.id ?? null, result: {} });
      } else if (msg.method === "tools/call") {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        toolCallParamsList.push(params);
        resolveToolCalled();
        void (async () => {
          await sleep(1500);
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          const result = {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  pong: typeof args.msg === "string" ? args.msg : String(args.msg ?? ""),
                  ticket_id: "tkt_p0_6",
                }),
              },
            ],
          };
          sendReply({ jsonrpc: "2.0", id: msg.id ?? null, result });
        })();
      } else if (msg.id !== undefined) {
        sendReply({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
    });

    await openPromise;

    // Wait briefly for initial MCP handshake (initialize + notifications/initialized + tools/list)
    await withTimeout(
      initializedPromise,
      10_000,
      "Timed out waiting for MCP initialize from OpenCode",
    );
    if (!initializeDone) {
      throw new Error("MCP initialized notification arrived before initialize");
    }
    await sleep(500);

    // Check GET /api/mcp for attached server status
    const mcpListRes = await apiRequest<{ data: Array<Record<string, unknown>> }>(
      "GET",
      `/api/mcp?location[directory]=${encodedCwd}`,
      { directory: cwd },
    );

    // 3. Create archived session in <cwd>
    const createRes = await apiRequest<{ data: SessionInfo }>("POST", "/api/session", {
      directory: cwd,
      body: {
        title: `phase0-p0-06-${Date.now()}`,
        agent: "build",
        model: currentModel,
        location: { directory: cwd },
        metadata: { phase0: true, probe: "P0-6" },
      },
    });
    if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.data?.id) {
      throw new Error(`POST /api/session failed (${createRes.status}): ${createRes.text.slice(0, 300)}`);
    }
    const session = createRes.data.data;
    trackedSessions.add(session.id);
    await archiveSessionSafe(session.id);

    const anonymizer = createIdAnonymizer(cwd);
    anonymizer.register(session.id);

    // Inspect context/raw before prompting
    const ctxBeforeRes = await apiRequest<ContextRawResponse>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(session.id)}/context/raw?includePrompt=true`,
    );

    // 4. Prompt the model to call p0_ping with msg: "hello-bridge"
    const promptIdx = sse.count();
    const promptRes = await apiRequest("POST", `/api/session/${encodeURIComponent(session.id)}/prompt`, {
      body: {
        text: 'Call the p0_ping tool (or via codemode if wrapped) with msg="hello-bridge", then report the exact JSON response including ticket_id.',
      },
    });
    if (promptRes.status < 200 || promptRes.status >= 300) {
      throw new Error(`POST prompt failed (${promptRes.status}): ${promptRes.text.slice(0, 300)}`);
    }

    await withTimeout(
      toolCalledPromise,
      60_000,
      "Timed out waiting for tools/call on client-mcp WebSocket",
    );

    const terminalEv = await sse.waitFor(
      "session.execution terminal",
      (ev) =>
        (ev.type === "session.execution.succeeded" ||
          ev.type === "session.execution.failed" ||
          ev.type === "session.execution.interrupted") &&
        getEventSessionId(ev) === session.id,
      promptIdx,
    );

    // Inspect context/raw after prompt too!
    const ctxAfterRes = await apiRequest<ContextRawResponse>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(session.id)}/context/raw?includePrompt=true`,
    );

    const msgsRes = await apiRequest<MessageListResponse>(
      "GET",
      `/api/session/${encodeURIComponent(session.id)}/message?order=asc`,
    );
    const messages = msgsRes.data?.data ?? [];
    const assistantText = extractAssistantText(messages);
    const toolParts = extractToolParts(messages);

    // Inspect context/raw parts for canary instruction & mcp/codemode entries
    const checkContextParts = (ctxRes: typeof ctxAfterRes) => {
      const parts = ctxRes.data?.data?.parts ?? [];
      const matchingCanary = parts.filter((p) => (p.text ?? "").includes("PHASE0_CANARY_INSTRUCTION_7391"));
      const mcpParts = parts.filter(
        (p) =>
          p.category === "mcp" ||
          p.category === "codemode" ||
          p.category === "cm_catalog" ||
          /p0-bridge|p0_ping/i.test(p.title ?? "") ||
          /p0-bridge|p0_ping/i.test(p.text ?? ""),
      );
      return {
        status: ctxRes.status,
        source: ctxRes.data?.data?.source,
        canaryFound: matchingCanary.length > 0,
        canaryPartSummaries: matchingCanary.map((p) => ({
          index: p.index,
          slot: p.slot,
          role: p.role,
          category: p.category,
          title: p.title,
          chars: p.chars,
        })),
        mcpOrCodemodeParts: mcpParts.map((p) => ({
          index: p.index,
          slot: p.slot,
          role: p.role,
          category: p.category,
          title: p.title,
          chars: p.chars,
          textSnippet: (p.text ?? "").slice(0, 600),
        })),
      };
    };

    const ctxBeforeSummary = checkContextParts(ctxBeforeRes);
    const ctxAfterSummary = checkContextParts(ctxAfterRes);

    const firstToolCall = toolCallParamsList[0] ?? {};
    const meta = (firstToolCall._meta ?? {}) as Record<string, unknown>;
    const metaSessionId = meta["ai.opencode/sessionID"];
    const metaMatchesSession = metaSessionId === session.id;

    // Determine whether p0_ping was called directly as a tool or via codemode
    const toolNamesCalled = toolParts.map((p) => String(p.name ?? ""));
    const codemodeToolCalls = toolParts.flatMap((p) => {
      const state = p.state as { metadata?: { toolCalls?: Array<{ tool?: string }> } } | undefined;
      return (state?.metadata?.toolCalls ?? []).map((tc) => String(tc.tool ?? ""));
    });
    const calledViaCodemode =
      toolNamesCalled.includes("execute") &&
      codemodeToolCalls.some((t) => t.includes("p0_ping"));
    const calledDirectly = toolNamesCalled.some((n) => n.includes("p0_ping"));

    const pass =
      wsConnected &&
      initializeDone &&
      toolsListDone &&
      toolCallParamsList.length > 0 &&
      metaMatchesSession &&
      terminalEv.type === "session.execution.succeeded" &&
      (assistantText.includes("tkt_p0_6") || assistantText.includes("hello-bridge"));

    const rawLog = {
      probe: "P0-6",
      executedAt: new Date().toISOString(),
      modelUsed: currentModel,
      tokenResponse: {
        status: tokenRes.status,
        location: tokenRes.data?.location,
        expires_in: tokenRes.data?.data?.expires_in,
      },
      mcpListResponse: mcpListRes.data,
      capturedFrames,
      toolCallParamsList,
      ctxBeforeSummary,
      ctxAfterSummary,
      toolParts,
      assistantText,
      terminalEvent: terminalEv,
      allCapturedEvents: sse.slice(promptIdx),
    };
    writeRawRunLog("p0-06-client-mcp-raw.json", rawLog);

    const fixturePayload = anonymizer.scrub({
      probe: "P0-6",
      status: pass ? "PASS" : "FAIL",
      verifiedAt: new Date().toISOString(),
      model: currentModel,
      observations: {
        wsConnected,
        initializeDone,
        toolsListDone,
        ticketExpiresInSeconds: tokenRes.data?.data?.expires_in ?? null,
        ticketLocation: tokenRes.data?.location ?? null,
        mcpServerEntry:
          (mcpListRes.data?.data ?? []).find((s) => s.name === "p0-bridge") ?? null,
        mcpListCount: Array.isArray(mcpListRes.data?.data) ? mcpListRes.data.data.length : null,
        metaKeys: Object.keys(meta),
        metaSessionMatchesCreatedSession: metaMatchesSession,
        canaryInstructionInContextBeforePrompt: ctxBeforeSummary.canaryFound,
        canaryInstructionInContextAfterPrompt: ctxAfterSummary.canaryFound,
        canaryPartSummariesAfterPrompt: ctxAfterSummary.canaryPartSummaries,
        toolNamesCalledInSession: toolNamesCalled,
        codemodeInnerToolCalls: codemodeToolCalls,
        calledDirectly,
        calledViaCodemode,
        codemodeBehaviorSummary: calledViaCodemode
          ? "Attached client-mcp tool was invoked via Code Mode (`execute` -> `search` + `tools[\"p0-bridge\"].p0_ping`), not as a top-level tool; `GET /api/mcp` returned [] (configured servers only, not attached client-mcp)."
          : calledDirectly
            ? "Attached client-mcp tool was invoked directly (not wrapped in codemode)"
            : "Unclear from tool names",
        terminalEventType: terminalEv.type,
        assistantSawPongAndTicketId:
          assistantText.includes("hello-bridge") && assistantText.includes("tkt_p0_6"),
      },
      wireShapes: {
        handshakeFrames: capturedFrames.slice(0, 6),
        toolsCallCapturedParams: firstToolCall,
        toolsCallResponseFrame: capturedFrames.find(
          (f) => f.direction === "out" && JSON.stringify(f.frame).includes("tkt_p0_6"),
        ),
        toolPartsFromSessionMessages: toolParts,
        mcpAndCodemodeContextParts: ctxAfterSummary.mcpOrCodemodeParts,
      },
    });

    const fixturePath = writeSanitizedFixture("p0-06-client-mcp.json", fixturePayload);

    if (!pass) {
      console.error(
        `P0-6 FAIL: ws=${wsConnected}, init=${initializeDone}, toolsList=${toolsListDone}, calls=${toolCallParamsList.length}, metaMatch=${metaMatchesSession}, terminal=${terminalEv.type} (fixture: ${fixturePath})`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-6 PASS: ws=true, metaSessionMatch=${metaMatchesSession}, canaryInCtxBefore=${ctxBeforeSummary.canaryFound}, canaryInCtxAfter=${ctxAfterSummary.canaryFound}, toolNames=${toolNamesCalled.join(",")}, viaCodemode=${calledViaCodemode}; fixture=${fixturePath}`,
    );
  } finally {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close();
    }
    await sse.stop();
    await cleanupSessionTree(trackedSessions);
    await closeAgent();
  }
}

runProbe().catch((err) => {
  console.error("P0-6 ERROR:", err);
  process.exit(1);
});
