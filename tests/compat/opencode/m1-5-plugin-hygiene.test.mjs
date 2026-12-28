import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const pluginRoot = path.join(repoRoot, "plugins", "opencode-offload");
const bridgeSrcRoot = path.join(repoRoot, "src", "bridge");
const docsRoot = path.join(repoRoot, "docs");
const scriptsRoot = path.join(repoRoot, "scripts");
const compatTestsRoot = path.join(repoRoot, "tests", "compat");

const EXPECTED_TOOL_NAMES = [
  "opencode_run",
  "opencode_reply_await",
  "opencode_await",
  "opencode_status",
  "opencode_cancel",
  "opencode_start",
  "opencode_respond",
  "opencode_read_artifact",
  "opencode_cleanup",
  "opencode_attach",
  "opencode_land",
  "opencode_poll",
  "opencode_steer",
  "opencode_continue",
  "opencode_ask",
  "opencode_models",
];

const EAGER_TOOL_NAMES = [
  "opencode_run",
  "opencode_reply_await",
  "opencode_await",
  "opencode_status",
  "opencode_cancel",
];

const EXPECTED_RESOURCE_TEMPLATES = [
  "opencode://tasks/{task_id}/receipt",
  "opencode://tasks/{task_id}/patch",
  "opencode://tasks/{task_id}/events",
  "opencode://tasks/{task_id}/output",
  "opencode://tasks/{task_id}/transcript",
  "opencode://tasks/{task_id}/verify/{index}",
  "opencode://blackboard/{key}",
];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function walkFiles(rootDir, extensions) {
  const files = [];
  if (!fs.existsSync(rootDir)) return files;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(entryPath, extensions));
    } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      files.push(entryPath);
    }
  }
  return files;
}

test("plugin.json declares version 0.1.5 with non-empty keywords and suggestedPrompts", () => {
  const plugin = readJson(path.join(pluginRoot, "plugin.json"));
  assert.equal(plugin.version, "0.1.5");
  assert.ok(Array.isArray(plugin.keywords) && plugin.keywords.length > 0, "keywords must be a non-empty array");
  assert.ok(
    Array.isArray(plugin.suggestedPrompts) && plugin.suggestedPrompts.length > 0,
    "suggestedPrompts must be a non-empty array",
  );
});

test("mcp_config.json defines all 16 tools with exact eager/lazy split and no google_credentials or OAuth", () => {
  const config = readJson(path.join(pluginRoot, "mcp_config.json"));
  assert.equal(EXPECTED_TOOL_NAMES.length, 16);

  const servers = config.mcpServers ?? {};
  const toolEntries = Object.entries(servers).flatMap(([serverName, server]) =>
    Object.entries(server?.tools ?? {}).map(([toolName, def]) => ({ serverName, toolName, def })),
  );
  const byName = new Map(toolEntries.map((entry) => [entry.toolName, entry.def]));

  assert.deepEqual(
    [...byName.keys()].sort(),
    [...EXPECTED_TOOL_NAMES].sort(),
    "mcp_config.json tools must match EXPECTED_TOOL_NAMES exactly",
  );

  const eagerTools = EXPECTED_TOOL_NAMES.filter((name) => byName.get(name)?.eager === true);
  const lazyTools = EXPECTED_TOOL_NAMES.filter((name) => byName.get(name)?.eager === false);
  assert.deepEqual(eagerTools.sort(), [...EAGER_TOOL_NAMES].sort());
  assert.equal(eagerTools.length, 5, "expected exactly 5 eager tools");
  assert.equal(lazyTools.length, 11, "expected exactly 11 lazy tools");

  for (const toolName of lazyTools) {
    assert.equal(
      byName.get(toolName)?.background,
      "off",
      `lazy tool ${toolName} must have background: "off"`,
    );
  }
  assert.equal(lazyTools.length, 11, "expected exactly 11 lazy foreground tools");

  const raw = fs.readFileSync(path.join(pluginRoot, "mcp_config.json"), "utf8");
  assert.ok(!/google_credentials/i.test(raw), "mcp_config.json must not reference google_credentials");
  assert.ok(!/oauth/i.test(raw), "mcp_config.json must not contain OAuth blocks");

  const hasBlockedKey = (value) => {
    if (Array.isArray(value)) return value.some(hasBlockedKey);
    if (value && typeof value === "object") {
      return Object.entries(value).some(
        ([key, child]) => /google_credentials|oauth/i.test(key) || hasBlockedKey(child),
      );
    }
    return false;
  };
  assert.equal(hasBlockedKey(config), false, "config must contain zero google_credentials or OAuth blocks");
});

test("v0.1.5 skills, 3 hybrid references, 7 MCP resource templates, and README are complete with valid links", () => {
  const toolsTs = fs.readFileSync(path.join(bridgeSrcRoot, "tools.ts"), "utf8");
  const stateDirTs = fs.readFileSync(path.join(bridgeSrcRoot, "state-dir.ts"), "utf8");
  const clientMcpTs = fs.readFileSync(path.join(bridgeSrcRoot, "client-mcp.ts"), "utf8");
  const worktreeTs = fs.readFileSync(path.join(bridgeSrcRoot, "worktree.ts"), "utf8");
  assert.match(toolsTs, /SERVER_VERSION\s*=\s*"0\.1\.5"/, "tools.ts SERVER_VERSION must be 0.1.5");
  assert.match(stateDirTs, /DAEMON_VERSION\s*=\s*"0\.1\.5"/, "state-dir.ts DAEMON_VERSION must be 0.1.5");
  assert.match(clientMcpTs, /CLIENT_MCP_SERVER_VERSION\s*=\s*"0\.1\.5"/, "client-mcp.ts CLIENT_MCP_SERVER_VERSION must be 0.1.5");
  assert.ok(worktreeTs.includes("opencode-offload/0.1.5"), "worktree.ts trailer must be opencode-offload/0.1.5");
  assert.ok(!worktreeTs.includes("opencode-offload/0.1.4"), "worktree.ts must not retain 0.1.4 trailer");
  assert.ok(!worktreeTs.includes("opencode-offload/0.4.0"), "worktree.ts must not retain 0.4.0 trailer");
  assert.ok(!worktreeTs.includes("opencode-offload/0.3.0"), "worktree.ts must not retain 0.3.0 trailer");
  assert.ok(!worktreeTs.includes("opencode-offload/0.2.0"), "worktree.ts must not retain 0.2.0 trailer");
  for (const template of EXPECTED_RESOURCE_TEMPLATES) {
    assert.ok(toolsTs.includes(template), `tools.ts must advertise resource template ${template}`);
  }

  const offloadSkillPath = path.join(pluginRoot, "skills", "opencode-offload", "SKILL.md");
  const configureSkillPath = path.join(pluginRoot, "skills", "opencode-offload-configure", "SKILL.md");
  const hybridSkillPath = path.join(pluginRoot, "skills", "hybrid-orchestrator", "SKILL.md");
  const refFiles = [
    "contract-cookbook.md",
    "model-routing.md",
    "review-pairing.md",
  ].map((name) => path.join(pluginRoot, "skills", "hybrid-orchestrator", "references", name));
  const readmePath = path.join(pluginRoot, "README.md");

  for (const requiredPath of [offloadSkillPath, configureSkillPath, hybridSkillPath, ...refFiles, readmePath]) {
    assert.ok(fs.existsSync(requiredPath), `missing v0.1.5 file: ${path.relative(repoRoot, requiredPath)}`);
  }

  const offloadSkill = fs.readFileSync(offloadSkillPath, "utf8");
  const configureSkill = fs.readFileSync(configureSkillPath, "utf8");
  const hybridSkill = fs.readFileSync(hybridSkillPath, "utf8");
  const readme = fs.readFileSync(readmePath, "utf8");

  assert.match(offloadSkill, /^---[\s\S]*?^name:\s*opencode-offload\b[\s\S]*?^---/m);
  assert.match(configureSkill, /^---[\s\S]*?^name:\s*opencode-offload-configure\b[\s\S]*?^---/m);
  assert.match(hybridSkill, /^---[\s\S]*?^name:\s*hybrid-orchestrator\b[\s\S]*?^---/m);
  assert.ok(configureSkill.includes("allowed_models"), "configure SKILL.md must document allowed_models");
  assert.ok(configureSkill.includes("routing_instructions"), "configure SKILL.md must document routing_instructions");
  assert.ok(
    offloadSkill.includes("../opencode-offload-configure/SKILL.md"),
    "opencode-offload SKILL.md must link to the configure skill",
  );
  assert.ok(
    hybridSkill.includes("../opencode-offload-configure/SKILL.md"),
    "hybrid-orchestrator SKILL.md must link to the configure skill",
  );
  assert.match(hybridSkill, /Orchestrator Ownership Rule/i);
  assert.ok(hybridSkill.includes("references/contract-cookbook.md"));
  assert.ok(hybridSkill.includes("references/model-routing.md"));
  assert.ok(hybridSkill.includes("references/review-pairing.md"));

  for (const name of EXPECTED_TOOL_NAMES) {
    assert.ok(offloadSkill.includes(name), `opencode-offload SKILL.md must document ${name}`);
    assert.ok(readme.includes(name), `README.md must document ${name}`);
  }
  for (const template of EXPECTED_RESOURCE_TEMPLATES) {
    assert.ok(offloadSkill.includes(template), `opencode-offload SKILL.md must document ${template}`);
  }
  assert.ok(readme.includes("opencode://blackboard/{key}"), "README.md must document blackboard resource");
  assert.ok(readme.includes("v0.1.5"), "README.md must declare v0.1.5");

  // Validate relative markdown links across all plugin markdown files.
  const pluginMdFiles = walkFiles(pluginRoot, new Set([".md"]));
  const brokenLinks = [];
  for (const mdPath of pluginMdFiles) {
    const content = fs.readFileSync(mdPath, "utf8");
    const dir = path.dirname(mdPath);
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
      const target = match[1].trim();
      if (/^(?:https?:|mailto:|opencode:\/\/)/i.test(target)) continue;
      if (!fs.existsSync(path.resolve(dir, target))) {
        brokenLinks.push(`${path.relative(repoRoot, mdPath)} -> ${target}`);
      }
    }
  }
  assert.deepEqual(brokenLinks, [], `broken relative markdown links in plugin: ${brokenLinks.join(", ")}`);
});

test("rules/opencode-offload.md declares model_decision trigger and all 7 contract rules", () => {
  const rulePath = path.join(pluginRoot, "rules", "opencode-offload.md");
  assert.ok(fs.existsSync(rulePath), "rules/opencode-offload.md must exist");
  const text = fs.readFileSync(rulePath, "utf8");

  assert.match(text, /^---[\s\S]*?^trigger:\s*model_decision\b[\s\S]*?^---/m, "frontmatter must declare trigger: model_decision");

  assert.match(text, /\bopencode\b/, "must mention opencode CLI");
  assert.match(text, /\bcurl\b/, "must forbid raw curl");
  assert.match(text, /run_command/, "must forbid direct run_command usage");
  assert.match(text, /verification\.commands/);
  assert.match(text, /argv/);
  assert.match(text, /untrusted/i);
  assert.match(text, /never paste secrets|secrets/i);
  assert.match(text, /explicit/i);
  assert.match(text, /git merge|cherry-pick|opencode_land/);
  assert.match(text, /architecture/i, "must codify Orchestrator Ownership boundary");
  assert.match(
    text,
    /^7\.\s+.*opencode-offload-configure/m,
    "rule 7 must direct agents to activate the opencode-offload-configure skill",
  );
  const numbered = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+\.\s/.test(line));
  assert.equal(numbered.length, 7, `rules contract must be exactly 7 numbered lines: ${JSON.stringify(numbered)}`);
});

test("all 3 plugin scripts are executable, root configure script is removed, and zero agy spawns exist across src/bridge and plugins/opencode-offload", () => {
  assert.equal(
    fs.existsSync(path.join(scriptsRoot, "configure.ts")),
    false,
    "scripts/configure.ts must not exist (scriptless config v0.1.5)",
  );
  const scriptsDir = path.join(pluginRoot, "scripts");
  const entries = fs.readdirSync(scriptsDir, { withFileTypes: true }).filter((entry) => entry.isFile());
  assert.equal(entries.length, 3, "expected exactly 3 scripts in plugins/opencode-offload/scripts");

  for (const entry of entries) {
    const scriptPath = path.join(scriptsDir, entry.name);
    const stat = fs.statSync(scriptPath);
    assert.ok((stat.mode & 0o100) !== 0, `${entry.name} must be executable (0o100 bit set)`);

    const content = fs.readFileSync(scriptPath, "utf8");
    assert.ok(!/\bagy\b/i.test(content), `${entry.name} must contain zero agy references or spawns`);
  }

  // Scan all executable code (TS/JS/MJS/SH) under src/bridge/ and plugins/opencode-offload/ for agy spawns
  // or ToS R3 internal Antigravity service references.
  const codeFiles = [
    ...walkFiles(bridgeSrcRoot, new Set([".ts", ".js", ".mjs", ".sh"])),
    ...walkFiles(pluginRoot, new Set([".ts", ".js", ".mjs", ".sh"])),
  ];
  const agySpawnPattern =
    /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\b(?:\s*\))?\s*\([\s\S]{0,160}?["'`][^"'`]*\bagy(?![_-]bridge)\b/i;
  const agyArgvPattern = /\[\s*["'`](?:[^"'`]*[\\/])?agy["'`]/i;
  const agyStandaloneOrPathLiteral =
    /(["'`])\s*(?:[^"'`\r\n]*[\\/])?agy(?:\s+[^"'`\r\n]*)?\1/i;
  const agyShellEmbeddedLiteral =
    /(["'`])[^"'`\r\n]*[;&|`$(]\s*(?:[^\s"'`\r\n]*[\\/])?agy(?![_-]bridge)\b/i;
  const tosR3Pattern = /ConversationService|ANTIGRAVITY_LS_ADDRESS/i;
  const violations = [];
  for (const filePath of codeFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(repoRoot, filePath);
    if (path.extname(filePath) === ".sh" && /\bagy\b/i.test(content)) {
      violations.push(`agy-shell:${rel}`);
    }
    if (
      agySpawnPattern.test(content) ||
      agyArgvPattern.test(content) ||
      agyStandaloneOrPathLiteral.test(content) ||
      agyShellEmbeddedLiteral.test(content)
    ) {
      violations.push(`agy-spawn:${rel}`);
    }
    if (tosR3Pattern.test(content)) {
      violations.push(`tos-r3:${rel}`);
    }
  }
  assert.deepEqual(violations, [], `ToS R2/R3 violations detected: ${violations.join(", ")}`);
});

test("no tracked files contain raw host home paths, leaked credentials, machine telemetry fixtures, or personal environment references", () => {
  const checkedExtensions = new Set([".ts", ".js", ".mjs", ".sh", ".json", ".md"]);
  // Allowlist synthetic `/home/x` placeholder;
  // flag every other `/home/<user>` or `/Users/<user>` host path (case-insensitive for `/Users/`).
  const rawHomePathPattern = /(?:\/home\/(?!x(?:\/|[^A-Za-z0-9._-]|$))[A-Za-z0-9._-]+|\/[Uu]sers\/[A-Za-z0-9._-]+)/;

  const rootReadme = path.join(repoRoot, "README.md");
  const files = [
    ...(fs.existsSync(rootReadme) ? [rootReadme] : []),
    ...walkFiles(bridgeSrcRoot, checkedExtensions),
    ...walkFiles(pluginRoot, checkedExtensions),
    ...walkFiles(docsRoot, checkedExtensions),
    ...walkFiles(scriptsRoot, checkedExtensions),
    ...walkFiles(compatTestsRoot, checkedExtensions),
  ];
  const homeViolations = [];
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, "utf8");
    if (rawHomePathPattern.test(content)) {
      homeViolations.push(path.relative(repoRoot, filePath));
    }
  }
  assert.deepEqual(
    homeViolations,
    [],
    `files must not contain raw /home/<user> or /Users/<user> paths (except synthetic /home/x): ${homeViolations.join(", ")}`,
  );

  // Machine-captured telemetry snapshots must not be tracked under tests/compat/fixtures/.
  assert.equal(
    fs.existsSync(path.join(compatTestsRoot, "fixtures")),
    false,
    "tests/compat/fixtures/ must not exist (no machine-captured telemetry fixtures in repo)",
  );

  // Credential token scan across all repo directories.
  const credentialPattern =
    /\bwrk_[A-Za-z0-9_-]{6,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
  const credViolations = [];
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, "utf8");
    if (credentialPattern.test(content)) {
      credViolations.push(path.relative(repoRoot, filePath));
    }
  }
  assert.deepEqual(
    credViolations,
    [],
    `tracked files must not contain leaked credentials or org IDs: ${credViolations.join(", ")}`,
  );

  // Ensure `x-opencode-org-id` never appears in plugin files or docs.
  const orgHeaderFiles = [
    ...(fs.existsSync(rootReadme) ? [rootReadme] : []),
    ...walkFiles(pluginRoot, checkedExtensions),
    ...walkFiles(docsRoot, checkedExtensions),
  ];
  const orgHeaderViolations = [];
  for (const filePath of orgHeaderFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    if (/x-opencode-org-id/i.test(content)) {
      orgHeaderViolations.push(path.relative(repoRoot, filePath));
    }
  }
  assert.deepEqual(
    orgHeaderViolations,
    [],
    `plugin files and docs must not contain x-opencode-org-id: ${orgHeaderViolations.join(", ")}`,
  );

  // Ensure product code, plugin docs/skills, backlog, and scripts remain standalone
  // (zero references to external user skills under ~/.agents/skills/, zero hardcoded DEFAULT_MODEL_SLUG).
  const standaloneFiles = [
    ...(fs.existsSync(rootReadme) ? [rootReadme] : []),
    ...walkFiles(bridgeSrcRoot, checkedExtensions),
    ...walkFiles(pluginRoot, checkedExtensions),
    ...walkFiles(docsRoot, checkedExtensions),
    ...walkFiles(scriptsRoot, checkedExtensions),
  ];
  const standaloneViolations = [];
  for (const filePath of standaloneFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(repoRoot, filePath);
    if (/~\/\.agents\/skills\//i.test(content)) {
      standaloneViolations.push(`external-user-skill:${rel}`);
    }
    if (/\bDEFAULT_MODEL_SLUG\b/.test(content)) {
      standaloneViolations.push(`hardcoded-default-model:${rel}`);
    }
  }
  assert.deepEqual(
    standaloneViolations,
    [],
    `standalone repo files must not hardcode external user skills or default model slugs: ${standaloneViolations.join(", ")}`,
  );
});

function listDistJsFiles(distDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".js")) out.push(path.relative(distDir, full));
    }
  };
  walk(distDir);
  return out.sort();
}

function listAllDistFiles(distDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      assert.ok(
        !entry.isSymbolicLink(),
        `dist/ must contain zero symlinks, found: ${path.relative(distDir, path.join(dir, entry.name))}`,
      );
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(distDir, full).split(path.sep).join("/"));
    }
  };
  walk(distDir);
  return out.sort();
}

function findDistSymlinks(distDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        found.push(path.relative(distDir, full).split(path.sep).join("/"));
      } else if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(distDir);
  return found.sort();
}

function distFingerprint(distDir) {
  const hash = crypto.createHash("sha256");
  for (const rel of listAllDistFiles(distDir).filter((name) => name !== "build-info.json")) {
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(distDir, ...rel.split("/"))));
    hash.update("\0");
  }
  return hash.digest("hex");
}

test("dist/ exists, fingerprint matches build-info + plugin version, zero escapes/external imports, and is fresh", () => {
  const distDir = path.join(pluginRoot, "dist");
  for (const required of ["bridge-server.js", "package.json", "build-info.json"]) {
    assert.ok(fs.existsSync(path.join(distDir, required)), `missing dist/${required} — run pnpm run build:plugin`);
  }
  // Fail closed: zero symlinks anywhere inside dist/.
  assert.deepEqual(findDistSymlinks(distDir), [], "dist/ must contain zero symlinks (entry.isSymbolicLink())");
  const buildInfo = readJson(path.join(distDir, "build-info.json"));
  const plugin = readJson(path.join(pluginRoot, "plugin.json"));
  assert.equal(buildInfo.version, plugin.version, "build-info version must match plugin.json version");
  assert.equal(buildInfo.version, "0.1.5");
  assert.equal(
    buildInfo.build_fingerprint,
    distFingerprint(distDir),
    "build-info build_fingerprint must match SHA-256 of all sorted dist files except build-info.json",
  );
  const distPkg = readJson(path.join(distDir, "package.json"));
  assert.equal(distPkg.type, "module");

  // Zero ../../ escapes and zero external non-node: imports in plugin code.
  const codeFiles = walkFiles(pluginRoot, new Set([".ts", ".js", ".mjs"])).filter(
    (f) => !f.includes(`${path.sep}node_modules${path.sep}`),
  );
  const violations = [];
  for (const filePath of codeFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(repoRoot, filePath);
    if (/(?:^|["'/])\.\.\/\.\.\//.test(content) || content.includes("../../")) {
      violations.push(`dotdot-escape:${rel}`);
    }
    const specs = [];
    for (const line of content.split("\n")) {
      const m =
        line.match(/\bfrom\s+["']([^"']+)["']/) ||
        line.match(/^\s*import\s+["']([^"']+)["']/) ||
        line.match(/\bimport\s*\(\s*["']([^"']+)["']/) ||
        line.match(/\brequire\s*\(\s*["']([^"']+)["']/);
      if (m) specs.push(m[1]);
    }
    for (const spec of specs) {
      if (spec.startsWith(".")) {
        const resolved = path.resolve(path.dirname(filePath), spec);
        if (resolved !== pluginRoot && !resolved.startsWith(pluginRoot + path.sep)) {
          violations.push(`relative-escape:${rel}->${spec}`);
        }
      } else if (!spec.startsWith("node:")) {
        violations.push(`external-import:${rel}->${spec}`);
      }
    }
  }
  assert.deepEqual(violations, [], `plugin must be self-contained (zero ../../, zero external imports): ${violations.join(", ")}`);

  // Freshness: compile src/bridge to a temp dir and byte-compare ALL of dist/.
  // Unique oc-m15-fresh-* prefix (never oc-m32-*, avoiding collision with m3-2 tests).
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-m15-fresh-"));
  try {
    const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [tscBin, "-p", "tsconfig.plugin.json", "--outDir", tmpDir], {
      cwd: repoRoot,
      stdio: "pipe",
    });
    // Mirror build-plugin.mjs: package.json + fingerprinted build-info.json.
    fs.writeFileSync(path.join(tmpDir, "package.json"), `${JSON.stringify({ type: "module" })}\n`, "utf8");
    const freshFingerprint = distFingerprint(tmpDir);
    const expectedBuildInfo = `${JSON.stringify({ version: buildInfo.version, build_fingerprint: freshFingerprint }, null, 2)}\n`;
    const freshFiles = [...listAllDistFiles(tmpDir), "build-info.json"].sort();
    const distFiles = listAllDistFiles(distDir);
    assert.ok(
      !distFiles.some((name) => name.endsWith(".map") || name.endsWith(".d.ts")),
      `dist/ must contain no .map/.d.ts strays: ${distFiles.join(", ")}`,
    );
    assert.deepEqual(distFiles, freshFiles, "dist/ exact file set must match fresh build output — run pnpm run build:plugin");
    for (const rel of distFiles) {
      const a = fs.readFileSync(path.join(distDir, ...rel.split("/")));
      const b =
        rel === "build-info.json"
          ? Buffer.from(expectedBuildInfo, "utf8")
          : fs.readFileSync(path.join(tmpDir, ...rel.split("/")));
      assert.ok(a.equals(b), `dist/${rel} is stale vs src/bridge/ — run pnpm run build:plugin`);
    }
    assert.equal(freshFingerprint, buildInfo.build_fingerprint, "fresh fingerprint must match build-info");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
