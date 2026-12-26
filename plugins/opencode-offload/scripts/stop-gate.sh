#!/usr/bin/env sh
exec node -e '
try {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const raw = fs.readFileSync(0, "utf8");
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }
  if (!(input.terminationReason === "NO_TOOL_CALL" && !input.continuationActive)) { process.stdout.write("{}\n"); process.exit(0); }
  if (input.fullyIdle === false) { process.stdout.write("{}\n"); process.exit(0); }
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
  const conv = typeof input.conversationId === "string" ? input.conversationId : "";
  if (!conv) { process.stdout.write("{}\n"); process.exit(0); }
  const matchWs = (t) => {
    if (t.cleaned_up === true) return false;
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
  const mine = tasks.filter((t) => matchWs(t) && typeof t.conversationId === "string" && t.conversationId === conv);
  const esc = mine.find((t) => t.pending_escalation_id || (typeof t.pending_escalation_count === "number" && t.pending_escalation_count > 0));
  let reason = null;
  if (esc) {
    reason = `[opencode-offload] Task ${esc.task_id} has an unanswered escalation (${esc.pending_escalation_id || "pending"}). Next: call opencode_attach({ task_id: "${esc.task_id}" }) then opencode_reply_await({ task_id: "${esc.task_id}", decision: "once" }) or opencode_respond as appropriate.`;
  } else {
    const unlanded = mine.find((t) => t.status === "completed" && !t.landed);
    if (unlanded && !unlanded.branch) {
      reason = `[opencode-offload] Task ${unlanded.task_id} completed but is unlanded (readonly/non-git). Next: inspect via opencode_read_artifact({ task_id: "${unlanded.task_id}", kind: "output" }), then opencode_cleanup({ task_id: "${unlanded.task_id}", delete_branch: true }).`;
    } else if (unlanded) {
      reason = `[opencode-offload] Task ${unlanded.task_id} completed but is unlanded. Next: inspect via opencode_read_artifact({ task_id: "${unlanded.task_id}", kind: "patch" }), land explicitly, then opencode_cleanup({ task_id: "${unlanded.task_id}", delete_branch: true }).`;
    } else {
      const running = mine.find((t) => t.status === "running" && t.detached !== true);
      if (running && input.fullyIdle === true) {
        reason = `[opencode-offload] Task ${running.task_id} is still running while fullyIdle is true. Next: call opencode_await({ task_id: "${running.task_id}" }) or opencode_status({ task_id: "${running.task_id}" }).`;
      }
    }
  }
  if (!reason) { process.stdout.write("{}\n"); process.exit(0); }
  process.stdout.write(JSON.stringify({ decision: "continue", reason }) + "\n");
} catch { process.stdout.write("{}\n"); }
'
