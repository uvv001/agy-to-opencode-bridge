export type IsolationMode = "readonly" | "worktree";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface PolicyCompileOptions {
  isolation: IsolationMode;
  forbiddenGlobs?: string[];
  allowManifests?: boolean;
  allowShell?: boolean;
  allowedShellPrefixes?: string[];
}

const DANGEROUS_FIRST_TOKENS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "ash",
  "env", "nice", "nohup", "timeout", "stdbuf", "xargs", "command", "builtin",
  "eval", "exec", "source", "sudo", "su", "doas",
  "rm", "rmdir", "mv", "dd", "mkfs", "chmod", "chown", "chgrp",
  "curl", "wget", "nc", "ncat", "socat", "ssh", "scp", "sftp", "rsync",
  "kill", "pkill", "killall",
  // Bare script/file-mutating interpreters & dangerous utilities (B2).
  "python", "python2", "python3", "perl", "ruby", "awk", "gawk", "mawk", "nawk",
  "sed", "find", "lua", "php", "pwsh", "powershell", "tclsh", "wish",
]);

// Bare single-token prefixes for these are rejected: require a safe
// multi-token prefix (and, for git, a read-only subcommand).
const BARE_TOKEN_REJECT_FIRST_TOKENS = new Set(["node", "deno", "bun", "git"]);

const DANGEROUS_GIT_SUBCOMMANDS = new Set([
  "push", "reset", "checkout", "clean", "commit", "merge", "rebase",
  "cherry-pick", "tag", "config", "remote", "submodule",
]);

// Git subcommands allowed as a pre-authorized prefix (B2 allowlist).
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files",
]);

const DANGEROUS_ATTACHED_FLAG_RE = /^(-c.+|-e.+|--eval.*|-exec.*|-execdir.*|-delete.*|--script-shell.*|--git-dir.*|--work-tree.*|--config-env.*)$/;

/** Strict isolation validation (M6): undefined is allowed, otherwise exactly readonly|worktree. */
export function validateIsolation(value: unknown): IsolationMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "readonly" && value !== "worktree") {
    throw new Error(
      `Invalid isolation ${JSON.stringify(value)}; must be strictly "readonly" or "worktree"`,
    );
  }
  return value;
}

// Shell metacharacters / quotes that must never appear in a pre-authorized
// prefix. Literal `*`/`?` in *trailing arguments* at runtime cannot be
// escaped in OpenCode's wildcard matcher (documented residual); that is why
// they are rejected here in the prefix itself.
const FORBIDDEN_PREFIX_CHARS = new Set([
  "*", "?", "[", "]", "{", "}", "~", "$", "`", ">", "<", "|", "&", ";",
  "(", ")", '"', "'", "\\", "#", "!",
]);

export const SHELL_PREFIX_HARDENING_ASK_RULES: string[] = [
  // Metacharacters, escapes & whitespace IFS splitting (post-allow, last-match ask)
  "*>*", "*<*", "*$*", "*`*", "*~*", "*{*", "*}*", "*[*", "*]*",
  "*&&*", "*||*", "*;*", "*|*", "*&*", "*\n*", "*\t*", "*\r*", "*\\*",
  "* -- *", "* --", '*"--"*', "*'--'*",
  // Code-exec & dangerous flags (unambiguous double-dash + spaced/attached/quoted short forms)
  "* -e *", "* -e", "* -e'*", '* -e"*', '*"-e"*', "*'-e'*",
  "* -c *", "* -c", "* -c'*", '* -c"*', '*"-c"*', "*'-c'*",
  "*--eval*", "*--script-shell*", "*--git-dir*", "*--work-tree*", "*--config-env*",
  "* -exec*", '*"-exec*', "*'-exec*",
  "* -execdir*", '*"-execdir*', "*'-execdir*",
  "* -delete*", '*"-delete*', "*'-delete*",
];

/**
 * Strict fail-closed validator for per-session `allowed_shell_prefixes`.
 * Returns the normalized (trimmed, internal-whitespace-collapsed),
 * deduplicated prefixes. Throws on any unsafe input.
 */
export function validateAllowedShellPrefixes(
  prefixes: unknown,
  isolation: IsolationMode,
): string[] {
  if (prefixes === undefined || prefixes === null) {
    return [];
  }
  if (!Array.isArray(prefixes)) {
    throw new Error("allowed_shell_prefixes must be an array of strings");
  }
  if (prefixes.length > 32) {
    throw new Error(`allowed_shell_prefixes must contain at most 32 prefixes (got ${prefixes.length})`);
  }
  if (isolation === "readonly" && prefixes.length > 0) {
    throw new Error(
      "allowed_shell_prefixes is not allowed in readonly isolation: readonly tasks stay strictly shell-free",
    );
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of prefixes) {
    if (typeof raw !== "string") {
      throw new Error(`allowed_shell_prefixes entries must be strings (got ${typeof raw})`);
    }
    if (raw.length > 200) {
      throw new Error("allowed_shell_prefixes entry exceeds 200 characters");
    }
    // Reject tabs/newlines/CR/NUL and any control character anywhere.
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
      throw new Error(
        `allowed_shell_prefixes entry contains forbidden control characters (tabs/newlines/CR): ${JSON.stringify(raw)}`,
      );
    }
    const normalized = raw.trim().replace(/ {2,}/g, " ");
    if (!normalized) {
      throw new Error("allowed_shell_prefixes entry must not be empty or whitespace-only");
    }
    if (normalized.length > 200) {
      throw new Error("allowed_shell_prefixes entry exceeds 200 characters");
    }
    for (const ch of normalized) {
      if (FORBIDDEN_PREFIX_CHARS.has(ch)) {
        throw new Error(
          `allowed_shell_prefixes entry contains forbidden shell metacharacter "${ch}": ${JSON.stringify(normalized)}`,
        );
      }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(normalized)) {
      throw new Error(
        `allowed_shell_prefixes entry must not start with an env-assignment: ${JSON.stringify(normalized)}`,
      );
    }
    if (normalized.startsWith("/") || normalized.startsWith(".")) {
      throw new Error(
        `allowed_shell_prefixes entry must not start with a path (absolute/relative): ${JSON.stringify(normalized)}`,
      );
    }
    const tokens = normalized.split(" ");
    const first = tokens[0] ?? "";
    const firstLower = first.toLowerCase();
    if (DANGEROUS_FIRST_TOKENS.has(firstLower)) {
      throw new Error(
        `allowed_shell_prefixes entry starts with a dangerous binary/wrapper/shell "${first}": ${JSON.stringify(normalized)}`,
      );
    }
    if (BARE_TOKEN_REJECT_FIRST_TOKENS.has(firstLower) && tokens.length === 1) {
      throw new Error(
        `allowed_shell_prefixes entry must not be a bare "${first}"; require a safe multi-token prefix: ${JSON.stringify(normalized)}`,
      );
    }
    if (firstLower === "git") {
      const sub = (tokens[1] ?? "").toLowerCase();
      const sub2 = (tokens[2] ?? "").toLowerCase();
      const isAllowedGit =
        ALLOWED_GIT_SUBCOMMANDS.has(sub) ||
        (sub === "branch" && sub2 === "--list") ||
        (sub === "worktree" && sub2 === "list");
      if (!isAllowedGit) {
        const bad = tokens[1] ?? "";
        const kind = DANGEROUS_GIT_SUBCOMMANDS.has(sub)
          ? `allowed_shell_prefixes entry uses a dangerous git subcommand "git ${bad}": ${JSON.stringify(normalized)}`
          : `allowed_shell_prefixes entry uses a non-allowlisted git subcommand "git ${bad}"; allowed git prefixes are only read-only: status, diff, log, show, rev-parse, ls-files, branch --list, worktree list: ${JSON.stringify(normalized)}`;
        throw new Error(kind);
      }
    }
    for (const token of tokens) {
      if (token === "--") {
        throw new Error(
          `allowed_shell_prefixes entry contains the "--" option terminator: ${JSON.stringify(normalized)}`,
        );
      }
      const tokLower = token.toLowerCase();
      if (
        tokLower === "-e" ||
        tokLower === "-c" ||
        tokLower === "-exec" ||
        tokLower === "-execdir" ||
        tokLower === "-delete" ||
        tokLower === "--eval" ||
        tokLower.startsWith("--eval=") ||
        tokLower.startsWith("--eval") ||
        tokLower === "--script-shell" ||
        tokLower.startsWith("--script-shell=") ||
        tokLower.startsWith("--script-shell") ||
        tokLower.startsWith("--git-dir") ||
        tokLower.startsWith("--work-tree") ||
        tokLower.startsWith("--config-env") ||
        DANGEROUS_ATTACHED_FLAG_RE.test(tokLower)
      ) {
        throw new Error(
          `allowed_shell_prefixes entry contains a code-exec flag "${token}": ${JSON.stringify(normalized)}`,
        );
      }
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

/**
 * Derives a shell deny pattern for a forbidden glob (strip leading double-star slash).
 * Defense-in-depth substring matching only: this is NOT full bash-glob
 * equivalence — it intentionally over-matches substrings so secret
 * references in shell commands deny even when
 * the exact path/glob semantics differ.
 */
function shellDenyPatternForGlob(glob: string): string {
  let stripped = glob.trim();
  while (stripped.startsWith("**/")) {
    stripped = stripped.slice(3);
  }
  const base = stripped.startsWith("*") ? stripped.slice(1) : stripped;
  const pattern = `*${base}`;
  return pattern.endsWith("*") ? pattern : `${pattern}*`;
}

export const DEFAULT_FORBIDDEN_GLOBS = [".env*", "**/.env*", "**/*.pem"];

const SENSITIVE_MANIFEST_BASENAMES = [
  "package.json",
  "Makefile",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
] as const;

function isExactManifestRequest(glob: string): boolean {
  if (/[*?{}[\]]/.test(glob)) return false;
  const base = glob.split("/").pop() ?? "";
  return (SENSITIVE_MANIFEST_BASENAMES as readonly string[]).includes(base);
}

function protectedManifestSamples(): string[] {
  const prefixes = ["", "sub/", "src/", "packages/app/"];
  const samples: string[] = [];
  for (const prefix of prefixes) {
    for (const base of SENSITIVE_MANIFEST_BASENAMES) {
      samples.push(`${prefix}${base}`);
    }
  }
  return samples;
}

const PROTECTED_MANIFEST_SAMPLES = protectedManifestSamples();

/** Glob match supporting `**`, `*`, `?` (path-separator aware for `*`/`?`). */
export function globMatches(pattern: string, candidate: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i += 1;
        if (pattern[i + 1] === "/") i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re).test(candidate);
}

function expandGlobExample(glob: string): string {
  return glob.replace(/\*\*/g, "x").replace(/\*/g, "x").replace(/\?/g, "x");
}

export interface ValidateWidenGlobsOptions {
  allowManifests?: boolean;
}

/**
 * Strict validation for orchestrator-approved `widen_globs` (M2-1).
 * Fails closed on readonly tasks, empty lists, glob-smuggling syntax,
 * wildcard-all globs, forbidden-glob matches, and protected manifests unless
 * `allowManifests` is true or the exact manifest filename is requested.
 */
export function validateWidenGlobs(
  globs: unknown,
  forbiddenGlobs: string[],
  isolation: IsolationMode,
  optionsOrAllowManifests: ValidateWidenGlobsOptions | boolean = {},
): string[] {
  if (isolation === "readonly") {
    throw new Error("widen_globs is not allowed on readonly tasks");
  }
  if (!Array.isArray(globs) || globs.length === 0) {
    throw new Error("widen_globs must be a non-empty array when supplied");
  }
  if (globs.length > 32) {
    throw new Error("widen_globs must contain at most 32 entries");
  }
  const allowManifests =
    typeof optionsOrAllowManifests === "boolean"
      ? optionsOrAllowManifests
      : Boolean(optionsOrAllowManifests?.allowManifests);
  const forbidden = normalizeGlobs(forbiddenGlobs);
  const samples = [".env", "sub/.env", "key.pem", "sub/key.pem", "x.env", "dir/key.pem"];
  const out: string[] = [];
  for (const raw of globs) {
    if (typeof raw !== "string" || raw.length === 0 || !raw.trim()) {
      throw new Error("widen_globs entries must be non-empty strings");
    }
    if (raw !== raw.trim() || /\s/.test(raw)) {
      throw new Error(`widen_globs entry "${raw}" is unsafe: whitespace is not allowed`);
    }
    const glob = raw;
    if (/[\u0000-\u001f\u007f]/.test(glob)) {
      throw new Error(`widen_globs entry "${glob}" is unsafe: control characters are not allowed`);
    }
    if (/[{}[\]]/.test(glob)) {
      throw new Error(
        `widen_globs entry "${glob}" is unsafe: brace/bracket glob-smuggling syntax is not allowed`,
      );
    }
    if (glob.includes("\\")) {
      throw new Error(`widen_globs entry "${glob}" is unsafe: backslashes are not allowed`);
    }
    if (
      glob.startsWith("/") ||
      glob.startsWith("./") ||
      glob.includes("..") ||
      glob.split("/").some((segment) => segment === "." || segment === "..")
    ) {
      throw new Error(`widen_globs entry "${glob}" is unsafe: must be a clean relative path glob, not absolute or traversal`);
    }
    if (glob.replace(/[*/?]/g, "") === "") {
      throw new Error(`widen_globs entry "${glob}" is a wildcard-all glob and is forbidden`);
    }
    if (glob.split("/").some((segment) => segment.length === 0)) {
      throw new Error(`widen_globs entry "${glob}" is unsafe: empty path segments are not allowed`);
    }
    const example = expandGlobExample(glob);
    const hitsForbidden =
      samples.some((s) => globMatches(glob, s)) ||
      forbidden.some((f) => globMatches(f, example) || globMatches(f, glob));
    if (hitsForbidden) {
      throw new Error(`widen_globs entry "${glob}" matches a forbidden glob and is rejected`);
    }
    if (!allowManifests) {
      const hitsManifest = PROTECTED_MANIFEST_SAMPLES.some((s) => globMatches(glob, s));
      if (hitsManifest && !isExactManifestRequest(glob)) {
        throw new Error(
          `widen_globs entry "${glob}" matches a protected manifest and is rejected; enable allow_manifests or request the exact manifest filename`,
        );
      }
    }
    if (!out.includes(glob)) out.push(glob);
  }
  return out;
}

export interface ApplyWidenGlobsOptions {
  allowManifests?: boolean;
  /** Exact manifest paths explicitly approved (only relevant when allowManifests is false). */
  exactManifestPaths?: string[];
}

/**
 * Appends narrow `edit`/`write` allow rules for validated widen globs to a
 * copy of the live persisted ruleset, then re-asserts non-overridden manifest
 * `ask` rules (unless allow_manifests), ALL existing live `deny` rules, and
 * every forbidden-glob deny last (last-match wins). Never introduces
 * `allow *` and never relaxes shell hardening or live server denies.
 */
export function applyWidenGlobs(
  liveRules: PermissionRule[],
  widenGlobs: string[],
  forbiddenGlobs: string[],
  options: ApplyWidenGlobsOptions = {},
): PermissionRule[] {
  if (!Array.isArray(liveRules) || liveRules.length === 0) {
    throw new Error("widen_globs unsupported: live session permissions are unavailable");
  }
  const allowManifests = Boolean(options.allowManifests);
  const exactManifestPaths = new Set<string>(
    (options.exactManifestPaths ?? []).filter((g) => isExactManifestRequest(g)),
  );
  if (!allowManifests) {
    for (const glob of widenGlobs) {
      if (isExactManifestRequest(glob)) exactManifestPaths.add(glob);
    }
  }
  const forbidden = normalizeGlobs(forbiddenGlobs);
  const rules: PermissionRule[] = liveRules.map((r) => ({ ...r }));
  const liveDenies: PermissionRule[] = liveRules
    .filter((r) => r.effect === "deny")
    .map((r) => ({ ...r }));

  for (const glob of widenGlobs) {
    rules.push({ action: "edit", resource: glob, effect: "allow" });
    rules.push({ action: "write", resource: glob, effect: "allow" });
  }

  if (!allowManifests) {
    // Re-assert manifest ask rules after the appended allows so broad widen
    // patterns (e.g. *.json) can never silently relax manifest gates.
    for (const manifestGlob of SENSITIVE_MANIFEST_GLOBS) {
      rules.push({ action: "edit", resource: manifestGlob, effect: "ask" });
      rules.push({ action: "write", resource: manifestGlob, effect: "ask" });
    }
    // Exact manifest filenames explicitly requested/approved are re-allowed
    // after the manifest asks (still before live/forbidden denies).
    for (const exactPath of exactManifestPaths) {
      rules.push({ action: "edit", resource: exactPath, effect: "allow" });
      rules.push({ action: "write", resource: exactPath, effect: "allow" });
    }
  }

  // Preserve ALL existing live server deny rules after appended allows so
  // restored legacy tasks with custom server-side denies (e.g. secrets/**)
  // can never be overridden by widen_globs.
  for (const denyRule of liveDenies) {
    rules.push({ ...denyRule });
  }

  const denyActions = ["read", "glob", "grep", "list", "edit", "write", "patch"] as const;
  for (const glob of forbidden) {
    for (const action of denyActions) {
      rules.push({ action, resource: glob, effect: "deny" });
    }
  }
  const seenShell = new Set<string>();
  for (const glob of forbidden) {
    const pattern = shellDenyPatternForGlob(glob);
    if (!seenShell.has(pattern)) {
      seenShell.add(pattern);
      rules.push({ action: "shell", resource: pattern, effect: "deny" });
    }
  }
  // Deduplicate exact (action, resource, effect) triples keeping ONLY the last
  // occurrence. For last-match evaluation this is semantics-preserving while
  // preventing exponential rule growth across repeated widen_globs calls.
  const seenTriple = new Set<string>();
  const dedupedReversed: PermissionRule[] = [];
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    const key = `${r.action}\0${r.resource}\0${r.effect}`;
    if (seenTriple.has(key)) continue;
    seenTriple.add(key);
    dedupedReversed.push(r);
  }
  dedupedReversed.reverse();
  return dedupedReversed;
}

const SENSITIVE_MANIFEST_GLOBS = [
  "package.json",
  "**/package.json",
  "Makefile",
  "**/Makefile",
  "pyproject.toml",
  "**/pyproject.toml",
  "Cargo.toml",
  "**/Cargo.toml",
  "go.mod",
  "**/go.mod",
];

export const DESTRUCTIVE_SHELL_PATTERNS = [
  "*rm -rf*",
  "*rm -fr*",
  "*sudo *",
  "*git push*",
  "*git reset --hard*",
  "*git checkout --*",
  "*git clean*",
  "*curl *",
  "*wget *",
  "*chmod -R*",
  "*chown -R*",
];

const FORBIDDEN_DENY_ACTIONS = ["read", "glob", "grep", "list", "edit", "write", "patch"] as const;

/**
 * Empirically verified on live OpenCode v2.5.1 (B1): invoking an attached
 * `agy-bridge` client-mcp tool through Code Mode (`execute` ->
 * `tools["agy-bridge"].<tool>(...)`) checks the per-tool permission action
 * `agy-bridge_<tool>` with resource `"*"` (observed `permission.asked`
 * action `"agy-bridge_bridge_read_blackboard"`, resources `["*"]`,
 * save `["*"]`). In readonly mode, `*` denies and hides the Code Mode
 * `execute` tool unless action `"execute"` is explicitly allowed.
 * Keep these rules narrowly scoped to the three agy-bridge tools and Code
 * Mode execute only; never allow shell/edit/write or unrelated MCP servers.
 */
export const AGY_BRIDGE_MCP_PERMISSION_ACTIONS = [
  "agy-bridge_bridge_read_blackboard",
  "agy-bridge_bridge_report_checkpoint",
  "agy-bridge_bridge_ask_orchestrator",
] as const;

export const CODE_MODE_EXECUTE_PERMISSION_ACTION = "execute";

/**
 * Actions that a disposable `opencode_ask` session must NEVER be able to
 * perform (M2-3): no mutation, no shell, no subagents, and no Code Mode
 * escape (`execute` / `agy-bridge_*`) that could emit checkpoints or tickets.
 */
export const ASK_DENIED_PERMISSION_ACTIONS = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "shell",
  "bash",
  "subagent",
  "task",
  "question",
  CODE_MODE_EXECUTE_PERMISSION_ACTION,
  ...AGY_BRIDGE_MCP_PERMISSION_ACTIONS,
] as const;

/**
 * Readonly permissions for `opencode_ask` forks/fallback sessions (M2-3):
 * reuses `compilePermissions({ isolation: "readonly" })`, then appends
 * explicit last-match denies for every ask-denied action so the readonly
 * `subagent`/`execute`/`agy-bridge_*` allows from the base compile can
 * never take effect on a Q&A session.
 */
export function compileAskPermissions(forbiddenGlobs?: string[]): PermissionRule[] {
  const rules = compilePermissions({ isolation: "readonly", forbiddenGlobs });
  for (const action of ASK_DENIED_PERMISSION_ACTIONS) {
    rules.push({ action, resource: "*", effect: "deny" });
  }
  return rules;
}

/**
 * Always UNIONs the default forbidden globs with any custom globs.
 * Custom `forbidden_globs` must never replace (and thereby drop) the defaults
 * that protect env files and pem secrets.
 */
export function normalizeGlobs(custom?: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of [...DEFAULT_FORBIDDEN_GLOBS, ...(custom ?? [])]) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * Compiles an ordered last-match permission rule array for OpenCode v2.5.1 `POST /api/session`.
 * Later rules override earlier rules for matching `(action, resource)`.
 */
export function compilePermissions(options: PolicyCompileOptions): PermissionRule[] {
  const forbiddenGlobs = normalizeGlobs(options.forbiddenGlobs);
  // Fail-closed: throws in readonly mode when prefixes are supplied, and
  // normalizes/deduplicates otherwise. Used only in worktree shell rules.
  const allowedShellPrefixes = validateAllowedShellPrefixes(
    options.allowedShellPrefixes ?? [],
    options.isolation,
  );
  // M8: full allow_shell and scoped prefixes are mutually exclusive so
  // receipts/wake payloads never misrepresent the active policy.
  if (options.allowShell === true && allowedShellPrefixes.length > 0) {
    throw new Error(
      "cannot specify both allow_shell: true and allowed_shell_prefixes; choose either full allow_shell or scoped allowed_shell_prefixes",
    );
  }

  if (options.isolation === "readonly") {
    const rules: PermissionRule[] = [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      { action: "list", resource: "*", effect: "allow" },
      { action: "question", resource: "*", effect: "allow" },
      { action: "subagent", resource: "*", effect: "allow" },
      // B1: Code Mode execute + agy-bridge client-mcp tools only (narrow;
      // shell/edit/write/manifests/forbidden globs remain denied).
      { action: CODE_MODE_EXECUTE_PERMISSION_ACTION, resource: "*", effect: "allow" },
      ...AGY_BRIDGE_MCP_PERMISSION_ACTIONS.map((action) => ({
        action,
        resource: "*",
        effect: "allow" as const,
      })),
    ];
    for (const glob of forbiddenGlobs) {
      for (const action of FORBIDDEN_DENY_ACTIONS) {
        rules.push({ action, resource: glob, effect: "deny" });
      }
    }
    return rules;
  }

  // worktree mode: default ask *, allow inspection + edits, guard manifests & shell, deny forbidden globs last.
  const rules: PermissionRule[] = [
    { action: "*", resource: "*", effect: "ask" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "list", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "write", resource: "*", effect: "allow" },
    // B1: agy-bridge client-mcp tools invoked via Code Mode otherwise fall
    // through to the default `*` ask rule; allow only the three bridge tools.
    ...AGY_BRIDGE_MCP_PERMISSION_ACTIONS.map((action) => ({
      action,
      resource: "*",
      effect: "allow" as const,
    })),
  ];

  if (options.allowShell) {
    rules.push({ action: "shell", resource: "*", effect: "allow" });
    for (const pattern of DESTRUCTIVE_SHELL_PATTERNS) {
      rules.push({ action: "shell", resource: pattern, effect: "ask" });
    }
  } else {
    rules.push({ action: "shell", resource: "*", effect: "ask" });
    if (allowedShellPrefixes.length > 0) {
      // Exact + space-wildcard pair per prefix (never `${prefix}*`, which
      // would allow prefix collisions such as `echo OK_PROBE2`).
      for (const prefix of allowedShellPrefixes) {
        rules.push({ action: "shell", resource: prefix, effect: "allow" });
        rules.push({ action: "shell", resource: `${prefix} *`, effect: "allow" });
      }
      for (const pattern of SHELL_PREFIX_HARDENING_ASK_RULES) {
        rules.push({ action: "shell", resource: pattern, effect: "ask" });
      }
      // Destructive patterns ALWAYS escalate, also under prefix allows.
      for (const pattern of DESTRUCTIVE_SHELL_PATTERNS) {
        rules.push({ action: "shell", resource: pattern, effect: "ask" });
      }
    }
  }

  if (!options.allowManifests) {
    for (const manifestGlob of SENSITIVE_MANIFEST_GLOBS) {
      rules.push({ action: "edit", resource: manifestGlob, effect: "ask" });
      rules.push({ action: "write", resource: manifestGlob, effect: "ask" });
    }
  }

  for (const glob of forbiddenGlobs) {
    for (const action of FORBIDDEN_DENY_ACTIONS) {
      rules.push({ action, resource: glob, effect: "deny" });
    }
  }
  // Forbidden globs are denied on `shell` too (last-match), so secret files
  // cannot be read via shell (e.g. `cat .env`, `cat key.pem`) even when
  // shell is allowed or a shell prefix matches.
  {
    const seen = new Set<string>();
    for (const glob of forbiddenGlobs) {
      const pattern = shellDenyPatternForGlob(glob);
      if (!seen.has(pattern)) {
        seen.add(pattern);
        rules.push({ action: "shell", resource: pattern, effect: "deny" });
      }
    }
  }

  return rules;
}
