import os from "node:os";
import path from "node:path";

/**
 * Matches credential-bearing field names/labels/titles in OpenCode forms so
 * secret-bearing prompts are auto-cancelled before crossing the bridge.
 */
export const CREDENTIAL_FIELD_RE =
  /password|passphrase|secret|token|api[_ -]?key|credential|private[_ -]?key/i;

const SAFE_METRIC_KEY_RE = /^(?:progressToken|passed|(?:.*_)?tokens(?:_tree)?)$/i;
export const SECRET_KEY_RE =
  /pass(?:word|phrase|wd|code)|(?:^|[_-])pass$|secret|api[_-]?key|private[_-]?key|privateKey|auth(orization)?|cookie|credential|bearer|(?:^|[_-])(?:token|ticket)$|(?:access|refresh|id|csrf|session|bearer|oauth|pty)Token$/i;
export const AUTH_SCHEME_RE = /\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{6,}/gi;
const AUTH_SCHEME_TEST_RE = /\b(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{6,}/i;

const knownSecrets = new Set<string>();

/** Register a runtime secret (e.g., service.json password) so redactors scrub it from all outputs. */
export function registerKnownSecret(secret: string): void {
  if (typeof secret === "string" && secret.length >= 4) {
    knownSecrets.add(secret);
  }
}

/**
 * Returns a copy of `process.env` with EVERY `ANTIGRAVITY_*` key (case-insensitive)
 * removed, plus optional extra variables (also excluding any `ANTIGRAVITY_*` keys).
 */
export function scrubbedEnv(
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^ANTIGRAVITY_/i.test(key)) {
      continue;
    }
    if (value !== undefined) {
      out[key] = value;
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (/^ANTIGRAVITY_/i.test(key)) {
        continue;
      }
      if (value === undefined) {
        delete out[key];
      } else {
        out[key] = value;
      }
    }
  }
  return out;
}

/**
 * Returns true when `val` carries material that must never cross into a
 * verification/child environment: a registered runtime secret (e.g. the
 * OpenCode service password / auth header), a `Basic`/`Bearer` authorization
 * value, or a long `ANTIGRAVITY_*` env value.
 */
export function containsKnownSecret(val: string): boolean {
  if (typeof val !== "string" || val.length === 0) {
    return false;
  }
  if (AUTH_SCHEME_TEST_RE.test(val)) {
    return true;
  }
  for (const secret of knownSecrets) {
    if (secret.length >= 4 && val.includes(secret)) {
      return true;
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^ANTIGRAVITY_/i.test(key) && typeof value === "string" && value.length >= 12) {
      if (val.includes(value)) {
        return true;
      }
    }
  }
  return false;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactString(input: string, replaceHome: boolean): string {
  let out = input.replace(AUTH_SCHEME_RE, (_match, scheme: string) => `${scheme} [REDACTED]`);
  for (const secret of knownSecrets) {
    if (secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  // Never emit any long ANTIGRAVITY_* env value if it somehow appears in text.
  for (const [key, value] of Object.entries(process.env)) {
    if (/^ANTIGRAVITY_/i.test(key) && typeof value === "string" && value.length >= 12) {
      if (out.includes(value)) {
        out = out.split(value).join("[REDACTED]");
      }
    }
  }
  if (replaceHome) {
    const rawHome = os.homedir();
    const home = rawHome ? path.resolve(rawHome) : "";
    if (home && home !== path.sep) {
      // Anchor at path/delimiter boundaries so a HOME prefix never rewrites
      // a sibling path that merely shares the same prefix.
      const homeRe = new RegExp(
        `(?<![A-Za-z0-9._-])${escapeRegExp(home)}(?![A-Za-z0-9._-])`,
        "g",
      );
      out = out.replace(homeRe, "~");
    }
  }
  return out;
}

function redactInternal<T>(val: T, replaceHome: boolean, seen = new WeakSet<object>()): T {
  if (val === null || val === undefined) {
    return val;
  }
  if (typeof val === "string") {
    return redactString(val, replaceHome) as T;
  }
  if (typeof val !== "object") {
    return val;
  }
  if (seen.has(val)) {
    return "[Circular]" as T;
  }
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      return val.map((item) => redactInternal(item, replaceHome, seen)) as T;
    }
    if (val instanceof Error) {
      return {
        name: val.name,
        message: redactString(val.message, replaceHome),
      } as T;
    }

    const out: Record<string, unknown> = {};
    for (const [key, rawChild] of Object.entries(val as Record<string, unknown>)) {
      if (/^ANTIGRAVITY_/i.test(key)) {
        out[key] = "[REDACTED]";
      } else if (!SAFE_METRIC_KEY_RE.test(key) && SECRET_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactInternal(rawChild, replaceHome, seen);
      }
    }
    return out as T;
  } finally {
    // Remove on stack exit so shared (non-circular) references reachable via
    // multiple sibling branches are not misreported as "[Circular]".
    seen.delete(val);
  }
}

/**
 * Redacts passwords, auth headers, tickets, and secret-bearing keys while preserving
 * safe metric keys (`tokens`, `tokens_tree`, `progressToken`).
 */
export function redactSecrets<T = unknown>(
  val: T,
  opts: { replaceHome?: boolean } = {},
): T {
  return redactInternal(val, opts.replaceHome ?? false);
}
