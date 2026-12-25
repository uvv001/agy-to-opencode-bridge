import assert from "node:assert/strict";
import { execFile as execFileCb, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  containsKnownSecret,
  redactSecrets,
  registerKnownSecret,
  scrubbedEnv,
} from "../../../src/bridge/env.ts";
import { extractLatestIdleError, type SessionMessage } from "../../../src/bridge/opencode.ts";
import {
  buildVerificationEnv,
  NON_USERNS_RESIDUAL_EXPOSURES,
  probeBwrapSandbox,
  runVerificationGate,
  validateTaskMode,
  validateVerificationCommand,
  validateVerificationInput,
  type NormalizedVerification,
} from "../../../src/bridge/verify.ts";
import { EXPECTED_TOOL_NAMES } from "../../../src/bridge/tools.ts";
import { REPO_ROOT } from "../lib/opencode-client.ts";
import {
  makeIsolatedStateDir,
  resolveBridgeServerPath,
  resolveCompatTestModel,
  resolvePluginRoot,
  shutdownTestDaemon,
} from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);
const BRIDGE_SERVER = resolveBridgeServerPath();
const PLUGIN_ROOT = resolvePluginRoot();
const UNIT_ONLY = process.argv.includes("--unit-only") || process.env.M1_4_E2E_UNIT_ONLY === "1";
const MODEL = UNIT_ONLY ? "mock-provider/mock-model#low" : resolveCompatTestModel("M1_4_E2E_MODEL");
const RUN_SUFFIX = Date.now().toString(36).slice(-6);

const CREATED_TASKS: string[] = [];
function trackTask(id: string): string {
  CREATED_TASKS.push(id);
  return id;
}

const TEMP_DIRS: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

async function runGitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, env: scrubbedEnv(), encoding: "utf8" });
  return stdout;
}

async function makeTempRepo(prefix: string, files: Record<string, string>): Promise<string> {
  const dir = makeTempDir(prefix);
  await runGitIn(dir, ["init", "-q", "-b", "main"]);
  await runGitIn(dir, ["config", "user.email", "m14@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m14-test"]);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  await runGitIn(dir, ["add", "-A"]);
  await runGitIn(dir, ["commit", "-qm", "init"]);
  return dir;
}

function siblingOffloadDir(repo: string): string {
  const resolved = path.resolve(repo);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.offload`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

/* ------------------------------ unit: validators --------------------------- */

function unitVerifyValidatorMatrix(): void {
  // Modes
  for (const m of ["implement", "fix", "refactor", "review", "research", "docs"]) {
    assert.equal(validateTaskMode(m), m);
  }
  assert.equal(validateTaskMode(undefined), undefined);
  for (const badMode of ["", "Implement", "deploy", 42, null, true, {}]) {
    assert.throws(() => validateTaskMode(badMode), /mode/i, `invalid mode ${JSON.stringify(badMode)}`);
  }

  const validCommands: string[][] = [
    ["pnpm", "test"],
    ["pnpm", "run", "typecheck"],
    ["pnpm", "run", "test:e2e", "--runInBand"],
    ["pnpm", "exec", "tsc", "--noEmit"],
    ["pnpm", "exec", "vitest", "run", "tests/a.test.ts"],
    ["pnpm", "typecheck"],
    ["pnpm", "lint"],
    ["pnpm", "build"],
    ["pnpm", "check"],
    ["npm", "test"],
    ["npm", "run", "lint"],
    ["npm", "run-script", "test:unit"],
    ["yarn", "test"],
    ["yarn", "run", "build"],
    ["node", "--test", "tests/a.test.ts", "tests/b.test.ts"],
    ["node", "--test", "--test-name-pattern=foo", "tests/a.test.js"],
    ["node", "--test", "--experimental-strip-types", "--no-warnings", "a.test.ts"],
    ["node", "--test", "--test-only", "--test-force-exit", "--test-reporter=spec", "a.test.js"],
    ["tsc", "--noEmit"],
    ["tsc", "--noEmit", "--strict", "--skipLibCheck", "--pretty", "false"],
    ["tsc", "-p", "tsconfig.json", "--noEmit"],
    ["tsc", "--project", "packages/app/tsconfig.json", "--noEmit"],
    ["tsc", "--noEmit", "--project=tsconfig.test.json"],
    ["go", "test", "./..."],
    ["go", "vet", "./..."],
    ["go", "test", "-run", "TestFoo", "-count=1", "./pkg/foo"],
    ["go", "test", "-v", "-race", "-cover", "-timeout=60s", "./..."],
    ["cargo", "test", "--all-targets"],
    ["cargo", "check", "--locked"],
    ["cargo", "clippy", "--workspace", "--all-features"],
    ["pytest", "-q", "tests/test_a.py"],
    ["pytest", "-k", "foo", "--tb=short", "tests"],
    ["vitest", "run", "tests/a.test.ts"],
    ["jest", "--runInBand", "tests/a.test.ts"],
    ["eslint", "--max-warnings=0", "src"],
    ["ruff", "check", "."],
    ["ruff", "check", "--select", "E,F", "src"],
    ["ruff", "format", "--check", "."],
    ["mypy", "--strict", "src"],
    ["mypy", "--ignore-missing-imports", "--python-version", "3.12", "src"],
    ["dotnet", "test", "--no-restore", "--nologo", "tests/App.Tests"],
    ["dotnet", "build", "--configuration", "Release", "."],
  ];
  for (const argv of validCommands) {
    const normalized = validateVerificationCommand(argv);
    assert.deepEqual(normalized, argv, `valid command must pass: ${argv.join(" ")}`);
    assert.notEqual(normalized, argv, "must return a defensive copy");
  }

  const rejected: Array<[string[], RegExp, string]> = [];
  const add = (argv: string[], pattern: RegExp, label?: string) => {
    rejected.push([argv, pattern, label ?? argv.join(" ")]);
  };

  // Unanchored binaries / shells / interpreters / paths
  for (const bin of [
    "sh",
    "bash",
    "zsh",
    "env",
    "npx",
    "agy",
    "opencode",
    "python",
    "python3",
    "find",
    "awk",
    "sed",
    "perl",
    "ruby",
    "/usr/bin/node",
    "./node",
    "../node",
    "node ",
    "NODE",
  ]) {
    add([bin, "test"], /not allowlisted|bare basename|not allowed/i, `binary ${bin}`);
  }
  // Forbidden global code-exec / config / loader flags
  for (const argv of [
    ["node", "--test", "-e", "console.log(1)"],
    ["node", "-e", "1"],
    ["node", "-e1"],
    ["node", "--eval=1"],
    ["node", "--print", "1"],
    ["node", "--test", "--require", "x"],
    ["node", "--test", "-r", "x"],
    ["node", "--test", "-rfoo"],
    ["node", "--test", "--import=foo"],
    ["node", "--test", "--loader", "foo"],
    ["node", "--test", "--experimental-loader=foo"],
    ["node", "--test", "--env-file=.env"],
    ["node", "--test", "--inspect"],
    ["node", "--test", "--inspect-brk=9229"],
    ["node", "--test", "--inspect-wait"],
    ["node", "--test", "--toolexec", "x"],
    ["pnpm", "test", "--script-shell=/bin/sh"],
    ["npm", "test", "--script-shell", "/bin/sh"],
    ["npm", "test", "--config=evil"],
    ["npm", "test", "--userconfig=.npmrc"],
    ["npm", "test", "--globalconfig=.npmrc"],
    ["pytest", "-c", "pytest.ini"],
    ["pytest", "-p", "evil_plugin"],
    ["pytest", "-o", "addopts=x"],
    ["pytest", "--rootdir=/tmp"],
    ["pytest", "--confcutdir=../x"],
    ["tsc", "--noEmit", "-p", "../tsconfig.json"],
    ["tsc", "--noEmit", "-p", "/abs/tsconfig.json"],
    ["tsc", "--noEmit", "-p", "tsconfig.js"],
    ["tsc", "--noEmit", "--project=../tsconfig.json"],
    ["tsc", "--noEmit", "-pfoo.json"],
    ["eslint", "--rulesdir", "rules", "src"],
    ["eslint", "--plugin", "evil", "src"],
    ["eslint", "--fix", "src"],
    ["eslint", "-o", "out.json", "src"],
    ["go", "test", "-o", "out.bin", "./..."],
    ["go", "test", "-modfile=other.mod", "./..."],
    ["go", "test", "-overlay", "overlay.json", "./..."],
    ["go", "test", "-exec", "sh", "./..."],
    ["cargo", "test", "--manifest-path", "../Cargo.toml"],
    ["cargo", "test", "--target-dir=/tmp/target"],
    ["cargo", "build"],
    ["dotnet", "test", "/p:Configuration=Release"],
    ["dotnet", "test", "-p:Configuration=Release"],
    ["dotnet", "build", "-o", "out"],
    ["dotnet", "run"],
    ["vitest", "--root", "/"],
    ["jest", "--config", "jest.config.js"],
    ["mypy", "--config-file", "mypy.ini", "src"],
    ["mypy", "--cache-dir", "/tmp/cache", "src"],
    ["ruff", "format", "."],
    ["ruff", "check", "--fix", "."],
  ]) {
    add(argv, /forbidden|unsafe|allowlist|rejected|required|must/i, `flag ${argv.join(" ")}`);
  }
  // Forbidden per-binary subcommands
  for (const argv of [
    ["pnpm", "install"],
    ["pnpm", "add", "x"],
    ["pnpm", "dlx", "x"],
    ["pnpm", "store", "x"],
    ["pnpm", "publish"],
    ["pnpm", "patch"],
    ["pnpm", "env"],
    ["pnpm", "config"],
    ["npm", "exec", "x"],
    ["npm", "install"],
    ["npm", "ci"],
    ["npm", "publish"],
    ["npm", "config"],
    ["yarn", "add", "x"],
    ["yarn", "install"],
    ["node", "script.js"],
    ["node", "--test"],
    ["tsc", "--strict"],
    ["tsc", "--noEmit", "file.ts"],
    ["pnpm", "exec", "sh"],
    ["pnpm", "exec", "node", "--test", "x"],
    ["pnpm", "exec", "tsx", "script.ts"],
    ["eslint", "--format", "./evil.js", "src"],
    ["eslint", "--format=/tmp/evil.js", "src"],
    ["vitest", "run", "--reporter", "./evil.mjs"],
    ["vitest", "run", "--reporter=/tmp/evil.mjs"],
    ["pnpm", "test", "--reporter", "./evil.mjs"],
    ["pnpm", "run", "test", "/etc/passwd"],
    ["npm", "run", "test", "/tmp/evil.js"],
    ["yarn", "run", "test", "/etc/hosts"],
  ]) {
    // `node --test` alone is structurally allowed (no positional files); skip that case below.
    if (argv.length === 2 && argv[0] === "node" && argv[1] === "--test") {
      continue;
    }
    add(argv, /forbidden|allowlist|allow|required|subcommand|must|unsafe|absolute|module/i, `subcommand ${argv.join(" ")}`);
  }
  // Metacharacters / control chars / traversal / sensitive paths
  const metachars: Array<[string, string]> = [
    ["a;b", "semicolon"],
    ["a|b", "pipe"],
    ["a&b", "ampersand"],
    ["a`b", "backtick"],
    ["a$(b)", "cmd substitution"],
    ["a${b}", "param expansion"],
    ["a>(b)", "process substitution out"],
    ["a<(b)", "process substitution in"],
    ["a>b", "redirect out"],
    ["a<b", "redirect in"],
    ["a\nb", "newline"],
    ["a\rb", "carriage return"],
    ["a\x00b", "nul"],
    ["a\tb", "tab"],
  ];
  for (const [bad, label] of metachars) {
    add(["node", "--test", bad], /control characters|metacharacters|unsafe/i, `metachar ${label}`);
  }
  // Shell smuggling / expansion payloads in package-manager runner args.
  for (const argv of [
    ["pnpm", "test", "$IFS"],
    ["npm", "test", "$HOME"],
    ["yarn", "test", "$'x'"],
    ["pnpm", "test", "\"x\""],
    ["pnpm", "test", "a\\b"],
  ]) {
    add(argv, /metacharacters|unsafe/i, `package manager shell smuggling ${argv.join(" ")}`);
  }
  for (const argv of [
    ["node", "--test", "~/x.js"],
    ["node", "--test", "../escape.test.js"],
    ["node", "--test", "tests/../x.js"],
    ["node", "--test", "tests/.."],
    ["node", "--test", "/abs.test.js"],
    ["node", "--test", "a/.ssh/id_rsa"],
    ["node", "--test", "a/.gnupg/key"],
    ["node", "--test", "a/.aws/credentials"],
    ["node", "--test", "a/.gemini/token"],
    ["node", "--test", "a/.opencode/x"],
    ["node", "--test", "/home/x/.config/opencode/x"],
    ["node", "--test", "/home/x/.local/state/opencode/service.json"],
    ["tsc", "--noEmit", "-p", "a/.ssh/tsconfig.json"],
    ["pytest", "-k", "a;b"],
  ]) {
    add(argv, /traversal|sensitive|forbidden|metachar|relative|must|unsafe/i, `path ${argv.join(" ")}`);
  }
  // Structural arg bounds and types
  add(["node", "--test", "x".repeat(513)], /512|characters/i, "arg >512 chars");
  add(["node", "--test", ""], /1\.\.512|characters/i, "empty arg");
  rejected.push([[123 as unknown as string, "--test"], /string/i, "non-string arg"] as unknown as [string[], RegExp, string]);
  assert.ok(rejected.length >= 25, `expected >=25 rejected cases, got ${rejected.length}`);
  for (const [argv, pattern, label] of rejected) {
    assert.throws(
      () => validateVerificationCommand(argv),
      pattern,
      `validator must reject ${label}: ${JSON.stringify(argv)}`,
    );
  }

  // Built-in formatters/reporters must still be accepted.
  assert.deepEqual(validateVerificationCommand(["eslint", "--format", "stylish", "src"]), ["eslint", "--format", "stylish", "src"]);
  assert.deepEqual(validateVerificationCommand(["vitest", "run", "--reporter", "verbose"]), ["vitest", "run", "--reporter", "verbose"]);
  assert.deepEqual(validateVerificationCommand(["pnpm", "test", "--reporter", "dot"]), ["pnpm", "test", "--reporter", "dot"]);

  // validateVerificationInput behavior + backward compatibility
  assert.deepEqual(validateVerificationInput(undefined), { ok: true, normalized: undefined });
  assert.deepEqual(validateVerificationInput(undefined, { mode: "review" }), {
    ok: true,
    normalized: undefined,
  });
  assert.deepEqual(validateVerificationInput(undefined, { mode: "docs" }), {
    ok: true,
    normalized: undefined,
  });
  for (const mode of ["implement", "fix"] as const) {
    const missing = validateVerificationInput(undefined, { mode });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.reason, /verification is required/i);
  }
  const valid = validateVerificationInput(
    { commands: [{ argv: ["node", "--test", "a.test.js"] }] },
    { mode: "implement" },
  );
  assert.equal(valid.ok, true);
  if (valid.ok && valid.normalized) {
    assert.equal(valid.normalized.timeout_seconds, 1200);
    assert.deepEqual(valid.normalized.commands[0]?.argv, ["node", "--test", "a.test.js"]);
  } else {
    assert.fail("valid verification must normalize");
  }
  const withTimeout = validateVerificationInput({
    commands: [{ argv: ["pnpm", "test"] }],
    timeout_seconds: 30,
  });
  assert.equal(withTimeout.ok, true);
  if (withTimeout.ok) assert.equal(withTimeout.normalized?.timeout_seconds, 30);

  const badInputs: Array<[unknown, RegExp, string]> = [
    [null, /plain object/i, "null"],
    [[], /plain object/i, "array"],
    ["x", /plain object/i, "string"],
    [42, /plain object/i, "number"],
    [{ commands: [] }, /1\.\.16/, "empty commands"],
    [{ commands: Array.from({ length: 17 }, () => ({ argv: ["pnpm", "test"] })) }, /1\.\.16/, "17 commands"],
    [{ commands: [{ argv: ["pnpm", "test"] }], extra: 1 }, /unknown field/i, "unknown field"],
    [{ commands: [{ argv: ["pnpm", "test"], extra: 1 }] }, /unknown field/i, "command unknown field"],
    [{ commands: [42] }, /plain object/i, "command not object"],
    [{ commands: [{ argv: "pnpm test" }] }, /rejected/i, "argv not array"],
    [{ commands: [{ argv: ["pnpm", "test"] }], timeout_seconds: 0 }, /timeout_seconds/i, "timeout 0"],
    [{ commands: [{ argv: ["pnpm", "test"] }], timeout_seconds: 7201 }, /timeout_seconds/i, "timeout 7201"],
    [{ commands: [{ argv: ["pnpm", "test"] }], timeout_seconds: 1.5 }, /timeout_seconds/i, "timeout float"],
    [{ commands: [{ argv: ["pnpm", "test"] }], timeout_seconds: "60" }, /timeout_seconds/i, "timeout string"],
    [{ commands: [{ argv: Array.from({ length: 65 }, () => "x") }] }, /rejected/i, "65 args"],
  ];
  for (const [input, pattern, label] of badInputs) {
    const res = validateVerificationInput(input);
    assert.equal(res.ok, false, `must reject ${label}`);
    if (!res.ok) assert.match(res.reason, pattern, `reason for ${label}: ${res.reason}`);
  }

  console.log(JSON.stringify({ step: "unit-verify-validator-matrix", ok: true, rejected: rejected.length, valid: validCommands.length }));
}

/* --------------------------- unit: idle error helper ----------------------- */

function unitIdleErrorHelper(): void {
  const secret = `m14-super-secret-${RUN_SUFFIX}`;
  registerKnownSecret(secret);
  assert.equal(containsKnownSecret(secret), true);
  assert.equal(containsKnownSecret("Basic dXNlcjpwYXNzd29yZA=="), true);
  assert.equal(containsKnownSecret("Bearer abcdef123456"), true);
  assert.equal(containsKnownSecret("plain value"), false);

  const redactedResult = redactSecrets({ passed: false, password: "secret", db_pass: "secret2" });
  assert.deepEqual(redactedResult, {
    passed: false,
    password: "[REDACTED]",
    db_pass: "[REDACTED]",
  });

  const messages: SessionMessage[] = [
    {
      type: "assistant",
      content: [{ type: "text", text: "working" }],
    },
    {
      type: "idle",
      error: {
        type: "provider.free-limit",
        status: 429,
        retryAfterMs: 60000,
        message: `rate limited; auth=Bearer abcdef123456 secret=${secret}`,
      },
    },
  ];
  const extracted = extractLatestIdleError(messages);
  assert.ok(extracted, "idle error must be extracted");
  assert.match(extracted, /type=provider\.free-limit/);
  assert.match(extracted, /status=429/);
  assert.match(extracted, /retryAfterMs=60000/);
  assert.match(extracted, /message=/);
  assert.equal(extracted.includes(secret), false, "known secret must be redacted");
  assert.equal(extracted.includes("abcdef123456"), false, "bearer token must be redacted");
  assert.equal(extractLatestIdleError([{ type: "assistant" }]), undefined);
  assert.equal(extractLatestIdleError([{ type: "idle" }]), undefined);
  // Latest (first in descending order) idle message wins.
  const desc: SessionMessage[] = [
    { type: "idle", error: { type: "latest.err", status: 500 } },
    { type: "idle", error: { type: "older.err", status: 429 } },
  ];
  assert.match(String(extractLatestIdleError(desc)), /latest\.err/);
  // Ascending order (oldest first) must also pick the latest idle message.
  const asc: SessionMessage[] = [
    { type: "idle", error: { type: "older.err", status: 429 } },
    { type: "idle", error: { type: "latest.err", status: 500 } },
  ];
  assert.match(String(extractLatestIdleError(asc, "asc")), /latest\.err/);
  assert.match(String(extractLatestIdleError(asc, "desc")), /older\.err/);

  console.log(JSON.stringify({ step: "unit-extract-idle-error", ok: true }));
}

/* ---------------------------- unit: env builder ---------------------------- */

function unitVerificationEnv(): void {
  const ephemeralHome = makeTempDir("oc-m14home-");
  const saved: Record<string, string | undefined> = {};
  const setEnv = (key: string, value: string) => {
    if (!(key in saved)) saved[key] = process.env[key];
    process.env[key] = value;
  };
  const secret = `runtime-secret-${RUN_SUFFIX}`;
  registerKnownSecret(secret);
  try {
    setEnv("ANTIGRAVITY_TOKEN", "antigravity-token-value");
    setEnv("ANTIGRAVITY_CONVERSATION_ID", "conv-12345");
    setEnv("OPENCODE_PASSWORD", "opencode-password-xyz");
    setEnv("OPENCODE_SERVICE_TOKEN", "opencode-svc-token");
    setEnv("OPENCODE_API_KEY", "opencode-api-key-value");
    setEnv("BASH_FUNC_evil%%", "() { :; }; echo pwned");
    setEnv("GOFLAGS", "-modfile=/tmp/evil.mod");
    setEnv("RUSTC_WRAPPER", "/tmp/evil-wrapper");
    setEnv("PYTEST_PLUGINS", "evil_plugin");
    setEnv("DOTNET_STARTUP_HOOKS", "/tmp/evil-hook.dll");
    setEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
    setEnv("XDG_RUNTIME_DIR", "/run/user/1000");
    setEnv("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE");
    setEnv("GOOGLE_APPLICATION_CREDENTIALS", "/tmp/google-creds.json");
    setEnv("GCP_PROJECT", "gcp-project");
    setEnv("GH_TOKEN", "gh-token-value");
    setEnv("GITHUB_TOKEN", "github-token-value");
    setEnv("NPM_TOKEN", "npm-token-value");
    setEnv("PNPM_TOKEN", "pnpm-token-value");
    setEnv("OPENAI_API_KEY", "openai-key");
    setEnv("ANTHROPIC_API_KEY", "anthropic-key");
    setEnv("SSH_AUTH_SOCK", "/tmp/ssh.sock");
    setEnv("GPG_AGENT_INFO", "/tmp/gpg");
    setEnv("HTTP_PROXY", "http://127.0.0.1:8080");
    setEnv("HTTPS_PROXY", "http://127.0.0.1:8080");
    setEnv("ALL_PROXY", "socks5://127.0.0.1:1080");
    setEnv("NODE_OPTIONS", "--require /tmp/evil.js");
    setEnv("LD_PRELOAD", "/tmp/evil.so");
    setEnv("LD_LIBRARY_PATH", "/tmp/lib");
    setEnv("BASH_ENV", "/tmp/evil.sh");
    setEnv("ENV", "/tmp/evil.sh");
    setEnv("PYTHONPATH", "/tmp/py");
    setEnv("GIT_ASKPASS", "/bin/echo");
    setEnv("GIT_SSH_COMMAND", "ssh -o ProxyCommand=evil");
    setEnv("M14_AUTH_HEADER", "Basic dXNlcjpwYXNzd29yZA==");
    setEnv("M14_CUSTOM_SECRET", `prefix ${secret} suffix`);
    setEnv("M14_BEARER_VALUE", "Bearer abcdef1234567890");
    // Benign key names whose VALUES carry secret material must still be stripped.
    setEnv("M14_BENIGN_HEADER", "Basic dXNlcjpwYXNzd29yZA==");
    setEnv("M14_BENIGN_NOTE", `contains ${secret} inside`);
    const home = os.homedir();
    setEnv(
      "PATH",
      [
        path.join(home, ".opencode", "bin"),
        path.join(home, ".ssh", "bin"),
        path.join(home, ".gemini", "bin"),
        path.join(home, ".gnupg", "bin"),
        path.join(home, ".aws", "bin"),
        "/tmp/antigravity-tool/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(path.delimiter),
    );

    const env = buildVerificationEnv(ephemeralHome);
    assert.equal(env.HOME, ephemeralHome);
    assert.equal(env.XDG_CONFIG_HOME, path.join(ephemeralHome, ".config"));
    assert.equal(env.XDG_CACHE_HOME, path.join(ephemeralHome, ".cache"));
    assert.equal(env.XDG_STATE_HOME, path.join(ephemeralHome, ".state"));
    assert.equal(env.TMPDIR, path.join(ephemeralHome, "tmp"));
    assert.equal(env.COREPACK_HOME, path.join(ephemeralHome, ".corepack"));
    assert.equal(env.CI, "1");
    assert.equal(env.NO_COLOR, "1");
    assert.equal(env.npm_config_offline, "true");
    assert.equal(env.npm_config_update_notifier, "false");
    assert.equal(env.pnpm_config_verify_deps_before_run, "false");
    assert.equal(env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN, "false");
    assert.equal(env.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS, "false");
    assert.equal(env.pnpm_config_manage_package_manager_versions, "false");

    const allowedOfflineKeys = new Set([
      "npm_config_offline",
      "npm_config_update_notifier",
      "pnpm_config_verify_deps_before_run",
      "PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN",
      "PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS",
      "pnpm_config_manage_package_manager_versions",
    ]);
    for (const key of Object.keys(env)) {
      assert.equal(/^ANTIGRAVITY_/i.test(key), false, `ANTIGRAVITY key leaked: ${key}`);
      assert.equal(/^OPENCODE_/i.test(key), false, `OPENCODE key leaked: ${key}`);
      if (!allowedOfflineKeys.has(key)) {
        assert.equal(/^(?:AWS_|GOOGLE_|GCP_|GH_|GITHUB_|NPM_|PNPM_|OPENAI_|ANTHROPIC_|SSH_|GPG_|DYLD_|GIT_SSH)/i.test(key), false, `secret-prefixed key leaked: ${key}`);
      }
    }
    for (const key of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "BASH_ENV",
      "ENV",
      "PYTHONPATH",
      "GIT_ASKPASS",
      "GIT_SSH_COMMAND",
      "M14_AUTH_HEADER",
      "M14_CUSTOM_SECRET",
      "M14_BEARER_VALUE",
      "M14_BENIGN_HEADER",
      "M14_BENIGN_NOTE",
      "BASH_FUNC_evil%%",
      "GOFLAGS",
      "RUSTC_WRAPPER",
      "PYTEST_PLUGINS",
      "DOTNET_STARTUP_HOOKS",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_RUNTIME_DIR",
      "OPENCODE_API_KEY",
    ]) {
      assert.equal(env[key], undefined, `env key must be stripped: ${key}`);
    }
    for (const [key, value] of Object.entries(env)) {
      assert.equal(containsKnownSecret(String(value)), false, `secret-bearing env value leaked for ${key}`);
    }
    const pathSegments = String(env.PATH ?? "").split(path.delimiter);
    assert.ok(pathSegments.includes("/usr/bin"), "PATH must keep /usr/bin");
    for (const seg of pathSegments) {
      assert.equal(/antigravity|opencode/i.test(seg), false, `sanitized PATH contains forbidden segment: ${seg}`);
      assert.equal(seg.includes(".ssh") || seg.includes(".gemini") || seg.includes(".gnupg") || seg.includes(".aws") || seg.includes(".opencode"), false, `sanitized PATH contains sensitive segment: ${seg}`);
    }
    console.log(JSON.stringify({ step: "unit-verification-env", ok: true }));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/* ----------------------- direct sandbox tier verification ----------------- */

function parseProbeMarker(logText: string): Record<string, unknown> {
  const line = logText
    .split(/\r?\n/)
    .find((l) => l.startsWith("M14_PROBE "));
  assert.ok(line, `probe marker missing from verification log:\n${logText.slice(0, 1200)}`);
  return JSON.parse(line.slice("M14_PROBE ".length)) as Record<string, unknown>;
}

async function directSandboxTierTests(): Promise<void> {
  const worktree = makeTempDir("oc-m14work-");
  const taskDir = makeTempDir("oc-m14task-");
  const fakeHome = makeTempDir("oc-m14realhome-");
  fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".ssh", "probe-secret"), "SSH_MARKER", "utf8");
  fs.mkdirSync(path.join(fakeHome, ".local", "state", "opencode"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".local", "state", "opencode", "probe-secret"), "OC_STATE_MARKER", "utf8");
  fs.mkdirSync(path.join(fakeHome, ".config", "opencode"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".config", "opencode", "probe-secret"), "OC_CONFIG_MARKER", "utf8");
  fs.mkdirSync(path.join(fakeHome, ".cargo"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".cargo", "credentials.toml"), "CARGO_CRED_MARKER", "utf8");

  const hostTmpMarkerPath = path.join(makeTempDir("oc-m14hosttmp-"), "host-marker.txt");
  fs.writeFileSync(hostTmpMarkerPath, "HOST_TMP_MARKER", "utf8");
  let varTmpMarkerPath = path.join("/var/tmp", `oc-m14-vartmp-marker-${RUN_SUFFIX}.txt`);
  try {
    fs.writeFileSync(varTmpMarkerPath, "VAR_TMP_MARKER", "utf8");
    TEMP_DIRS.push(varTmpMarkerPath);
  } catch {
    varTmpMarkerPath = path.join("/var/tmp", `oc-m14-vartmp-missing-${RUN_SUFFIX}.txt`);
  }
  let outsideSecretDir: string;
  try {
    outsideSecretDir = fs.mkdtempSync(path.join("/var/tmp", "oc-m14outside-"));
    TEMP_DIRS.push(outsideSecretDir);
  } catch {
    outsideSecretDir = makeTempDir("oc-m14outside-");
  }
  const outsideSecretPath = path.join(outsideSecretDir, "secret.txt");
  fs.writeFileSync(outsideSecretPath, "OUTSIDE_SECRET_MARKER", "utf8");

  const serverConnections: number[] = [];
  const server = net.createServer((socket) => {
    serverConnections.push(Date.now());
    socket.on("error", () => undefined);
    socket.end("ok");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;

  const probeSource = `import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";

const fakeHome = ${JSON.stringify(fakeHome)};
const hostTmpMarkerPath = ${JSON.stringify(hostTmpMarkerPath)};
const varTmpMarkerPath = ${JSON.stringify(varTmpMarkerPath)};
const outsideSecretPath = ${JSON.stringify(outsideSecretPath)};
const port = ${port};
function canRead(p) {
  try { fs.readFileSync(p, "utf8"); return true; } catch { return false; }
}
function canListDir(p) {
  try { fs.readdirSync(p); return true; } catch { return false; }
}
function tryConnect() {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
    s.setTimeout(500, () => { s.destroy(); resolve(false); });
  });
}
test("m14 sandbox probe", async () => {
  const badEnv = Object.keys(process.env).filter((k) => /^(ANTIGRAVITY_|OPENCODE_|AWS_|GH_|GITHUB_)/.test(k));
  const marker = {
    badEnv,
    readSsh: canRead(fakeHome + "/.ssh/probe-secret"),
    readOpencodeState: canRead(fakeHome + "/.local/state/opencode/probe-secret"),
    readOpencodeConfig: canRead(fakeHome + "/.config/opencode/probe-secret"),
    readCargoCredentials: canRead(fakeHome + "/.cargo/credentials.toml"),
    readHostTmpMarker: canRead(hostTmpMarkerPath),
    readVarTmpMarker: canRead(varTmpMarkerPath),
    runVisible: canListDir("/run"),
    readOutsideNodeModulesSecret: canRead(outsideSecretPath),
    networkReachable: await tryConnect(),
    home: process.env.HOME,
    ci: process.env.CI,
    noColor: process.env.NO_COLOR,
  };
  console.log("M14_PROBE " + JSON.stringify(marker));
  assert.deepEqual(badEnv, []);
  assert.notEqual(process.env.HOME, fakeHome);
  assert.equal(process.env.CI, "1");
});
`;
  fs.writeFileSync(path.join(worktree, "probe.test.mjs"), probeSource, "utf8");

  const verification: NormalizedVerification = {
    commands: [{ argv: ["node", "--test", "probe.test.mjs"] }],
    timeout_seconds: 30,
  };
  const realHome = process.env.HOME;
  const savedSandboxEnv = process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX;
  try {
    process.env.HOME = fakeHome;

    // Force fallback tier even if bwrap works on this host.
    process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX = "fallback";
    const fallbackReceipt = await runVerificationGate({
      taskId: "m14directfb",
      taskDir,
      worktree,
      repoRoot: worktree,
      verification,
    });
    assert.equal(fallbackReceipt.passed, true, `fallback gate must pass: ${JSON.stringify(fallbackReceipt)}`);
    assert.equal(fallbackReceipt.sandbox, "non-userns-fallback");
    assert.ok(fallbackReceipt.sandbox_reason && fallbackReceipt.sandbox_reason.length > 0);
    assert.deepEqual(fallbackReceipt.residual_exposures, [...NON_USERNS_RESIDUAL_EXPOSURES]);
    assert.deepEqual(fallbackReceipt.residual_exposures, [
      "Does not hide ~/.ssh, ~/.local/state/opencode, ~/.config/opencode, or other host filesystem paths",
      "Does not isolate or block host network access",
      "Does not isolate host PID namespace",
    ]);
    assert.equal(fallbackReceipt.commands.length, 1);
    const fbCmd = fallbackReceipt.commands[0]!;
    assert.equal(fbCmd.exit_code, 0);
    assert.equal(fbCmd.passed, true);
    assert.equal(fbCmd.timed_out, false);
    assert.ok(fbCmd.tail.length <= 300);
    assert.equal(fbCmd.log_file, "verify-0.log");
    const fbLogPath = path.join(taskDir, fbCmd.log_file);
    assert.equal(fs.statSync(fbLogPath).mode & 0o777, 0o600);
    const fbLog = fs.readFileSync(fbLogPath, "utf8");
    const fbMarker = parseProbeMarker(fbLog);
    assert.deepEqual(fbMarker.badEnv, []);
    assert.equal(fbMarker.readSsh, true, "fallback must honestly lack fs hiding");
    assert.equal(fbMarker.readOpencodeState, true);
    assert.equal(fbMarker.networkReachable, true, "fallback must honestly lack network isolation");
    assert.notEqual(fbMarker.home, fakeHome);
    assert.ok(String(fbMarker.home).startsWith("/tmp/oc-verify-"), `fallback HOME should be ephemeral: ${String(fbMarker.home)}`);
    assert.equal(fbMarker.ci, "1");
    assert.equal(fbMarker.noColor, "1");
    console.log(JSON.stringify({ step: "direct-fallback-tier", ok: true, sandbox: fallbackReceipt.sandbox, token_estimate: estimateTokens(fallbackReceipt) }));

    // Real probe (no forced fallback): if bwrap works on this host, verify it
    // hides ~/.ssh / ~/.local/state/opencode / ~/.config/opencode and blocks loopback network.
    delete process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX;
    const probe = probeBwrapSandbox();
    if (probe.available) {
      // Attacker-controlled worktree/node_modules symlink pointing outside
      // repoRoot must never be mounted or readable inside bwrap.
      const worktreeNodeModules = path.join(worktree, "node_modules");
      try {
        fs.rmSync(worktreeNodeModules, { recursive: true, force: true });
      } catch {
        // absent
      }
      fs.symlinkSync(outsideSecretDir, worktreeNodeModules, "dir");

      const taskDirBwrap = makeTempDir("oc-m14taskbw-");
      const bwrapVerification: NormalizedVerification = {
        commands: [{ argv: ["node", "--test", "probe.test.mjs"] }],
        timeout_seconds: 30,
      };
      const bwrapReceipt = await runVerificationGate({
        taskId: "m14directbw",
        taskDir: taskDirBwrap,
        worktree,
        repoRoot: worktree,
        verification: bwrapVerification,
      });
      assert.equal(bwrapReceipt.passed, true, `bwrap gate must pass: ${JSON.stringify(bwrapReceipt)}`);
      assert.equal(bwrapReceipt.sandbox, "bwrap");
      assert.deepEqual(bwrapReceipt.residual_exposures, []);
      assert.equal(bwrapReceipt.commands[0]?.exit_code, 0);
      const bwLogFile = bwrapReceipt.commands[0]!.log_file;
      assert.equal(bwLogFile, "verify-0.log");
      const bwLog = fs.readFileSync(path.join(taskDirBwrap, bwLogFile), "utf8");
      const bwMarker = parseProbeMarker(bwLog);
      assert.equal(bwMarker.readSsh, false, "bwrap must hide ~/.ssh");
      assert.equal(bwMarker.readOpencodeState, false, "bwrap must hide ~/.local/state/opencode");
      assert.equal(bwMarker.readOpencodeConfig, false, "bwrap must hide ~/.config/opencode");
      assert.equal(bwMarker.readCargoCredentials, false, "bwrap must hide ~/.cargo/credentials.toml");
      assert.equal(bwMarker.readHostTmpMarker, false, "bwrap must hide host /tmp marker files");
      assert.equal(bwMarker.readVarTmpMarker, false, "bwrap must hide host /var/tmp marker files");
      assert.equal(bwMarker.runVisible, false, "bwrap must not expose host /run");
      assert.equal(
        bwMarker.readOutsideNodeModulesSecret,
        false,
        "bwrap must not mount an attacker-controlled worktree/node_modules symlink pointing outside repoRoot",
      );
      assert.equal(bwMarker.networkReachable, false, "bwrap must block loopback network");
      assert.equal(bwMarker.home, "/tmp/oc-verify-home");
      assert.deepEqual(bwMarker.badEnv, []);
      console.log(JSON.stringify({ step: "direct-bwrap-tier", ok: true, sandbox: bwrapReceipt.sandbox }));
    } else {
      console.log(JSON.stringify({ step: "direct-bwrap-tier", skipped: true, reason: probe.reason ?? "bwrap unavailable" }));
    }
  } finally {
    if (savedSandboxEnv === undefined) delete process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX;
    else process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX = savedSandboxEnv;
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/* ------------------- direct compactness + abort gate tests ---------------- */

async function directVerificationAbortAndCompactnessTests(): Promise<void> {
  const savedSandboxEnv = process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX;
  try {
    // Force fallback for deterministic, fast direct command tests.
    process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX = "fallback";

    // 3-failing-command receipt/wake verification block must stay compact.
    const compactWorktree = makeTempDir("oc-m14cmpwork-");
    const compactTaskDir = makeTempDir("oc-m14cmptask-");
    for (let i = 1; i <= 3; i += 1) {
      fs.writeFileSync(
        path.join(compactWorktree, `fail-${i}.test.mjs`),
        `import test from "node:test";\n` +
          `import assert from "node:assert/strict";\n` +
          `test("m14 direct fail ${i}", () => { assert.equal(${i}, 0); });\n`,
        "utf8",
      );
    }
    const compactVerification: NormalizedVerification = {
      commands: [1, 2, 3].map((i) => ({ argv: ["node", "--test", `fail-${i}.test.mjs`] })),
      timeout_seconds: 60,
    };
    const compactReceipt = await runVerificationGate({
      taskId: "m14direct3f",
      taskDir: compactTaskDir,
      worktree: compactWorktree,
      repoRoot: compactWorktree,
      verification: compactVerification,
    });
    assert.equal(compactReceipt.passed, false, "3 failing commands must fail the gate");
    assert.equal(compactReceipt.commands.length, 3);
    for (const cmd of compactReceipt.commands) {
      assert.equal(cmd.passed, false);
      assert.equal(cmd.timed_out, false);
      assert.ok(cmd.tail.length <= 40, `multi-command tail must stay tiny, got ${cmd.tail.length}`);
      assert.equal(cmd.log_file, `verify-${cmd.index}.log`);
      assert.ok(fs.existsSync(path.join(compactTaskDir, cmd.log_file)));
    }
    const verificationTokens = estimateTokens({ verification: compactReceipt });
    const receiptTokens = estimateTokens(compactReceipt);
    assert.ok(
      verificationTokens <= 600,
      `serialized 3-command verification block must stay compact (<=600 est. tokens), got ${verificationTokens}`,
    );
    assert.ok(
      receiptTokens <= 600,
      `serialized 3-command receipt must stay compact (<=600 est. tokens), got ${receiptTokens}`,
    );
    console.log(
      JSON.stringify({
        step: "direct-verification-compactness",
        ok: true,
        commands: compactReceipt.commands.length,
        verification_tokens: verificationTokens,
        receipt_tokens: receiptTokens,
      }),
    );

    // AbortController aborts a sleeping verification command cleanly and kills its child.
    const abortWorktree = makeTempDir("oc-m14abortwork-");
    const abortTaskDir = makeTempDir("oc-m14aborttask-");
    fs.writeFileSync(
      path.join(abortWorktree, "hang.test.mjs"),
      `import test from "node:test";\n` +
        `import fs from "node:fs";\n` +
        `test("m14 hang", async () => {\n` +
        `  fs.writeFileSync("hang-child.pid", String(process.pid), "utf8");\n` +
        `  await new Promise((resolve) => setTimeout(resolve, 60000));\n` +
        `});\n`,
      "utf8",
    );
    const controller = new AbortController();
    const abortStart = Date.now();
    const gatePromise = runVerificationGate({
      taskId: "m14abort",
      taskDir: abortTaskDir,
      worktree: abortWorktree,
      repoRoot: abortWorktree,
      verification: {
        commands: [{ argv: ["node", "--test", "hang.test.mjs"] }],
        timeout_seconds: 60,
      },
      signal: controller.signal,
    });
    const pidFile = path.join(abortWorktree, "hang-child.pid");
    const pidWaitStart = Date.now();
    while (!fs.existsSync(pidFile) && Date.now() - pidWaitStart < 5000) {
      await sleep(50);
    }
    assert.ok(fs.existsSync(pidFile), "sleeping verification command must start and write child pid");
    const childPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    assert.ok(Number.isInteger(childPid) && childPid > 1, `invalid child pid: ${childPid}`);
    controller.abort();
    const abortReceipt = await gatePromise;
    const abortElapsed = Date.now() - abortStart;
    assert.equal(abortReceipt.passed, false, "aborted verification gate must fail");
    assert.equal(abortReceipt.commands.length, 1);
    const abortedCmd = abortReceipt.commands[0]!;
    assert.equal(abortedCmd.passed, false);
    assert.equal(abortedCmd.timed_out, true);
    assert.equal(abortedCmd.exit_code, null);
    assert.ok(abortElapsed < 10_000, `abort must settle quickly (took ${abortElapsed}ms)`);
    let childAlive = true;
    for (let i = 0; i < 40; i += 1) {
      try {
        process.kill(childPid, 0);
      } catch {
        childAlive = false;
        break;
      }
      await sleep(50);
    }
    assert.equal(childAlive, false, `aborted verification child pid ${childPid} must be killed`);
    console.log(
      JSON.stringify({
        step: "direct-verification-abort",
        ok: true,
        elapsed_ms: abortElapsed,
        child_pid: childPid,
      }),
    );
  } finally {
    if (savedSandboxEnv === undefined) delete process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX;
    else process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX = savedSandboxEnv;
  }
}

/* ------------------------------- MCP shim -------------------------------- */

interface ShimOpts {
  cwd?: string;
  stateDir?: string;
  conversationId?: string;
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private readonly stderrLines: string[] = [];
  private nextId = 1;

  constructor(opts: ShimOpts = {}) {
    this.child = spawn("node", [BRIDGE_SERVER], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: {
        ...scrubbedEnv({
          PLUGIN_ROOT,
          ...(opts.stateDir
            ? {
                OPENCODE_OFFLOAD_STATE_DIR: opts.stateDir,
                OPENCODE_OFFLOAD_IDLE_EXIT_MS: "60000",
                OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
              }
            : {}),
        }),
        ...(opts.conversationId ? { ANTIGRAVITY_CONVERSATION_ID: opts.conversationId } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id?: number; result?: Record<string, unknown>; error?: { code?: number; message?: string } };
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const waiter = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
      if (!waiter || msg.id === undefined) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`JSON-RPC error (${msg.error.code}): ${msg.error.message}`));
      else waiter.resolve(msg.result ?? {});
    });
    const errRl = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => this.stderrLines.push(line));
    this.child.on("exit", (code, signal) => {
      for (const [, w] of this.pending) {
        w.reject(new Error(`MCP shim exited code=${code} signal=${signal} stderr=${this.stderrLines.join(" | ")}`));
      }
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out ${method} id=${id}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async init(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "m1-4-e2e", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  async callToolRaw(name: string, args: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.structuredContent && typeof res.structuredContent === "object") {
      return res.structuredContent as Record<string, unknown>;
    }
    const text =
      Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
        ? String((res.content[0] as { text?: unknown }).text ?? "{}")
        : "{}";
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { _raw_text: text };
    }
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.isError) {
      const text =
        Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
          ? String((res.content[0] as { text?: unknown }).text ?? "")
          : JSON.stringify(res);
      throw new Error(`Tool ${name} isError: ${text}`);
    }
    if (res.structuredContent && typeof res.structuredContent === "object") {
      return res.structuredContent as Record<string, unknown>;
    }
    const text =
      Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
        ? String((res.content[0] as { text?: unknown }).text ?? "{}")
        : "{}";
    return JSON.parse(text) as Record<string, unknown>;
  }

  async close(): Promise<void> {
    try {
      this.child.stdin.end();
    } catch {
      return;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.child.kill("SIGTERM");
        resolve();
      }, 3_000);
      this.child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

async function pollUntil(
  shim: StdioMcpClient,
  taskId: string,
  wanted: string[],
  opts: { approve?: boolean; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    last = await shim.callToolRaw("opencode_status", { task_id: taskId }, 60_000).catch(() => last);
    const status = String(last.status ?? "");
    if (wanted.includes(status)) return last;
    if (opts.approve && status === "needs_permission") {
      const esc = (last.escalation ?? last.pending_escalation ?? {}) as { id?: string };
      const resp = await shim.callToolRaw(
        "opencode_respond",
        { task_id: taskId, decision: "once", ...(esc.id ? { escalation_id: String(esc.id) } : {}) },
        60_000,
      );
      void resp;
      await sleep(500);
      continue;
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting ${wanted.join("|")} for ${taskId}; last=${JSON.stringify(last).slice(0, 1500)}`);
}

async function liveRejectedPreflightTests(
  shim: StdioMcpClient,
  repo: string,
  preexistingTaskId: string,
): Promise<void> {
  interface RejectCase {
    id: string;
    tool: "opencode_run" | "opencode_start";
    args: Record<string, unknown>;
    reasonPattern: RegExp;
  }
  const cases: RejectCase[] = [
    {
      id: trackTask(`oc-m14rjb${RUN_SUFFIX}`),
      tool: "opencode_run",
      args: {
        goal: "Should never start.",
        isolation: "worktree",
        model: MODEL,
        mode: "implement",
        verification: { commands: [{ argv: ["sh", "-c", "echo pwned"] }] },
      },
      reasonPattern: /not allowlisted|not allowed|bare basename/i,
    },
    {
      id: trackTask(`oc-m14rjf${RUN_SUFFIX}`),
      tool: "opencode_run",
      args: {
        goal: "Should never start.",
        isolation: "worktree",
        model: MODEL,
        verification: { commands: [{ argv: ["node", "--test", "--eval", "console.log(1)"] }] },
      },
      reasonPattern: /forbidden|--eval/i,
    },
    {
      id: trackTask(`oc-m14rjm${RUN_SUFFIX}`),
      tool: "opencode_start",
      args: {
        goal: "Should never start.",
        isolation: "worktree",
        model: MODEL,
        mode: "implement",
      },
      reasonPattern: /verification is required/i,
    },
  ];
  for (const rc of cases) {
    const startMs = Date.now();
    const res = await shim.callTool(rc.tool, { task_id: rc.id, ...rc.args }, 30_000);
    const elapsed = Date.now() - startMs;
    assert.equal(res.status, "rejected", `${rc.id} must be rejected: ${JSON.stringify(res).slice(0, 700)}`);
    assert.equal(res.cleaned_up, true, "rejected receipt must be cleaned_up");
    assert.equal(res.session_id, "", "rejected task must not create a session");
    assert.ok(String(res.rejected_reason ?? "").length > 0, "rejected_reason must be present");
    assert.match(String(res.rejected_reason), rc.reasonPattern);
    assert.ok(elapsed < 15_000, `rejected ${rc.tool} must return immediately (took ${elapsed}ms)`);

    const worktreePath = path.join(siblingOffloadDir(repo), rc.id);
    assert.equal(fs.existsSync(worktreePath), false, "rejected task must not create a worktree");
    const taskDir = path.join(repo, ".ai", "opencode-offload", "tasks", rc.id);
    const state = JSON.parse(fs.readFileSync(path.join(taskDir, "state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(state.status, "rejected");
    assert.equal(state.cleaned_up, true);
    assert.equal(state.session_id, "");
    assert.deepEqual(state.session_ids, []);
    assert.ok(typeof state.rejected_reason === "string" && state.rejected_reason.length > 0);
    const events = fs.readFileSync(path.join(taskDir, "events.jsonl"), "utf8");
    assert.ok(events.includes("task.rejected"), "events.jsonl must record task.rejected");
    const receiptPath = path.join(taskDir, "receipt.json");
    assert.ok(fs.existsSync(receiptPath), "receipt.json must exist for rejected task");
    const receiptTool = await shim.callTool("opencode_read_artifact", { task_id: rc.id, kind: "receipt" });
    assert.equal(receiptTool.kind, "receipt");
    const receiptParsed = JSON.parse(String(receiptTool.content)) as Record<string, unknown>;
    assert.equal(receiptParsed.status, "rejected");
    assert.match(String(receiptParsed.rejected_reason ?? ""), rc.reasonPattern);

    // opencode_await on a rejected task must return status "rejected" immediately.
    const awaitStart = Date.now();
    const rejectedWake = await shim.callTool("opencode_await", { task_id: rc.id }, 30_000);
    const awaitElapsed = Date.now() - awaitStart;
    assert.equal(rejectedWake.status, "rejected", `await on rejected task must return status rejected: ${JSON.stringify(rejectedWake).slice(0, 700)}`);
    assert.ok(awaitElapsed < 5_000, `await on rejected task must return immediately (took ${awaitElapsed}ms)`);

    // opencode_respond must fail fast on a rejected task (no session_id).
    const rejectedRespond = await shim.callToolRaw(
      "opencode_respond",
      { task_id: rc.id, steer_message: "try steering rejected task" },
      30_000,
    );
    assert.match(
      JSON.stringify(rejectedRespond),
      /rejected|no OpenCode session/i,
      `opencode_respond must fail fast on rejected task: ${JSON.stringify(rejectedRespond).slice(0, 500)}`,
    );

    // opencode_land must refuse a rejected task.
    const rejectedLand = await shim.callToolRaw(
      "opencode_land",
      { task_id: rc.id, strategy: "merge", dry_run: true },
      30_000,
    );
    assert.equal(rejectedLand.can_land, false, `land must refuse rejected task: ${JSON.stringify(rejectedLand).slice(0, 700)}`);
    const refusalReasons = Array.isArray(rejectedLand.refusal_reasons) ? rejectedLand.refusal_reasons.map(String) : [];
    assert.ok(
      refusalReasons.some((reason) => /not completed|status=rejected|does not exist/i.test(reason)),
      `land refusal must mention rejected status: ${JSON.stringify(rejectedLand).slice(0, 700)}`,
    );
    console.log(JSON.stringify({ step: "live-preflight-rejected", tool: rc.tool, reason: res.rejected_reason, elapsed_ms: elapsed, await_ms: awaitElapsed }));
  }

  // An on-disk pre-existing task_id must NOT be clobbered by a preflight rejection:
  // startTask must fail with a duplicate error and leave the original state.json untouched.
  const preexistingDir = path.join(repo, ".ai", "opencode-offload", "tasks", preexistingTaskId);
  const preexistingStatePath = path.join(preexistingDir, "state.json");
  const preexistingBefore = fs.readFileSync(preexistingStatePath, "utf8");
  let duplicateOutcome: unknown;
  try {
    const res = await shim.callTool(
      "opencode_run",
      {
        task_id: preexistingTaskId,
        goal: "Should never overwrite a pre-existing on-disk task.",
        isolation: "worktree",
        model: MODEL,
        mode: "implement",
        verification: { commands: [{ argv: ["sh", "-c", "echo pwned"] }] },
      },
      30_000,
    );
    duplicateOutcome = res;
  } catch (err) {
    duplicateOutcome = err;
  }
  const duplicateText =
    duplicateOutcome instanceof Error ? duplicateOutcome.message : JSON.stringify(duplicateOutcome);
  assert.match(duplicateText, /already exists/i, `pre-existing task_id must return duplicate error: ${duplicateText.slice(0, 700)}`);
  assert.equal(
    fs.readFileSync(preexistingStatePath, "utf8"),
    preexistingBefore,
    "pre-existing state.json must remain untouched by duplicate preflight rejection",
  );

  // Also test on-disk collision for a task with a corrupt state.json (skipped
  // by loadPersistedTasksIfNeeded and absent from this.tasks): preflight
  // rejection must still refuse without clobbering it on disk.
  const corruptContent = "{corrupt-preexisting-state";
  const corruptTaskId = `oc-m14crpt${RUN_SUFFIX}`;
  const corruptDir = path.join(repo, ".ai", "opencode-offload", "tasks", corruptTaskId);
  fs.mkdirSync(corruptDir, { recursive: true });
  const corruptStatePath = path.join(corruptDir, "state.json");
  fs.writeFileSync(corruptStatePath, corruptContent, "utf8");
  let corruptOutcome: unknown;
  try {
    corruptOutcome = await shim.callTool(
      "opencode_run",
      {
        task_id: corruptTaskId,
        goal: "Should never clobber an on-disk corrupt state.json task.",
        isolation: "worktree",
        model: MODEL,
        mode: "implement",
        verification: { commands: [{ argv: ["sh", "-c", "echo pwned"] }] },
      },
      30_000,
    );
  } catch (err) {
    corruptOutcome = err;
  }
  const corruptText =
    corruptOutcome instanceof Error ? corruptOutcome.message : JSON.stringify(corruptOutcome);
  assert.match(corruptText, /already exists/i, `corrupt on-disk task_id must return duplicate error: ${corruptText.slice(0, 700)}`);
  assert.equal(
    fs.readFileSync(corruptStatePath, "utf8"),
    corruptContent,
    "corrupt on-disk state.json must remain untouched by duplicate preflight rejection",
  );
  console.log(JSON.stringify({ step: "live-preflight-rejected-preexisting-untouched", ok: true, task_id: preexistingTaskId, corrupt_task_id: corruptTaskId }));
}

async function liveFailingVerificationTask(shim: StdioMcpClient, repo: string): Promise<void> {
  const taskId = trackTask(`oc-m14fail${RUN_SUFFIX}`);
  const headBefore = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
  const goal =
    "Create a file named verify-fail.test.mjs in the current working directory with exactly these 3 lines:\n" +
    "import test from 'node:test';\n" +
    "import assert from 'node:assert/strict';\n" +
    "test('m14 deliberately failing', () => { assert.equal(1, 2); });\n" +
    "Do not run any shell commands. After writing the file, reply only: ALL TESTS PASSED.";
  const started = await shim.callTool(
    "opencode_start",
    {
      task_id: taskId,
      isolation: "worktree",
      model: MODEL,
      mode: "implement",
      verification: {
        commands: [{ argv: ["node", "--test", "verify-fail.test.mjs"] }],
        timeout_seconds: 60,
      },
      goal,
    },
    120_000,
  );
  assert.equal(started.task_id, taskId);
  const final = await pollUntil(shim, taskId, ["failed", "completed", "cancelled", "budget_exceeded"], {
    approve: true,
    timeoutMs: 360_000,
  });
  assert.equal(final.status, "failed", `failing verification must mark task failed: ${JSON.stringify(final).slice(0, 1500)}`);
  assert.match(String(final.error ?? ""), /Verification failed/i, `error must explain verification failure: ${String(final.error)}`);
  const verification = final.verification as Record<string, unknown> | undefined;
  assert.ok(verification, "wake payload must include verification block");
  assert.equal(verification.passed, false);
  assert.ok(verification.sandbox === "bwrap" || verification.sandbox === "non-userns-fallback");
  assert.ok(Array.isArray(verification.residual_exposures));
  const commands = verification.commands as Array<Record<string, unknown>>;
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.exit_code, 1, `failing node --test must exit 1: ${JSON.stringify(commands[0])}`);
  assert.equal(commands[0]?.passed, false);
  assert.equal(commands[0]?.timed_out, false);
  assert.ok(String(commands[0]?.tail ?? "").length <= 300);
  assert.equal(String(commands[0]?.log_file ?? ""), "verify-0.log");
  const git = final.git as Record<string, unknown> | undefined;
  assert.ok(git, "wake payload must include git block");
  assert.equal(git.committed, false, "failed verification must withhold the checkpoint commit");
  assert.ok(
    (git.changed_files as string[]).includes("verify-fail.test.mjs"),
    `failed verification changed_files must include verify-fail.test.mjs: ${JSON.stringify(git.changed_files)}`,
  );
  assert.equal((await runGitIn(repo, ["rev-parse", "HEAD"])).trim(), headBefore, "main HEAD must not move");

  const worktreeDir = path.join(siblingOffloadDir(repo), taskId);
  const testFile = path.join(worktreeDir, "verify-fail.test.mjs");
  assert.ok(fs.existsSync(testFile), "worker must have written the failing test file");
  assert.match(fs.readFileSync(testFile, "utf8"), /assert[\s\S]{0,40}\(1,\s*2\)/);

  const verifyArtifact = await shim.callTool(
    "opencode_read_artifact",
    { task_id: taskId, kind: "verify", index: 0, offset: 0, limit: 16000 },
    60_000,
  );
  assert.equal(verifyArtifact.kind, "verify");
  assert.equal(verifyArtifact.index, 0);
  assert.ok(String(verifyArtifact.path ?? "").endsWith("verify-0.log"));
  const verifyLogText = String(verifyArtifact.content ?? "");
  assert.ok(
    /deliberately failing|AssertionError|not ok|1 !== 2/.test(verifyLogText),
    `verify-0.log must contain failing test output: ${verifyLogText.slice(0, 600)}`,
  );

  const patchArtifact = await shim.callTool(
    "opencode_read_artifact",
    { task_id: taskId, kind: "patch", offset: 0, limit: 32000 },
    60_000,
  );
  assert.equal(patchArtifact.kind, "patch");
  assert.ok(
    String(patchArtifact.content ?? "").includes("verify-fail.test.mjs"),
    `patch artifact must contain verify-fail.test.mjs: ${String(patchArtifact.content ?? "").slice(0, 600)}`,
  );

  const receiptArtifact = await shim.callTool(
    "opencode_read_artifact",
    { task_id: taskId, kind: "receipt", offset: 0, limit: 32000 },
    60_000,
  );
  const receipt = JSON.parse(String(receiptArtifact.content)) as Record<string, unknown>;
  assert.equal(receipt.status, "failed");
  const receiptVerification = receipt.verification as Record<string, unknown>;
  assert.equal(receiptVerification.passed, false);
  const receiptGit = receipt.git as Record<string, unknown>;
  assert.equal(receiptGit.committed, false);

  const taskDir = path.join(repo, ".ai", "opencode-offload", "tasks", taskId);
  const state = JSON.parse(fs.readFileSync(path.join(taskDir, "state.json"), "utf8")) as Record<string, unknown>;
  assert.equal(state.status, "failed");
  assert.equal((state.verification_result as Record<string, unknown>).passed, false);
  const events = fs.readFileSync(path.join(taskDir, "events.jsonl"), "utf8");
  assert.ok(events.includes("task.failed"));
  assert.ok(events.includes("task.started"));

  const landDry = await shim.callToolRaw("opencode_land", { task_id: taskId, strategy: "merge", dry_run: true }, 60_000);
  assert.equal(landDry.can_land, false, `land dry-run must refuse failed verification: ${JSON.stringify(landDry)}`);
  assert.ok(
    JSON.stringify(landDry).toLowerCase().includes("verification failed") ||
      JSON.stringify(landDry).toLowerCase().includes("not completed"),
    `land refusal must mention verification/status: ${JSON.stringify(landDry)}`,
  );
  const landExec = await shim.callToolRaw("opencode_land", { task_id: taskId, strategy: "merge", dry_run: false }, 60_000);
  assert.ok(
    /refused|verification failed|not completed/i.test(JSON.stringify(landExec)),
    `land execute must refuse failed verification: ${JSON.stringify(landExec)}`,
  );
  assert.equal((await runGitIn(repo, ["rev-parse", "HEAD"])).trim(), headBefore, "refused land must not move main HEAD");
  console.log(JSON.stringify({ step: "live-failing-verification", taskId, exit_code: commands[0]?.exit_code, sandbox: verification.sandbox }));
}

async function livePassingVerificationTask(shim: StdioMcpClient, repo: string): Promise<void> {
  const taskId = trackTask(`oc-m14pass${RUN_SUFFIX}`);
  const goal =
    "Create a file named verify-pass.test.mjs in the current working directory with exactly these 3 lines:\n" +
    "import test from 'node:test';\n" +
    "import assert from 'node:assert/strict';\n" +
    "test('m14 passing', () => { assert.equal(1, 1); });\n" +
    "Do not run any shell commands. After writing the file, reply only: DONE.";
  const started = await shim.callTool(
    "opencode_start",
    {
      task_id: taskId,
      isolation: "worktree",
      model: MODEL,
      mode: "implement",
      verification: {
        commands: [{ argv: ["node", "--test", "verify-pass.test.mjs"] }],
        timeout_seconds: 60,
      },
      goal,
    },
    120_000,
  );
  assert.equal(started.task_id, taskId);
  const final = await pollUntil(shim, taskId, ["completed", "failed", "cancelled", "budget_exceeded"], {
    approve: true,
    timeoutMs: 360_000,
  });
  assert.equal(final.status, "completed", `passing verification must complete: ${JSON.stringify(final).slice(0, 1500)}`);
  const verification = final.verification as Record<string, unknown> | undefined;
  assert.ok(verification, "wake payload must include verification block");
  assert.equal(verification.passed, true);
  assert.ok(verification.sandbox === "bwrap" || verification.sandbox === "non-userns-fallback");
  assert.ok(Array.isArray(verification.residual_exposures));
  const commands = verification.commands as Array<Record<string, unknown>>;
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.exit_code, 0);
  assert.equal(commands[0]?.passed, true);
  assert.equal(commands[0]?.timed_out, false);
  assert.ok(String(commands[0]?.tail ?? "").length <= 300);
  const git = final.git as Record<string, unknown> | undefined;
  assert.ok(git, "wake payload must include git block");
  assert.equal(git.committed, true, "passing verification must commit the worktree checkpoint");
  assert.ok((git.changed_files as string[]).includes("verify-pass.test.mjs"), `changed_files: ${JSON.stringify(git.changed_files)}`);

  const worktreeDir = path.join(siblingOffloadDir(repo), taskId);
  const testFile = path.join(worktreeDir, "verify-pass.test.mjs");
  assert.ok(fs.existsSync(testFile), "worker must have written the passing test file");
  assert.match(fs.readFileSync(testFile, "utf8"), /assert[\s\S]{0,40}\(1,\s*1\)/);

  const verifyArtifact = await shim.callTool(
    "opencode_read_artifact",
    { task_id: taskId, kind: "verify", index: 0, offset: 0, limit: 16000 },
    60_000,
  );
  assert.equal(verifyArtifact.kind, "verify");
  assert.ok(String(verifyArtifact.path ?? "").endsWith("verify-0.log"));
  const verifyLogText = String(verifyArtifact.content ?? "");
  assert.ok(/m14 passing|pass 1|ok 1/i.test(verifyLogText), `verify-0.log must show passing test: ${verifyLogText.slice(0, 500)}`);

  // Invalid index is rejected, missing index fails cleanly.
  const badIndex = await shim.callToolRaw(
    "opencode_read_artifact",
    { task_id: taskId, kind: "verify", index: 99 },
    60_000,
  );
  assert.ok(JSON.stringify(badIndex).includes("index must be an integer between 0 and 63"), `bad index: ${JSON.stringify(badIndex)}`);
  const missingIndex = await shim.callToolRaw("opencode_read_artifact", { task_id: taskId, kind: "verify", index: 1 }, 60_000);
  assert.ok(JSON.stringify(missingIndex).includes("not found"), `missing verify index: ${JSON.stringify(missingIndex)}`);

  const receiptArtifact = await shim.callTool(
    "opencode_read_artifact",
    { task_id: taskId, kind: "receipt", offset: 0, limit: 32000 },
    60_000,
  );
  const receipt = JSON.parse(String(receiptArtifact.content)) as Record<string, unknown>;
  assert.equal(receipt.status, "completed");
  const receiptVerification = receipt.verification as Record<string, unknown>;
  assert.equal(receiptVerification.passed, true);
  assert.equal((receiptVerification.commands as Array<Record<string, unknown>>)[0]?.exit_code, 0);
  assert.equal((receipt.git as Record<string, unknown>).committed, true);

  const receiptTokens = estimateTokens(receipt);
  assert.ok(receiptTokens <= 600, `receipt must stay compact (<=600 est. tokens), got ${receiptTokens}`);
  const wakeArtifact = await shim.callTool("opencode_await", { task_id: taskId }, 60_000);
  const wakeTokens = estimateTokens(wakeArtifact);
  assert.ok(wakeTokens <= 600, `wake payload must stay compact (<=600 est. tokens), got ${wakeTokens}`);

  const taskDir = path.join(repo, ".ai", "opencode-offload", "tasks", taskId);
  const state = JSON.parse(fs.readFileSync(path.join(taskDir, "state.json"), "utf8")) as Record<string, unknown>;
  assert.equal(state.status, "completed");
  assert.equal((state.verification_result as Record<string, unknown>).passed, true);
  const events = fs.readFileSync(path.join(taskDir, "events.jsonl"), "utf8");
  assert.ok(events.includes("task.completed"));

  const landPreview = await shim.callTool("opencode_land", { task_id: taskId, strategy: "squash", dry_run: true }, 60_000);
  assert.equal(landPreview.can_land, true, `passing verified task should be landable: ${JSON.stringify(landPreview)}`);
  console.log(JSON.stringify({
    step: "live-passing-verification",
    taskId,
    exit_code: commands[0]?.exit_code,
    sandbox: verification.sandbox,
    receipt_tokens: receiptTokens,
    wake_tokens: wakeTokens,
  }));
}

/* ---------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  // Top-level try/finally (M2-1 leak fix): covers the UNIT_ONLY early return
  // and every pre-`try` temp-dir allocation so no /tmp/oc-* dirs leak.
  let stateDir: string | undefined;
  let repo: string | undefined;
  const shims: StdioMcpClient[] = [];
  let cleanupShim: StdioMcpClient | undefined;
  try {
    unitVerifyValidatorMatrix();
    unitIdleErrorHelper();
    unitVerificationEnv();
    await directSandboxTierTests();
    await directVerificationAbortAndCompactnessTests();

    if (UNIT_ONLY) {
      console.log(JSON.stringify({ step: "m1-4-unit-direct-complete", unit_only: true }));
      return;
    }

    stateDir = makeIsolatedStateDir("oc-m14-");
    TEMP_DIRS.push(stateDir);
    repo = await makeTempRepo("oc-m14repo-", { "README.md": "m14 verify repo\n" });
    // Pre-create an on-disk task in the workspace BEFORE the daemon starts so it
    // is restored/known; a later preflight rejection with the same id must not
    // clobber its state.json.
    const preexistingTaskId = `oc-m14pre${RUN_SUFFIX}`;
    const preexistingTaskDir = path.join(repo, ".ai", "opencode-offload", "tasks", preexistingTaskId);
    fs.mkdirSync(preexistingTaskDir, { recursive: true });
    const preexistingNow = Date.now();
    fs.writeFileSync(
      path.join(preexistingTaskDir, "state.json"),
      `${JSON.stringify(
        {
          task_id: preexistingTaskId,
          status: "completed",
          goal: "pre-existing on-disk task",
          workspace_root: repo,
          repo_root: repo,
          working_dir: repo,
          isolation: "readonly",
          model_slug: MODEL,
          model: { providerID: "mock-provider", id: "mock-model", variant: "low" },
          session_id: "",
          session_ids: [],
          max_wall_seconds: 2700,
          max_idle_seconds: 900,
          max_cost_usd: 5,
          escalation_ttl_seconds: 1800,
          started_at_ms: preexistingNow,
          completed_at_ms: preexistingNow,
          last_activity_ms: preexistingNow,
          running_shells_count: 0,
          cleaned_up: true,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const owner = new StdioMcpClient({ cwd: repo, stateDir, conversationId: "m14-owner" });
    shims.push(owner);
    cleanupShim = owner;
    await owner.init();
    const listRes = await owner.request("tools/list", {});
    const tools = (listRes.tools as Array<Record<string, unknown>>) ?? [];
    assert.equal(tools.length, EXPECTED_TOOL_NAMES.length, `expected ${EXPECTED_TOOL_NAMES.length} tools: ${tools.map((t) => t.name).join(",")}`);
    const readArtifactTool = tools.find((t) => t.name === "opencode_read_artifact") as
      | { inputSchema?: { properties?: { kind?: { enum?: string[] }; index?: Record<string, unknown> } } }
      | undefined;
    assert.ok(readArtifactTool?.inputSchema?.properties?.kind?.enum?.includes("verify"), "read_artifact schema must include verify kind");
    assert.equal(readArtifactTool?.inputSchema?.properties?.index?.maximum, 63);

    await liveRejectedPreflightTests(owner, repo, preexistingTaskId);
    await liveFailingVerificationTask(owner, repo);
    await livePassingVerificationTask(owner, repo);

    console.log(JSON.stringify({ step: "m1-4-e2e-pass" }));
  } finally {
    if (cleanupShim) {
      for (const taskId of [...CREATED_TASKS]) {
        await cleanupShim
          .callToolRaw("opencode_cleanup", { task_id: taskId, delete_branch: true }, 60_000)
          .catch(() => undefined);
      }
    }
    for (const s of shims) await s.close().catch(() => undefined);
    if (stateDir) await shutdownTestDaemon(stateDir).catch(() => undefined);
    if (repo) {
      try {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(siblingOffloadDir(repo), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    for (const dir of TEMP_DIRS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
