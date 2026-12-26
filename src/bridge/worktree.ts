import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { redactSecrets, scrubbedEnv } from "./env.ts";

const execFile = promisify(execFileCb);

export interface WorktreeInfo {
  repoRoot: string;
  worktreeDir: string;
  branch: string;
  baseSha: string;
}

export interface WorktreeDiffSnapshot {
  baseSha: string;
  headSha: string;
  diffStat: string;
  changedFiles: string[];
  patchPath: string;
  committed: boolean;
}

export const DELTA_MAX_LINES = 40;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const DELTA_GIT_TIMEOUT_MS = 15_000;

function sanitizeDeltaLine(line: string): string {
  return line.replace(/[\r\n]+/g, " ").trimEnd();
}

export interface WorkspaceDelta {
  currentSha: string;
  previousSha?: string;
  baseSha?: string;
  text: string;
  lines: number;
  truncated: boolean;
  changed: boolean;
}

export function assertSafeTaskId(taskId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(taskId) || taskId.includes("..")) {
    throw new Error(`Unsafe task_id "${taskId}"`);
  }
}

/** Expected offload root for a repo: `<repo-parent>/.<repo-name>.offload`. */
export function expectedOffloadRoot(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.offload`);
}

/** Strictly derived sibling worktree path: `<repo-parent>/.<repo-name>.offload/<taskId>`. */
export function expectedWorktreeDir(repoRoot: string, taskId: string): string {
  assertSafeTaskId(taskId);
  return path.join(expectedOffloadRoot(repoRoot), taskId);
}

/** Strictly derived branch name for a task: `agent/<taskId>`. */
export function expectedBranch(taskId: string): string {
  assertSafeTaskId(taskId);
  return `agent/${taskId}`;
}

/**
 * Walks EVERY existing component of `<artifactRoot>/.ai/opencode-offload/tasks/<taskId>`
 * (plus any `targetFiles` inside the task dir) and fails closed if any existing
 * component is a symbolic link, is not the expected kind, or resolves via
 * `realpathSync` outside `realpathSync(artifactRoot)`. With `requireRoot` (the
 * default) the artifact root itself must exist as a directory — a missing root
 * is never acceptable for writing. Returns the real artifact root, or null
 * when the root is missing and `requireRoot` is false. Callers MUST run this
 * BEFORE any `mkdirSync(..., { recursive: true })` so a symlinked `.ai` can
 * never create directories outside the workspace.
 */
export function assertArtifactPathSafeComponents(
  artifactRoot: string,
  taskId: string,
  targetFiles: string[] = [],
  opts: { requireRoot?: boolean } = {},
): string | null {
  assertSafeTaskId(taskId);
  const requireRoot = opts.requireRoot !== false;
  const resolvedRoot = path.resolve(artifactRoot);
  let realRoot: string;
  try {
    const st = fs.statSync(resolvedRoot);
    if (!st.isDirectory()) {
      throw new Error(`Refusing artifact root "${resolvedRoot}": not a directory`);
    }
    realRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    if (err instanceof Error && /Refusing/.test(err.message)) throw err;
    if (requireRoot) {
      throw new Error(
        `Refusing artifact writes: artifact root "${resolvedRoot}" does not exist or is not a directory (task "${taskId}")`,
      );
    }
    return null;
  }
  const dirRels = [
    ".ai",
    path.join(".ai", "opencode-offload"),
    path.join(".ai", "opencode-offload", "tasks"),
    path.join(".ai", "opencode-offload", "tasks", taskId),
  ];
  const checks: Array<{ rel: string; kind: "dir" | "file" }> = [
    ...dirRels.map((rel) => ({ rel, kind: "dir" as const })),
    ...targetFiles.map((rel) => ({
      rel: path.join(".ai", "opencode-offload", "tasks", taskId, rel),
      kind: "file" as const,
    })),
  ];
  for (const { rel, kind } of checks) {
    const full = path.join(resolvedRoot, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // Missing component: nothing deeper can exist yet. Safe to create.
        if (kind === "dir") break;
        continue;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing symlinked artifact path "${full}" for task "${taskId}"; artifact paths under "${resolvedRoot}" must not contain symbolic links`,
      );
    }
    if (kind === "dir" && !st.isDirectory()) {
      throw new Error(`Refusing artifact path "${full}" for task "${taskId}": not a directory`);
    }
    if (kind === "file" && !st.isFile()) {
      throw new Error(`Refusing artifact path "${full}" for task "${taskId}": not a regular file`);
    }
    const real = fs.realpathSync(full);
    const expected = path.join(realRoot, rel);
    if (real !== expected) {
      throw new Error(
        `Refusing artifact path "${full}" for task "${taskId}"; realpath "${real}" does not equal expected "${expected}" inside artifact root "${realRoot}"`,
      );
    }
  }
  return realRoot;
}

/** Writes `content` to `targetPath` without ever following a symlink at the target. */
export function writeFileNoFollowSync(targetPath: string, content: string): void {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing to write symlinked file "${targetPath}"`);
    }
  } catch (err) {
    if (err instanceof Error && /Refusing/.test(err.message)) throw err;
    // ENOENT: target does not exist yet, safe to create below.
  }
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_WRONLY |
    fs.constants.O_TRUNC |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(targetPath, flags, 0o600);
  try {
    fs.writeSync(fd, content, undefined, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  if (resolvedCandidate === resolvedParent) {
    return true;
  }
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : `${resolvedParent}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

/**
 * Validates that `candidate` is exactly the expected sibling worktree dir for
 * `taskId` under `repoRoot`, and (when it exists) that it is not a symlink
 * and its realpath equals `<real offload root>/<taskId>`. Never trusts an
 * arbitrary persisted path.
 */
export function assertExpectedWorktreeDir(repoRoot: string, taskId: string, candidate: string): string {
  const expected = expectedWorktreeDir(repoRoot, taskId);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedCandidate !== expected) {
    throw new Error(
      `Refusing worktree path "${resolvedCandidate}"; expected derived sibling "${expected}" for task "${taskId}"`,
    );
  }
  let candidateStat: fs.Stats | undefined;
  try {
    candidateStat = fs.lstatSync(resolvedCandidate);
  } catch {
    candidateStat = undefined;
  }
  if (candidateStat) {
    if (candidateStat.isSymbolicLink()) {
      throw new Error(
        `Refusing worktree path "${resolvedCandidate}"; expected derived sibling "${expected}" for task "${taskId}" but the path is a symbolic link`,
      );
    }
    const offloadRoot = expectedOffloadRoot(repoRoot);
    const realOffloadRoot = fs.existsSync(offloadRoot) ? fs.realpathSync(offloadRoot) : offloadRoot;
    const realCandidate = fs.realpathSync(resolvedCandidate);
    const expectedRealCandidate = path.join(realOffloadRoot, taskId);
    if (realCandidate !== expectedRealCandidate) {
      throw new Error(
        `Refusing worktree path "${resolvedCandidate}"; realpath "${realCandidate}" does not equal expected realpath "${expectedRealCandidate}" under offload root "${realOffloadRoot}"`,
      );
    }
  }
  return expected;
}

/** Validates `branch === "agent/" + taskId` when a branch is present. */
export function assertExpectedBranch(taskId: string, branch?: string): string {
  const expected = expectedBranch(taskId);
  if (branch !== undefined && branch !== expected) {
    throw new Error(`Refusing branch "${branch}"; expected derived branch "${expected}" for task "${taskId}"`);
  }
  return expected;
}

export type LandStrategy = "ff" | "squash" | "merge" | "cherry-pick";

export interface LandPlan {
  task_id: string;
  strategy: LandStrategy;
  branch: string;
  main_branch: string;
  detached_head: boolean;
  clean_main_tree: boolean;
  dirty_files: string[];
  main_head_sha: string;
  branch_head_sha: string;
  base_sha?: string;
  commits_ahead: number;
  main_drift_commits: number;
  can_fast_forward: boolean;
  has_conflicts: boolean;
  conflict_files: string[];
  can_land: boolean;
  refusal_reasons: string[];
}

async function runGitAllow(
  args: string[],
  cwd: string,
  options: { timeout?: number } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFile("git", args, {
      cwd,
      env: scrubbedEnv(),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    });
    return { exitCode: 0, stdout, stderr: stderr ?? "" };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
    const code = typeof e.code === "number" ? e.code : 1;
    return {
      exitCode: code,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
}

/** Best-effort current git HEAD commit SHA for a working directory. */
export async function resolveCurrentHeadSha(dir: string, timeoutMs?: number): Promise<string | null> {
  try {
    const res = await runGitAllow(
      ["rev-parse", "--verify", "HEAD^{commit}"],
      dir,
      timeoutMs !== undefined ? { timeout: timeoutMs } : {},
    );
    if (res.exitCode !== 0) {
      return null;
    }
    const sha = res.stdout.trim();
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function resolveCommitish(dir: string, sha?: string, timeoutMs?: number): Promise<string | null> {
  if (!sha || !SHA_RE.test(sha)) {
    return null;
  }
  try {
    const res = await runGitAllow(
      ["rev-parse", "--verify", `${sha}^{commit}`],
      dir,
      timeoutMs !== undefined ? { timeout: timeoutMs } : {},
    );
    if (res.exitCode !== 0) {
      return null;
    }
    const resolved = res.stdout.trim();
    return SHA_RE.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Computes a compact, bounded "Workspace delta since your last turn" notice
 * for `opencode_continue`: committed diff stat since `lastSeenSha`, uncommitted
 * `git status --short` entries, and main-branch drift since `baseSha`. The
 * formatted block is strictly capped at `DELTA_MAX_LINES` (40) lines, with
 * line 40 replaced by `... [truncated to 40 lines]` when truncated.
 */
export async function computeWorkspaceDelta(
  workingDir: string,
  repoRoot: string,
  lastSeenSha?: string,
  baseSha?: string,
): Promise<WorkspaceDelta> {
  const currentSha = (await resolveCurrentHeadSha(workingDir, DELTA_GIT_TIMEOUT_MS)) ?? "";
  const previousResolved = await resolveCommitish(workingDir, lastSeenSha, DELTA_GIT_TIMEOUT_MS);
  if (!currentSha) {
    return {
      currentSha: "",
      ...(lastSeenSha ? { previousSha: lastSeenSha } : {}),
      ...(baseSha ? { baseSha } : {}),
      text: "",
      lines: 0,
      truncated: false,
      changed: false,
    };
  }

  const body: string[] = [];
  if (previousResolved && previousResolved !== currentSha) {
    const diffRes = await runGitAllow(
      ["-c", "diff.external=", "diff", "--no-ext-diff", "--stat", `${previousResolved}..HEAD`],
      workingDir,
      { timeout: DELTA_GIT_TIMEOUT_MS },
    );
    const diffLines = diffRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
    if (diffRes.exitCode === 0 && diffLines.length > 0) {
      body.push(`Committed changes since ${previousResolved.slice(0, 12)}:`);
      body.push(...diffLines);
    }
  }

  const statusRes = await runGitAllow(["status", "--short"], workingDir, {
    timeout: DELTA_GIT_TIMEOUT_MS,
  });
  const statusLines = statusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (statusRes.exitCode === 0 && statusLines.length > 0) {
    body.push("Uncommitted changes:");
    body.push(...statusLines);
  }

  const baseResolved = await resolveCommitish(repoRoot || workingDir, baseSha, DELTA_GIT_TIMEOUT_MS);
  if (baseResolved) {
    const driftRes = await runGitAllow(
      ["rev-list", "--count", `${baseResolved}..HEAD`],
      repoRoot || workingDir,
      { timeout: DELTA_GIT_TIMEOUT_MS },
    );
    const drift = Number.parseInt(driftRes.stdout.trim(), 10);
    if (driftRes.exitCode === 0 && Number.isFinite(drift) && drift > 0) {
      body.push(
        `Main branch drift since base ${baseResolved.slice(0, 12)}: ${drift} commit(s)`,
      );
    }
  }

  if (body.length === 0) {
    return {
      currentSha,
      previousSha: previousResolved ?? lastSeenSha,
      ...(baseSha ? { baseSha } : {}),
      text: "",
      lines: 0,
      truncated: false,
      changed: false,
    };
  }

  const rawPreviousLabel = previousResolved ?? lastSeenSha;
  const previousLabel =
    typeof rawPreviousLabel === "string" && SHA_RE.test(rawPreviousLabel)
      ? rawPreviousLabel
      : "unknown";
  const fullLines = [
    `Workspace delta since your last turn (${previousLabel.slice(0, 12)} -> ${currentSha.slice(0, 12)})`,
    ...body,
  ]
    .map(sanitizeDeltaLine)
    .filter((line) => line.length > 0);
  // Redact the fully assembled text BEFORE capping/splitting so a secret can
  // never survive as a split fragment or escape line accounting.
  const redactedText = redactSecrets(fullLines.join("\n"));
  const redactedLines = redactedText.split("\n").map(sanitizeDeltaLine);
  let truncated = false;
  let outLines = redactedLines;
  if (outLines.length > DELTA_MAX_LINES) {
    truncated = true;
    outLines = [
      ...outLines.slice(0, DELTA_MAX_LINES - 1),
      `... [truncated to ${DELTA_MAX_LINES} lines]`,
    ];
  }
  const finalText = outLines.join("\n");
  const actualLines = finalText.split("\n");
  if (actualLines.length > DELTA_MAX_LINES) {
    truncated = true;
    actualLines.splice(
      DELTA_MAX_LINES - 1,
      actualLines.length - (DELTA_MAX_LINES - 1),
      `... [truncated to ${DELTA_MAX_LINES} lines]`,
    );
  }
  const text = actualLines.join("\n");
  const effectivePrevious = previousResolved ?? lastSeenSha;
  return {
    currentSha,
    ...(effectivePrevious ? { previousSha: effectivePrevious } : {}),
    ...(baseSha ? { baseSha } : {}),
    text,
    lines: actualLines.length,
    truncated,
    changed: true,
  };
}

function parseConflictFiles(stdout: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  // `git merge-tree --write-tree --name-only` output (git 2.53):
  //   <tree-oid>\n<file1>\n<file2>\n\n<messages...>
  // Without --name-only, conflicted-file lines are
  //   <mode> <oid> <stage>\t<path>
  // Handle both shapes cleanly: conflicted files are the lines between
  // the tree-OID first line and the first blank line.
  const lines = stdout.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      break;
    }
    const tabIdx = line.indexOf("\t");
    const candidate = (tabIdx >= 0 ? line.slice(tabIdx + 1) : line).trim();
    // Heuristic guard for the non---name-only shape: lines already split
    // on tab; plain filenames have no spaces in our fixtures but may in
    // general. Accept the candidate as-is.
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      files.push(candidate);
    }
    if (files.length >= 50) {
      break;
    }
  }
  return files;
}

/**
 * Pure read-only landing inspection (ZERO working-tree/index/ref mutations;
 * `git merge-tree --write-tree` only writes tree objects). Never trusts
 * persisted paths: `repoRoot` is re-resolved to its realpath by the caller
 * and the branch is strictly derived as `agent/<taskId>`.
 */
export async function inspectLandPlan(params: {
  repoRoot: string;
  taskId: string;
  strategy: LandStrategy;
  baseSha?: string;
  landed?: boolean;
  status?: string;
}): Promise<LandPlan> {
  const { taskId, strategy } = params;
  assertSafeTaskId(taskId);
  const branch = expectedBranch(taskId);
  let repoRoot = path.resolve(params.repoRoot);
  try {
    repoRoot = fs.realpathSync(repoRoot);
  } catch {
    // keep resolved path; git calls below will surface errors as refusals
  }
  const refusal_reasons: string[] = [];

  if (params.landed) {
    refusal_reasons.push(`task ${taskId} is already landed`);
  }
  if (params.status !== undefined && params.status !== "completed") {
    refusal_reasons.push(`task ${taskId} is not completed (status=${params.status})`);
  }

  const statusRes = await runGitAllow(["status", "--porcelain"], repoRoot);
  const dirtyLines = statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const dirty_files = dirtyLines.slice(0, 50);
  const clean_main_tree = statusRes.exitCode === 0 && statusRes.stdout.trim() === "";
  if (statusRes.exitCode !== 0) {
    refusal_reasons.push(
      `failed to inspect main working tree status (git status exited ${statusRes.exitCode})`,
    );
  } else if (!clean_main_tree) {
    refusal_reasons.push(
      `main working tree is dirty (${dirty_files.length} file(s)); commit or stash changes before landing`,
    );
  }

  const symRes = await runGitAllow(["symbolic-ref", "--short", "HEAD"], repoRoot);
  const detached_head = symRes.exitCode !== 0 || !symRes.stdout.trim();
  const main_branch = detached_head ? "HEAD" : symRes.stdout.trim();
  if (detached_head) {
    refusal_reasons.push("main checkout is on a detached HEAD; refusing to land onto detached HEAD");
  }

  const mainHeadRes = await runGitAllow(["rev-parse", "HEAD"], repoRoot);
  const main_head_sha = mainHeadRes.exitCode === 0 ? mainHeadRes.stdout.trim() : "";

  const branchRes = await runGitAllow(
    ["rev-parse", "--verify", `refs/heads/${branch}`],
    repoRoot,
  );
  const branchExists = branchRes.exitCode === 0 && branchRes.stdout.trim().length > 0;
  const branch_head_sha = branchExists ? branchRes.stdout.trim() : "";
  if (!branchExists) {
    refusal_reasons.push(`branch ${branch} does not exist`);
  }

  let commits_ahead = 0;
  if (branchExists && main_head_sha) {
    const aheadRes = await runGitAllow(
      ["rev-list", "--count", `HEAD..${branch}`],
      repoRoot,
    );
    const n = Number.parseInt(aheadRes.stdout.trim(), 10);
    commits_ahead = Number.isFinite(n) ? n : 0;
  }
  if (branchExists && commits_ahead === 0) {
    refusal_reasons.push(`branch ${branch} has 0 commits ahead of ${main_branch}; nothing to land`);
  }

  // M2: cherry-pick explicitly refuses missing base or a 0-commit range.
  if (strategy === "cherry-pick") {
    if (!params.baseSha || !params.baseSha.trim()) {
      refusal_reasons.push(
        "cherry-pick refused: base_sha is missing or empty; a base commit is required to determine the cherry-pick range",
      );
    } else if (branchExists && branch_head_sha) {
      const cntRes = await runGitAllow(
        ["rev-list", "--count", `${params.baseSha}..${branch_head_sha}`],
        repoRoot,
      );
      if (cntRes.exitCode !== 0) {
        refusal_reasons.push(
          `cherry-pick refused: cannot count commits in ${params.baseSha}..${branch_head_sha}: ${(cntRes.stderr || cntRes.stdout).trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "rev-list failed"}`,
        );
      } else {
        const cnt = Number.parseInt(cntRes.stdout.trim(), 10);
        if (!Number.isFinite(cnt) || cnt === 0) {
          refusal_reasons.push(
            `cherry-pick refused: 0 commits in ${params.baseSha}..${branch_head_sha}; nothing to cherry-pick`,
          );
        }
      }
    }
  }

  let main_drift_commits = 0;
  if (params.baseSha && main_head_sha) {
    const driftRes = await runGitAllow(
      ["rev-list", "--count", `${params.baseSha}..HEAD`],
      repoRoot,
    );
    const n = Number.parseInt(driftRes.stdout.trim(), 10);
    main_drift_commits = Number.isFinite(n) ? n : 0;
  }

  let can_fast_forward = false;
  if (branchExists && main_head_sha) {
    const ancRes = await runGitAllow(
      ["merge-base", "--is-ancestor", "HEAD", branch],
      repoRoot,
    );
    can_fast_forward = ancRes.exitCode === 0;
  }
  if (strategy === "ff" && branchExists && !can_fast_forward) {
    refusal_reasons.push(
      "fast-forward not possible: main has diverged from the task branch base (HEAD is not an ancestor of the branch)",
    );
  }

  let has_conflicts = false;
  let conflict_files: string[] = [];
  if (branchExists) {
    const mtArgs =
      strategy === "cherry-pick" && params.baseSha
        ? [
            "merge-tree",
            "--write-tree",
            "--name-only",
            `--merge-base=${params.baseSha}`,
            "HEAD",
            branch_head_sha,
          ]
        : ["merge-tree", "--write-tree", "--name-only", "HEAD", branch];
    const mt = await runGitAllow(mtArgs, repoRoot);
    if (mt.exitCode === 1) {
      has_conflicts = true;
      conflict_files = parseConflictFiles(mt.stdout);
      refusal_reasons.push(
        conflict_files.length > 0
          ? `merge conflicts detected in: ${conflict_files.join(", ")}`
          : "merge conflicts detected",
      );
    } else if (mt.exitCode !== 0) {
      has_conflicts = true;
      conflict_files = parseConflictFiles(mt.stdout);
      const detail = (mt.stderr || mt.stdout).trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "";
      refusal_reasons.push(
        `conflict detection via git merge-tree --write-tree failed (exit ${mt.exitCode})${detail ? `: ${detail}` : ""}`,
      );
    }
  }

  return {
    task_id: taskId,
    strategy,
    branch,
    main_branch,
    detached_head,
    clean_main_tree,
    dirty_files,
    main_head_sha,
    branch_head_sha,
    ...(params.baseSha ? { base_sha: params.baseSha } : {}),
    commits_ahead,
    main_drift_commits,
    can_fast_forward,
    has_conflicts,
    conflict_files,
    can_land: refusal_reasons.length === 0,
    refusal_reasons,
  };
}

async function gitCommitIdentityPrefix(cwd: string): Promise<string[]> {
  return (await hasGitIdentity(cwd))
    ? []
    : ["-c", "user.name=opencode-offload", "-c", "user.email=opencode-offload@localhost"];
}

/**
 * Executes a previously inspected landing plan in `repoRoot` (realpath
 * re-verified). On any failure, rolls back safely so the main working tree
 * is never left dirty/half-merged, then rethrows.
 */
export async function executeLandPlan(params: {
  repoRoot: string;
  taskId: string;
  strategy: LandStrategy;
  plan: LandPlan;
  commitMessage?: string;
}): Promise<{ landed_commit_sha: string }> {
  const { taskId, strategy, plan } = params;
  assertSafeTaskId(taskId);
  const branch = expectedBranch(taskId);
  let repoRoot = path.resolve(params.repoRoot);
  try {
    repoRoot = fs.realpathSync(repoRoot);
  } catch {
    repoRoot = path.resolve(params.repoRoot);
  }
  const message =
    params.commitMessage && params.commitMessage.trim()
      ? params.commitMessage.trim()
      : strategy === "squash"
        ? `${taskId}: land ${branch} (squash)\n\nOffloaded-By: opencode-offload/0.1.4`
        : `Merge branch '${branch}'\n\nOffloaded-By: opencode-offload/0.1.4`;
  const identity = await gitCommitIdentityPrefix(repoRoot);

  const rollback = async (): Promise<void> => {
    if (strategy === "cherry-pick") {
      await runGitAllow(["cherry-pick", "--abort"], repoRoot);
    } else {
      await runGitAllow(["merge", "--abort"], repoRoot);
    }
    const st = await runGitAllow(["status", "--porcelain"], repoRoot);
    if (st.stdout.trim() !== "") {
      await runGitAllow(["reset", "--merge"], repoRoot);
      const st2 = await runGitAllow(["status", "--porcelain"], repoRoot);
      if (st2.stdout.trim() !== "") {
        await runGitAllow(["reset", "--hard", "HEAD"], repoRoot);
      }
    }
  };

  try {
    if (strategy === "ff") {
      await runGit([...identity, "merge", "--ff-only", branch], repoRoot);
    } else if (strategy === "merge") {
      await runGit([...identity, "merge", "--no-ff", "-m", message, branch], repoRoot);
    } else if (strategy === "squash") {
      await runGit(["merge", "--squash", branch], repoRoot);
      // M3: empty squash (already applied on main) — clean up without reset --hard.
      const cached = await runGitAllow(["diff", "--cached", "--quiet"], repoRoot);
      if (cached.exitCode === 0) {
        await runGitAllow(["reset", "--merge"], repoRoot).catch(() => undefined);
        throw new Error("nothing to land: squash produced an empty diff");
      }
      await runGit([...identity, "commit", "-m", message], repoRoot);
    } else {
      // cherry-pick (M2: never silently degrade to headSha)
      const baseSha = plan.base_sha;
      const headSha = plan.branch_head_sha;
      if (!headSha) {
        throw new Error(`cannot cherry-pick: branch ${branch} head is unknown`);
      }
      if (!baseSha || !baseSha.trim()) {
        throw new Error(
          "cannot cherry-pick: base_sha is missing or empty; refusing to cherry-pick without a base commit",
        );
      }
      const cntRes = await runGitAllow(["rev-list", "--count", `${baseSha}..${headSha}`], repoRoot);
      if (cntRes.exitCode !== 0) {
        throw new Error(
          `cannot cherry-pick: rev-list --count ${baseSha}..${headSha} failed: ${(cntRes.stderr || cntRes.stdout).trim()}`,
        );
      }
      const cnt = Number.parseInt(cntRes.stdout.trim(), 10);
      if (!Number.isFinite(cnt) || cnt === 0) {
        throw new Error(
          `cannot cherry-pick: 0 commits in ${baseSha}..${headSha}; nothing to cherry-pick`,
        );
      }
      const ref = cnt === 1 ? headSha : `${baseSha}..${headSha}`;
      await runGit([...identity, "cherry-pick", ref], repoRoot);
    }
  } catch (err) {
    await rollback().catch(() => undefined);
    throw err;
  }

  const landed_commit_sha = (await runGit(["rev-parse", "HEAD"], repoRoot)).trim();
  return { landed_commit_sha };
}

async function runGit(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string | undefined>,
): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: scrubbedEnv(extraEnv),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function hasGitIdentity(cwd: string): Promise<boolean> {
  try {
    const name = (await runGit(["config", "--get", "user.name"], cwd)).trim();
    const email = (await runGit(["config", "--get", "user.email"], cwd)).trim();
    return Boolean(name && email);
  } catch {
    return false;
  }
}

/** Resolves the Git repository top-level directory containing `workspaceDir`. */
export async function resolveRepoRoot(workspaceDir: string): Promise<string> {
  const resolved = path.resolve(workspaceDir);
  const top = await runGit(["rev-parse", "--show-toplevel"], resolved);
  return path.resolve(top.trim());
}

/**
 * Canonical (realpath) git common dir for `workspaceDir`, or null when it
 * cannot be resolved. Sibling worktrees of the same repo share one common
 * dir, which is the workspace-authorization key for the daemon (B3).
 */
export async function resolveGitCommonDir(workspaceDir: string): Promise<string | null> {
  try {
    const resolved = path.resolve(workspaceDir);
    const raw = (await runGit(["rev-parse", "--git-common-dir"], resolved)).trim();
    if (!raw) {
      return null;
    }
    const abs = path.isAbsolute(raw) ? raw : path.resolve(resolved, raw);
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  } catch {
    return null;
  }
}

/**
 * Canonical main-checkout root for `workspaceDir`: the FIRST non-bare
 * `worktree` entry from `git worktree list --porcelain -z` (the main
 * checkout), falling back to the parent of the git common dir, then to the
 * repo toplevel, then to the realpath of `workspaceDir` (non-git workspaces).
 * Unlike `--show-toplevel`, this returns the main checkout even when called
 * inside a linked sibling worktree, so `.ai/` artifacts anchored here leave
 * zero residue when the sibling worktree is removed.
 */
export async function resolveCanonicalMainCheckoutRoot(workspaceDir: string): Promise<string> {
  const resolved = path.resolve(workspaceDir);
  const realpathFallback = (): string => {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  try {
    const out = await runGit(["worktree", "list", "--porcelain", "-z"], resolved);
    const tokens = out.split("\0");
    const records: string[][] = [];
    let current: string[] = [];
    for (const token of tokens) {
      if (token === "") {
        if (current.length > 0) {
          records.push(current);
          current = [];
        }
        continue;
      }
      current.push(token);
    }
    if (current.length > 0) records.push(current);
    const nonBareCandidates: string[] = [];
    for (const record of records) {
      if (record.includes("bare")) continue;
      const worktreeLine = record.find((line) => line.startsWith("worktree "));
      if (worktreeLine) {
        const candidate = worktreeLine.slice("worktree ".length).trim();
        if (candidate) nonBareCandidates.push(candidate);
      }
    }
    const preferred =
      nonBareCandidates.find(
        (c) => !c.split(path.sep).some((seg) => seg.endsWith(".offload")),
      ) ?? nonBareCandidates[0];
    if (preferred) {
      try {
        return fs.realpathSync(path.resolve(preferred));
      } catch {
        return path.resolve(preferred);
      }
    }
  } catch {
    // fall through to common-dir derivation
  }
  const common = await resolveGitCommonDir(resolved).catch(() => null);
  if (common) {
    const parent = path.dirname(common);
    try {
      const st = fs.lstatSync(parent);
      if (st.isDirectory()) return fs.realpathSync(parent);
    } catch {
      // fall through
    }
    return parent;
  }
  try {
    const top = await resolveRepoRoot(resolved);
    try {
      return fs.realpathSync(top);
    } catch {
      return top;
    }
  } catch {
    return realpathFallback();
  }
}

/** Ensures `/.ai/` is listed in the repository's `.git/info/exclude` file without touching tracked `.gitignore`. */
export async function ensureAiExcluded(repoRoot: string): Promise<void> {
  const gitCommonDirRaw = (await runGit(["rev-parse", "--git-common-dir"], repoRoot)).trim();
  const gitCommonDir = path.isAbsolute(gitCommonDirRaw)
    ? gitCommonDirRaw
    : path.resolve(repoRoot, gitCommonDirRaw);
  const excludePath = path.join(gitCommonDir, "info", "exclude");
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (!lines.includes("/.ai/") && !lines.includes(".ai/") && !lines.includes(".ai")) {
    const suffix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(excludePath, `${existing}${suffix}/.ai/\n`, "utf8");
  }
}

/**
 * Ensures `/node_modules` (no trailing slash, so it matches both a symlink
 * and a directory) is listed in the repository's info/exclude file without
 * touching tracked `.gitignore` — but only when `node_modules` is not
 * tracked in git. Idempotent, like `ensureAiExcluded`.
 */
export async function ensureNodeModulesExcluded(repoRoot: string): Promise<void> {
  try {
    await runGit(["ls-files", "--error-unmatch", "node_modules"], repoRoot);
    // Tracked in git: never exclude it.
    return;
  } catch {
    // Not tracked: safe to exclude.
  }
  const gitCommonDirRaw = (await runGit(["rev-parse", "--git-common-dir"], repoRoot)).trim();
  const gitCommonDir = path.isAbsolute(gitCommonDirRaw)
    ? gitCommonDirRaw
    : path.resolve(repoRoot, gitCommonDirRaw);
  const excludePath = path.join(gitCommonDir, "info", "exclude");
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (!lines.includes("/node_modules") && !lines.includes("node_modules")) {
    const suffix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(excludePath, `${existing}${suffix}/node_modules\n`, "utf8");
  }
}

/**
 * Creates an isolated sibling git worktree at `<repo-parent>/.<repo-name>.offload/<taskId>`
 * on branch `agent/<taskId>` rooted at `baseRef`.
 */
export async function createSiblingWorktree(
  repoRoot: string,
  taskId: string,
  baseRef = "HEAD",
): Promise<WorktreeInfo> {
  assertSafeTaskId(taskId);
  const resolvedRepoRoot = await resolveRepoRoot(repoRoot);
  await ensureAiExcluded(resolvedRepoRoot);

  const baseSha = (await runGit(["rev-parse", "--verify", baseRef], resolvedRepoRoot)).trim();
  const offloadRoot = expectedOffloadRoot(resolvedRepoRoot);
  const worktreeDir = expectedWorktreeDir(resolvedRepoRoot, taskId);
  const branch = expectedBranch(taskId);

  try {
    if (!fs.lstatSync(worktreeDir).isDirectory()) {
      throw new Error(`Sibling worktree path already exists: ${worktreeDir}`);
    }
    throw new Error(`Sibling worktree path already exists: ${worktreeDir}`);
  } catch (err) {
    if (err instanceof Error && /already exists/.test(err.message)) throw err;
    // ENOENT: worktree path free, proceed.
  }
  // Fail closed on a symlinked/non-directory offload root BEFORE mkdir so a
  // planted symlink can never redirect worktree creation outside the parent.
  try {
    const st = fs.lstatSync(offloadRoot);
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing symlinked offload root "${offloadRoot}" for task "${taskId}"; expected a plain directory under "${path.dirname(offloadRoot)}"`,
      );
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing offload root "${offloadRoot}" for task "${taskId}": not a directory`);
    }
    const realOffloadRoot = fs.realpathSync(offloadRoot);
    const expectedReal = path.join(
      fs.realpathSync(path.dirname(offloadRoot)),
      path.basename(offloadRoot),
    );
    if (realOffloadRoot !== expectedReal) {
      throw new Error(
        `Refusing offload root "${offloadRoot}"; realpath "${realOffloadRoot}" does not equal expected "${expectedReal}"`,
      );
    }
  } catch (err) {
    if (err instanceof Error && /Refusing/.test(err.message)) throw err;
    // ENOENT: offload root does not exist yet, safe to create below.
  }
  fs.mkdirSync(offloadRoot, { recursive: true });

  await runGit(["worktree", "add", "-b", branch, worktreeDir, baseSha], resolvedRepoRoot);

  // Auto-bootstrap `node_modules` for sibling worktrees: a fresh worktree
  // has no installed dependencies (gitignored, so never checked out), yet
  // workers running tsc/tests inside it need them. Symlink the main
  // checkout's `node_modules` in when present and not already there.
  // `node_modules` is excluded via info/exclude (when untracked), so the
  // symlink never dirties `git status`; `snapshotWorktreeDiff` defensively
  // unstages it when staging.
  const repoNodeModules = path.join(resolvedRepoRoot, "node_modules");
  const worktreeNodeModules = path.join(worktreeDir, "node_modules");
  if (fs.existsSync(repoNodeModules) && !fs.existsSync(worktreeNodeModules)) {
    try {
      await ensureNodeModulesExcluded(resolvedRepoRoot);
    } catch {
      // Best-effort exclude bootstrap: failure must not fail worktree creation.
    }
    try {
      fs.symlinkSync(repoNodeModules, worktreeNodeModules, "dir");
    } catch {
      // Best-effort bootstrap (e.g. symlink restrictions): a missing
      // `node_modules` link must not fail worktree creation.
    }
  }

  return {
    repoRoot: resolvedRepoRoot,
    worktreeDir,
    branch,
    baseSha,
  };
}

/**
 * Checkpoints non-`.ai/` worktree changes on `agent/<taskId>` and writes the full unified
 * patch (`baseSha..headSha`) under `<artifactRoot>/.ai/opencode-offload/tasks/<taskId>/changes.patch`.
 * `artifactRoot` defaults to the canonical main checkout of `repoRoot` so a
 * worktree task launched from a linked worktree still anchors its patch under
 * the main checkout's `.ai/` with zero residue in the sibling worktree.
 */
export async function snapshotWorktreeDiff(
  worktreeDir: string,
  repoRoot: string,
  taskId: string,
  baseSha: string,
  commitChanges = true,
  artifactRoot?: string,
): Promise<WorktreeDiffSnapshot> {
  assertSafeTaskId(taskId);
  // Never operate on an arbitrary/persisted worktree path: it must be exactly
  // the sibling directory derived from repoRoot + taskId.
  const resolvedRepoRoot = path.resolve(repoRoot);
  const validatedWorktreeDir = assertExpectedWorktreeDir(resolvedRepoRoot, taskId, worktreeDir);
  worktreeDir = validatedWorktreeDir;
  repoRoot = resolvedRepoRoot;
  const resolvedArtifactRoot = artifactRoot
    ? path.resolve(artifactRoot)
    : await resolveCanonicalMainCheckoutRoot(resolvedRepoRoot).catch(() => resolvedRepoRoot);

  let committed = false;
  if (commitChanges) {
    const status = (await runGit(["status", "--porcelain", "--untracked-files=all"], worktreeDir)).trim();
    if (status.length > 0) {
      // Rely on `<git-common-dir>/info/exclude` (both `/.ai/` and
      // `/node_modules`) rather than `:(exclude)` pathspecs, which make
      // `git add -A` fail with "paths are ignored" when an excluded path
      // (e.g. the bootstrapped `node_modules` symlink) is present.
      await ensureAiExcluded(resolvedRepoRoot).catch(() => undefined);
      await ensureNodeModulesExcluded(resolvedRepoRoot).catch(() => undefined);
      await runGit(["add", "-A"], worktreeDir);
      // Defensive: never stage `.ai/` or `node_modules`, even if a worker
      // force-staged them or they were previously tracked. ignore non-zero
      // when the paths do not exist in the index.
      await runGit(["reset", "-q", "HEAD", "--", ".ai", "node_modules"], worktreeDir).catch(() => undefined);
      // Defensive: a worker running `git add -A` may already have staged the
      // bootstrapped `node_modules` symlink. Unstage it before checking
      // staged changes/committing so the symlink can never be committed.
      const worktreeNodeModules = path.join(worktreeDir, "node_modules");
      try {
        if (fs.lstatSync(worktreeNodeModules).isSymbolicLink()) {
          await runGit(["reset", "-q", "HEAD", "--", "node_modules"], worktreeDir).catch(() => undefined);
          await runGit(["rm", "--cached", "-q", "--ignore-unmatch", "--", "node_modules"], worktreeDir).catch(
            () => undefined,
          );
        }
      } catch {
        // No `node_modules` entry (or not a symlink): nothing to unstage.
      }
      const staged = (await runGit(["diff", "--cached", "--name-only"], worktreeDir)).trim();
      if (staged.length > 0) {
        const message = `opencode-offload(${taskId}): worktree checkpoint\n\nOffloaded-By: opencode-offload/0.1.4`;
        const commitArgs = (await hasGitIdentity(worktreeDir))
          ? ["commit", "-m", message]
          : [
              "-c",
              "user.name=opencode-offload",
              "-c",
              "user.email=opencode-offload@localhost",
              "commit",
              "-m",
              message,
            ];
        await runGit(commitArgs, worktreeDir);
        committed = true;
      }
    }
  }

  const headSha = (await runGit(["rev-parse", "HEAD"], worktreeDir)).trim();
  let diffStat: string;
  let changedFiles: string[];
  let patchText: string;
  if (!commitChanges) {
    // Preserve the uncommitted worker diff without touching HEAD or the real
    // worktree index: stage into an ephemeral index seeded from HEAD, then
    // diff that index against baseSha.
    const tempIndexDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `oc-diff-${taskId.slice(0, 12).replace(/[^A-Za-z0-9._-]/g, "_")}-`),
    );
    const indexEnv = { GIT_INDEX_FILE: path.join(tempIndexDir, "index") };
    try {
      await ensureAiExcluded(resolvedRepoRoot).catch(() => undefined);
      await ensureNodeModulesExcluded(resolvedRepoRoot).catch(() => undefined);
      await runGit(["read-tree", "HEAD"], worktreeDir, indexEnv);
      await runGit(["add", "-A"], worktreeDir, indexEnv);
      await runGit(
        ["reset", "-q", "HEAD", "--", ".ai", "node_modules"],
        worktreeDir,
        indexEnv,
      ).catch(() => undefined);
      const worktreeNodeModules = path.join(worktreeDir, "node_modules");
      try {
        if (fs.lstatSync(worktreeNodeModules).isSymbolicLink()) {
          await runGit(["reset", "-q", "HEAD", "--", "node_modules"], worktreeDir, indexEnv).catch(
            () => undefined,
          );
          await runGit(
            ["rm", "--cached", "-q", "--ignore-unmatch", "--", "node_modules"],
            worktreeDir,
            indexEnv,
          ).catch(() => undefined);
        }
      } catch {
        // No `node_modules` entry (or not a symlink): nothing to unstage.
      }
      diffStat = (
        await runGit(["diff", "--cached", "--stat", baseSha], worktreeDir, indexEnv)
      ).trim();
      const changedFilesRaw = await runGit(
        ["diff", "--cached", "--name-only", baseSha],
        worktreeDir,
        indexEnv,
      );
      changedFiles = changedFilesRaw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      patchText = await runGit(["diff", "--cached", baseSha], worktreeDir, indexEnv);
    } finally {
      try {
        fs.rmSync(tempIndexDir, { recursive: true, force: true });
      } catch {
        // best-effort temp index cleanup
      }
    }
  } else {
    const range = `${baseSha}..${headSha}`;
    diffStat = (await runGit(["diff", "--stat", range], worktreeDir)).trim();
    const changedFilesRaw = await runGit(["diff", "--name-only", range], worktreeDir);
    changedFiles = changedFilesRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    patchText = await runGit(["diff", range], worktreeDir);
  }

  const taskDir = path.join(resolvedArtifactRoot, ".ai", "opencode-offload", "tasks", taskId);
  // Pre-flight BEFORE mkdir: a deleted artifact root or any symlinked
  // component (.ai / opencode-offload / tasks / task dir / changes.patch)
  // fails closed here so the patch can never be written (or resurrect a
  // deleted repo) outside the workspace.
  assertArtifactPathSafeComponents(resolvedArtifactRoot, taskId, ["changes.patch"]);
  fs.mkdirSync(taskDir, { recursive: true });
  assertArtifactPathSafeComponents(resolvedArtifactRoot, taskId, ["changes.patch"]);
  const patchPath = path.join(taskDir, "changes.patch");
  writeFileNoFollowSync(patchPath, patchText);

  return {
    baseSha,
    headSha,
    diffStat,
    changedFiles,
    patchPath,
    committed: committed || (commitChanges && headSha !== baseSha),
  };
}

/**
 * Removes a sibling git worktree cleanly and optionally deletes its `agent/<taskId>` branch.
 */
export async function removeSiblingWorktree(
  repoRoot: string,
  worktreeDir: string,
  branch?: string,
  deleteBranch = false,
): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
  // Derive the taskId from the final path segment and strictly validate both
  // the path and branch against the derived expectations before touching git.
  const derivedTaskId = path.basename(path.resolve(worktreeDir));
  assertExpectedWorktreeDir(repoRoot, derivedTaskId, worktreeDir);
  assertExpectedBranch(derivedTaskId, branch);

  const offloadParent = path.dirname(path.resolve(worktreeDir));
  try {
    if (fs.lstatSync(offloadParent).isSymbolicLink()) {
      throw new Error(
        `Refusing worktree path "${path.resolve(worktreeDir)}"; offload parent "${offloadParent}" is a symbolic link`,
      );
    }
  } catch (err) {
    if (err instanceof Error && /Refusing/.test(err.message)) throw err;
    // ENOENT: offload parent does not exist; nothing to validate.
  }

  let worktreeRemoved = false;
  if (fs.existsSync(worktreeDir)) {
    // Defensively unlink the bootstrapped `node_modules` symlink first so
    // `git worktree remove` can never traverse/follow it into the main checkout.
    const worktreeNodeModules = path.join(worktreeDir, "node_modules");
    try {
      if (fs.lstatSync(worktreeNodeModules).isSymbolicLink()) {
        fs.unlinkSync(worktreeNodeModules);
      }
    } catch {
      // No `node_modules` entry (or not a symlink): nothing to unlink.
    }
    let repoRootExists = false;
    try {
      repoRootExists = fs.statSync(repoRoot).isDirectory();
    } catch {
      repoRootExists = false;
    }
    if (!repoRootExists) {
      // Deleted main repo: never spawn git with a missing cwd (spawn git
      // ENOENT) and never resurrect repoRoot. Directly remove the already
      // validated sibling worktree and prune the empty offload parent.
      fs.rmSync(worktreeDir, { recursive: true, force: true });
      try {
        if (fs.existsSync(offloadParent) && fs.readdirSync(offloadParent).length === 0) {
          fs.rmdirSync(offloadParent);
        }
      } catch {
        // Non-empty or concurrent worktree directory; leave intact.
      }
      return { worktreeRemoved: true, branchDeleted: false };
    }
    await runGit(["worktree", "remove", "--force", worktreeDir], repoRoot);
    worktreeRemoved = true;
  }
  await runGit(["worktree", "prune"], repoRoot).catch(() => undefined);

  try {
    if (fs.existsSync(offloadParent) && fs.readdirSync(offloadParent).length === 0) {
      fs.rmdirSync(offloadParent);
    }
  } catch {
    // Non-empty or concurrent worktree directory; leave intact.
  }

  let branchDeleted = false;
  if (deleteBranch && branch && branch.startsWith("agent/")) {
    try {
      await runGit(["branch", "-D", branch], repoRoot);
      branchDeleted = true;
    } catch {
      branchDeleted = false;
    }
  }

  return { worktreeRemoved, branchDeleted };
}
