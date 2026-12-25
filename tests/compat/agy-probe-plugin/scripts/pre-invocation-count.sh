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
  event: "PreInvocation",
  conversationId: typeof input.conversationId === "string" ? input.conversationId : null,
  invocationNum: typeof input.invocationNum === "number" ? input.invocationNum : null,
  initialNumSteps: typeof input.initialNumSteps === "number" ? input.initialNumSteps : null,
  modelName: typeof input.modelName === "string" ? input.modelName : null,
};

fs.appendFileSync(path.join(runsDir, "p0-2-hooks.jsonl"), JSON.stringify(logEntry) + "\n", "utf8");

const activeFile = path.join(workspace, ".ai", "phase0", "p0-14-active.json");
if (!fs.existsSync(activeFile)) {
  process.stdout.write("{}\n");
  process.exit(0);
}

let activeMeta = {};
try {
  activeMeta = JSON.parse(fs.readFileSync(activeFile, "utf8"));
} catch {
  activeMeta = {};
}

const stateBase =
  typeof input.artifactDirectoryPath === "string" && input.artifactDirectoryPath.length > 0
    ? path.join(input.artifactDirectoryPath, "scratch")
    : path.join(workspace, ".ai", "phase0", "state");
fs.mkdirSync(stateBase, { recursive: true });

const convKey = (typeof input.conversationId === "string" && input.conversationId
  ? input.conversationId
  : "default"
).replace(/[^a-zA-Z0-9._-]/g, "_");
const markerPath = path.join(stateBase, `p0-14-preinvocation-${convKey}.json`);

let prev = null;
if (fs.existsSync(markerPath)) {
  try {
    prev = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    prev = null;
  }
}

const epoch = typeof activeMeta.epoch === "string" || typeof activeMeta.epoch === "number"
  ? String(activeMeta.epoch)
  : "default";
const initialNumSteps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : 0;

const shouldInject =
  !prev ||
  prev.epoch !== epoch ||
  (typeof prev.lastInitialNumSteps === "number" && initialNumSteps < prev.lastInitialNumSteps);

const nextMarker = {
  epoch,
  lastInitialNumSteps: initialNumSteps,
  updatedAt: new Date().toISOString(),
  injectedCount: (prev && typeof prev.injectedCount === "number" ? prev.injectedCount : 0) + (shouldInject ? 1 : 0),
};
fs.writeFileSync(markerPath, JSON.stringify(nextMarker) + "\n", "utf8");

if (!shouldInject) {
  process.stdout.write("{}\n");
  process.exit(0);
}

const summaryText =
  typeof activeMeta.message === "string" && activeMeta.message.length > 0
    ? activeMeta.message
    : "[Phase 0 P0-14] Active soak supervision state detected via PreInvocation hook.";

process.stdout.write(
  JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: summaryText,
        },
      },
    ],
    terminationBehavior: "",
  }) + "\n"
);
'
