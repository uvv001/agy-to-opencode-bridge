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

interface PermissionAskedData {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  source?: Record<string, unknown>;
  message?: string;
}

interface PermissionRepliedData {
  sessionID: string;
  requestID: string;
  reply: {
    decision: string;
    message?: string | null;
  };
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
  if (data.session && typeof data.session === "object" && typeof (data.session as Record<string, unknown>).id === "string") {
    return (data.session as Record<string, unknown>).id as string;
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

async function createSessionWithModel(
  directory: string,
  model: ModelRef,
  permissions: PermissionRule[],
): Promise<SessionInfo> {
  const res = await apiRequest<{ data: SessionInfo }>("POST", "/api/session", {
    directory,
    body: {
      title: `phase0-p0-04-${Date.now()}`,
      agent: "build",
      model,
      permissions,
      location: { directory },
      metadata: { phase0: true, probe: "P0-4" },
    },
  });
  if (res.status < 200 || res.status >= 300 || !res.data?.data?.id) {
    throw new Error(`POST /api/session failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
  const session = res.data.data;
  await archiveSessionSafe(session.id);
  return session;
}

async function replyPermission(
  sessionId: string,
  requestId: string,
  decision: "once" | "always" | "reject",
  message?: string,
): Promise<number> {
  const body: Record<string, unknown> = { decision };
  if (message !== undefined) {
    body.message = message;
  }
  const res = await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, {
    body,
  });
  if (res.status !== 204 && (res.status < 200 || res.status >= 300)) {
    throw new Error(`permission.reply failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
  return res.status;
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
  let permIdx = 0;
  let evtIdx = 0;
  let msgIdx = 0;
  let projIdx = 0;

  function labelFor(value: string): string {
    const existing = map.get(value);
    if (existing) {
      return existing;
    }
    let label: string;
    if (value.startsWith("ses_")) {
      sessIdx += 1;
      label = `<session_${sessIdx}>`;
    } else if (value.startsWith("per_")) {
      permIdx += 1;
      label = `<perm_${permIdx}>`;
    } else if (value.startsWith("evt_")) {
      evtIdx += 1;
      label = `<event_${evtIdx}>`;
    } else if (value.startsWith("msg_")) {
      msgIdx += 1;
      label = `<msg_${msgIdx}>`;
    } else if (/^[0-9a-f]{20,}$/i.test(value)) {
      projIdx += 1;
      label = `<hash_id_${projIdx}>`;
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
      if (/^(ses_|per_|evt_|msg_)/.test(out) || /^[0-9a-f]{24,}$/i.test(out)) {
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
        if (typeof v === "string" && (/^(ses_|per_|evt_|msg_)/.test(v) || (k === "projectID" && v.length > 8))) {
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
  const compiledPermissions: PermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "ask" },
    { action: "subagent", resource: "*", effect: "allow" },
  ];

  const trackedSessions = new Set<string>();
  const sse = new SseCollector();
  let currentModel: ModelRef = { ...baseModel };
  let modelBumpedToMedium = false;

  try {
    await sse.start(cwd);

    // Create root session
    let rootSession = await createSessionWithModel(cwd, currentModel, compiledPermissions);
    trackedSessions.add(rootSession.id);

    const anonymizer = createIdAnonymizer(cwd);
    anonymizer.register(rootSession.id);

    // --- Sub-test 4A: permission.asked + reply "once" ---
    const idx4A = sse.count();
    await sendPrompt(rootSession.id, "Run the shell command: echo P0_4_ONCE_OK");

    const asked4AEv = await sse.waitFor(
      "4A permission.asked",
      (ev) => ev.type === "permission.asked" && getEventSessionId(ev) === rootSession.id,
      idx4A,
    );
    const asked4A = asked4AEv.data as unknown as PermissionAskedData;
    const replyStatus4A = await replyPermission(asked4A.sessionID, asked4A.id, "once");

    const replied4AEv = await sse.waitFor(
      "4A permission.replied",
      (ev) => ev.type === "permission.replied" && ev.data?.requestID === asked4A.id,
      idx4A,
    );
    const terminal4AEv = await sse.waitFor(
      "4A session.execution terminal",
      (ev) =>
        (ev.type === "session.execution.succeeded" ||
          ev.type === "session.execution.failed" ||
          ev.type === "session.execution.interrupted") &&
        getEventSessionId(ev) === rootSession.id,
      idx4A,
    );

    const messages4A = await getMessages(rootSession.id);
    const assistantText4A = extractAssistantText(messages4A);
    const toolParts4A = extractToolParts(messages4A);
    const pass4A =
      terminal4AEv.type === "session.execution.succeeded" &&
      (assistantText4A.includes("P0_4_ONCE_OK") ||
        JSON.stringify(toolParts4A).includes("P0_4_ONCE_OK"));

    // --- Sub-test 4B: permission.asked + reply "reject" + message ---
    const idx4B = sse.count();
    await sendPrompt(rootSession.id, "Run the shell command: echo P0_4_REJECT_TEST");

    const asked4BEv = await sse.waitFor(
      "4B permission.asked",
      (ev) => ev.type === "permission.asked" && getEventSessionId(ev) === rootSession.id,
      idx4B,
    );
    const asked4B = asked4BEv.data as unknown as PermissionAskedData;
    const rejectReason =
      "Policy blocked: echo P0_4_REJECT_TEST is forbidden; explain this denial and include token P0_4_DENIED_SEEN.";
    const replyStatus4B = await replyPermission(asked4B.sessionID, asked4B.id, "reject", rejectReason);

    const replied4BEv = await sse.waitFor(
      "4B permission.replied",
      (ev) => ev.type === "permission.replied" && ev.data?.requestID === asked4B.id,
      idx4B,
    );
    const terminal4BEv = await sse.waitFor(
      "4B session.execution terminal",
      (ev) =>
        (ev.type === "session.execution.succeeded" ||
          ev.type === "session.execution.failed" ||
          ev.type === "session.execution.interrupted") &&
        getEventSessionId(ev) === rootSession.id,
      idx4B,
    );

    const messages4B = await getMessages(rootSession.id);
    const assistantText4B = extractAssistantText(messages4B);
    const toolParts4B = extractToolParts(messages4B);
    const pass4B =
      terminal4BEv.type === "session.execution.succeeded" &&
      (assistantText4B.includes("P0_4_DENIED_SEEN") ||
        /forbidden|denied|blocked|policy|reject/i.test(assistantText4B));

    // --- Sub-test 4C: Subagent child session permission escalation ---
    const run4C = async (sessionFor4C: SessionInfo, startIdx: number) => {
      await sendPrompt(
        sessionFor4C.id,
        "Delegate to a general subagent to run the shell command: echo P0_4_CHILD_OK",
      );

      const askedChildEv = await sse.waitFor(
        "4C child permission.asked",
        (ev) =>
          ev.type === "permission.asked" &&
          typeof getEventSessionId(ev) === "string" &&
          getEventSessionId(ev) !== sessionFor4C.id,
        startIdx,
        90_000,
      );
      const askedChild = askedChildEv.data as unknown as PermissionAskedData;
      const childSessionId = askedChild.sessionID;
      trackedSessions.add(childSessionId);

      const childGetRes = await apiRequest<{ data: SessionInfo }>(
        "GET",
        `/api/session/${encodeURIComponent(childSessionId)}`,
      );
      const childrenListRes = await apiRequest<{ data: SessionInfo[] }>(
        "GET",
        `/api/session?parentID=${encodeURIComponent(sessionFor4C.id)}`,
      );

      const replyStatusChild = await replyPermission(childSessionId, askedChild.id, "once");

      const repliedChildEv = await sse.waitFor(
        "4C child permission.replied",
        (ev) => ev.type === "permission.replied" && ev.data?.requestID === askedChild.id,
        startIdx,
      );
      const terminalChildEv = await sse.waitFor(
        "4C child session.execution terminal",
        (ev) =>
          (ev.type === "session.execution.succeeded" ||
            ev.type === "session.execution.failed" ||
            ev.type === "session.execution.interrupted") &&
          getEventSessionId(ev) === childSessionId,
        startIdx,
      );
      const terminalRootEv = await sse.waitFor(
        "4C root session.execution terminal",
        (ev) =>
          (ev.type === "session.execution.succeeded" ||
            ev.type === "session.execution.failed" ||
            ev.type === "session.execution.interrupted") &&
          getEventSessionId(ev) === sessionFor4C.id,
        startIdx,
      );

      const childMsgs = await getMessages(childSessionId);
      const rootMsgs = await getMessages(sessionFor4C.id);

      return {
        askedChildEv,
        askedChild,
        childSessionId,
        childInfo: childGetRes.data?.data,
        childrenViaList: childrenListRes.data?.data ?? [],
        replyStatusChild,
        repliedChildEv,
        terminalChildEv,
        terminalRootEv,
        childMsgs,
        rootMsgs,
      };
    };

    const idx4C = sse.count();
    let res4C: Awaited<ReturnType<typeof run4C>> | null = null;
    let error4C: string | null = null;
    try {
      res4C = await run4C(rootSession, idx4C);
    } catch (err) {
      error4C = err instanceof Error ? err.message : String(err);
      // Retry once with variant: "medium" if low variant did not delegate
      if (currentModel.variant !== "medium") {
        modelBumpedToMedium = true;
        currentModel = { ...baseModel, variant: "medium" };
        const mediumSession = await createSessionWithModel(cwd, currentModel, compiledPermissions);
        trackedSessions.add(mediumSession.id);
        const retryIdx = sse.count();
        res4C = await run4C(mediumSession, retryIdx);
        rootSession = mediumSession;
        error4C = null;
      }
    }

    const parentMatchesRoot = Boolean(
      res4C &&
        res4C.childInfo?.parentID === rootSession.id &&
        res4C.childrenViaList.some((c) => c.id === res4C?.childSessionId),
    );
    const pass4C = Boolean(
      res4C &&
        parentMatchesRoot &&
        res4C.terminalChildEv.type === "session.execution.succeeded" &&
        res4C.terminalRootEv.type === "session.execution.succeeded" &&
        (extractAssistantText(res4C.rootMsgs).includes("P0_4_CHILD_OK") ||
          extractAssistantText(res4C.childMsgs).includes("P0_4_CHILD_OK") ||
          JSON.stringify(extractToolParts(res4C.childMsgs)).includes("P0_4_CHILD_OK")),
    );

    const overallPass = pass4A && pass4B && pass4C;

    const rawLog = {
      probe: "P0-4",
      executedAt: new Date().toISOString(),
      modelUsed: currentModel,
      modelBumpedToMedium,
      compiledPermissions,
      rootSessionPermissions: rootSession.permissions,
      subtests: {
        "4A_once": {
          pass: pass4A,
          askedEvent: asked4AEv,
          replyStatus: replyStatus4A,
          repliedEvent: replied4AEv,
          terminalEvent: terminal4AEv,
          assistantText: assistantText4A,
          toolParts: toolParts4A,
        },
        "4B_reject": {
          pass: pass4B,
          askedEvent: asked4BEv,
          replyStatus: replyStatus4B,
          repliedEvent: replied4BEv,
          terminalEvent: terminal4BEv,
          assistantText: assistantText4B,
          toolParts: toolParts4B,
        },
        "4C_child_subagent": {
          pass: pass4C,
          error4C,
          parentMatchesRoot,
          askedEvent: res4C?.askedChildEv,
          childInfo: res4C?.childInfo,
          childrenViaListCount: res4C?.childrenViaList.length ?? 0,
          replyStatus: res4C?.replyStatusChild,
          repliedEvent: res4C?.repliedChildEv,
          terminalChildEvent: res4C?.terminalChildEv,
          terminalRootEvent: res4C?.terminalRootEv,
          rootAssistantText: res4C ? extractAssistantText(res4C.rootMsgs) : "",
          childAssistantText: res4C ? extractAssistantText(res4C.childMsgs) : "",
        },
      },
      allCapturedEvents: sse.slice(0),
    };
    writeRawRunLog("p0-04-permissions-raw.json", rawLog);

    const fixturePayload = anonymizer.scrub({
      probe: "P0-4",
      status: overallPass ? "PASS" : "FAIL",
      verifiedAt: new Date().toISOString(),
      model: currentModel,
      modelBumpedToMedium,
      compiledPermissions,
      sessionReturnedPermissions: rootSession.permissions ?? null,
      verdicts: {
        subtest4A_once: pass4A ? "PASS" : "FAIL",
        subtest4B_rejectWithMessage: pass4B ? "PASS" : "FAIL",
        subtest4C_childSubagentEscalation: pass4C ? "PASS" : "FAIL",
      },
      wireShapes: {
        permissionAskedRoot: asked4AEv,
        permissionRepliedOnce: replied4AEv,
        permissionReplyRequestOnce: { decision: "once" },
        permissionRepliedReject: replied4BEv,
        permissionReplyRequestReject: { decision: "reject", message: rejectReason },
        permissionAskedChild: res4C?.askedChildEv ?? null,
        permissionRepliedChild: res4C?.repliedChildEv ?? null,
        childSessionParentLink: res4C?.childInfo
          ? {
              id: res4C.childInfo.id,
              parentID: res4C.childInfo.parentID,
              agent: res4C.childInfo.agent,
              permissions: res4C.childInfo.permissions,
              matchesRootViaParentQuery: parentMatchesRoot,
            }
          : null,
      },
      observations: {
        assistantText4A,
        assistantText4B,
        rejectionSawMarker: assistantText4B.includes("P0_4_DENIED_SEEN"),
        rootTerminal4A: terminal4AEv.type,
        rootTerminal4B: terminal4BEv.type,
        childTerminal4C: res4C?.terminalChildEv.type ?? null,
        rootTerminal4C: res4C?.terminalRootEv.type ?? null,
        rootOutput4C: res4C ? extractAssistantText(res4C.rootMsgs) : "",
        childOutput4C: res4C ? extractAssistantText(res4C.childMsgs) : "",
      },
    });

    const fixturePath = writeSanitizedFixture("p0-04-permissions.json", fixturePayload);

    if (!overallPass) {
      console.error(
        `P0-4 FAIL: 4A=${pass4A}, 4B=${pass4B}, 4C=${pass4C} (fixture: ${fixturePath})`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-4 PASS: 4A(once)=${pass4A}, 4B(reject+msg)=${pass4B} (token=${assistantText4B.includes("P0_4_DENIED_SEEN")}), 4C(child->parentID)=${pass4C}, model=${currentModel.providerID}/${currentModel.id}#${currentModel.variant}; fixture=${fixturePath}`,
    );
  } finally {
    await sse.stop();
    await cleanupSessionTree(trackedSessions);
    await closeAgent();
  }
}

runProbe().catch((err) => {
  console.error("P0-4 ERROR:", err);
  process.exit(1);
});
