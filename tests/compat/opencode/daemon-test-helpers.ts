import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveConfiguredDefaultModel } from "../../../src/bridge/state-dir.ts";
import { REPO_ROOT } from "../lib/opencode-client.ts";

const MODEL_SLUG_PATTERN = /^[^\s/]+\/[^\s#]+(?:#[^\s]+)?$/;

export function resolveCompatTestModel(overrideEnvVar?: string): string {
  const rawOverride =
    (overrideEnvVar ? process.env[overrideEnvVar] : undefined) ||
    process.env.OPENCODE_E2E_MODEL ||
    resolveConfiguredDefaultModel() ||
    "";
  const override = rawOverride.trim();
  if (!override) {
    throw new Error(
      `No OpenCode test model configured. Set ${overrideEnvVar ? `${overrideEnvVar} or ` : ""}OPENCODE_E2E_MODEL="provider/model[#variant]" (or configure ~/.config/opencode-offload/config.json via the "opencode-offload-configure" skill) to run live OpenCode E2E tests.`,
    );
  }
  if (!MODEL_SLUG_PATTERN.test(override)) {
    throw new Error(
      `Model override "${override}" is not a valid model slug (expected provider/model or provider/model#variant).`,
    );
  }
  return override;
}

/** Resolve the plugin root directory (`plugins/opencode-offload`). */
export function resolvePluginRoot(): string {
  const candidate = path.join(REPO_ROOT, "plugins", "opencode-offload");
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

/** Resolve bridge-server entrypoint: dev tests run src/bridge directly. */
export function resolveBridgeServerPath(): string {
  const candidates = [
    path.join(REPO_ROOT, "src", "bridge", "bridge-server.ts"),
    path.join(REPO_ROOT, "plugins", "opencode-offload", "dist", "bridge-server.js"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    try {
      const real = fs.realpathSync(candidate);
      const realRepo = fs.realpathSync(REPO_ROOT);
      if (real === realRepo || real.startsWith(realRepo + path.sep)) {
        return real;
      }
    } catch {
      // fall through
    }
  }
  return candidates[candidates.length - 1];
}

export function makeIsolatedStateDir(prefix = "oc-off-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (Buffer.byteLength(dir, "utf8") >= 60) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup before throwing
    }
    throw new Error(`isolated state dir path too long: ${dir}`);
  }
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function shutdownTestDaemon(stateDir: string): Promise<void> {
  const sockPath = path.join(stateDir, "bridge.sock");
  const lockPath = path.join(stateDir, "daemon.lock");
  let daemonPid: number | null = null;
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
    if (typeof lock.pid === "number") {
      daemonPid = lock.pid;
    }
  } catch {
    // ignore
  }
  if (fs.existsSync(sockPath)) {
    await new Promise<void>((resolve) => {
      const sock = net.createConnection(sockPath);
      sock.setTimeout(2000);
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 999001, method: "__shutdown", params: {} })}\n`);
      });
      sock.on("data", () => {
        sock.destroy();
        resolve();
      });
      sock.on("error", () => resolve());
      sock.on("timeout", () => {
        sock.destroy();
        resolve();
      });
      sock.on("close", () => resolve());
    });
  }
  if (daemonPid) {
    for (let i = 0; i < 30; i += 1) {
      try {
        process.kill(daemonPid, 0);
      } catch {
        break;
      }
      await sleep(100);
      if (i === 10) {
        try {
          process.kill(daemonPid, "SIGTERM");
        } catch {
          // ignore
        }
      }
    }
    try {
      process.kill(daemonPid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await sleep(100);
  try {
    fs.rmSync(stateDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
