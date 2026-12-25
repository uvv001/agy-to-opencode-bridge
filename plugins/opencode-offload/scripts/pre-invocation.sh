#!/usr/bin/env sh
exec node -e '
try {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const raw = fs.readFileSync(0, "utf8");
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }
  const wsRaw = Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" ? input.workspacePaths[0] : "";
  if (!wsRaw) { process.stdout.write("{}\n"); process.exit(0); }
  const realOrResolve = (p) => { try { return fs.realpathSync(path.resolve(p)); } catch { return path.resolve(p); } };
  let workspace = realOrResolve(wsRaw);
  // M11: pure file-read git-common-dir derivation, zero git subprocesses.
  const deriveGitCommonDir = (ws) => {
    let dir = realOrResolve(ws);
    try { if (!fs.statSync(dir).isDirectory()) return null; } catch { return null; }
    for (let i = 0; i < 32; i += 1) {
      const gitPath = path.join(dir, ".git");
      try {
        const st = fs.lstatSync(gitPath);
        if (st.isDirectory()) {
          const cdFile = path.join(gitPath, "commondir");
          if (fs.existsSync(cdFile)) { const r = fs.readFileSync(cdFile, "utf8").trim(); if (r) return realOrResolve(path.isAbsolute(r) ? r : path.resolve(gitPath, r)); }
          return realOrResolve(gitPath);
        }
        if (st.isFile()) {
          const txt = fs.readFileSync(gitPath, "utf8");
          const m = txt.match(/^gitdir:\s*(.+)$/m);
          if (m) {
            const gdRaw = m[1].trim();
            const gd = path.isAbsolute(gdRaw) ? gdRaw : path.resolve(dir, gdRaw);
            const cdFile = path.join(gd, "commondir");
            if (fs.existsSync(cdFile)) { const r = fs.readFileSync(cdFile, "utf8").trim(); if (r) return realOrResolve(path.isAbsolute(r) ? r : path.resolve(gd, r)); }
            return realOrResolve(gd);
          }
        }
      } catch {}
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };
  const gitCommon = deriveGitCommonDir(workspace);
  const resolveStateDir = () => {
    if (process.env.OPENCODE_OFFLOAD_STATE_DIR) return path.resolve(process.env.OPENCODE_OFFLOAD_STATE_DIR);
    if (process.env.PLUGIN_DATA) return path.resolve(process.env.PLUGIN_DATA);
    const xdg = process.env.XDG_STATE_HOME ? path.resolve(process.env.XDG_STATE_HOME) : path.join(os.homedir(), ".local", "state");
    return path.join(xdg, "opencode-offload");
  };
  const stateDir = resolveStateDir();
  const statusPath = path.join(stateDir, "status.json");
  if (!fs.existsSync(statusPath)) { process.stdout.write("{}\n"); process.exit(0); }
  let status = null;
  try { status = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch { process.stdout.write("{}\n"); process.exit(0); }
  const tasks = Array.isArray(status.tasks) ? status.tasks : [];
  const match = (t) => {
    if (t.cleaned_up === true) return false;
    const actionable = t.status === "running" || t.status === "needs_permission" || t.status === "needs_input" || (t.status === "completed" && !t.landed && Boolean(t.branch));
    if (!actionable) return false;
    // Hygiene: recorded gitCommonDir:null matches ONLY the exact folder; a
    // recorded string matches ONLY that common dir. Never recompute from
    // workspacePath when authority is already recorded (deleted nested
    // repo must not leak onto its parent).
    if (t.gitCommonDir === null) return typeof t.workspacePath === "string" && realOrResolve(t.workspacePath) === workspace;
    if (typeof t.gitCommonDir === "string" && t.gitCommonDir) return Boolean(gitCommon && realOrResolve(t.gitCommonDir) === gitCommon);
    if (typeof t.workspacePath === "string") { if (realOrResolve(t.workspacePath) === workspace) return true; }
    if (gitCommon && typeof t.workspacePath === "string") { const tc = deriveGitCommonDir(t.workspacePath); if (tc && tc === gitCommon) return true; }
    return false;
  };
  const relevant = tasks.filter(match).slice().sort((a, b) => String(a.task_id).localeCompare(String(b.task_id)));
  if (relevant.length === 0) { process.stdout.write("{}\n"); process.exit(0); }
  const digest = relevant.map((t) => `${t.task_id}:${t.status}:${t.pending_escalation_id || ""}:${t.landed ? 1 : 0}`).join(";");
  const convRaw = typeof input.conversationId === "string" && input.conversationId ? input.conversationId : "default";
  const convKey = convRaw.replace(/[^a-zA-Z0-9._-]/g, "_");
  const markerDir = typeof input.artifactDirectoryPath === "string" && input.artifactDirectoryPath ? path.join(input.artifactDirectoryPath, "scratch") : stateDir;
  try { fs.mkdirSync(markerDir, { recursive: true }); } catch { process.stdout.write("{}\n"); process.exit(0); }
  const markerPath = path.join(markerDir, `announced-${convKey}.json`);
  let prev = null;
  if (fs.existsSync(markerPath)) { try { prev = JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch { prev = null; } }
  const initialNumSteps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : null;
  const invocationNum = typeof input.invocationNum === "number" ? input.invocationNum : null;
  const hasCueKey = Object.keys(input).some((k) => /compact|resume|resumed/i.test(k) && input[k] === true);
  const cue = hasCueKey || (prev && initialNumSteps !== null && typeof prev.lastInitialNumSteps === "number" && initialNumSteps < prev.lastInitialNumSteps);
  const shouldInject = !prev || prev.digest !== digest || cue;
  const nextMarker = { digest, lastInitialNumSteps: initialNumSteps, lastInvocationNum: invocationNum, updatedAt: new Date().toISOString() };
  // M12: atomic O_EXCL|O_NOFOLLOW unique temp + rename. No non-atomic
  // fallback: on error clean up the temp file and fail open safely below.
  let tmpPath = null;
  try {
    tmpPath = `${markerPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(nextMarker) + "\n", "utf8"); } finally { fs.closeSync(fd); }
    fs.renameSync(tmpPath, markerPath);
    tmpPath = null;
    try { fs.chmodSync(markerPath, 0o600); } catch {}
  } catch { if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch {} } }
  if (!shouldInject) { process.stdout.write("{}\n"); process.exit(0); }
  const text = `[opencode-offload] Task state update: ${digest}. Use opencode_status / opencode_attach to inspect and continue.`;
  process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }], terminationBehavior: "" }) + "\n");
} catch { process.stdout.write("{}\n"); }
'
