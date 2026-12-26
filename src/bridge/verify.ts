import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTH_SCHEME_RE,
  containsKnownSecret,
  redactSecrets,
} from "./env.ts";

export type TaskMode = "implement" | "fix" | "refactor" | "review" | "research" | "docs";

const TASK_MODES = new Set<TaskMode>([
  "implement",
  "fix",
  "refactor",
  "review",
  "research",
  "docs",
]);

const WRITE_MODES = new Set<TaskMode>(["implement", "fix"]);

export interface VerificationCommandSpec {
  argv: string[];
}

export interface VerificationInput {
  commands: VerificationCommandSpec[];
  timeout_seconds?: number;
}

export interface NormalizedVerification {
  commands: VerificationCommandSpec[];
  timeout_seconds: number;
}

export type VerificationSandboxTier = "bwrap" | "non-userns-fallback";

export interface VerificationCommandResult {
  index: number;
  cmd: string;
  exit_code: number | null;
  signal?: string;
  timed_out: boolean;
  passed: boolean;
  duration_ms: number;
  log_file: string;
  tail: string;
}

export interface VerificationReceipt {
  passed: boolean;
  sandbox: VerificationSandboxTier;
  sandbox_reason?: string;
  residual_exposures: string[];
  timeout_seconds: number;
  duration_ms: number;
  commands: VerificationCommandResult[];
}

export const DEFAULT_VERIFICATION_TIMEOUT_SECONDS = 1200;
export const MAX_VERIFICATION_TIMEOUT_SECONDS = 7200;
export const MAX_VERIFICATION_COMMANDS = 16;
export const MAX_VERIFICATION_ARGS = 64;
export const MAX_VERIFICATION_ARG_CHARS = 512;
export const VERIFY_TAIL_MAX_CHARS = 300;
export const VERIFY_CMD_MAX_CHARS = 100;
export const VERIFY_MULTI_COMMAND_TAIL_TOTAL_CHARS = 120;
export const VERIFY_ERROR_MAX_CHARS = 280;
export const VERIFY_LOG_MAX_BYTES = 10 * 1024 * 1024;

export const NON_USERNS_RESIDUAL_EXPOSURES: readonly string[] = [
  "Does not hide ~/.ssh, ~/.local/state/opencode, ~/.config/opencode, or other host filesystem paths",
  "Does not isolate or block host network access",
  "Does not isolate host PID namespace",
];

const ALLOWED_BINARIES = new Set<string>([
  "pnpm",
  "npm",
  "yarn",
  "node",
  "tsc",
  "vitest",
  "jest",
  "eslint",
  "pytest",
  "go",
  "cargo",
  "ruff",
  "mypy",
  "dotnet",
]);

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;|&`<>$'"\\*?\[\]{}!#]/;
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.gemini|\.opencode)(?:[\\/]|$)|(?:^|[\\/])\.config[\\/]opencode(?:[\\/]|$)|(?:^|[\\/])\.local[\\/]state[\\/]opencode(?:[\\/]|$)/;

// Global forbidden code-exec / loader / config flags. Matched exact, with
// `--flag=value`, or attached short flags (-cexpr / -eexpr / -rfoo).
const FORBIDDEN_LONG_FLAGS = [
  "--script-shell",
  "--eval",
  "--print",
  "--config",
  "--userconfig",
  "--globalconfig",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--rcfile",
  "--init-file",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--toolexec",
  "--overlay",
  "--rulesdir",
  "--plugin",
];

// `--config` is intentionally prefix-exempt so `--configuration` (dotnet)
// remains valid; exact `--config`/`--config=...` is rejected above.
const FORBIDDEN_LONG_PREFIX_FLAGS = FORBIDDEN_LONG_FLAGS.filter((flag) => flag !== "--config");

const FORBIDDEN_SHORT_FLAGS = ["-c", "-e", "-r"];
const FORBIDDEN_EXACT_FLAGS = ["-exec", "-execdir"];

// Per-binary safe multi-character short flags that share a prefix with a
// globally forbidden short flag (`-c*` / `-r*`). Kept narrow per binary
// instead of granting a global exemption.
const SAFE_MULTI_CHAR_SHORT_FLAGS_BY_BIN: Record<string, readonly string[]> = {
  go: ["-count", "-count=", "-cover", "-race", "-run", "-run="],
  pytest: ["-ra", "-rf"],
};

function isKnownSafeMultiCharShortFlag(bin: string, arg: string): boolean {
  const patterns = SAFE_MULTI_CHAR_SHORT_FLAGS_BY_BIN[bin] ?? [];
  return patterns.some((pattern) =>
    pattern.endsWith("=") ? arg.startsWith(pattern) : arg === pattern,
  );
}

export interface BwrapProbeResult {
  available: boolean;
  bwrap_path?: string;
  reason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripControlForReason(value: string): string {
  return value.replace(CONTROL_CHARS_RE, " ");
}

export function validateTaskMode(mode?: unknown): TaskMode | undefined {
  if (mode === undefined) {
    return undefined;
  }
  if (typeof mode !== "string") {
    throw new Error(`Invalid mode ${JSON.stringify(mode)}; must be one of ${[...TASK_MODES].join("|")}`);
  }
  if (!TASK_MODES.has(mode as TaskMode)) {
    throw new Error(`Invalid mode "${mode}"; must be one of ${[...TASK_MODES].join("|")}`);
  }
  return mode as TaskMode;
}

function rejectArg(arg: string, index: number, detail: string): never {
  throw new Error(
    `Unsafe verification argument[${index}] ${JSON.stringify(stripControlForReason(arg).slice(0, 120))}: ${detail}`,
  );
}

function validateCommonArg(arg: string, index: number, bin: string, allowDashP = false): void {
  if (typeof arg !== "string") {
    throw new Error(`Verification argument[${index}] must be a string`);
  }
  if (arg.length < 1 || arg.length > MAX_VERIFICATION_ARG_CHARS) {
    throw new Error(
      `Verification argument[${index}] must be 1..${MAX_VERIFICATION_ARG_CHARS} characters`,
    );
  }
  if (CONTROL_CHARS_RE.test(arg)) {
    rejectArg(arg, index, "contains control characters (NUL/CR/LF/tab)");
  }
  if (SHELL_META_RE.test(arg)) {
    rejectArg(arg, index, "contains forbidden shell metacharacters");
  }
  if (arg.startsWith("~")) {
    rejectArg(arg, index, "must not start with ~");
  }
  if (TRAVERSAL_RE.test(arg)) {
    rejectArg(arg, index, "contains a '..' path traversal segment");
  }
  if (SENSITIVE_PATH_RE.test(arg)) {
    rejectArg(arg, index, "targets a sensitive home/credential directory");
  }
  // Global forbidden flags (exact / --flag=value / attached short flags).
  for (const flag of FORBIDDEN_LONG_FLAGS) {
    if (arg === flag || arg.startsWith(`${flag}=`)) {
      rejectArg(arg, index, `uses forbidden code-exec/loader/config flag ${flag}`);
    }
  }
  for (const flag of FORBIDDEN_LONG_PREFIX_FLAGS) {
    if (arg.startsWith(flag) && arg.length > flag.length && !arg.startsWith(`${flag}=`)) {
      if (flag === "--inspect") {
        rejectArg(arg, index, "uses forbidden inspector flag --inspect*");
      }
      rejectArg(arg, index, `uses forbidden code-exec/loader/config flag ${flag}`);
    }
  }
  for (const flag of FORBIDDEN_EXACT_FLAGS) {
    if (arg === flag) {
      rejectArg(arg, index, `uses forbidden flag ${flag}`);
    }
  }
  for (const flag of FORBIDDEN_SHORT_FLAGS) {
    if (arg === flag) {
      rejectArg(arg, index, `uses forbidden code-exec flag ${flag}`);
    }
    // Attached short flag forms (`-cexpr`, `-e=...`, `-rfoo`) but never
    // long flags (`--eval`, `--require`, ...). Known safe multi-character
    // short flags are exempted only for the per-binary allowlists above.
    if (
      !isKnownSafeMultiCharShortFlag(bin, arg) &&
      !arg.startsWith("--") &&
      arg.startsWith(flag) &&
      arg.length > flag.length
    ) {
      rejectArg(arg, index, `uses forbidden attached code-exec flag ${flag}`);
    }
  }
  // `-p` is rejected everywhere except tsc's explicit `-p <safe .json>` rule.
  if (
    !allowDashP &&
    (arg === "-p" || (!arg.startsWith("--") && arg.startsWith("-p") && arg.length > 2))
  ) {
    rejectArg(arg, index, "uses forbidden flag -p");
  }
}

function assertSafeRelativePath(
  arg: string,
  index: number,
  label: string,
  opts: { requireExt?: string } = {},
): void {
  if (arg.length === 0) {
    rejectArg(arg, index, `${label} must not be empty`);
  }
  if (arg.startsWith("-")) {
    rejectArg(arg, index, `${label} must not look like a flag`);
  }
  if (arg.startsWith("/") || arg.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(arg)) {
    rejectArg(arg, index, `${label} must be a relative path`);
  }
  if (TRAVERSAL_RE.test(arg)) {
    rejectArg(arg, index, `${label} must not contain '..'`);
  }
  if (opts.requireExt && !arg.toLowerCase().endsWith(opts.requireExt)) {
    rejectArg(arg, index, `${label} must end with ${opts.requireExt}`);
  }
}

const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/;
const SAFE_SIMPLE_TOKEN_RE = /^[A-Za-z0-9_.:/@+,-]+$/;
const SAFE_REGEX_TOKEN_RE = /^[A-Za-z0-9_ .:/=^+,\-]+$/;

function validateScriptName(arg: string, index: number): void {
  if (!SAFE_SCRIPT_NAME_RE.test(arg) || arg.includes("..")) {
    rejectArg(arg, index, "unsafe package script name");
  }
}

interface RunnerArgOptions {
  /** Prefix-allowlist of exact boolean flags (e.g. --passWithNoTests). */
  booleanFlags?: Set<string>;
  /** Flags allowed as `--flag=value` or `--flag value`. */
  valueFlags?: Record<string, (value: string, index: number) => void>;
  /** Whether safe relative positional paths/patterns are allowed. */
  positional?: "paths" | "tokens" | "none";
  /** Optional extra flags with =value only for the matched runner. */
  extraEqualsFlags?: Record<string, (value: string, index: number) => void>;
}

function validateRunnerArgs(
  args: string[],
  start: number,
  opts: RunnerArgOptions,
): void {
  const booleanFlags = opts.booleanFlags ?? new Set<string>();
  const valueFlags = opts.valueFlags ?? {};
  const extraEqualsFlags = opts.extraEqualsFlags ?? {};
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      if (token === "--") {
        rejectArg(token, i, "option terminator '--' is not allowed");
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      let matchedValueFlag = false;
      for (const flag of Object.keys(valueFlags)) {
        if (token === flag) {
          if (i + 1 >= args.length) {
            rejectArg(token, i, `${flag} requires a value`);
          }
          valueFlags[flag]!(args[i + 1]!, i + 1);
          i += 2;
          matchedValueFlag = true;
          break;
        }
        if (token.startsWith(`${flag}=`)) {
          valueFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matchedValueFlag = true;
          break;
        }
      }
      if (matchedValueFlag) {
        continue;
      }
      for (const flag of Object.keys(extraEqualsFlags)) {
        if (token.startsWith(`${flag}=`)) {
          extraEqualsFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matchedValueFlag = true;
          break;
        }
      }
      if (matchedValueFlag) {
        continue;
      }
      rejectArg(token, i, "flag is not in the verification allowlist");
    }
    if (opts.positional === "none") {
      rejectArg(token, i, "positional arguments are not allowed");
    } else if (opts.positional === "paths") {
      assertSafeRelativePath(token, i, "positional path");
      if (!SAFE_SIMPLE_TOKEN_RE.test(token)) {
        rejectArg(token, i, "unsafe positional token");
      }
    } else if (opts.positional === "tokens") {
      if (
        token.startsWith("/") ||
        token.startsWith("\\") ||
        /^[A-Za-z]:/.test(token)
      ) {
        rejectArg(token, i, "absolute paths are forbidden in verification arguments");
      }
      if (token.includes("/") || token.includes("\\") || token.startsWith(".")) {
        assertSafeRelativePath(token, i, "positional token");
      }
      if (!SAFE_SIMPLE_TOKEN_RE.test(token)) {
        rejectArg(token, i, "unsafe positional token");
      }
    }
    i += 1;
  }
}

function validateSimpleValue(value: string, index: number): void {
  if (!value || !SAFE_SIMPLE_TOKEN_RE.test(value) || value.startsWith("-")) {
    rejectArg(value, index, "unsafe flag value");
  }
}

function validateRegexValue(value: string, index: number): void {
  if (!value || !SAFE_REGEX_TOKEN_RE.test(value) || value.startsWith("-")) {
    rejectArg(value, index, "unsafe test pattern value");
  }
}

function validatePositiveIntValue(value: string, index: number): void {
  if (!/^[1-9]\d{0,5}$/.test(value)) {
    rejectArg(value, index, "expected a positive integer value");
  }
}

const SHARED_RUNNER_BOOLEAN_FLAGS = new Set<string>([
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--no-color",
  "--passWithNoTests",
  "--no-cache",
  "--ci",
  "--run",
  "--runInBand",
  "--silent",
  "--coverage",
  "--forceExit",
  "--detectOpenHandles",
  "--watch=false",
]);

function validateTscArgs(args: string[], start: number): void {
  let sawNoEmit = false;
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token === "--noEmit") {
      sawNoEmit = true;
      i += 1;
      continue;
    }
    if (token === "--pretty" || token === "--pretty=true" || token === "--pretty=false") {
      i += 1;
      if (token === "--pretty" && (args[i] === "true" || args[i] === "false")) {
        i += 1;
      }
      continue;
    }
    if (token === "--strict" || token === "--skipLibCheck") {
      i += 1;
      continue;
    }
    if (token === "-p") {
      const next = args[i + 1];
      if (next === undefined) {
        rejectArg(token, i, "tsc -p requires a safe relative .json path");
      }
      assertSafeRelativePath(next, i + 1, "tsc project path", { requireExt: ".json" });
      i += 2;
      continue;
    }
    if (token === "--project") {
      const next = args[i + 1];
      if (next === undefined) {
        rejectArg(token, i, "tsc --project requires a safe relative .json path");
      }
      assertSafeRelativePath(next, i + 1, "tsc project path", { requireExt: ".json" });
      i += 2;
      continue;
    }
    if (token.startsWith("--project=")) {
      const value = token.slice("--project=".length);
      assertSafeRelativePath(value, i, "tsc project path", { requireExt: ".json" });
      i += 1;
      continue;
    }
    rejectArg(token, i, "tsc only allows --noEmit/--pretty/--strict/--skipLibCheck/-p|--project <safe .json>");
  }
  if (!sawNoEmit) {
    throw new Error("tsc verification command must include --noEmit");
  }
}

const NODE_TEST_BOOLEAN_FLAGS = new Set<string>([
  "--test",
  "--test-only",
  "--test-force-exit",
  "--experimental-strip-types",
  "--no-warnings",
]);

function validateNodeArgs(args: string[], start: number): void {
  if (args[start] !== "--test") {
    throw new Error("node verification command must start with `node --test ...`");
  }
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (NODE_TEST_BOOLEAN_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token === "--test-name-pattern" || token === "--test-reporter" || token === "--test-timeout" || token === "--test-concurrency") {
      const next = args[i + 1];
      if (next === undefined) {
        rejectArg(token, i, `${token} requires a value`);
      }
      if (token === "--test-name-pattern") validateRegexValue(next, i + 1);
      else if (token === "--test-reporter") {
        if (!["spec", "tap", "dot"].includes(next)) {
          rejectArg(next, i + 1, "unsupported test reporter");
        }
      } else validatePositiveIntValue(next, i + 1);
      i += 2;
      continue;
    }
    if (token.startsWith("--test-name-pattern=")) {
      validateRegexValue(token.slice("--test-name-pattern=".length), i);
      i += 1;
      continue;
    }
    if (token.startsWith("--test-reporter=")) {
      const value = token.slice("--test-reporter=".length);
      if (!["spec", "tap", "dot"].includes(value)) {
        rejectArg(token, i, "unsupported test reporter");
      }
      i += 1;
      continue;
    }
    if (token.startsWith("--test-timeout=")) {
      validatePositiveIntValue(token.slice("--test-timeout=".length), i);
      i += 1;
      continue;
    }
    if (token.startsWith("--test-concurrency=")) {
      validatePositiveIntValue(token.slice("--test-concurrency=".length), i);
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      rejectArg(token, i, "node flag is not in the --test allowlist");
    }
    assertSafeRelativePath(token, i, "node --test path");
    i += 1;
  }
}

function validateGoArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub !== "test" && sub !== "vet") {
    throw new Error("go verification command must start with `go test` or `go vet`");
  }
  start += 1;
  const allowedBoolean = new Set(["-v", "-race", "-short", "-json", "-cover", "-x"]);
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower === "-o" ||
        lower.startsWith("-o=") ||
        lower === "-modfile" ||
        lower.startsWith("-modfile=") ||
        lower === "-overlay" ||
        lower.startsWith("-overlay=") ||
        lower.startsWith("-exec")
      ) {
        rejectArg(token, i, "go flag is forbidden (can write/read outside worktree or execute a tool)");
      }
      if (allowedBoolean.has(token)) {
        i += 1;
        continue;
      }
      if (token === "-run" || token === "-timeout" || token === "-count" || token === "-p") {
        if (token === "-p") rejectArg(token, i, "uses forbidden flag -p");
        if (i + 1 >= args.length) rejectArg(token, i, `${token} requires a value`);
        if (token === "-count") validatePositiveIntValue(args[i + 1]!, i + 1);
        else if (token === "-timeout") {
          if (!/^\d+(?:ms|s|m|h)?$/.test(args[i + 1]!)) rejectArg(args[i + 1]!, i + 1, "unsafe timeout value");
        } else validateRegexValue(args[i + 1]!, i + 1);
        i += 2;
        continue;
      }
      if (token.startsWith("-run=")) {
        validateRegexValue(token.slice("-run=".length), i);
        i += 1;
        continue;
      }
      if (token.startsWith("-count=")) {
        validatePositiveIntValue(token.slice("-count=".length), i);
        i += 1;
        continue;
      }
      if (token.startsWith("-timeout=")) {
        if (!/^\d+(?:ms|s|m|h)?$/.test(token.slice("-timeout=".length))) {
          rejectArg(token, i, "unsafe timeout value");
        }
        i += 1;
        continue;
      }
      if (token === "-mod=readonly" || token === "-mod=vendor" || token === "-trimpath") {
        i += 1;
        continue;
      }
      rejectArg(token, i, "go flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "go package path");
    i += 1;
  }
}

function validateCargoArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub !== "test" && sub !== "check" && sub !== "clippy") {
    throw new Error("cargo verification command must start with `cargo test`, `cargo check`, or `cargo clippy`");
  }
  start += 1;
  const allowedBoolean = new Set([
    "-q",
    "--quiet",
    "-v",
    "--verbose",
    "--workspace",
    "--all-targets",
    "--all-features",
    "--no-default-features",
    "--release",
    "--locked",
    "--offline",
    "--lib",
    "--bins",
    "--tests",
    "--doc",
  ]);
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower === "--manifest-path" ||
        lower.startsWith("--manifest-path=") ||
        lower === "--target-dir" ||
        lower.startsWith("--target-dir=") ||
        lower.startsWith("--config") ||
        lower.startsWith("-z")
      ) {
        rejectArg(token, i, "cargo flag is forbidden (path/config escape)");
      }
      if (allowedBoolean.has(token)) {
        i += 1;
        continue;
      }
      if (token === "--features" || token === "--test" || token === "--package" || token === "--jobs") {
        if (i + 1 >= args.length) rejectArg(token, i, `${token} requires a value`);
        validateSimpleValue(args[i + 1]!, i + 1);
        i += 2;
        continue;
      }
      if (token.startsWith("--features=") || token.startsWith("--test=") || token.startsWith("--package=") || token.startsWith("--jobs=")) {
        validateSimpleValue(token.slice(token.indexOf("=") + 1), i);
        i += 1;
        continue;
      }
      rejectArg(token, i, "cargo flag is not in the verification allowlist");
    }
    if (!SAFE_SIMPLE_TOKEN_RE.test(token)) {
      rejectArg(token, i, "unsafe cargo positional token");
    }
    i += 1;
  }
}

function validatePytestArgs(args: string[], start: number): void {
  const booleanFlags = new Set([
    "-q",
    "--quiet",
    "-v",
    "--verbose",
    "-x",
    "--exitfirst",
    "--disable-warnings",
    "--no-header",
    "-ra",
    "-rf",
    "--collect-only",
  ]);
  const valueFlags: Record<string, (value: string, index: number) => void> = {
    "-k": validateRegexValue,
    "--tb": (value, index) => validateSimpleValue(value, index),
    "--maxfail": validatePositiveIntValue,
  };
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower === "-o" ||
        lower.startsWith("-o=") ||
        lower === "--confcutdir" ||
        lower.startsWith("--confcutdir=") ||
        lower === "--rootdir" ||
        lower.startsWith("--rootdir=") ||
        lower.startsWith("--rootdir") ||
        lower.startsWith("--confcutdir")
      ) {
        rejectArg(token, i, "pytest flag is forbidden (path/config escape)");
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      let matched = false;
      for (const flag of Object.keys(valueFlags)) {
        if (token === flag) {
          if (i + 1 >= args.length) rejectArg(token, i, `${flag} requires a value`);
          valueFlags[flag]!(args[i + 1]!, i + 1);
          i += 2;
          matched = true;
          break;
        }
        if (token.startsWith(`${flag}=`)) {
          valueFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      rejectArg(token, i, "pytest flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "pytest path");
    i += 1;
  }
}

const ALLOWED_VITEST_REPORTERS = new Set([
  "default",
  "basic",
  "verbose",
  "dot",
  "tap",
  "tap-flat",
  "tree",
  "json",
  "junit",
  "hanging-process",
]);

function validateVitestReporter(value: string, index: number): void {
  if (!ALLOWED_VITEST_REPORTERS.has(value)) {
    rejectArg(value, index, "reporter must be an allowlisted built-in reporter (no module paths)");
  }
}

const ALLOWED_ESLINT_FORMATS = new Set([
  "stylish",
  "compact",
  "json",
  "json-with-metadata",
  "unix",
  "visualstudio",
  "checkstyle",
  "html",
  "jslint-xml",
  "junit",
  "tap",
]);

function validateEslintFormat(value: string, index: number): void {
  if (!ALLOWED_ESLINT_FORMATS.has(value)) {
    rejectArg(value, index, "eslint format must be an allowlisted built-in formatter (no module paths)");
  }
}

function validateVitestArgs(args: string[], start: number): void {
  const booleanFlags = new Set([
    "--run",
    "--silent",
    "--no-color",
    "--passWithNoTests",
    "--coverage",
  ]);
  const valueFlags: Record<string, (value: string, index: number) => void> = {
    "--reporter": validateVitestReporter,
    "--maxWorkers": validatePositiveIntValue,
  };
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token === "run" && i === start) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower === "--watch" ||
        lower === "--root" ||
        lower.startsWith("--root=") ||
        lower === "--dir" ||
        lower.startsWith("--dir=") ||
        lower === "--config" ||
        lower.startsWith("--config=")
      ) {
        rejectArg(token, i, "vitest flag is forbidden");
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      let matched = false;
      for (const flag of Object.keys(valueFlags)) {
        if (token === flag) {
          if (i + 1 >= args.length) rejectArg(token, i, `${flag} requires a value`);
          valueFlags[flag]!(args[i + 1]!, i + 1);
          i += 2;
          matched = true;
          break;
        }
        if (token.startsWith(`${flag}=`)) {
          valueFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      rejectArg(token, i, "vitest flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "vitest path");
    i += 1;
  }
}

function validateJestArgs(args: string[], start: number): void {
  const booleanFlags = new Set([
    "--runInBand",
    "--ci",
    "--silent",
    "--verbose",
    "--passWithNoTests",
    "--no-cache",
    "--forceExit",
  ]);
  const valueFlags: Record<string, (value: string, index: number) => void> = {
    "--testPathPattern": validateRegexValue,
    "--testPathPatterns": validateRegexValue,
    "--maxWorkers": validatePositiveIntValue,
  };
  validateRunnerArgs(args, start, { booleanFlags, valueFlags, positional: "paths" });
}

function validateEslintArgs(args: string[], start: number): void {
  const booleanFlags = new Set([
    "--quiet",
    "--no-cache",
    "--no-error-on-unmatched-pattern",
  ]);
  const valueFlags: Record<string, (value: string, index: number) => void> = {
    "--max-warnings": (value, index) => {
      if (!/^-?\d{1,6}$/.test(value)) rejectArg(value, index, "expected integer max-warnings");
    },
    "--format": validateEslintFormat,
    "--ext": (value, index) => {
      if (!/^\.[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*$/.test(value)) rejectArg(value, index, "unsafe ext value");
    },
  };
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower === "-o" ||
        lower.startsWith("-o=") ||
        lower === "--output-file" ||
        lower.startsWith("--output-file=") ||
        lower === "--fix" ||
        lower.startsWith("--fix=")
      ) {
        rejectArg(token, i, "eslint flag is forbidden");
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      let matched = false;
      for (const flag of Object.keys(valueFlags)) {
        if (token === flag) {
          if (i + 1 >= args.length) rejectArg(token, i, `${flag} requires a value`);
          valueFlags[flag]!(args[i + 1]!, i + 1);
          i += 2;
          matched = true;
          break;
        }
        if (token.startsWith(`${flag}=`)) {
          valueFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      rejectArg(token, i, "eslint flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "eslint path");
    i += 1;
  }
}

function validateRuffArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub !== "check" && sub !== "format") {
    throw new Error("ruff verification command must start with `ruff check` or `ruff format --check`");
  }
  let sawCheckForFormat = false;
  const booleanFlags = new Set(["--no-cache", "--quiet"]);
  const valueFlags: Record<string, (value: string, index: number) => void> = {
    "--select": validateSimpleValue,
    "--ignore": validateSimpleValue,
    "--output-format": validateSimpleValue,
  };
  let i = start + 1;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower === "--fix" ||
        lower.startsWith("--fix=") ||
        lower === "-o" ||
        lower.startsWith("-o=") ||
        lower === "--output-file" ||
        lower.startsWith("--output-file=")
      ) {
        rejectArg(token, i, "ruff flag modifies/redirects output and is forbidden");
      }
      if (token === "--check") {
        sawCheckForFormat = true;
        i += 1;
        continue;
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      let matched = false;
      for (const flag of Object.keys(valueFlags)) {
        if (token === flag) {
          if (i + 1 >= args.length) rejectArg(token, i, `${flag} requires a value`);
          valueFlags[flag]!(args[i + 1]!, i + 1);
          i += 2;
          matched = true;
          break;
        }
        if (token.startsWith(`${flag}=`)) {
          valueFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      rejectArg(token, i, "ruff flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "ruff path");
    i += 1;
  }
  if (sub === "format" && !sawCheckForFormat) {
    throw new Error("ruff format verification command must include --check");
  }
}

function validateMypyArgs(args: string[], start: number): void {
  const booleanFlags = new Set([
    "--strict",
    "--ignore-missing-imports",
    "--no-error-summary",
    "--no-incremental",
    "--show-error-codes",
    "--pretty",
  ]);
  let i = start;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const lower = token.toLowerCase();
      if (
        lower.startsWith("--config") ||
        lower.startsWith("--cache-dir") ||
        lower === "-o" ||
        lower.startsWith("-o=")
      ) {
        rejectArg(token, i, "mypy flag is forbidden (config/cache/output escape)");
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      if (token === "--python-version") {
        if (i + 1 >= args.length) rejectArg(token, i, "--python-version requires a value");
        if (!/^\d+(?:\.\d+)?$/.test(args[i + 1]!)) rejectArg(args[i + 1]!, i + 1, "unsafe python version");
        i += 2;
        continue;
      }
      if (token.startsWith("--python-version=")) {
        if (!/^\d+(?:\.\d+)?$/.test(token.slice("--python-version=".length))) {
          rejectArg(token, i, "unsafe python version");
        }
        i += 1;
        continue;
      }
      rejectArg(token, i, "mypy flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "mypy path");
    i += 1;
  }
}

function validateDotnetArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub !== "test" && sub !== "build") {
    throw new Error("dotnet verification command must start with `dotnet test` or `dotnet build`");
  }
  const booleanFlags = new Set(["--no-restore", "--no-build", "--nologo"]);
  const valueFlags: Record<string, (value: string, index: number) => void> = {
    "--verbosity": (value, index) => {
      if (!["q", "m", "n", "d", "diag", "quiet", "minimal", "normal", "detailed", "diagnostic"].includes(value)) {
        rejectArg(value, index, "unsafe dotnet verbosity");
      }
    },
    "--configuration": (value, index) => {
      if (value !== "Debug" && value !== "Release") rejectArg(value, index, "unsafe dotnet configuration");
    },
  };
  let i = start + 1;
  while (i < args.length) {
    const token = args[i]!;
    if (token.startsWith("-") || token.startsWith("/")) {
      const lower = token.toLowerCase();
      if (
        lower === "-o" ||
        lower.startsWith("-o=") ||
        lower.startsWith("-o:") ||
        lower === "-p" ||
        lower.startsWith("-p:") ||
        lower.startsWith("-p=") ||
        lower.startsWith("/p:") ||
        lower.startsWith("/property:") ||
        lower === "--output" ||
        lower.startsWith("--output=") ||
        lower === "--property" ||
        lower.startsWith("--property=") ||
        lower === "--config" ||
        lower.startsWith("--config=")
      ) {
        rejectArg(token, i, "dotnet flag is forbidden (property/output escape)");
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      let matched = false;
      for (const flag of Object.keys(valueFlags)) {
        if (token === flag) {
          if (i + 1 >= args.length) rejectArg(token, i, `${flag} requires a value`);
          valueFlags[flag]!(args[i + 1]!, i + 1);
          i += 2;
          matched = true;
          break;
        }
        if (token.startsWith(`${flag}=`)) {
          valueFlags[flag]!(token.slice(flag.length + 1), i);
          i += 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      rejectArg(token, i, "dotnet flag is not in the verification allowlist");
    }
    assertSafeRelativePath(token, i, "dotnet path");
    i += 1;
  }
}

function validatePnpmArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub === undefined) {
    throw new Error("pnpm verification command requires a subcommand");
  }
  const forbidden = new Set([
    "install",
    "i",
    "add",
    "dlx",
    "store",
    "publish",
    "patch",
    "env",
    "config",
  ]);
  if (forbidden.has(sub)) {
    throw new Error(`pnpm subcommand "${sub}" is forbidden for verification`);
  }
  if (sub === "test") {
    validateRunnerArgs(args, start + 1, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      valueFlags: {
        "--reporter": validateVitestReporter,
        "--testTimeout": validatePositiveIntValue,
      },
      positional: "paths",
    });
    return;
  }
  if (sub === "run") {
    const script = args[start + 1];
    if (script === undefined) {
      throw new Error("pnpm run requires a script name");
    }
    validateScriptName(script, start + 1);
    validateRunnerArgs(args, start + 2, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      positional: "tokens",
    });
    return;
  }
  if (sub === "exec") {
    const bin = args[start + 1];
    if (bin === undefined) {
      throw new Error("pnpm exec requires an allowlisted binary");
    }
    if (!["tsc", "vitest", "jest", "eslint", "biome", "prettier"].includes(bin)) {
      throw new Error(`pnpm exec binary "${bin}" is not allowlisted`);
    }
    validateBinaryTail(bin, args, start + 2);
    return;
  }
  if (sub === "typecheck" || sub === "lint" || sub === "build" || sub === "check") {
    validateRunnerArgs(args, start + 1, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      positional: "tokens",
    });
    return;
  }
  throw new Error(`pnpm subcommand "${sub}" is not allowlisted`);
}

function validateNpmArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub === undefined) {
    throw new Error("npm verification command requires a subcommand");
  }
  if (["exec", "install", "i", "ci", "publish", "config"].includes(sub)) {
    throw new Error(`npm subcommand "${sub}" is forbidden for verification`);
  }
  if (sub === "test") {
    validateRunnerArgs(args, start + 1, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      positional: "paths",
    });
    return;
  }
  if (sub === "run" || sub === "run-script") {
    const script = args[start + 1];
    if (script === undefined) {
      throw new Error(`npm ${sub} requires a script name`);
    }
    validateScriptName(script, start + 1);
    validateRunnerArgs(args, start + 2, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      positional: "tokens",
    });
    return;
  }
  throw new Error(`npm subcommand "${sub}" is not allowlisted`);
}

function validateYarnArgs(args: string[], start: number): void {
  const sub = args[start];
  if (sub === undefined) {
    throw new Error("yarn verification command requires a subcommand");
  }
  if (sub === "test") {
    validateRunnerArgs(args, start + 1, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      positional: "paths",
    });
    return;
  }
  if (sub === "run") {
    const script = args[start + 1];
    if (script === undefined) {
      throw new Error("yarn run requires a script name");
    }
    validateScriptName(script, start + 1);
    validateRunnerArgs(args, start + 2, {
      booleanFlags: SHARED_RUNNER_BOOLEAN_FLAGS,
      positional: "tokens",
    });
    return;
  }
  throw new Error(`yarn subcommand "${sub}" is not allowlisted`);
}

function validateBinaryTail(bin: string, args: string[], start: number): void {
  switch (bin) {
    case "tsc":
      validateTscArgs(args, start);
      return;
    case "vitest":
      validateVitestArgs(args, start);
      return;
    case "jest":
      validateJestArgs(args, start);
      return;
    case "eslint":
      validateEslintArgs(args, start);
      return;
    case "biome":
    case "prettier": {
      validateRunnerArgs(args, start, {
        booleanFlags: new Set([
          ...SHARED_RUNNER_BOOLEAN_FLAGS,
          "--check",
          "--list-different",
        ]),
        valueFlags: { "--log-level": validateSimpleValue },
        positional: "paths",
      });
      return;
    }
    default:
      throw new Error(`Unsupported pnpm exec binary "${bin}"`);
  }
}

/**
 * Strict fail-closed validator for a verification command` argv[]`.
 * Returns a defensive copy of the argv on success; throws on any unsafe input.
 */
export function validateVerificationCommand(argv: unknown): string[] {
  if (!Array.isArray(argv)) {
    throw new Error("Verification command argv must be an array of strings");
  }
  if (argv.length < 1 || argv.length > MAX_VERIFICATION_ARGS) {
    throw new Error(
      `Verification command argv must contain 1..${MAX_VERIFICATION_ARGS} arguments (got ${argv.length})`,
    );
  }
  if (typeof argv[0] !== "string") {
    throw new Error("Verification argument[0] must be a string");
  }
  const bin = argv[0];
  if (!/^[A-Za-z0-9._+-]+$/.test(bin) || bin.includes("..") || bin.includes("/") || bin.includes("\\")) {
    throw new Error(`Verification binary "${bin}" must be a bare basename`);
  }
  if (!ALLOWED_BINARIES.has(bin)) {
    throw new Error(
      `Verification binary "${bin}" is not allowlisted; allowed: ${[...ALLOWED_BINARIES].join(", ")}`,
    );
  }
  const allowDashP =
    bin === "tsc" ||
    (bin === "pnpm" && argv[1] === "exec" && argv[2] === "tsc");
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (typeof raw !== "string") {
      throw new Error(`Verification argument[${i}] must be a string`);
    }
    validateCommonArg(raw, i, bin, allowDashP);
  }
  switch (bin) {
    case "pnpm":
      validatePnpmArgs(argv as string[], 1);
      break;
    case "npm":
      validateNpmArgs(argv as string[], 1);
      break;
    case "yarn":
      validateYarnArgs(argv as string[], 1);
      break;
    case "node":
      validateNodeArgs(argv as string[], 1);
      break;
    case "tsc":
      validateTscArgs(argv as string[], 1);
      break;
    case "go":
      validateGoArgs(argv as string[], 1);
      break;
    case "cargo":
      validateCargoArgs(argv as string[], 1);
      break;
    case "pytest":
      validatePytestArgs(argv as string[], 1);
      break;
    case "vitest":
      validateVitestArgs(argv as string[], 1);
      break;
    case "jest":
      validateJestArgs(argv as string[], 1);
      break;
    case "eslint":
      validateEslintArgs(argv as string[], 1);
      break;
    case "ruff":
      validateRuffArgs(argv as string[], 1);
      break;
    case "mypy":
      validateMypyArgs(argv as string[], 1);
      break;
    case "dotnet":
      validateDotnetArgs(argv as string[], 1);
      break;
    default:
      throw new Error(`Verification binary "${bin}" is not allowed`);
  }
  return [...(argv as string[])];
}

export type ValidateVerificationResult =
  | { ok: true; normalized?: NormalizedVerification }
  | { ok: false; reason: string };

export function validateVerificationInput(
  input: unknown,
  opts: { mode?: TaskMode } = {},
): ValidateVerificationResult {
  const mode = opts.mode;
  const required = mode !== undefined && WRITE_MODES.has(mode);
  if (input === undefined) {
    if (required) {
      return {
        ok: false,
        reason: `verification is required for mode "${mode}" (provide verification.commands with at least one allowlisted argv[] command)`,
      };
    }
    return { ok: true, normalized: undefined };
  }
  if (!isPlainObject(input)) {
    return { ok: false, reason: "verification must be a plain object" };
  }
  const allowedKeys = new Set(["commands", "timeout_seconds"]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, reason: `verification contains unknown field "${key}"` };
    }
  }
  const commandsRaw = input.commands;
  if (!Array.isArray(commandsRaw)) {
    return { ok: false, reason: "verification.commands must be an array" };
  }
  if (commandsRaw.length < 1 || commandsRaw.length > MAX_VERIFICATION_COMMANDS) {
    return {
      ok: false,
      reason: `verification.commands must contain 1..${MAX_VERIFICATION_COMMANDS} commands (got ${commandsRaw.length})`,
    };
  }
  const timeoutRaw = input.timeout_seconds;
  let timeoutSeconds = DEFAULT_VERIFICATION_TIMEOUT_SECONDS;
  if (timeoutRaw !== undefined) {
    if (
      typeof timeoutRaw !== "number" ||
      !Number.isInteger(timeoutRaw) ||
      timeoutRaw < 1 ||
      timeoutRaw > MAX_VERIFICATION_TIMEOUT_SECONDS
    ) {
      return {
        ok: false,
        reason: `verification.timeout_seconds must be an integer between 1 and ${MAX_VERIFICATION_TIMEOUT_SECONDS}`,
      };
    }
    timeoutSeconds = timeoutRaw;
  }
  const commands: VerificationCommandSpec[] = [];
  for (let i = 0; i < commandsRaw.length; i += 1) {
    const cmdRaw = commandsRaw[i];
    if (!isPlainObject(cmdRaw)) {
      return { ok: false, reason: `verification.commands[${i}] must be a plain object with { argv }` };
    }
    for (const key of Object.keys(cmdRaw)) {
      if (key !== "argv") {
        return { ok: false, reason: `verification.commands[${i}] contains unknown field "${key}"` };
      }
    }
    try {
      const normalizedArgv = validateVerificationCommand(cmdRaw.argv);
      commands.push({ argv: normalizedArgv });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `verification.commands[${i}] rejected: ${msg}` };
    }
  }
  return {
    ok: true,
    normalized: { commands, timeout_seconds: timeoutSeconds },
  };
}

/* --------------------------- isolated environment -------------------------- */

const SAFE_BASELINE_ENV_KEYS = [
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "USER",
  "LOGNAME",
  "COLORTERM",
] as const;

function valueCarriesSecretMaterial(value: string): boolean {
  if (containsKnownSecret(value)) {
    return true;
  }
  AUTH_SCHEME_RE.lastIndex = 0;
  return AUTH_SCHEME_RE.test(value);
}

function sanitizePathValue(rawPath: string): string {
  const home = os.homedir();
  const sensitiveRoots = [
    path.join(home, ".gemini"),
    path.join(home, ".opencode"),
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
  ].map((p) => path.resolve(p));
  const kept: string[] = [];
  for (const segment of rawPath.split(path.delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) {
      continue;
    }
    // Reject relative PATH segments (e.g. "." or "./bin") so worktree files
    // cannot hijack binary lookup.
    if (!path.isAbsolute(trimmed) && !trimmed.startsWith("~")) {
      continue;
    }
    const resolved = trimmed.startsWith("~")
      ? path.resolve(home, trimmed.slice(1).replace(/^[\\/]+/, ""))
      : path.resolve(trimmed);
    if (sensitiveRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (lower.includes("antigravity") || lower.includes("opencode")) {
      continue;
    }
    if (!kept.includes(trimmed)) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join(path.delimiter) : "/usr/local/bin:/usr/bin:/bin";
}

export function buildVerificationEnv(ephemeralHome: string): NodeJS.ProcessEnv {
  // Strict allowlist: never inherit the parent environment wholesale, so
  // loader hooks (NODE_OPTIONS/LD_PRELOAD), shell function exports
  // (BASH_FUNC_*), toolchain config overrides (GOFLAGS/RUSTC_WRAPPER/...),
  // desktop/runtime sockets (DBUS/XDG_RUNTIME_DIR), or provider credentials
  // cannot leak in.
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_BASELINE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value !== "string" || value.length === 0) {
      continue;
    }
    if (CONTROL_CHARS_RE.test(value) || valueCarriesSecretMaterial(value)) {
      continue;
    }
    env[key] = value;
  }
  const sanitizedPath = sanitizePathValue(process.env.PATH ?? "");
  env.PATH = valueCarriesSecretMaterial(sanitizedPath)
    ? "/usr/local/bin:/usr/bin:/bin"
    : sanitizedPath;
  const home = path.resolve(ephemeralHome);
  env.SHELL = "/bin/sh";
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, ".config");
  env.XDG_CACHE_HOME = path.join(home, ".cache");
  env.XDG_STATE_HOME = path.join(home, ".state");
  env.TMPDIR = path.join(home, "tmp");
  env.COREPACK_HOME = path.join(home, ".corepack");
  env.CI = "1";
  env.NO_COLOR = "1";
  // Disable package-manager online registry checks (e.g. pnpm v12 supply-chain
  // lockfile policy probes) so verification runners never stall when bwrap
  // isolates host networking (--unshare-net).
  env.npm_config_offline = "true";
  env.npm_config_update_notifier = "false";
  // Standardized casing (NB6): set both the uppercase `PNPM_CONFIG_*` keys
  // pnpm v12 reads natively and their lowercase `pnpm_config_*` mirrors, so
  // the offline flags take effect regardless of which casing the runner
  // consults. Verified by a real `pnpm run` probe inside the sandbox.
  env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = "false";
  env.pnpm_config_verify_deps_before_run = "false";
  env.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS = "false";
  env.pnpm_config_manage_package_manager_versions = "false";
  return env;
}

function ensureEphemeralHomeDirs(ephemeralHome: string): void {
  for (const dir of [
    ephemeralHome,
    path.join(ephemeralHome, ".config"),
    path.join(ephemeralHome, ".cache"),
    path.join(ephemeralHome, ".state"),
    path.join(ephemeralHome, "tmp"),
    path.join(ephemeralHome, ".corepack"),
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best-effort permission tightening
    }
  }
}

/* ------------------------------ bwrap sandbox ------------------------------ */

function isExecutableFile(candidate: string): boolean {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) {
      return false;
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBwrapBinary(): string | null {
  for (const preferred of ["/usr/bin/bwrap", "/bin/bwrap"]) {
    if (isExecutableFile(preferred)) {
      return preferred;
    }
  }
  for (const segment of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!segment) continue;
    const candidate = path.join(segment, "bwrap");
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function probeTrueBinary(): string {
  for (const candidate of ["/usr/bin/true", "/bin/true"]) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  return "/usr/bin/true";
}

function buildBwrapProbeArgs(): string[] {
  return [
    "--unshare-user",
    "--unshare-pid",
    "--unshare-net",
    "--die-with-parent",
    ...buildMinimalRootArgs(),
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--",
    probeTrueBinary(),
  ];
}

export function probeBwrapSandbox(): BwrapProbeResult {
  if (process.env.OPENCODE_OFFLOAD_VERIFY_SANDBOX === "fallback") {
    return {
      available: false,
      reason: "OPENCODE_OFFLOAD_VERIFY_SANDBOX=fallback forced non-userns fallback tier",
    };
  }
  const bwrap = findBwrapBinary();
  if (!bwrap) {
    return {
      available: false,
      reason: "bwrap binary not found (/usr/bin/bwrap or PATH)",
    };
  }
  try {
    const res = spawnSync(bwrap, buildBwrapProbeArgs(), {
      encoding: "utf8",
      timeout: 5000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    if (res.error) {
      return {
        available: false,
        bwrap_path: bwrap,
        reason: `bwrap probe failed to launch: ${redactSecrets(res.error.message)}`,
      };
    }
    if (res.status !== 0) {
      const detail = redactSecrets(`${res.stderr ?? ""}${res.stdout ?? ""}`.trim()).slice(0, 240);
      return {
        available: false,
        bwrap_path: bwrap,
        reason: `bwrap probe exited ${res.status}${detail ? `: ${detail}` : ""}`,
      };
    }
    return { available: true, bwrap_path: bwrap };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { available: false, bwrap_path: bwrap, reason: `bwrap probe error: ${redactSecrets(msg)}` };
  }
}

const SAFE_TOOLCHAIN_ROOTS = [
  ".local/share/pnpm",
  ".nvm/versions",
  ".fnm/node-versions",
  ".volta/tools",
  ".asdf/shims",
  ".asdf/installs",
  ".local/share/mise/installs",
  ".cargo/bin",
  ".rustup/toolchains",
  ".rustup/settings.toml",
  ".pyenv/versions",
  ".pyenv/shims",
  ".local/share/dotnetup/dotnet",
];

const MINIMAL_ETC_PATHS = [
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/localtime",
  "/etc/hosts",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
  "/etc/resolv.conf",
];

function buildMinimalRootArgs(): string[] {
  const args: string[] = [];
  try {
    const usrStat = fs.statSync("/usr");
    if (usrStat.isDirectory()) {
      args.push("--ro-bind", "/usr", "/usr");
    }
  } catch {
    // No /usr: continue with whatever exists.
  }
  for (const hostPath of ["/bin", "/lib", "/lib64", "/sbin", "/opt"]) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(hostPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = fs.readlinkSync(hostPath);
      } catch {
        continue;
      }
      args.push("--symlink", target, hostPath);
    } else {
      args.push("--ro-bind", hostPath, hostPath);
    }
  }
  let etcDirAdded = false;
  for (const hostPath of MINIMAL_ETC_PATHS) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(hostPath);
    } catch {
      continue;
    }
    if (!etcDirAdded) {
      args.push("--dir", "/etc");
      etcDirAdded = true;
    }
    if (st.isSymbolicLink()) {
      let realPath: string;
      try {
        realPath = fs.realpathSync(hostPath);
        fs.statSync(realPath);
      } catch {
        continue;
      }
      args.push("--ro-bind", realPath, hostPath);
    } else {
      args.push("--ro-bind", hostPath, hostPath);
    }
  }
  return args;
}

function pathIsInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realpathOrResolve(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function addDirChain(
  args: string[],
  seenDirs: Set<string>,
  targetPath: string,
  stopAtExclusive?: string,
): void {
  const abs = path.resolve(targetPath);
  const parts = abs.split(path.sep).filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = `${current}${path.sep}${part}`;
    if (stopAtExclusive && current === stopAtExclusive) {
      continue;
    }
    if (seenDirs.has(current)) {
      continue;
    }
    seenDirs.add(current);
    args.push("--dir", current);
  }
}

function addSandboxParentDirs(
  args: string[],
  seenDirs: Set<string>,
  targetPath: string,
  rootBase: string,
): void {
  const ancestors: string[] = [];
  let current = path.dirname(targetPath);
  while (current && current !== path.dirname(current)) {
    if (!pathIsInside(current, rootBase)) {
      break;
    }
    if (current !== rootBase) {
      ancestors.push(current);
    }
    if (current === rootBase) break;
    current = path.dirname(current);
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    if (!seenDirs.has(dir)) {
      seenDirs.add(dir);
      args.push("--dir", dir);
    }
  }
}

function addSandboxDirsForMount(
  args: string[],
  seenDirs: Set<string>,
  targetPath: string,
  rootBase: string,
): void {
  // Create missing ancestor directories inside tmpfs-backed prefixes before
  // bind-mounting a source onto `targetPath`.
  addSandboxParentDirs(args, seenDirs, targetPath, rootBase);
  if (!seenDirs.has(targetPath)) {
    seenDirs.add(targetPath);
    args.push("--dir", targetPath);
  }
}

function resolveExecutable(bin: string, pathValue: string): string | null {
  for (const segment of pathValue.split(path.delimiter)) {
    if (!segment) continue;
    const candidate = path.join(segment, bin);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

function isUnderAnyTmpfsPrefix(target: string, prefixes: string[]): string | null {
  let best: string | null = null;
  for (const prefix of prefixes) {
    if (pathIsInside(target, prefix)) {
      if (!best || prefix.length > best.length) {
        best = prefix;
      }
    }
  }
  return best;
}

function buildBwrapArgs(params: {
  ephemeralHome: string;
  isolatedEnv: NodeJS.ProcessEnv;
  worktree: string;
  repoRoot: string;
  readonlyWorktree?: boolean;
  resolvedBin: string;
  argv: string[];
}): string[] {
  const homeRoots: string[] = [];
  const addHomeRoot = (candidate: string | undefined): void => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (resolved !== "/" && !homeRoots.includes(resolved)) {
      homeRoots.push(resolved);
    }
  };
  addHomeRoot(os.homedir());
  try {
    addHomeRoot(os.userInfo().homedir);
  } catch {
    // Ignore when passwd lookup is unavailable.
  }
  homeRoots.sort((a, b) => a.length - b.length);

  const args: string[] = [
    "--unshare-user",
    "--unshare-pid",
    "--unshare-net",
    "--die-with-parent",
    ...buildMinimalRootArgs(),
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/oc-verify-home",
    "--bind",
    params.ephemeralHome,
    "/tmp/oc-verify-home",
  ];
  const seenDirs = new Set<string>();
  const tmpfsPrefixes = ["/tmp"];
  // Hide every host home root (process HOME and passwd homedir) with empty
  // tmpfs, then expose ONLY narrow executable/runtime toolchain subdirectories
  // read-only. Never bind ~/.cargo, ~/.local/bin, ~/.config, ~/.local/state,
  // ~/.ssh, ~/.gnupg, ~/.aws, ~/.gemini, or ~/.opencode.
  for (const homeRoot of homeRoots) {
    const base = isUnderAnyTmpfsPrefix(homeRoot, tmpfsPrefixes);
    if (base) {
      addSandboxDirsForMount(args, seenDirs, homeRoot, base);
    } else {
      addDirChain(args, seenDirs, homeRoot);
    }
    args.push("--tmpfs", homeRoot);
    tmpfsPrefixes.push(homeRoot);
  }
  for (const homeRoot of homeRoots) {
    for (const rel of SAFE_TOOLCHAIN_ROOTS) {
      const root = path.join(homeRoot, rel);
      let st: fs.Stats;
      try {
        st = fs.statSync(root);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        addSandboxDirsForMount(args, seenDirs, root, homeRoot);
        args.push("--ro-bind", root, root);
      } else if (st.isFile()) {
        addSandboxParentDirs(args, seenDirs, root, homeRoot);
        args.push("--ro-bind", root, root);
      }
    }
  }

  const worktreeResolved = path.resolve(params.worktree);
  const worktreeBase = isUnderAnyTmpfsPrefix(worktreeResolved, tmpfsPrefixes);
  if (worktreeBase) {
    addSandboxDirsForMount(args, seenDirs, worktreeResolved, worktreeBase);
  } else {
    addDirChain(args, seenDirs, path.dirname(worktreeResolved));
  }
  args.push(params.readonlyWorktree ? "--ro-bind" : "--bind", worktreeResolved, worktreeResolved);

  const realRepoRoot = realpathOrResolve(params.repoRoot);

  // Bootstrap symlinked node_modules (sibling worktree -> main checkout) so
  // pnpm/tsc/vitest can resolve dependencies inside the sandbox. Only mount
  // when the worktree's node_modules resolves to the exact repoRoot-derived
  // node_modules realpath inside repoRoot (defeats symlink attacks to ~/.ssh
  // or other secret dirs).
  const expectedNodeModules = path.join(realRepoRoot, "node_modules");
  const worktreeNodeModules = path.join(worktreeResolved, "node_modules");
  try {
    fs.lstatSync(expectedNodeModules);
    const realExpectedNodeModules = fs.realpathSync(expectedNodeModules);
    const realWorktreeNodeModules = fs.realpathSync(worktreeNodeModules);
    if (
      realWorktreeNodeModules === realExpectedNodeModules &&
      pathIsInside(realExpectedNodeModules, realRepoRoot) &&
      !pathIsInside(realExpectedNodeModules, worktreeResolved)
    ) {
      const base = isUnderAnyTmpfsPrefix(realExpectedNodeModules, tmpfsPrefixes);
      if (base) {
        addSandboxDirsForMount(args, seenDirs, realExpectedNodeModules, base);
      } else {
        addDirChain(args, seenDirs, path.dirname(realExpectedNodeModules));
      }
      args.push("--ro-bind", realExpectedNodeModules, realExpectedNodeModules);
    }
  } catch {
    // Missing node_modules or unresolvable symlink: do not mount anything.
  }

  // Strictly derive git common dir from the trusted repoRoot, never from the
  // worker-editable worktree `.git` gitfile content or persisted state.
  const derivedGitDir = path.join(realRepoRoot, ".git");
  try {
    const gitStat = fs.statSync(derivedGitDir);
    if (gitStat.isDirectory()) {
      const realGitCommon = fs.realpathSync(derivedGitDir);
      if (pathIsInside(realGitCommon, realRepoRoot) && !pathIsInside(realGitCommon, worktreeResolved)) {
        const base = isUnderAnyTmpfsPrefix(realGitCommon, tmpfsPrefixes);
        if (base) {
          addSandboxDirsForMount(args, seenDirs, realGitCommon, base);
        } else {
          addDirChain(args, seenDirs, path.dirname(realGitCommon));
        }
        args.push("--ro-bind", realGitCommon, realGitCommon);
      }
    }
  } catch {
    // Missing git dir: skip.
  }

  args.push("--chdir", worktreeResolved);
  args.push("--clearenv");
  for (const [key, value] of Object.entries(params.isolatedEnv)) {
    if (typeof value !== "string") continue;
    args.push("--setenv", key, value);
  }
  args.push("--", params.resolvedBin, ...params.argv.slice(1));
  return args;
}

/* ------------------------------ gate execution ----------------------------- */

export interface RunVerificationGateOptions {
  taskId: string;
  /** Derived task artifact dir (`<task_dir>/verify-<index>.log`). */
  taskDir: string;
  /** Worktree (or readonly workspace) cwd for the commands. */
  worktree: string;
  repoRoot: string;
  /** When true (isolation === "readonly"), mount workspace read-only in bwrap. */
  readonlyWorktree?: boolean;
  /** @deprecated Ignored: git common dir is derived strictly from repoRoot. */
  gitCommonDir?: string | null;
  verification: NormalizedVerification;
  /** Abort signal (cancellation, budget breach, shutdown): kills child process groups. */
  signal?: AbortSignal;
  /** Overall deadline across all commands; bounded by verification.timeout_seconds. */
  overallTimeoutMs?: number;
}

function redactTail(text: string, maxChars = VERIFY_TAIL_MAX_CHARS): string {
  const trimmed = redactSecrets(text).trim();
  if (maxChars <= 0) {
    return "";
  }
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return trimmed.slice(trimmed.length - maxChars);
}

function truncateForReport(text: string, maxChars: number): string {
  const redacted = redactSecrets(text);
  if (redacted.length <= maxChars) {
    return redacted;
  }
  if (maxChars <= 3) {
    return redacted.slice(0, maxChars);
  }
  return `${redacted.slice(0, maxChars - 3)}...`;
}

function writeVerifyLog(logPath: string, content: string): void {
  // BLOCKER 1+2: for task-artifact logs (`<root>/.ai/opencode-offload/tasks/
  // <taskId>/verify-<n>.log`) validate every existing component BEFORE any
  // mkdir, and never resurrect a deleted artifact root.
  const taskDir = path.dirname(logPath);
  const tasksRoot = path.dirname(taskDir);
  const offloadRoot = path.dirname(tasksRoot);
  const aiRoot = path.dirname(offloadRoot);
  const artifactRoot = path.dirname(aiRoot);
  const isTaskArtifactLog =
    path.basename(aiRoot) === ".ai" &&
    path.basename(offloadRoot) === "opencode-offload" &&
    path.basename(tasksRoot) === "tasks" &&
    /^verify-\d+\.log$/.test(path.basename(logPath));
  if (isTaskArtifactLog) {
    let rootIsDir = false;
    try {
      rootIsDir = fs.statSync(artifactRoot).isDirectory();
    } catch {
      rootIsDir = false;
    }
    if (!rootIsDir) {
      return;
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(artifactRoot);
    } catch {
      return;
    }
    const components: Array<{ full: string; rel: string }> = [
      { full: aiRoot, rel: ".ai" },
      { full: offloadRoot, rel: path.join(".ai", "opencode-offload") },
      { full: tasksRoot, rel: path.join(".ai", "opencode-offload", "tasks") },
      { full: taskDir, rel: path.join(".ai", "opencode-offload", "tasks", path.basename(taskDir)) },
      { full: logPath, rel: path.join(".ai", "opencode-offload", "tasks", path.basename(taskDir), path.basename(logPath)) },
    ];
    for (const { full, rel } of components) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlinked verification log path "${full}"`);
      }
      const real = fs.realpathSync(full);
      if (real !== path.join(realRoot, rel)) {
        throw new Error(
          `Refusing verification log path "${full}"; realpath "${real}" escapes artifact root "${realRoot}"`,
        );
      }
    }
  } else {
    try {
      const st = fs.lstatSync(logPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlinked verification log path "${logPath}"`);
      }
    } catch (err) {
      if (err instanceof Error && /Refusing/.test(err.message)) {
        throw err;
      }
    }
  }
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const redacted = redactSecrets(content);
  const capped =
    Buffer.byteLength(redacted, "utf8") > VERIFY_LOG_MAX_BYTES
      ? Buffer.from(redacted, "utf8").subarray(0, VERIFY_LOG_MAX_BYTES).toString("utf8")
      : redacted;
  {
    const fd = fs.openSync(
      logPath,
      fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      fs.writeSync(fd, capped, undefined, "utf8");
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // best-effort permission enforcement
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

async function executeOneCommand(params: {
  index: number;
  argv: string[];
  timeoutMs: number;
  tier: VerificationSandboxTier;
  bwrapPath?: string;
  taskDir: string;
  worktree: string;
  repoRoot: string;
  readonlyWorktree?: boolean;
  ephemeralHome: string;
  fallbackEnv: NodeJS.ProcessEnv;
  bwrapEnv: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  tailMaxChars: number;
  cmdMaxChars: number;
}): Promise<VerificationCommandResult> {
  const { index, argv, timeoutMs, tier } = params;
  const cmd = truncateForReport(argv.join(" "), params.cmdMaxChars);
  const logFile = `verify-${index}.log`;
  const logPath = path.join(params.taskDir, logFile);
  const startedMs = Date.now();

  const envForResolution =
    tier === "bwrap" ? params.bwrapEnv : params.fallbackEnv;
  const resolvedBin = resolveExecutable(argv[0]!, envForResolution.PATH ?? "");

  if (!resolvedBin) {
    const message = `Verification binary "${argv[0]}" not found in sanitized PATH\n`;
    writeVerifyLog(logPath, message);
    return {
      index,
      cmd,
      exit_code: null,
      timed_out: false,
      passed: false,
      duration_ms: Date.now() - startedMs,
      log_file: logFile,
      tail: redactTail(message, params.tailMaxChars),
    };
  }

  if (params.signal?.aborted) {
    const message = "Verification command aborted before start\n";
    writeVerifyLog(logPath, message);
    return {
      index,
      cmd,
      exit_code: null,
      timed_out: true,
      passed: false,
      duration_ms: Date.now() - startedMs,
      log_file: logFile,
      tail: redactTail(message, params.tailMaxChars),
    };
  }

  const spawnBin =
    tier === "bwrap" && params.bwrapPath ? params.bwrapPath : resolvedBin;
  const spawnArgs =
    tier === "bwrap" && params.bwrapPath
      ? buildBwrapArgs({
          ephemeralHome: params.ephemeralHome,
          isolatedEnv: params.bwrapEnv,
          worktree: params.worktree,
          repoRoot: params.repoRoot,
          readonlyWorktree: params.readonlyWorktree,
          resolvedBin,
          argv,
        })
      : argv.slice(1);

  return new Promise<VerificationCommandResult>((resolve) => {
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let killStarted = false;
    let killTimer: NodeJS.Timeout | null = null;
    let forceTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const appendChunk = (chunk: Buffer) => {
      if (capturedBytes >= VERIFY_LOG_MAX_BYTES) {
        truncated = true;
        return;
      }
      const remaining = VERIFY_LOG_MAX_BYTES - capturedBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      capturedBytes += slice.length;
      if (slice.length < chunk.length) {
        truncated = true;
      }
    };

    let child;
    try {
      child = spawn(spawnBin, spawnArgs, {
        shell: false,
        cwd: params.worktree,
        env: tier === "bwrap" ? params.bwrapEnv : params.fallbackEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const text = `Verification spawn error: ${msg}\n`;
      writeVerifyLog(logPath, text);
      resolve({
        index,
        cmd,
        exit_code: null,
        timed_out: false,
        passed: false,
        duration_ms: Date.now() - startedMs,
        log_file: logFile,
        tail: redactTail(text, params.tailMaxChars),
      });
      return;
    }

    child.stdout?.on("data", (chunk: Buffer) => appendChunk(chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendChunk(chunk));

    const signalChild = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
          process.kill(-child.pid, signal);
          return;
        }
      } catch {
        // fall through to direct child kill
      }
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      params.signal?.removeEventListener("abort", onAbort);
      let text = Buffer.concat(chunks).toString("utf8");
      if (spawnErr) {
        text += `\nVerification spawn error: ${spawnErr.message}\n`;
      }
      if (truncated) {
        text += `\n[output truncated at ${VERIFY_LOG_MAX_BYTES} bytes]\n`;
      }
      try {
        writeVerifyLog(logPath, text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        text += `\nVerification log write error: ${msg}\n`;
      }
      const exitCode = timedOut ? null : typeof code === "number" ? code : null;
      const sig = signal ? String(signal) : timedOut ? "SIGTERM" : undefined;
      const passed = !timedOut && !spawnErr && typeof code === "number" && code === 0;
      resolve({
        index,
        cmd,
        exit_code: exitCode,
        ...(sig ? { signal: sig } : {}),
        timed_out: timedOut,
        passed,
        duration_ms: Date.now() - startedMs,
        log_file: logFile,
        tail: redactTail(text, params.tailMaxChars),
      });
    };

    const startKill = () => {
      if (killStarted || settled) return;
      killStarted = true;
      signalChild("SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        signalChild("SIGKILL");
        // If a grandchild still holds the stdio pipes open after SIGKILL,
        // settle the command deterministically rather than hanging the gate.
        forceTimer = setTimeout(() => {
          if (!settled) finish(null, "SIGKILL");
        }, 500);
        forceTimer.unref();
      }, 2000);
      killTimer.unref();
    };

    const onAbort = () => {
      if (settled) return;
      timedOut = true;
      startKill();
    };

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      startKill();
    }, Math.max(1, timeoutMs));
    timeoutTimer.unref();

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (err) => {
      finish(null, null, err);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

export async function runVerificationGate(
  opts: RunVerificationGateOptions,
): Promise<VerificationReceipt> {
  const totalStart = Date.now();
  const timeoutSeconds = opts.verification.timeout_seconds;
  const requestedOverallTimeoutMs =
    typeof opts.overallTimeoutMs === "number" && Number.isFinite(opts.overallTimeoutMs)
      ? opts.overallTimeoutMs
      : timeoutSeconds * 1000;
  const overallTimeoutMs = Math.max(
    0,
    Math.min(requestedOverallTimeoutMs, timeoutSeconds * 1000),
  );
  const gateController = new AbortController();
  const onExternalAbort = () => gateController.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      gateController.abort();
    } else {
      opts.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const deadlineMs = totalStart + overallTimeoutMs;
  let overallTimer: NodeJS.Timeout | undefined;
  if (overallTimeoutMs > 0) {
    overallTimer = setTimeout(() => {
      gateController.abort();
    }, overallTimeoutMs);
    overallTimer.unref();
  } else {
    gateController.abort();
  }

  const probe = probeBwrapSandbox();
  const tier: VerificationSandboxTier = probe.available ? "bwrap" : "non-userns-fallback";
  const sandboxReason = probe.available ? undefined : probe.reason ?? "bwrap unavailable or probe failed";

  const ephemeralHome = fs.mkdtempSync(
    path.join(os.tmpdir(), `oc-verify-${opts.taskId.slice(0, 12).replace(/[^A-Za-z0-9._-]/g, "_")}-`),
  );
  ensureEphemeralHomeDirs(ephemeralHome);
  const commands: VerificationCommandResult[] = [];
  const commandCount = opts.verification.commands.length;
  const tailMaxChars =
    commandCount <= 1
      ? VERIFY_TAIL_MAX_CHARS
      : Math.max(12, Math.floor(VERIFY_MULTI_COMMAND_TAIL_TOTAL_CHARS / commandCount));
  const cmdMaxChars =
    commandCount <= 4
      ? VERIFY_CMD_MAX_CHARS
      : Math.max(24, Math.floor(320 / commandCount));
  try {
    const fallbackEnv = buildVerificationEnv(ephemeralHome);
    const bwrapHome = "/tmp/oc-verify-home";
    const bwrapEnv = buildVerificationEnv(bwrapHome);
    // The ephemeral home inside bwrap is mounted at /tmp/oc-verify-home; its
    // subdirectories were created on the host path above, so they exist after bind.
    for (let index = 0; index < commandCount; index += 1) {
      const remainingMs = deadlineMs - Date.now();
      if (gateController.signal.aborted || remainingMs <= 0) {
        gateController.abort();
        break;
      }
      const command = opts.verification.commands[index]!;
      const commandTimeoutMs = Math.max(1, Math.min(timeoutSeconds * 1000, remainingMs));
      const result = await executeOneCommand({
        index,
        argv: command.argv,
        timeoutMs: commandTimeoutMs,
        tailMaxChars,
        cmdMaxChars,
        signal: gateController.signal,
        tier,
        ...(probe.available && probe.bwrap_path ? { bwrapPath: probe.bwrap_path } : {}),
        taskDir: opts.taskDir,
        worktree: opts.worktree,
        repoRoot: opts.repoRoot,
        readonlyWorktree: opts.readonlyWorktree,
        ephemeralHome,
        fallbackEnv,
        bwrapEnv,
      });
      commands.push(result);
      if (gateController.signal.aborted) {
        break;
      }
    }
  } finally {
    if (overallTimer) clearTimeout(overallTimer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
    try {
      fs.rmSync(ephemeralHome, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
  const passed =
    !gateController.signal.aborted &&
    commands.length === commandCount &&
    commands.length > 0 &&
    commands.every((c) => c.passed);
  return {
    passed,
    sandbox: tier,
    ...(tier === "non-userns-fallback" && sandboxReason ? { sandbox_reason: sandboxReason } : {}),
    residual_exposures: tier === "bwrap" ? [] : [...NON_USERNS_RESIDUAL_EXPOSURES],
    timeout_seconds: timeoutSeconds,
    duration_ms: Date.now() - totalStart,
    commands,
  };
}
