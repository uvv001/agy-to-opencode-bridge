#!/usr/bin/env sh
exec node -e '
try {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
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
    // Hygiene: recorded gitCommonDir:null (explicitly non-git) matches ONLY
    // the exact folder; a recorded string matches ONLY that common dir.
    // Never recompute deriveGitCommonDir(t.workspacePath) when the task
    // already recorded its authority (a deleted nested repo must not leak
    // onto its parent).
    if (t.gitCommonDir === null) {
      return typeof t.workspacePath === "string" && realOrResolve(t.workspacePath) === workspace;
    }
    if (typeof t.gitCommonDir === "string" && t.gitCommonDir) {
      return Boolean(gitCommon && realOrResolve(t.gitCommonDir) === gitCommon);
    }
    if (typeof t.workspacePath === "string") {
      if (realOrResolve(t.workspacePath) === workspace) return true;
    }
    if (gitCommon && typeof t.workspacePath === "string") {
      const tc = deriveGitCommonDir(t.workspacePath);
      if (tc && tc === gitCommon) return true;
    }
    return false;
  };
  const relevant = tasks.filter((t) => t.cleaned_up !== true && match(t) && ((t.status === "running" || t.status === "needs_permission" || t.status === "needs_input") || (t.status === "completed" && !t.landed)));
  if (relevant.length === 0) { process.stdout.write("{}\n"); process.exit(0); }
  const ver = typeof status.opencode_version === "string" && status.opencode_version ? status.opencode_version : "unknown";
  const parts = relevant.map((t) => `${t.task_id}:${t.status}${t.pending_escalation_id ? ":pending=" + t.pending_escalation_id : ""}${t.status === "completed" && !t.landed ? ":unlanded" : ""}`).join(", ");
  const text = `[opencode-offload] OpenCode ${ver}: ${relevant.length} task(s) need attention — ${parts}. Use opencode_attach({task_id}) / opencode_status to inspect.`;
  process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }) + "\n");
} catch { process.stdout.write("{}\n"); }
'
