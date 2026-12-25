import { execFileSync } from "node:child_process";
import { writeSanitizedFixture } from "../lib/opencode-client.ts";

interface UsageBucket {
  id: string;
  name: string;
  description?: string;
  window: string;
  remaining_fraction?: number;
  reset_time?: string;
  disabled?: boolean;
}

interface UsageGroup {
  name: string;
  description?: string;
  buckets: UsageBucket[];
}

interface AgyUsageJson {
  status?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: UsageGroup[];
    };
  };
}

interface NormalizedPoolBucket {
  id: string;
  name: string;
  window: string;
  disabled: boolean;
  remainingFraction: number | null;
  resetTime: string | null;
}

interface NormalizedPoolGroup {
  poolKey: "gemini" | "claude_gpt" | "other";
  name: string;
  buckets: NormalizedPoolBucket[];
  effectiveRemainingFraction: number | null;
}

function classifyPool(groupName: string): "gemini" | "claude_gpt" | "other" {
  const lower = groupName.toLowerCase();
  if (lower.includes("gemini")) {
    return "gemini";
  }
  if (lower.includes("claude") || lower.includes("gpt")) {
    return "claude_gpt";
  }
  return "other";
}

function validateBucket(groupName: string, bucket: unknown, errors: string[]): NormalizedPoolBucket | null {
  if (!bucket || typeof bucket !== "object") {
    errors.push(`Group "${groupName}" contains non-object bucket`);
    return null;
  }
  const b = bucket as Partial<UsageBucket>;
  if (typeof b.id !== "string" || !b.id) {
    errors.push(`Group "${groupName}" bucket missing string id`);
  }
  if (typeof b.name !== "string" || !b.name) {
    errors.push(`Group "${groupName}" bucket "${String(b.id)}" missing string name`);
  }
  if (typeof b.window !== "string" || !b.window) {
    errors.push(`Group "${groupName}" bucket "${String(b.id)}" missing string window`);
  }

  const isDisabled = b.disabled === true;
  if (!isDisabled) {
    if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1) {
      errors.push(`Group "${groupName}" bucket "${String(b.id)}" has invalid remaining_fraction: ${String(b.remaining_fraction)}`);
    }
    if (b.reset_time !== undefined && (typeof b.reset_time !== "string" || Number.isNaN(Date.parse(b.reset_time)))) {
      errors.push(`Group "${groupName}" bucket "${String(b.id)}" has invalid reset_time: ${String(b.reset_time)}`);
    }
  } else if (b.remaining_fraction !== undefined && (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction))) {
    errors.push(`Group "${groupName}" disabled bucket "${String(b.id)}" has non-finite remaining_fraction`);
  }

  return {
    id: typeof b.id === "string" ? b.id : "",
    name: typeof b.name === "string" ? b.name : "",
    window: typeof b.window === "string" ? b.window : "",
    disabled: isDisabled,
    remainingFraction: typeof b.remaining_fraction === "number" ? b.remaining_fraction : null,
    resetTime: typeof b.reset_time === "string" ? b.reset_time : null,
  };
}

function main(): void {
  const stdout = execFileSync("agy", ["usage", "--json"], { encoding: "utf8" });
  const parsed = JSON.parse(stdout) as AgyUsageJson;

  const errors: string[] = [];
  if (parsed.status !== "SUCCESS") {
    errors.push(`Expected status === "SUCCESS", got ${String(parsed.status)}`);
  }
  if (parsed.command?.name !== "usage") {
    errors.push(`Expected command.name === "usage", got ${String(parsed.command?.name)}`);
  }
  const groups = parsed.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    errors.push("Expected non-empty command.data.groups array");
  }

  const normalizedGroups: NormalizedPoolGroup[] = [];
  if (Array.isArray(groups)) {
    for (const grp of groups) {
      if (!grp || typeof grp !== "object" || typeof grp.name !== "string" || !Array.isArray(grp.buckets) || grp.buckets.length === 0) {
        errors.push("Invalid group entry in command.data.groups");
        continue;
      }
      const buckets: NormalizedPoolBucket[] = [];
      for (const rawBucket of grp.buckets) {
        const nb = validateBucket(grp.name, rawBucket, errors);
        if (nb) {
          buckets.push(nb);
        }
      }
      const activeFractions = buckets
        .filter((b) => !b.disabled && typeof b.remainingFraction === "number")
        .map((b) => b.remainingFraction as number);
      const effectiveRemainingFraction =
        activeFractions.length > 0 ? Math.min(...activeFractions) : null;

      normalizedGroups.push({
        poolKey: classifyPool(grp.name),
        name: grp.name,
        buckets,
        effectiveRemainingFraction,
      });
    }
  }

  const hasGemini = normalizedGroups.some((g) => g.poolKey === "gemini");
  const hasClaudeGpt = normalizedGroups.some((g) => g.poolKey === "claude_gpt");
  if (!hasGemini) {
    errors.push("Missing Gemini Models pool in command.data.groups");
  }
  if (!hasClaudeGpt) {
    errors.push("Missing Claude and GPT models pool in command.data.groups");
  }

  const passed = errors.length === 0;
  const fixturePayload = {
    probe: "P0-13",
    status: passed ? "PASS" : "FAIL",
    verifiedAt: new Date().toISOString(),
    rawResponse: parsed,
    normalizedPools: normalizedGroups,
    errors,
  };

  const fixturePath = writeSanitizedFixture("p0-13-usage-schema.json", fixturePayload);

  if (!passed) {
    console.error(`P0-13 FAIL: ${errors.join("; ")} (fixture: ${fixturePath})`);
    process.exit(1);
  }

  const summary = normalizedGroups
    .map((g) => {
      const pct = g.effectiveRemainingFraction !== null ? `${Math.round(g.effectiveRemainingFraction * 100)}%` : "n/a";
      return `${g.poolKey}=${pct} (${g.buckets.length} buckets)`;
    })
    .join(", ");
  console.log(`P0-13 PASS: agy usage --json schema valid [${summary}]; fixture=${fixturePath}`);
}

main();
