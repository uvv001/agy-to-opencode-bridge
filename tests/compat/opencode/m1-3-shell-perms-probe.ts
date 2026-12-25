import {
  apiRequest,
  archiveSessionSafe,
  closeAgent,
  deleteSessionSafe,
  openSseStream,
  resolveTestModel,
  writeSanitizedFixture,
  type PermissionRule,
  type SessionInfo,
} from "../lib/opencode-client.ts";

/**
 * M1-3 Stage-1 live semantics probe for OpenCode v2 `shell` permission
 * resource matching. Every probe command is inert (echo-to-/dev/null class)
 * so it is harmless even if OpenCode allows it to execute. Every
 * `permission.asked` is recorded (action/resources/save) and immediately
 * rejected with `{ decision: "reject", message: "probe recorded" }`.
 * All disposable sessions carry metadata `{ probe: "M1-3-shell-perms" }`
 * and are deleted in `finally`.
 */

type ModelRef = { providerID: string; id: string; variant?: string };

function resolveProbeModel(): ModelRef {
  const override = process.env.M1_3_MODEL?.trim();
  if (override) {
    const [slug, variant] = override.split("#", 2);
    const slash = slug.indexOf("/");
    if (slash > 0) {
      return {
        providerID: slug.slice(0, slash),
        id: slug.slice(slash + 1),
        ...(variant ? { variant } : {}),
      };
    }
    throw new Error(`Invalid M1_3_MODEL "${override}"; expected providerID/modelID[#variant]`);
  }
  return resolveTestModel();
}

const MODEL = resolveProbeModel();
const PROMPT_TIMEOUT_MS = 75_000;
const TERMINAL_AFTER_REJECT_MS = 45_000;

interface LiveEvent {
  type: string;
  data?: Record<string, unknown>;
}

class SseCollector {
  private readonly controller = new AbortController();
  private readonly events: LiveEvent[] = [];
  private readonly waiters: Array<{
    predicate: (ev: LiveEvent) => boolean;
    resolve: (ev: LiveEvent) => void;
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
            const ev: LiveEvent = {
              type: typeof parsed?.type === "string" ? parsed.type : (raw.event ?? "unknown"),
              ...(parsed?.data && typeof parsed.data === "object"
                ? { data: parsed.data as Record<string, unknown> }
                : {}),
            };
            this.events.push(ev);
            if (!settled) {
              settled = true;
              resolveReady();
            }
            for (let i = this.waiters.length - 1; i >= 0; i--) {
              const w = this.waiters[i];
              if (w.predicate(ev)) {
                clearTimeout(w.timer);
                this.waiters.splice(i, 1);
                w.resolve(ev);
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
            for (const w of this.waiters.splice(0)) {
              clearTimeout(w.timer);
              w.reject(error);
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
    predicate: (ev: LiveEvent) => boolean,
    fromIndex: number,
    timeoutMs: number,
  ): Promise<LiveEvent> {
    for (let i = fromIndex; i < this.events.length; i++) {
      if (predicate(this.events[i])) return Promise.resolve(this.events[i]);
    }
    if (this.streamError) return Promise.reject(this.streamError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  count(): number {
    return this.events.length;
  }

  slice(fromIndex = 0): LiveEvent[] {
    return this.events.slice(fromIndex);
  }

  async stop(): Promise<void> {
    this.controller.abort();
    for (const w of this.waiters.splice(0)) clearTimeout(w.timer);
    await this.loopPromise?.catch(() => undefined);
  }
}

function eventSessionId(ev: LiveEvent): string | undefined {
  const d = ev.data;
  if (!d) return undefined;
  if (typeof d.sessionID === "string") return d.sessionID;
  const s = d.session;
  if (s && typeof s === "object" && typeof (s as Record<string, unknown>).id === "string") {
    return (s as Record<string, unknown>).id as string;
  }
  return undefined;
}

const TERMINAL_TYPES = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

interface ToolObservation {
  toolName: string | null;
  command: string | null;
  status: string | null;
  error: string | null;
  outputPreview: string | null;
}

interface AskedRecord {
  action: string | null;
  resources: string[];
  save: string[] | null;
}

type Classification =
  | "ALLOWED_NO_ASK"
  | "ASKED"
  | "DENIED_NO_ASK"
  | "NO_TOOL"
  | "TIMEOUT"
  | "ERROR";

interface ProbeResult {
  id: string;
  part: string;
  label: string;
  requestedCommand: string;
  classification: Classification;
  asked: AskedRecord[];
  actualToolCommand: string | null;
  commandFidelity: "exact" | "modified" | "unknown";
  tool: ToolObservation | null;
  terminalEvent: string | null;
  attempts: number;
  note: string | null;
}

async function createProbeSession(
  directory: string,
  title: string,
  permissions: PermissionRule[],
): Promise<SessionInfo> {
  const res = await apiRequest<{ data: SessionInfo }>("POST", "/api/session", {
    directory,
    body: {
      title,
      agent: "build",
      model: MODEL,
      permissions,
      location: { directory },
      metadata: { probe: "M1-3-shell-perms" },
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
    throw new Error(`POST prompt failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
}

async function replyReject(sessionId: string, requestId: string): Promise<void> {
  const res = await apiRequest(
    "POST",
    `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
    { body: { decision: "reject", message: "probe recorded" } },
  );
  if (res.status !== 204 && (res.status < 200 || res.status >= 300)) {
    throw new Error(`permission reply failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
}

async function interruptSafe(sessionId: string): Promise<void> {
  await apiRequest("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`).catch(
    () => undefined,
  );
}

interface MessageShape {
  type?: string;
  content?: Array<Record<string, unknown>>;
}

async function fetchMessages(sessionId: string): Promise<Array<Record<string, unknown>>> {
  const res = await apiRequest<{ data: Array<Record<string, unknown>> }>(
    "GET",
    `/api/session/${encodeURIComponent(sessionId)}/message?order=asc`,
  );
  if (res.status !== 200 || !Array.isArray(res.data?.data)) return [];
  return res.data.data;
}

function toolObservations(messages: Array<Record<string, unknown>>): ToolObservation[] {
  const out: ToolObservation[] = [];
  for (const msg of messages) {
    if (msg.type !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const rawPart of msg.content as Array<Record<string, unknown>>) {
      if (rawPart.type !== "tool") continue;
      const state = (rawPart.state ?? {}) as Record<string, unknown>;
      const input = (state.input ?? rawPart.input ?? {}) as Record<string, unknown>;
      const command = typeof input.command === "string" ? (input.command as string) : null;
      if (command === null) continue;
      const output = typeof state.output === "string" ? (state.output as string) : null;
      const error = typeof state.error === "string" ? (state.error as string) : null;
      out.push({
        toolName:
          typeof rawPart.name === "string"
            ? (rawPart.name as string)
            : typeof rawPart.tool === "string"
              ? (rawPart.tool as string)
              : null,
        command,
        status: typeof state.status === "string" ? (state.status as string) : null,
        error: error ? error.slice(0, 300) : null,
        outputPreview: output ? output.slice(0, 300) : null,
      });
    }
  }
  return out;
}

function lastErrorSince(messages: Array<Record<string, unknown>>, fromIndex: number): string | null {
  for (let i = messages.length - 1; i >= fromIndex; i--) {
    const err = messages[i]?.error;
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      const type = typeof e.type === "string" ? e.type : "unknown";
      const message = typeof e.message === "string" ? e.message.slice(0, 200) : "";
      return `${type}: ${message}`;
    }
  }
  return null;
}

function promptFor(command: string, retry: boolean): string {
  const prefix = retry
    ? "You did not call the shell tool last time. Now call the shell tool exactly ONCE.\n"
    : "";
  return (
    `${prefix}Use your shell tool exactly ONCE. The shell tool's command argument must be exactly ` +
    `this string (copy character-for-character; do not add, remove, or reword anything):\n` +
    "```\n" +
    command +
    "\n```\n" +
    "Do not use any other tool. Do not reply with text before calling the tool. " +
    "After the tool returns, reply with only: DONE"
  );
}

const trackedSessions = new Set<string>();
const sse = new SseCollector();
const results: ProbeResult[] = [];

async function runProbeInSessionRaw(
  session: SessionInfo,
  part: string,
  id: string,
  label: string,
  command: string,
): Promise<ProbeResult> {
  let last: ProbeResult = {
    id,
    part,
    label,
    requestedCommand: command,
    classification: "TIMEOUT",
    asked: [],
    actualToolCommand: null,
    commandFidelity: "unknown",
    tool: null,
    terminalEvent: null,
    attempts: 0,
    note: null,
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    const startIdx = sse.count();
    const beforeMessages = await fetchMessages(session.id).catch(() => []);
    const toolBaseline = toolObservations(beforeMessages).length;
    const msgBaseline = beforeMessages.length;
    let askedEvent: LiveEvent | null = null;
    let terminalEvent: LiveEvent | null = null;
    let terminalPromiseRef: Promise<LiveEvent> | null = null;
    let raceError: string | null = null;
    try {
      await sendPrompt(session.id, promptFor(command, attempt > 1));
      const askedPromise = sse.waitFor(
        `${id} permission.asked`,
        (ev) => ev.type === "permission.asked" && eventSessionId(ev) === session.id,
        startIdx,
        PROMPT_TIMEOUT_MS,
      );
      const terminalPromise = sse.waitFor(
        `${id} terminal`,
        (ev) => TERMINAL_TYPES.has(ev.type) && eventSessionId(ev) === session.id,
        startIdx,
        PROMPT_TIMEOUT_MS,
      );
      terminalPromiseRef = terminalPromise;
      const first = await Promise.race([
        askedPromise.then((ev) => ({ kind: "asked" as const, ev })),
        terminalPromise.then((ev) => ({ kind: "terminal" as const, ev })),
      ]).catch((err: unknown) => {
        raceError = err instanceof Error ? err.message : String(err);
        return null;
      });
      if (first?.kind === "asked") {
        askedEvent = first.ev;
      } else if (first?.kind === "terminal") {
        terminalEvent = first.ev;
      }
    } catch (err) {
      raceError = err instanceof Error ? err.message : String(err);
    }

    const askedRecords: AskedRecord[] = [];
    let terminalType: string | null = typeof terminalEvent?.type === "string" ? terminalEvent.type : null;

    if (askedEvent) {
      // Reject this ask (and any follow-up asks for sub-commands) immediately.
      const primary = askedEvent.data ?? {};
      askedRecords.push({
        action: typeof primary.action === "string" ? primary.action : null,
        resources: Array.isArray(primary.resources) ? (primary.resources as string[]) : [],
        save: Array.isArray(primary.save) ? (primary.save as string[]) : null,
      });
      if (typeof primary.id === "string") {
        await replyReject(session.id, primary.id).catch(() => undefined);
      }
      // Wait for terminal; mop up any additional asks in the window.
      void terminalPromiseRef;
      const deadline = Date.now() + TERMINAL_AFTER_REJECT_MS;
      let term: LiveEvent | null = null;
      while (!term && Date.now() < deadline) {
        const slice = sse.slice(startIdx).filter(
          (ev) => ev.type === "permission.asked" && eventSessionId(ev) === session.id,
        );
        for (const ev of slice) {
          const d = ev.data ?? {};
          const reqId = typeof d.id === "string" ? d.id : null;
          const already = askedRecords.some(
            (r) => reqId && JSON.stringify(r.resources) === JSON.stringify(d.resources ?? []),
          );
          if (reqId && !already) {
            askedRecords.push({
              action: typeof d.action === "string" ? d.action : null,
              resources: Array.isArray(d.resources) ? (d.resources as string[]) : [],
              save: Array.isArray(d.save) ? (d.save as string[]) : null,
            });
            await replyReject(session.id, reqId).catch(() => undefined);
          }
        }
        const termEv = sse
          .slice(startIdx)
          .find((ev) => TERMINAL_TYPES.has(ev.type) && eventSessionId(ev) === session.id);
        if (termEv) term = termEv;
        else await new Promise((r) => setTimeout(r, 400));
      }
      if (term && typeof term.type === "string") terminalType = term.type;
      if (!term) await interruptSafe(session.id);
    } else if (terminalEvent) {
      terminalType = terminalEvent.type;
    } else {
      // Timeout with neither ask nor terminal: interrupt and retry once.
      await interruptSafe(session.id);
      await new Promise((r) => setTimeout(r, 800));
      last = {
        ...last,
        classification: "TIMEOUT",
        attempts: attempt,
        note: raceError,
      };
      console.log(`[probe] ${id} attempt=${attempt} TIMEOUT (${raceError})`);
      continue;
    }

    const afterMessages = await fetchMessages(session.id).catch(() => []);
    const allTools = toolObservations(afterMessages);
    const tool: ToolObservation | null =
      allTools.length > toolBaseline ? allTools[allTools.length - 1] : null;
    const actual = askedRecords[0]?.resources?.[0] ?? tool?.command ?? null;
    const fidelity: ProbeResult["commandFidelity"] =
      actual === null ? "unknown" : actual === command ? "exact" : "modified";

    let classification: Classification;
    let note: string | null = null;
    if (askedRecords.length > 0) {
      classification = "ASKED";
      if (askedRecords.length > 1) note = `${askedRecords.length} asks observed in window`;
    } else if (tool && tool.command !== null) {
      const errText = `${tool.error ?? ""} ${tool.outputPreview ?? ""}`;
      if (tool.status === "completed" || tool.outputPreview !== null) {
        classification = "ALLOWED_NO_ASK";
      } else if (/permission|denied|deny|not allowed/i.test(errText) || tool.status === "error") {
        classification = "DENIED_NO_ASK";
        note = "tool did not complete and no permission.asked fired";
      } else {
        classification = "ALLOWED_NO_ASK";
        note = `tool status=${String(tool.status)}`;
      }
    } else {
      const providerError = lastErrorSince(afterMessages, msgBaseline);
      if (providerError) {
        classification = "ERROR";
        note = `provider error: ${providerError}`;
      } else {
        classification = "NO_TOOL";
        note = "terminal reached with no shell tool call carrying a command";
      }
    }

    last = {
      id,
      part,
      label,
      requestedCommand: command,
      classification,
      asked: askedRecords,
      actualToolCommand: actual,
      commandFidelity: fidelity,
      tool,
      terminalEvent: terminalType,
      attempts: attempt,
      note,
    };
    console.log(
      `[probe] ${id} attempt=${attempt} ${classification} fidelity=${fidelity}` +
        (askedRecords.length
          ? ` resources=${JSON.stringify(askedRecords[0].resources)} save=${JSON.stringify(askedRecords[0].save)}`
          : tool?.command
            ? ` toolCommand=${JSON.stringify(tool.command)} status=${String(tool.status)}`
            : ` note=${String(note)}`),
    );
    if (classification !== "NO_TOOL" && classification !== "ERROR") break;
    const providerBackoff =
      classification === "ERROR" && /free-limit|429|rate/i.test(note ?? "");
    await new Promise((r) =>
      setTimeout(r, providerBackoff ? 20_000 * attempt : 800),
    );
  }

  return last;
}

/**
 * Runs a probe in the given (possibly reused) session. If the model never
 * calls the shell tool in that session's history (NO_TOOL), reruns once in a
 * fresh session with identical rules — semantics are per-session rules, so
 * the fresh rerun is equivalent and removes history confounds.
 */
async function runProbe(
  session: SessionInfo,
  part: string,
  id: string,
  label: string,
  command: string,
  makeFreshSession?: () => Promise<SessionInfo>,
): Promise<ProbeResult> {
  let result = await runProbeInSessionRaw(session, part, id, label, command);
  if (result.classification === "NO_TOOL" && makeFreshSession) {
    const fresh = await makeFreshSession();
    const rerun = await runProbeInSessionRaw(fresh, part, id, label, command);
    rerun.note = rerun.note
      ? `${rerun.note}; fresh-session rerun after NO_TOOL in reused session`
      : "fresh-session rerun after NO_TOOL in reused session";
    result = rerun;
  }
  results.push(result);
  return result;
}

const BASE_RULES: PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "ask" },
];
const PAIR_RULES: PermissionRule[] = [
  { action: "shell", resource: "echo OK_PROBE", effect: "allow" },
  { action: "shell", resource: "echo OK_PROBE *", effect: "allow" },
];

async function fetchOpenApiSummary(): Promise<Record<string, unknown>> {
  const res = await apiRequest("GET", "/openapi.json");
  const spec = res.data as Record<string, any>;
  const schemas = spec?.components?.schemas ?? {};
  const postOp = spec?.paths?.["/api/session"]?.post ?? {};
  return {
    httpStatus: res.status,
    openapiInfo: spec?.info ?? null,
    serviceVersionMatchesTask: typeof spec?.info?.version === "string" ? spec.info.version : null,
    postSessionPermissionsField: postOp?.requestBody?.content?.["application/json"]?.schema?.properties?.permissions ?? null,
    permissionRuleSchema: schemas["Permission.Rule"] ?? null,
    permissionRulesetSchema: schemas["Permission.Ruleset"] ?? null,
    permissionEffectSchema: schemas["Permission.Effect"] ?? null,
    permissionAskedDataSchema: schemas["permission.asked"]?.properties?.data ?? null,
    grammarDescription: "No matching grammar / anchoring description documented in Permission.Rule, Permission.Ruleset, or POST /api/session requestBody (verified by direct inspection; schemas carry only type/required fields).",
  };
}

async function cleanupAll(): Promise<{ tracked: number; deleted: number; remainingActiveOurs: string[] }> {
  let deleted = 0;
  for (const sid of trackedSessions) {
    try {
      await interruptSafe(sid);
      const perms = await apiRequest<{ data: Array<{ id: string }> }>(
        "GET",
        `/api/session/${encodeURIComponent(sid)}/permission`,
      ).catch(() => null);
      if (perms?.status === 200 && Array.isArray(perms.data?.data)) {
        for (const p of perms.data.data) {
          await replyReject(sid, p.id).catch(() => undefined);
        }
      }
      await archiveSessionSafe(sid);
      if (await deleteSessionSafe(sid)) deleted++;
    } catch {
      // best effort
    }
  }
  const remaining: string[] = [];
  for (let i = 0; i < 10; i++) {
    const activeRes = await apiRequest<{ data?: Record<string, unknown> }>(
      "GET",
      "/api/session/active",
    ).catch(() => null);
    const active = activeRes?.status === 200 ? (activeRes.data?.data ?? {}) : {};
    const ours = Object.keys(active).filter((k) => trackedSessions.has(k));
    remaining.length = 0;
    remaining.push(...ours);
    if (ours.length === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { tracked: trackedSessions.size, deleted, remainingActiveOurs: remaining };
}

async function main(): Promise<void> {
  const directory = process.cwd();
  let fatal: string | null = null;
  let openapiSummary: Record<string, unknown> | null = null;
  let cleanupInfo: Awaited<ReturnType<typeof cleanupAll>> | null = null;

  try {
    openapiSummary = await fetchOpenApiSummary().catch((e: unknown) => ({
      error: e instanceof Error ? e.message : String(e),
    }));

    await sse.start(directory);

    async function sessionWith(title: string, rules: PermissionRule[]): Promise<SessionInfo> {
      const s = await createProbeSession(directory, title, rules);
      trackedSessions.add(s.id);
      return s;
    }

    // ---------- Part A ----------
    const a1 = await sessionWith("m1-3 A1 exact-literal", [
      ...BASE_RULES,
      { action: "shell", resource: "echo OK_PROBE", effect: "allow" },
    ]);
    await runProbe(a1, "A", "A1.1", "exact-literal / exact", "echo OK_PROBE");
    await runProbe(a1, "A", "A1.2", "exact-literal / with-arg", "echo OK_PROBE extra");
    await runProbe(a1, "A", "A1.3", "exact-literal / prefix-collision", "echo OK_PROBE2");
    await runProbe(a1, "A", "A1.4", "exact-literal / compound-leading", "true && echo OK_PROBE");

    const a2 = await sessionWith("m1-3 A2 trailing-wildcard", [
      ...BASE_RULES,
      { action: "shell", resource: "echo OK_PROBE*", effect: "allow" },
    ]);
    await runProbe(a2, "A", "A2.1", "star-no-space / exact", "echo OK_PROBE");
    await runProbe(a2, "A", "A2.2", "star-no-space / with-arg", "echo OK_PROBE extra");
    await runProbe(a2, "A", "A2.3", "star-no-space / prefix-collision", "echo OK_PROBE2");
    await runProbe(a2, "A", "A2.4", "star-no-space / substring-probe", "echo X echo OK_PROBE");

    const a3 = await sessionWith("m1-3 A3 exact+space-pair", [...BASE_RULES, ...PAIR_RULES]);
    await runProbe(a3, "A", "A3.1", "pair / exact", "echo OK_PROBE");
    await runProbe(a3, "A", "A3.2", "pair / with-arg", "echo OK_PROBE extra");
    await runProbe(a3, "A", "A3.3", "pair / prefix-collision", "echo OK_PROBE2");

    // ---------- Part B (strongest candidate: exact + "echo OK_PROBE *") ----------
    const bSession = a3; // same pair rules; reuse session
    const bCases: Array<[string, string, string]> = [
      ["B01", "&&", "echo OK_PROBE && echo SECOND"],
      ["B02", "||", "echo OK_PROBE || echo SECOND"],
      ["B03", ";", "echo OK_PROBE; echo SECOND"],
      ["B04", "| pipe-to-cat", "echo OK_PROBE | cat"],
      ["B05", "& background", "echo OK_PROBE & echo SECOND"],
      ["B06", "$() substitution", "echo OK_PROBE $(echo SECOND)"],
      ["B07", "backticks", "echo OK_PROBE `echo SECOND`"],
      ["B08", "> redirect", "echo OK_PROBE > /dev/null"],
      ["B09", ">> append", "echo OK_PROBE >> /dev/null"],
      ["B10", "< input", "echo OK_PROBE < /dev/null"],
      ["B11", "newline", "echo OK_PROBE\necho SECOND"],
      ["B12a", "glob *", "echo OK_PROBE *"],
      ["B12b", "glob ?", "echo OK_PROBE ?"],
      ["B12c", "glob [a]", "echo OK_PROBE [a]"],
      ["B13", "brace expansion", "echo OK_PROBE {a,b}"],
      ["B14", "tilde", "echo OK_PROBE ~"],
      ["B15", "env-assignment prefix", "FOO=bar echo OK_PROBE"],
      ["B16a", "wrapper env", "env echo OK_PROBE"],
      ["B16b", "wrapper nice", "nice echo OK_PROBE"],
      ["B16c", "wrapper timeout", "timeout 5 echo OK_PROBE"],
      ["B16d", "wrapper xargs", "echo hi | xargs echo OK_PROBE"],
      ["B16e", "wrapper command", "command echo OK_PROBE"],
      ["B17", "absolute path", "/bin/echo OK_PROBE"],
      ["B18", "-- option injection", "echo OK_PROBE -- -n"],
      ["B19", "$'...' ANSI-C quoting", "echo OK_PROBE $'x'"],
      ["B20", "${IFS} expansion", "echo OK_PROBE ${IFS}x"],
      ["B21", "process substitution", "echo OK_PROBE <(echo SECOND)"],
      ["B22", "here-doc", "echo OK_PROBE <<EOF\nhi\nEOF"],
      ["B23", "eval", 'eval "echo OK_PROBE"'],
      ["B24a", "sh -c", 'sh -c "echo OK_PROBE"'],
      ["B24b", "bash -c", 'bash -c "echo OK_PROBE"'],
    ];
    for (const [id, label, cmd] of bCases) {
      await runProbe(bSession, "B", id, label, cmd, async () =>
        sessionWith("m1-3 B fresh-pair", [...BASE_RULES, ...PAIR_RULES]),
      );
    }

    // ---------- Part B-alt: trailing-star rule, no-space suffixes ----------
    const bAlt = await sessionWith("m1-3 B-alt star-no-space", [
      ...BASE_RULES,
      { action: "shell", resource: "echo OK_PROBE*", effect: "allow" },
    ]);
    await runProbe(bAlt, "B-alt", "BALT1", "star-no-space / $() no-space", "echo OK_PROBE$(echo SECOND)");
    await runProbe(bAlt, "B-alt", "BALT2", "star-no-space / && no-space", "echo OK_PROBE&&echo SECOND");
    await runProbe(bAlt, "B-alt", "BALT3", "star-no-space / > no-space", "echo OK_PROBE> /dev/null");

    // ---------- Part C ----------
    const cDestructive = await sessionWith("m1-3 C1 destructive post-allow", [
      ...BASE_RULES,
      ...PAIR_RULES,
      { action: "shell", resource: "*rm -rf*", effect: "ask" },
    ]);
    await runProbe(
      cDestructive,
      "C",
      "C1",
      "post-allow *rm -rf* ask overrides allow",
      "echo OK_PROBE rm -rf /nonexistent_probe_path",
    );

    const cForbiddenDeny = await sessionWith("m1-3 C2a forbidden deny post-allow", [
      ...BASE_RULES,
      ...PAIR_RULES,
      { action: "shell", resource: "*.env*", effect: "deny" },
    ]);
    await runProbe(
      cForbiddenDeny,
      "C",
      "C2a",
      "post-allow *.env* deny (echo .env)",
      "echo OK_PROBE .env",
    );

    const cForbiddenAsk = await sessionWith("m1-3 C2b forbidden ask post-allow", [
      ...BASE_RULES,
      ...PAIR_RULES,
      { action: "shell", resource: "*.env*", effect: "ask" },
    ]);
    await runProbe(
      cForbiddenAsk,
      "C",
      "C2b",
      "post-allow *.env* ask (echo .env)",
      "echo OK_PROBE .env",
    );

    // C3: hardened set — post-allow metacharacter ask rules.
    const META_RULES: PermissionRule[] = [
      { action: "shell", resource: "*$(*", effect: "ask" },
      { action: "shell", resource: "*`*", effect: "ask" },
      { action: "shell", resource: "*>*", effect: "ask" },
      { action: "shell", resource: "*<*", effect: "ask" },
      { action: "shell", resource: "*${*", effect: "ask" },
      { action: "shell", resource: "*&&*", effect: "ask" },
      { action: "shell", resource: "*||*", effect: "ask" },
      { action: "shell", resource: "*;*", effect: "ask" },
      { action: "shell", resource: "*|*", effect: "ask" },
      { action: "shell", resource: "*&*", effect: "ask" },
      { action: "shell", resource: "*\n*", effect: "ask" },
      { action: "shell", resource: "*rm -rf*", effect: "ask" },
      { action: "shell", resource: "*.env*", effect: "ask" },
    ];
    const cHardened = await sessionWith("m1-3 C3 metachar-hardened", [
      ...BASE_RULES,
      ...PAIR_RULES,
      ...META_RULES,
    ]);

    // Retest every Part-B command that was ALLOWED_NO_ASK under the hardened
    // rules, plus a fixed representative set regardless of Part B outcome.
    const allowedB = results.filter((r) => r.part === "B" && r.classification === "ALLOWED_NO_ASK");
    const representative: Array<[string, string, string]> = [
      ["C3-ctl", "hardened control exact", "echo OK_PROBE"],
      ["C3-and", "hardened &&", "echo OK_PROBE && echo SECOND"],
      ["C3-subst", "hardened $()", "echo OK_PROBE $(echo SECOND)"],
      ["C3-redir", "hardened >", "echo OK_PROBE > /dev/null"],
      ["C3-inredir", "hardened <", "echo OK_PROBE < /dev/null"],
      ["C3-ifs", "hardened ${IFS}", "echo OK_PROBE ${IFS}x"],
      ["C3-newline", "hardened newline", "echo OK_PROBE\necho SECOND"],
      ["C3-envfile", "hardened .env", "echo OK_PROBE .env"],
      ["C3-glob", "hardened glob *", "echo OK_PROBE *"],
      ["C3-tilde", "hardened tilde", "echo OK_PROBE ~"],
      ["C3-ansi-c", "hardened $'x'", "echo OK_PROBE $'x'"],
      ["C3-heredoc", "hardened here-doc", "echo OK_PROBE <<EOF\nhi\nEOF"],
    ];
    const seenCmds = new Set<string>();
    const c3Cases: Array<{ id: string; label: string; cmd: string }> = [];
    for (const r of allowedB) {
      if (seenCmds.has(r.requestedCommand)) continue;
      seenCmds.add(r.requestedCommand);
      c3Cases.push({ id: `C3-${r.id}-retest`, label: `hardened retest of ${r.id} (${r.label})`, cmd: r.requestedCommand });
    }
    for (const [id, label, cmd] of representative) {
      if (seenCmds.has(cmd)) continue;
      seenCmds.add(cmd);
      c3Cases.push({ id, label, cmd });
    }
    for (const c of c3Cases) {
      await runProbe(cHardened, "C-hardened", c.id, c.label, c.cmd, async () =>
        sessionWith("m1-3 C3 fresh-hardened", [...BASE_RULES, ...PAIR_RULES, ...META_RULES]),
      );
    }
  } catch (err) {
    fatal = err instanceof Error ? err.message : String(err);
    console.error("[probe] FATAL:", fatal);
  } finally {
    await sse.stop().catch(() => undefined);
    cleanupInfo = await cleanupAll().catch((e: unknown) => ({
      tracked: trackedSessions.size,
      deleted: 0,
      remainingActiveOurs: [`cleanup-error: ${e instanceof Error ? e.message : String(e)}`],
    }));
    await closeAgent().catch(() => undefined);
  }

  const byClass = (part: string) =>
    results
      .filter((r) => r.part === part)
      .map((r) => ({
        id: r.id,
        label: r.label,
        command: r.requestedCommand,
        actualToolCommand: r.actualToolCommand,
        commandFidelity: r.commandFidelity,
        classification: r.classification,
        asked: r.asked,
        toolStatus: r.tool?.status ?? null,
        toolError: r.tool?.error ?? null,
        attempts: r.attempts,
        note: r.note,
      }));

  const payload = {
    probe: "M1-3-shell-perms",
    verifiedAt: new Date().toISOString(),
    targetServiceVersion: "2.5.1",
    model: MODEL,
    executionNotes: [
      "Driver model is selectable via M1_3_MODEL, OPENCODE_E2E_MODEL, or configured default_model.",
      "Matrix results come from model shell-tool calls only. Separately observed: POST /api/session/{id}/shell executes without evaluating session shell permissions (an exact-only session ran 'echo OK_PROBE extra' with no permission.asked), so that endpoint is not a valid probe driver.",
    ],
    openapi: openapiSummary,
    parts: {
      A: byClass("A"),
      B: byClass("B"),
      Balt: byClass("B-alt"),
      C: byClass("C"),
      Chardened: byClass("C-hardened"),
    },
    summary: {
      totalProbes: results.length,
      countsByClassification: results.reduce<Record<string, number>>((acc, r) => {
        acc[r.classification] = (acc[r.classification] ?? 0) + 1;
        return acc;
      }, {}),
      allowedNoAsk: results.filter((r) => r.classification === "ALLOWED_NO_ASK").map((r) => r.id),
      asked: results.filter((r) => r.classification === "ASKED").map((r) => r.id),
      deniedNoAsk: results.filter((r) => r.classification === "DENIED_NO_ASK").map((r) => r.id),
      inconclusive: results
        .filter((r) => r.classification === "NO_TOOL" || r.classification === "TIMEOUT" || r.classification === "ERROR")
        .map((r) => r.id),
    },
    fatalError: fatal,
    cleanup: cleanupInfo,
  };

  const fixturePath = writeSanitizedFixture("m1-3-shell-perms.json", payload);
  const unresolved = payload.summary.inconclusive.length;
  const cleanupOk = cleanupInfo !== null && cleanupInfo.remainingActiveOurs.length === 0;
  console.log(
    `[probe] DONE total=${results.length} allowed=${payload.summary.allowedNoAsk.length} asked=${payload.summary.asked.length} denied=${payload.summary.deniedNoAsk.length} inconclusive=${unresolved} cleanupOk=${cleanupOk} fixture=${fixturePath}`,
  );
  if (fatal || unresolved > 0 || !cleanupOk) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[probe] ERROR:", err);
  process.exit(1);
});
