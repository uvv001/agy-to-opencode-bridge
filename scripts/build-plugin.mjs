import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = path.join(repoRoot, "plugins", "opencode-offload");
const distDir = path.join(pluginRoot, "dist");

// Fail closed BEFORE touching dist/: SERVER_VERSION must parse and match plugin.json.
function parseServerVersion() {
  const toolsTs = fs.readFileSync(path.join(repoRoot, "src", "bridge", "tools.ts"), "utf8");
  const match = toolsTs.match(/SERVER_VERSION\s*=\s*"([^"]+)"/);
  if (!match || !match[1].trim()) {
    throw new Error("build-plugin: cannot parse SERVER_VERSION from src/bridge/tools.ts (failing closed)");
  }
  return match[1].trim();
}

const version = parseServerVersion();
const pluginVersion = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version;
if (!pluginVersion || pluginVersion !== version) {
  throw new Error(
    `build-plugin: SERVER_VERSION ${JSON.stringify(version)} does not match plugin.json version ${JSON.stringify(pluginVersion)} (failing closed)`,
  );
}

const unique = `${process.pid}.${crypto.randomUUID()}`;
const stagingDir = path.join(pluginRoot, `.dist-staging-${unique}`);
const backupDir = path.join(pluginRoot, `.dist-backup-${unique}`);

function listAllFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    // Fail closed: no symlinks anywhere inside dist/ (staging == future dist/).
    if (entry.isSymbolicLink()) {
      throw new Error(`build-plugin: symlink found inside dist/: ${path.relative(base, full)} (failing closed)`);
    }
    if (entry.isDirectory()) out.push(...listAllFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

function assertNoSymlinks(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`build-plugin: symlink found inside dist/: ${entry.name} (failing closed)`);
    }
    if (entry.isDirectory()) assertNoSymlinks(full);
  }
}

try {
  fs.mkdirSync(stagingDir, { recursive: true });

  const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  if (fs.existsSync(tscBin)) {
    execFileSync(process.execPath, [tscBin, "-p", "tsconfig.plugin.json", "--outDir", stagingDir], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  } else {
    execFileSync("pnpm", ["exec", "tsc", "-p", "tsconfig.plugin.json", "--outDir", stagingDir], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }

  if (!fs.existsSync(path.join(stagingDir, "bridge-server.js"))) {
    throw new Error("build-plugin: tsc did not emit bridge-server.js into staging (failing closed)");
  }

  fs.writeFileSync(path.join(stagingDir, "package.json"), `${JSON.stringify({ type: "module" })}\n`, "utf8");

  // Fingerprint ALL emitted files except build-info.json, sorted by POSIX rel path.
  const hash = crypto.createHash("sha256");
  for (const rel of listAllFiles(stagingDir).filter((rel) => rel !== "build-info.json")) {
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(stagingDir, ...rel.split("/"))));
    hash.update("\0");
  }
  const fingerprint = hash.digest("hex");

  fs.writeFileSync(
    path.join(stagingDir, "build-info.json"),
    `${JSON.stringify({ version, build_fingerprint: fingerprint }, null, 2)}\n`,
    "utf8",
  );

  // Fail closed on any symlink in the staged tree (about to become dist/)
  // or if dist/ itself (or any descendant) was replaced by a symlink.
  assertNoSymlinks(stagingDir);
  let distExists = false;
  try {
    const distStat = fs.lstatSync(distDir);
    if (distStat.isSymbolicLink()) {
      throw new Error(`refusing symlinked dist directory: ${distDir}`);
    }
    distExists = true;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (distExists) {
    assertNoSymlinks(distDir);
  }

  // Atomic swap: only now (after tsc + fingerprint succeeded) replace dist/.
  let backedUp = false;
  try {
    if (fs.existsSync(distDir)) {
      fs.renameSync(distDir, backupDir);
      backedUp = true;
    }
    try {
      fs.renameSync(stagingDir, distDir);
    } catch (err) {
      if (backedUp && fs.existsSync(backupDir) && !fs.existsSync(distDir)) {
        fs.renameSync(backupDir, distDir);
        backedUp = false;
      }
      throw err;
    }
  } finally {
    if (backedUp) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  }
} catch (err) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  throw err;
}
