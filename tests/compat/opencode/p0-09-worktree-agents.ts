import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  REPO_ROOT,
  apiRequest,
  closeAgent,
  createArchivedSession,
  deleteSessionSafe,
  openSseStream,
  resolveTestModel,
  writeRawRunLog,
  writeSanitizedFixture,
} from "../lib/opencode-client.ts";

interface ProjectRecord {
  id: string;
  canonical: string;
  vcs?: string;
  name?: string;
  sandboxes?: string[];
}

interface ContextPart {
  index?: number;
  slot?: string;
  wire?: string;
  role?: string;
  category?: string;
  title?: string;
  chars?: number;
  tokens?: number;
  meta?: string;
  ref?: Record<string, unknown>;
  text?: string;
}

interface ContextRawData {
  sessionID?: string;
  throughSeq?: number;
  source?: string;
  measuredPrompt?: number;
  parts?: ContextPart[];
}

const CANARY_TOKEN = "P0_9_CANARY_AGENTS_MAIN";

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function summarizeCanaryParts(parts: ContextPart[]): {
  totalOccurrences: number;
  matchingParts: Array<{
    index?: number;
    slot?: string;
    role?: string;
    category?: string;
    title?: string;
    occurrences: number;
  }>;
} {
  let totalOccurrences = 0;
  const matchingParts: Array<{
    index?: number;
    slot?: string;
    role?: string;
    category?: string;
    title?: string;
    occurrences: number;
  }> = [];

  for (const part of parts) {
    if (typeof part.text !== "string") continue;
    const occ = countOccurrences(part.text, CANARY_TOKEN);
    if (occ > 0) {
      totalOccurrences += occ;
      matchingParts.push({
        index: part.index,
        slot: part.slot,
        role: part.role,
        category: part.category,
        title: part.title,
        occurrences: occ,
      });
    }
  }
  return { totalOccurrences, matchingParts };
}

function openSessionSettlementWatcher(
  sessionId: string,
  timeoutMs = 60_000,
): {
  connected: Promise<void>;
  settled: Promise<void>;
  close: () => void;
} {
  const controller = new AbortController();
  let isConnected = false;
  let isSettled = false;

  let resolveConnected!: () => void;
  let rejectConnected!: (err: unknown) => void;
  const connected = new Promise<void>((res, rej) => {
    resolveConnected = res;
    rejectConnected = rej;
  });

  let resolveSettled!: () => void;
  let rejectSettled!: (err: unknown) => void;
  const settled = new Promise<void>((res, rej) => {
    resolveSettled = res;
    rejectSettled = rej;
  });

  const timer = setTimeout(() => {
    const err = new Error(`Timed out waiting for session ${sessionId} to settle`);
    if (!isConnected) rejectConnected(err);
    if (!isSettled) rejectSettled(err);
    controller.abort();
  }, timeoutMs);

  (async () => {
    try {
      for await (const sse of openSseStream("/api/event", { signal: controller.signal })) {
        if (!sse.data) continue;
        let parsed: { type?: string; data?: { sessionID?: string } };
        try {
          parsed = JSON.parse(sse.data) as { type?: string; data?: { sessionID?: string } };
        } catch {
          continue;
        }
        if (parsed.type === "server.connected" && !isConnected) {
          isConnected = true;
          resolveConnected();
          continue;
        }
        if (
          parsed.data?.sessionID === sessionId &&
          (parsed.type === "session.execution.succeeded" ||
            parsed.type === "session.execution.failed" ||
            parsed.type === "session.execution.interrupted")
        ) {
          isSettled = true;
          clearTimeout(timer);
          controller.abort();
          resolveSettled();
          return;
        }
      }
      if (!isSettled) {
        throw new Error(`SSE stream ended before session ${sessionId} settled`);
      }
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted && isSettled) return;
      if (!isConnected) rejectConnected(err);
      if (!isSettled) rejectSettled(err);
    }
  })();

  return {
    connected,
    settled,
    close: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

async function runMinimalTurnAndInspectContext(
  directory: string,
  title: string,
  model: ReturnType<typeof resolveTestModel>,
): Promise<{
  sessionId: string;
  contextRaw: ContextRawData;
  summary: ReturnType<typeof summarizeCanaryParts>;
}> {
  const session = await createArchivedSession({
    title,
    directory,
    model,
    metadata: { probe: "P0-9" },
  });

  const watcher = openSessionSettlementWatcher(session.id);
  // Prevent unhandled rejection if POST /prompt throws before watcher.settled is awaited
  watcher.settled.catch(() => undefined);
  try {
    await watcher.connected;
    const promptRes = await apiRequest(
      "POST",
      `/api/session/${encodeURIComponent(session.id)}/prompt`,
      {
        directory,
        body: { text: "Reply with just OK." },
      },
    );
    if (promptRes.status < 200 || promptRes.status >= 300) {
      throw new Error(`POST /prompt failed (${promptRes.status}): ${promptRes.text}`);
    }
    await watcher.settled;
  } finally {
    watcher.close();
  }

  const ctxRes = await apiRequest<{ data?: ContextRawData }>(
    "GET",
    `/api/experimental/session/${encodeURIComponent(session.id)}/context/raw?includePrompt=true`,
    { directory },
  );
  if (ctxRes.status < 200 || ctxRes.status >= 300 || !ctxRes.data?.data) {
    throw new Error(`GET context/raw failed (${ctxRes.status}): ${ctxRes.text}`);
  }
  const contextRaw = ctxRes.data.data;
  const summary = summarizeCanaryParts(contextRaw.parts ?? []);
  return { sessionId: session.id, contextRaw, summary };
}

async function main(): Promise<void> {
  const model = resolveTestModel();
  const runTag = Date.now().toString(36);
  const repoParent = path.dirname(REPO_ROOT);
  const offloadDir = path.join(repoParent, `.${path.basename(REPO_ROOT)}.offload`);
  const fixtureRepo = path.join(offloadDir, `p0-9-fixture-repo-${runTag}`);
  const siblingName = `p0-9-sibling-${runTag}`;
  const siblingDir = path.join(offloadDir, siblingName);
  const nestedName = `p0-9-nested-${runTag}`;
  const nestedDir = path.join(fixtureRepo, ".ai", "worktrees", nestedName);

  const createdSessionIds: string[] = [];
  const createdWorktreeDirs: string[] = [];
  let resolvedProjectId: string | null = null;

  try {
    // Clean any stale leftover before starting
    fs.rmSync(offloadDir, { recursive: true, force: true });
    fs.mkdirSync(fixtureRepo, { recursive: true });

    // 1. Initialize disposable temp git repo with canary AGENTS.md
    execFileSync("git", ["init"], { cwd: fixtureRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Phase0 Probe"], { cwd: fixtureRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "phase0@localhost"], { cwd: fixtureRepo, stdio: "pipe" });
    fs.writeFileSync(
      path.join(fixtureRepo, "AGENTS.md"),
      `# Disposable P0-9 Canary\n${CANARY_TOKEN}\n`,
      "utf8",
    );
    execFileSync("git", ["add", "AGENTS.md"], { cwd: fixtureRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init p0-9 fixture"], { cwd: fixtureRepo, stdio: "pipe" });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixtureRepo, encoding: "utf8" }).trim();

    // 2. Touch fixtureRepo Location & resolve projectID via GET /api/project
    const vcsRes = await apiRequest(
      "GET",
      `/api/vcs/status?location[directory]=${encodeURIComponent(fixtureRepo)}`,
      { directory: fixtureRepo },
    );
    if (vcsRes.status < 200 || vcsRes.status >= 300) {
      throw new Error(`GET /api/vcs/status failed (${vcsRes.status}): ${vcsRes.text}`);
    }

    const projectsRes = await apiRequest<ProjectRecord[]>("GET", "/api/project");
    if (projectsRes.status < 200 || projectsRes.status >= 300 || !Array.isArray(projectsRes.data)) {
      throw new Error(`GET /api/project failed (${projectsRes.status}): ${projectsRes.text}`);
    }

    const realFixtureRepo = fs.realpathSync(fixtureRepo);
    const matchedProject = projectsRes.data.find(
      (p) => p.canonical === realFixtureRepo || p.canonical === fixtureRepo,
    );
    if (!matchedProject) {
      throw new Error(
        `Could not resolve projectID for ${realFixtureRepo} in GET /api/project (${projectsRes.data.length} projects)`,
      );
    }
    resolvedProjectId = matchedProject.id;

    // 3. Sibling worktree via POST /api/worktree
    // Note: POST /api/worktree treats `directory` as the parent container and creates `<directory>/<name>`
    // on detached HEAD (or `<directory>/<random-slug>` if `name` is omitted); `branch` requires an existing git ref.
    const siblingWtRes = await apiRequest<{ directory?: string }>("POST", "/api/worktree", {
      body: {
        projectID: resolvedProjectId,
        directory: offloadDir,
        name: siblingName,
      },
    });
    if (siblingWtRes.status < 200 || siblingWtRes.status >= 300) {
      throw new Error(`POST /api/worktree (sibling) failed (${siblingWtRes.status}): ${siblingWtRes.text}`);
    }
    const actualSiblingDir = siblingWtRes.data?.directory ?? siblingDir;
    createdWorktreeDirs.push(actualSiblingDir);
    const siblingBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: actualSiblingDir,
      encoding: "utf8",
    }).trim();

    const siblingResult = await runMinimalTurnAndInspectContext(
      actualSiblingDir,
      `p0-09-sibling-${Date.now()}`,
      model,
    );
    createdSessionIds.push(siblingResult.sessionId);

    // 4. Nested worktree comparison (<fixtureRepo>/.ai/worktrees/p0-9-nested)
    const nestedParentDir = path.dirname(nestedDir);
    fs.mkdirSync(nestedParentDir, { recursive: true });
    let nestedMethod = "POST /api/worktree";
    const nestedWtRes = await apiRequest<{ directory?: string }>("POST", "/api/worktree", {
      body: {
        projectID: resolvedProjectId,
        directory: nestedParentDir,
        name: nestedName,
      },
    });
    let actualNestedDir = nestedDir;
    if (nestedWtRes.status >= 200 && nestedWtRes.status < 300 && nestedWtRes.data?.directory) {
      actualNestedDir = nestedWtRes.data.directory;
    } else {
      nestedMethod = `git worktree add (fallback after HTTP ${nestedWtRes.status})`;
      execFileSync("git", ["worktree", "add", "-b", nestedName, nestedDir, headSha], {
        cwd: fixtureRepo,
        stdio: "pipe",
      });
    }
    createdWorktreeDirs.push(actualNestedDir);
    const nestedBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: actualNestedDir,
      encoding: "utf8",
    }).trim();

    const nestedResult = await runMinimalTurnAndInspectContext(
      actualNestedDir,
      `p0-09-nested-${Date.now()}`,
      model,
    );
    createdSessionIds.push(nestedResult.sessionId);

    const siblingCount = siblingResult.summary.totalOccurrences;
    const nestedCount = nestedResult.summary.totalOccurrences;
    const passed =
      Boolean(resolvedProjectId) &&
      path.resolve(actualSiblingDir) === path.resolve(siblingDir) &&
      siblingCount === 1 &&
      nestedCount === 2;

    writeRawRunLog("p0-09-worktree-agents.json", {
      probe: "P0-9",
      executedAt: new Date().toISOString(),
      model,
      project: matchedProject,
      siblingWtRes: siblingWtRes.data,
      nestedWtStatus: nestedWtRes.status,
      nestedMethod,
      siblingContextRaw: siblingResult.contextRaw,
      nestedContextRaw: nestedResult.contextRaw,
    });

    const fixture = {
      probe: "P0-9",
      status: passed ? "PASS" : "FAIL",
      executedAt: new Date().toISOString(),
      model,
      projectID: resolvedProjectId,
      worktreeApiSemantics: {
        directoryParamRole: "parent_container",
        nameParamRole: "leaf_dirname_detached_head",
        branchParamRequiresExistingRef: true,
      },
      siblingWorktree: {
        parentDirectory: offloadDir,
        expectedDirectory: siblingDir,
        returnedDirectory: actualSiblingDir,
        checkedOutBranch: siblingBranch,
        contextSource: siblingResult.contextRaw.source ?? null,
        canaryOccurrences: siblingCount,
        matchingParts: siblingResult.summary.matchingParts,
      },
      nestedWorktree: {
        method: nestedMethod,
        parentDirectory: nestedParentDir,
        expectedDirectory: nestedDir,
        returnedDirectory: actualNestedDir,
        checkedOutBranch: nestedBranch,
        contextSource: nestedResult.contextRaw.source ?? null,
        canaryOccurrences: nestedCount,
        matchingParts: nestedResult.summary.matchingParts,
      },
      checks: {
        projectIdResolved: Boolean(resolvedProjectId),
        siblingDirectoryHonored: path.resolve(actualSiblingDir) === path.resolve(siblingDir),
        siblingCanaryCountEquals1: siblingCount === 1,
        nestedCanaryCountEquals2: nestedCount === 2,
      },
    };
    const fixturePath = writeSanitizedFixture("p0-09-worktree-agents.json", fixture);

    if (!passed) {
      console.error(`P0-9 FAIL: sibling=${siblingCount}, nested=${nestedCount}, checks=${JSON.stringify(fixture.checks)}; fixture=${fixturePath}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `P0-9 PASS: projectID=${resolvedProjectId}, sibling AGENTS.md count=${siblingCount}, nested AGENTS.md count=${nestedCount}; fixture=${fixturePath}`,
    );
  } finally {
    for (const sid of createdSessionIds) {
      await deleteSessionSafe(sid);
    }
    if (resolvedProjectId) {
      for (const dir of createdWorktreeDirs) {
        await apiRequest("DELETE", "/api/worktree", {
          body: { projectID: resolvedProjectId, directory: dir, force: true },
        }).catch(() => undefined);
      }
    }
    if (fs.existsSync(fixtureRepo)) {
      for (const dir of createdWorktreeDirs) {
        try {
          execFileSync("git", ["worktree", "remove", "--force", dir], { cwd: fixtureRepo, stdio: "pipe" });
        } catch {
          // ignore if already removed
        }
      }
      try {
        execFileSync("git", ["worktree", "prune"], { cwd: fixtureRepo, stdio: "pipe" });
      } catch {
        // ignore
      }
    }
    fs.rmSync(offloadDir, { recursive: true, force: true });
    if (fs.existsSync(offloadDir)) {
      console.error(`P0-9 CLEANUP WARNING: ${offloadDir} still exists!`);
    }
    await closeAgent();
  }
}

main().catch((err) => {
  console.error("P0-9 ERROR:", err);
  process.exit(1);
});
