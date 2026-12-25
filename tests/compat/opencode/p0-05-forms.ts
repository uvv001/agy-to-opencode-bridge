import {
  apiRequest,
  archiveSessionSafe,
  closeAgent,
  deleteSessionSafe,
  openSseStream,
  resolveTestModel,
  writeRawRunLog,
  writeSanitizedFixture,
  type ModelRef,
  type PermissionRule,
  type SessionInfo,
} from "../lib/opencode-client.ts";

interface LiveSseEnvelope {
  sseEvent?: string;
  sseId?: string;
  type: string;
  id?: string;
  created?: number;
  location?: { directory?: string };
  metadata?: Record<string, unknown>;
  durable?: Record<string, unknown>;
  data?: Record<string, unknown>;
  rawData?: unknown;
}

interface FormField {
  key: string;
  type: string;
  title?: string;
  description?: string;
  required?: boolean;
  options?: Array<{ value?: string; label?: string } | string>;
  [k: string]: unknown;
}

interface FormInfo {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Record<string, unknown>;
  fields: FormField[];
}

interface MessageListResponse {
  data: Array<{
    id: string;
    type: string;
    time?: Record<string, unknown>;
    payload?: Record<string, unknown>;
    content?: Array<Record<string, unknown>>;
    finish?: string;
    error?: unknown;
  }>;
}

const STEP_TIMEOUT_MS = 90_000;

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
              ...(raw.event ? { sseEvent: raw.event } : {}),
              ...(raw.id ? { sseId: raw.id } : {}),
              type: typeof parsed?.type === "string" ? parsed.type : (raw.event ?? "unknown"),
              ...(typeof parsed?.id === "string" ? { id: parsed.id } : {}),
              ...(typeof parsed?.created === "number" ? { created: parsed.created } : {}),
              ...(parsed?.location && typeof parsed.location === "object"
                ? { location: parsed.location as { directory?: string } }
                : {}),
              ...(parsed?.metadata && typeof parsed.metadata === "object"
                ? { metadata: parsed.metadata as Record<string, unknown> }
                : {}),
              ...(parsed?.durable && typeof parsed.durable === "object"
                ? { durable: parsed.durable as Record<string, unknown> }
                : {}),
              ...(parsed?.data && typeof parsed.data === "object"
                ? { data: parsed.data as Record<string, unknown> }
                : {}),
              ...(parsed === undefined ? { rawData: raw.data } : {}),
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
  if (data.form && typeof data.form === "object" && typeof (data.form as Record<string, unknown>).sessionID === "string") {
    return (data.form as Record<string, unknown>).sessionID as string;
  }
  return undefined;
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

async function createSessionWithModel(directory: string, model: ModelRef): Promise<SessionInfo> {
  const permissions: PermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "allow" },
  ];
  const res = await apiRequest<{ data: SessionInfo }>("POST", "/api/session", {
    directory,
    body: {
      title: `phase0-p0-05-${Date.now()}`,
      agent: "build",
      model,
      permissions,
      location: { directory },
      metadata: { phase0: true, probe: "P0-5" },
    },
  });
  if (res.status < 200 || res.status >= 300 || !res.data?.data?.id) {
    throw new Error(`POST /api/session failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
  const session = res.data.data;
  await archiveSessionSafe(session.id);
  return session;
}

async function sendPrompt(sessionId: string, text: string): Promise<void> {
  const res = await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
    body: { text },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`POST /api/session/${sessionId}/prompt failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
}

async function getMessages(sessionId: string): Promise<MessageListResponse["data"]> {
  const res = await apiRequest<MessageListResponse>(
    "GET",
    `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
  );
  if (res.status !== 200 || !Array.isArray(res.data?.data)) {
    throw new Error(`GET /api/session/${sessionId}/message failed (${res.status})`);
  }
  return res.data.data;
}

function buildAlphaAnswer(form: FormInfo): Record<string, string | string[]> {
  const field = form.fields[0];
  const key = field?.key ?? "q0";
  const matchedOption = field?.options?.find((opt) => {
    if (typeof opt === "string") {
      return /alpha/i.test(opt);
    }
    return /alpha/i.test(String(opt.value ?? "")) || /alpha/i.test(String(opt.label ?? ""));
  });
  const chosenValue =
    typeof matchedOption === "string"
      ? matchedOption
      : matchedOption?.value ?? "ALPHA";
  if (field?.type === "multiselect") {
    return { [key]: [chosenValue] };
  }
  return { [key]: chosenValue };
}

async function cleanupSessionTree(sessionIds: Set<string>): Promise<void> {
  for (const sid of sessionIds) {
    try {
      await apiRequest("POST", `/api/session/${encodeURIComponent(sid)}/interrupt`).catch(() => undefined);
      const perms = await apiRequest<{ data: Array<{ id: string }> }>(
        "GET",
        `/api/session/${encodeURIComponent(sid)}/permission`,
      ).catch(() => null);
      if (perms?.status === 200 && Array.isArray(perms.data?.data)) {
        for (const req of perms.data.data) {
          await apiRequest(
            "POST",
            `/api/session/${encodeURIComponent(sid)}/permission/${encodeURIComponent(req.id)}/reply`,
            { body: { decision: "reject", message: "Phase 0 teardown cleanup" } },
          ).catch(() => undefined);
        }
      }
      const forms = await apiRequest<{ data: Array<{ id: string }> }>(
        "GET",
        `/api/session/${encodeURIComponent(sid)}/form`,
      ).catch(() => null);
      if (forms?.status === 200 && Array.isArray(forms.data?.data)) {
        for (const form of forms.data.data) {
          await apiRequest(
            "DELETE",
            `/api/session/${encodeURIComponent(sid)}/form/${encodeURIComponent(form.id)}?message=Phase+0+teardown+cleanup`,
          ).catch(() => undefined);
        }
      }
      await archiveSessionSafe(sid);
      await deleteSessionSafe(sid);
    } catch {
      // Best-effort cleanup
    }
  }
}

function createIdAnonymizer(cwd: string) {
  const map = new Map<string, string>();
  let sessIdx = 0;
  let formIdx = 0;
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
    } else if (value.startsWith("frm_") || value.startsWith("form_")) {
      formIdx += 1;
      label = `<form_${formIdx}>`;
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
      if (/^(ses_|frm_|form_|evt_|msg_)/.test(out)) {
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
        if (typeof v === "string" && /^(ses_|frm_|form_|evt_|msg_)/.test(v)) {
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

async function runProbe(): Promise<void> {
  const cwd = process.cwd();
  const baseModel = resolveTestModel();
  let currentModel: ModelRef = { ...baseModel };
  let modelBumpedToMedium = false;

  const trackedSessions = new Set<string>();
  const sse = new SseCollector();

  try {
    await sse.start(cwd);

    let session = await createSessionWithModel(cwd, currentModel);
    trackedSessions.add(session.id);

    const anonymizer = createIdAnonymizer(cwd);
    anonymizer.register(session.id);

    // --- Sub-test 5A: Form Reply ---
    const prompt5A =
      "Use the question tool right now to ask me to choose between option ALPHA and option BETA. After I answer, reply with the exact chosen option.";
    const run5A = async (targetSession: SessionInfo, fromIdx: number) => {
      await sendPrompt(targetSession.id, prompt5A);
      const createdEv = await sse.waitFor(
        "5A form.created",
        (ev) => ev.type === "form.created" && getEventSessionId(ev) === targetSession.id,
        fromIdx,
      );
      return createdEv;
    };

    let idx5A = sse.count();
    let formCreated5AEv: LiveSseEnvelope;
    try {
      formCreated5AEv = await run5A(session, idx5A);
    } catch (err) {
      if (currentModel.variant !== "medium") {
        modelBumpedToMedium = true;
        currentModel = { ...baseModel, variant: "medium" };
        session = await createSessionWithModel(cwd, currentModel);
        trackedSessions.add(session.id);
        anonymizer.register(session.id);
        idx5A = sse.count();
        formCreated5AEv = await run5A(session, idx5A);
      } else {
        throw err;
      }
    }

    const form5A = (formCreated5AEv.data as { form: FormInfo }).form;
    const formList5ARes = await apiRequest<{ data: FormInfo[] }>(
      "GET",
      `/api/session/${encodeURIComponent(session.id)}/form`,
    );

    const answer5A = buildAlphaAnswer(form5A);
    const replyPayload5A = { answer: answer5A };
    const replyRes5A = await apiRequest(
      "POST",
      `/api/session/${encodeURIComponent(session.id)}/form/${encodeURIComponent(form5A.id)}/reply`,
      { body: replyPayload5A },
    );
    if (replyRes5A.status !== 204 && (replyRes5A.status < 200 || replyRes5A.status >= 300)) {
      throw new Error(`POST form.reply failed (${replyRes5A.status}): ${replyRes5A.text.slice(0, 300)}`);
    }

    const formReplied5AEv = await sse.waitFor(
      "5A form.replied",
      (ev) => ev.type === "form.replied" && ev.data?.id === form5A.id,
      idx5A,
    );
    const terminal5AEv = await sse.waitFor(
      "5A session.execution terminal",
      (ev) =>
        (ev.type === "session.execution.succeeded" ||
          ev.type === "session.execution.failed" ||
          ev.type === "session.execution.interrupted") &&
        getEventSessionId(ev) === session.id,
      idx5A,
    );

    const msgs5A = await getMessages(session.id);
    const assistantText5A = extractAssistantText(msgs5A);
    const toolParts5A = extractToolParts(msgs5A);
    const pass5A =
      terminal5AEv.type === "session.execution.succeeded" &&
      /alpha/i.test(assistantText5A);

    // --- Sub-test 5B: Form Cancel with message ---
    const idx5B = sse.count();
    const prompt5B = "Use the question tool right now to ask me to choose between RED and BLUE.";
    await sendPrompt(session.id, prompt5B);

    const formCreated5BEv = await sse.waitFor(
      "5B form.created",
      (ev) => ev.type === "form.created" && getEventSessionId(ev) === session.id,
      idx5B,
    );
    const form5B = (formCreated5BEv.data as { form: FormInfo }).form;

    const cancelMessage =
      "Non-interactive cancellation test; assume BLUE and reply with P0_5_FALLBACK_BLUE.";
    const cancelRes5B = await apiRequest(
      "DELETE",
      `/api/session/${encodeURIComponent(session.id)}/form/${encodeURIComponent(form5B.id)}?message=${encodeURIComponent(cancelMessage)}`,
    );
    if (cancelRes5B.status !== 204 && (cancelRes5B.status < 200 || cancelRes5B.status >= 300)) {
      throw new Error(`DELETE form failed (${cancelRes5B.status}): ${cancelRes5B.text.slice(0, 300)}`);
    }

    const formCancelled5BEv = await sse.waitFor(
      "5B form.cancelled",
      (ev) => ev.type === "form.cancelled" && ev.data?.id === form5B.id,
      idx5B,
    );
    const terminal5BEv = await sse.waitFor(
      "5B session.execution terminal",
      (ev) =>
        (ev.type === "session.execution.succeeded" ||
          ev.type === "session.execution.failed" ||
          ev.type === "session.execution.interrupted") &&
        getEventSessionId(ev) === session.id,
      idx5B,
    );

    const msgs5B = await getMessages(session.id);
    const assistantText5B = extractAssistantText(msgs5B);
    const toolParts5B = extractToolParts(msgs5B);
    const events5B = sse.slice(idx5B);
    const toolFailedEvent5B = events5B.find(
      (ev) => ev.type === "session.tool.failed" && getEventSessionId(ev) === session.id,
    );
    const cancelToolFailureObserved = Boolean(
      toolFailedEvent5B ||
        toolParts5B.some((p) => JSON.stringify(p).toLowerCase().includes("cancel") || JSON.stringify(p).toLowerCase().includes("error") || JSON.stringify(p).toLowerCase().includes("p0_5_fallback_blue")),
    );
    const pass5B =
      terminal5BEv.type === "session.execution.succeeded" &&
      cancelToolFailureObserved &&
      (assistantText5B.includes("P0_5_FALLBACK_BLUE") || /blue/i.test(assistantText5B));

    const overallPass = pass5A && pass5B;

    const rawLog = {
      probe: "P0-5",
      executedAt: new Date().toISOString(),
      modelUsed: currentModel,
      modelBumpedToMedium,
      subtests: {
        "5A_reply": {
          pass: pass5A,
          formCreatedEvent: formCreated5AEv,
          formListWhilePending: formList5ARes.data?.data,
          replyRequest: replyPayload5A,
          replyStatus: replyRes5A.status,
          formRepliedEvent: formReplied5AEv,
          terminalEvent: terminal5AEv,
          assistantText: assistantText5A,
          toolParts: toolParts5A,
        },
        "5B_cancel": {
          pass: pass5B,
          formCreatedEvent: formCreated5BEv,
          cancelMessage,
          cancelStatus: cancelRes5B.status,
          formCancelledEvent: formCancelled5BEv,
          toolFailedEvent: toolFailedEvent5B ?? null,
          terminalEvent: terminal5BEv,
          assistantText: assistantText5B,
          toolParts: toolParts5B,
        },
      },
      allCapturedEvents: sse.slice(0),
    };
    writeRawRunLog("p0-05-forms-raw.json", rawLog);

    const fixturePayload = anonymizer.scrub({
      probe: "P0-5",
      status: overallPass ? "PASS" : "FAIL",
      verifiedAt: new Date().toISOString(),
      model: currentModel,
      modelBumpedToMedium,
      verdicts: {
        subtest5A_reply: pass5A ? "PASS" : "FAIL",
        subtest5B_cancelWithMessage: pass5B ? "PASS" : "FAIL",
      },
      wireShapes: {
        formCreated5A: formCreated5AEv,
        formReplyRequest5A: replyPayload5A,
        formReplied5A: formReplied5AEv,
        formCreated5B: formCreated5BEv,
        formCancelQuery5B: { message: cancelMessage },
        formCancelled5B: formCancelled5BEv,
        toolFailedEvent5B: toolFailedEvent5B ?? null,
        lastQuestionToolPart5B: toolParts5B[toolParts5B.length - 1] ?? null,
      },
      observations: {
        metadataKind5A: form5A.metadata?.kind ?? null,
        fieldKeys5A: form5A.fields.map((f) => ({ key: f.key, type: f.type })),
        assistantText5A,
        assistantText5B,
        cancelYieldedToolFailure: cancelToolFailureObserved,
        cancelSawFallbackMarker: assistantText5B.includes("P0_5_FALLBACK_BLUE"),
        terminal5A: terminal5AEv.type,
        terminal5B: terminal5BEv.type,
      },
    });

    const fixturePath = writeSanitizedFixture("p0-05-forms.json", fixturePayload);

    if (!overallPass) {
      console.error(`P0-5 FAIL: 5A=${pass5A}, 5B=${pass5B} (fixture: ${fixturePath})`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-5 PASS: 5A(reply)=${pass5A}, 5B(cancel+ToolFailure)=${pass5B} (token=${assistantText5B.includes("P0_5_FALLBACK_BLUE")}), kind=${String(form5A.metadata?.kind)}, fieldKeys=${form5A.fields.map((f) => `${f.key}:${f.type}`).join(",")}; fixture=${fixturePath}`,
    );
  } finally {
    await sse.stop();
    await cleanupSessionTree(trackedSessions);
    await closeAgent();
  }
}

runProbe().catch((err) => {
  console.error("P0-5 ERROR:", err);
  process.exit(1);
});
