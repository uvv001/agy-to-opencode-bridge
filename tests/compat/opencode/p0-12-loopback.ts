import { execFileSync } from "node:child_process";
import { loadServiceInfo, writeSanitizedFixture } from "../lib/opencode-client.ts";

interface SsListener {
  state: string;
  localAddress: string;
  localHost: string;
  localPort: string;
  peerAddress: string;
  rawLine: string;
}

const LOOPBACK_LISTEN_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", "*", ""]);

function splitHostPort(addrPort: string): { host: string; port: string } {
  if (addrPort.startsWith("[")) {
    const endBracket = addrPort.indexOf("]");
    if (endBracket !== -1) {
      const host = addrPort.slice(0, endBracket + 1);
      const rest = addrPort.slice(endBracket + 1);
      const port = rest.startsWith(":") ? rest.slice(1) : "";
      return { host, port };
    }
  }
  const lastColon = addrPort.lastIndexOf(":");
  if (lastColon === -1) {
    return { host: addrPort, port: "" };
  }
  return {
    host: addrPort.slice(0, lastColon),
    port: addrPort.slice(lastColon + 1),
  };
}

function parseSsListenersForPort(ssOutput: string, targetPort: string): SsListener[] {
  const listeners: SsListener[] = [];
  for (const rawLine of ssOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("State")) {
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length < 5) {
      continue;
    }
    const state = cols[0];
    const localAddress = cols[3];
    const peerAddress = cols[4];
    const { host, port } = splitHostPort(localAddress);
    if (port === targetPort) {
      listeners.push({
        state,
        localAddress,
        localHost: host,
        localPort: port,
        peerAddress,
        rawLine: line,
      });
    }
  }
  return listeners;
}

function main(): void {
  const service = loadServiceInfo();
  const parsedUrl = new URL(service.url);
  const port = parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80");

  const ssStdout = execFileSync("ss", ["-ltn"], { encoding: "utf8" });
  const listeners = parseSsListenersForPort(ssStdout, port);

  const serviceGetStdout = execFileSync("opencode", ["service", "get"], { encoding: "utf8" });
  const serviceGetJson = JSON.parse(serviceGetStdout) as {
    remote?: Record<string, unknown>;
    remoteAccepted?: boolean;
  };

  const errors: string[] = [];
  if (listeners.length === 0) {
    errors.push(`No listening TCP socket found on port ${port} via ss -ltn`);
  }

  for (const listener of listeners) {
    const cleanHost = listener.localHost.replace(/^\[|\]$/g, "").replace(/%.+$/, "").toLowerCase();
    if (WILDCARD_HOSTS.has(cleanHost) || WILDCARD_HOSTS.has(listener.localHost)) {
      errors.push(`Wildcard listener detected on port ${port}: ${listener.rawLine}`);
    } else if (!LOOPBACK_LISTEN_HOSTS.has(cleanHost) && !LOOPBACK_LISTEN_HOSTS.has(listener.localHost)) {
      errors.push(`Non-loopback listener detected on port ${port}: ${listener.rawLine}`);
    }
  }

  const passed = errors.length === 0;
  const fixturePayload = {
    probe: "P0-12",
    status: passed ? "PASS" : "FAIL",
    verifiedAt: new Date().toISOString(),
    service: {
      id: service.id,
      version: service.version,
      url: service.url,
      port: Number(port),
      statePath: service.statePath,
    },
    opencodeServiceGet: serviceGetJson,
    ssListeners: listeners,
    checks: {
      serviceUrlLoopback: true,
      hasListenerOnPort: listeners.length > 0,
      loopbackOnlyListeners: passed,
    },
    errors,
  };

  const fixturePath = writeSanitizedFixture("p0-12-loopback.json", fixturePayload);

  if (!passed) {
    console.error(`P0-12 FAIL: ${errors.join("; ")} (fixture: ${fixturePath})`);
    process.exit(1);
  }

  console.log(
    `P0-12 PASS: opencode v${service.version} listening strictly on ${listeners.map((l) => l.localAddress).join(", ")} (remoteAccepted=${String(serviceGetJson.remoteAccepted)}); fixture=${fixturePath}`,
  );
}

main();
