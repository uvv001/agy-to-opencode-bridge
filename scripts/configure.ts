#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { loadServiceInfo, OpenCodeClient, projectModelCatalog, type SafeModel } from "../src/bridge/opencode.ts";
import {
  readBridgeConfig,
  resolveDefaultConfigPath,
  writeBridgeConfig,
  type BridgeUserConfig,
} from "../src/bridge/state-dir.ts";
import { parseModelSlug } from "../src/bridge/task-manager.ts";

interface CliArgs {
  configPath: string;
  defaultModel?: string;
  reviewModel?: string;
  fallbackModels?: string[];
  show: boolean;
  help: boolean;
}

function printUsage(): void {
  console.log(`Usage: node scripts/configure.ts [options]

Interactive or non-interactive setup for opencode-offload user defaults.
Writes ~/.config/opencode-offload/config.json (or $XDG_CONFIG_HOME/opencode-offload/config.json) with mode 0600.

Options:
  --config <path>            Override target config.json path
  --default-model <slug>     Set default_model (provider/model[#variant]) non-interactively
  --review-model <slug>      Set optional Pass-1 review_model (provider/model[#variant])
  --fallback-models <csv>    Set optional comma-separated fallback model slugs
  --show                     Print current configuration path and values
  -h, --help                 Show this help message`);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    configPath: resolveDefaultConfigPath(),
    show: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      args.help = true;
    } else if (tok === "--show") {
      args.show = true;
    } else if (tok === "--config") {
      const val = argv[++i];
      if (!val) throw new Error("--config requires a path");
      args.configPath = val;
    } else if (tok === "--default-model") {
      const val = argv[++i];
      if (!val) throw new Error("--default-model requires a provider/model[#variant] slug");
      args.defaultModel = val.trim();
    } else if (tok === "--review-model") {
      const val = argv[++i];
      if (!val) throw new Error("--review-model requires a provider/model[#variant] slug");
      args.reviewModel = val.trim();
    } else if (tok === "--fallback-models") {
      const val = argv[++i];
      if (val === undefined) throw new Error("--fallback-models requires a comma-separated list");
      args.fallbackModels = val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown argument: ${tok}`);
    }
  }
  return args;
}

function validateSlug(raw: string, label: string): string {
  const parsed = parseModelSlug(raw);
  if (!parsed.slug) {
    throw new Error(`Invalid ${label}: "${raw}"`);
  }
  return parsed.slug;
}

async function discoverLiveModels(): Promise<SafeModel[]> {
  let client: OpenCodeClient | null = null;
  try {
    const info = loadServiceInfo();
    client = new OpenCodeClient({ baseUrl: info.url, authHeader: info.authHeader });
    const raw = await client.listModels({ signal: AbortSignal.timeout(5000) });
    return projectModelCatalog(raw).filter((m) => m.enabled);
  } catch {
    return [];
  } finally {
    if (client) {
      await client.close().catch(() => undefined);
    }
  }
}

function resolveChoice(answer: string, models: SafeModel[]): string {
  const trimmed = answer.trim();
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1;
    if (idx >= 0 && idx < models.length) {
      return models[idx].slug;
    }
    throw new Error(`Selection ${trimmed} is out of range (1..${models.length})`);
  }
  return trimmed;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const existing = readBridgeConfig(undefined, {
    ...process.env,
    OPENCODE_OFFLOAD_CONFIG_FILE: args.configPath,
  });

  if (args.show) {
    console.log(JSON.stringify({ config_path: args.configPath, config: existing }, null, 2));
    return;
  }

  // Non-interactive mode when any model flag is passed.
  if (
    args.defaultModel !== undefined ||
    args.reviewModel !== undefined ||
    args.fallbackModels !== undefined
  ) {
    const next: BridgeUserConfig = { ...existing };
    if (args.defaultModel !== undefined) {
      next.default_model = validateSlug(args.defaultModel, "--default-model");
    }
    if (args.reviewModel !== undefined) {
      next.review_model = args.reviewModel
        ? validateSlug(args.reviewModel, "--review-model")
        : undefined;
    }
    if (args.fallbackModels !== undefined) {
      next.fallback_models = args.fallbackModels.map((s) => validateSlug(s, "--fallback-models"));
    }
    if (!next.default_model) {
      throw new Error("default_model is required (pass --default-model provider/model[#variant])");
    }
    const written = writeBridgeConfig(args.configPath, next);
    console.log(JSON.stringify({ saved: written, config: next }, null, 2));
    return;
  }

  // Interactive mode.
  if (!input.isTTY) {
    throw new Error(
      "Interactive setup requires a TTY. Pass --default-model provider/model[#variant] for non-interactive configuration.",
    );
  }

  console.log(`opencode-offload configuration (${args.configPath})`);
  if (existing.default_model) {
    console.log(`Current default_model: ${existing.default_model}`);
  }

  const models = await discoverLiveModels();
  if (models.length > 0) {
    console.log("\nAvailable models from local OpenCode service:");
    models.forEach((m, i) => {
      const price = m.paid ? "paid" : "free";
      const variants = m.variants.length > 0 ? ` variants=[${m.variants.join(",")}]` : "";
      console.log(`  [${i + 1}] ${m.slug} (${price}, family=${m.review_family}${variants})`);
    });
    console.log("\nEnter a list number or a provider/model[#variant] slug.");
  } else {
    console.log(
      "\nLocal OpenCode service not reachable (or returned no enabled models). Enter slugs in provider/model[#variant] format.",
    );
  }

  const rl = createInterface({ input, output });
  try {
    const defaultPrompt = existing.default_model
      ? `Default worker model [${existing.default_model}]: `
      : "Default worker model (provider/model[#variant]): ";
    const rawDefault = (await rl.question(defaultPrompt)).trim();
    const defaultSlug = rawDefault
      ? validateSlug(resolveChoice(rawDefault, models), "default_model")
      : existing.default_model;
    if (!defaultSlug) {
      throw new Error("A default_model is required.");
    }

    const reviewPrompt = existing.review_model
      ? `Optional Pass-1 review model (different family) [${existing.review_model}] (or '-' to clear): `
      : "Optional Pass-1 review model (different family, Enter to skip): ";
    const rawReview = (await rl.question(reviewPrompt)).trim();
    let reviewSlug = existing.review_model;
    if (rawReview === "-") {
      reviewSlug = undefined;
    } else if (rawReview) {
      reviewSlug = validateSlug(resolveChoice(rawReview, models), "review_model");
    }

    const fallbackHint =
      existing.fallback_models && existing.fallback_models.length > 0
        ? ` [${existing.fallback_models.join(", ")}] (or '-' to clear)`
        : " (comma-separated, Enter to skip)";
    const rawFallbacks = (await rl.question(`Optional fallback models on 429${fallbackHint}: `)).trim();
    let fallbackModels = existing.fallback_models;
    if (rawFallbacks === "-") {
      fallbackModels = undefined;
    } else if (rawFallbacks) {
      fallbackModels = rawFallbacks
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => validateSlug(resolveChoice(part, models), "fallback_models"));
    }

    const next: BridgeUserConfig = {
      default_model: defaultSlug,
      ...(reviewSlug ? { review_model: reviewSlug } : {}),
      ...(fallbackModels && fallbackModels.length > 0 ? { fallback_models: fallbackModels } : {}),
    };
    const written = writeBridgeConfig(args.configPath, next);
    console.log(`\nSaved configuration to ${written} (mode 0600):`);
    console.log(JSON.stringify(next, null, 2));
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`configure failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
