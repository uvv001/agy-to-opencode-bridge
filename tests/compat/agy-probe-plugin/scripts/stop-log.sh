#!/usr/bin/env sh
set -eu

exec node -e '
const fs = require("node:fs");
const path = require("node:path");

const raw = fs.readFileSync(0, "utf8");
let input = {};
try {
  input = raw.trim() ? JSON.parse(raw) : {};
} catch {
  input = {};
}

const workspace =
  (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0]) ||
  (typeof input.cwd === "string" && input.cwd) ||
  process.cwd();

const runsDir = path.join(workspace, ".ai", "phase0", "runs");
fs.mkdirSync(runsDir, { recursive: true });

const logEntry = {
  ts: new Date().toISOString(),
  event: "Stop",
  conversationId: typeof input.conversationId === "string" ? input.conversationId : null,
  executionNum: typeof input.executionNum === "number" ? input.executionNum : null,
  fullyIdle: typeof input.fullyIdle === "boolean" ? input.fullyIdle : null,
  continuationActive: typeof input.continuationActive === "boolean" ? input.continuationActive : null,
  terminationReason: typeof input.terminationReason === "string" ? input.terminationReason : null,
};

fs.appendFileSync(path.join(runsDir, "p0-2-hooks.jsonl"), JSON.stringify(logEntry) + "\n", "utf8");
process.stdout.write("{}\n");
'
