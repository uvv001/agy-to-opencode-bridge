import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getEventListeners } from "node:events";

import {
  OpenCodeClient,
  MAX_SSE_BUFFER_CHARS,
  MAX_HTTP_RESPONSE_BYTES,
  MAX_SSE_ERROR_BYTES,
  assertLoopbackUrl,
} from "../../../src/bridge/opencode.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const AUTH = "Basic dGVzdC1zZWNyZXQ9";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function pollUntil(fn, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(10);
  }
  assert.ok(fn(), `condition not met within ${ms}ms: ${label}`);
}

async function startServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    server,
    sockets,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function clientFor(url, extra = {}) {
  return new OpenCodeClient({
    serviceInfo: {
      id: "test",
      version: "2.6.7",
      url,
      pid: 0,
      authHeader: AUTH,
      statePath: "",
    },
    ...extra,
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

test("JSON GET/POST/PATCH/DELETE, 204, auth+directory headers, UTF-8 content-length", async () => {
  const seen = [];
  const srv = await startServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        method: req.method,
        headers: {
          authorization: req.headers.authorization,
          dir: req.headers["x-opencode-directory"],
          clen: req.headers["content-length"],
          ctype: req.headers["content-type"],
        },
        bodyText: body.toString("utf8"),
      }),
    );
  });
  const client = clientFor(srv.url);
  try {
    // GET
    let r = await client.request("GET", "/api/session/active?x=1");
    assert.equal(r.status, 200);
    assert.equal(r.data.method, "GET");
    assert.equal(r.data.headers.authorization, AUTH);
    assert.equal(r.data.headers.clen, undefined);

    // POST JSON with UTF-8 + directory header
    const payload = { msg: "héllo→😀", n: 1 };
    const payloadText = JSON.stringify(payload);
    r = await client.request("POST", "/api/session", {
      body: payload,
      directory: "/tmp/work dir",
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.method, "POST");
    assert.equal(r.data.bodyText, payloadText);
    assert.equal(r.data.headers.clen, String(Buffer.byteLength(payloadText, "utf8")));
    assert.equal(r.data.headers.ctype, "application/json");
    assert.equal(r.data.headers.dir, encodeURIComponent("/tmp/work dir"));
    assert.equal(r.data.headers.authorization, AUTH);

    // POST raw string body (no forced json content-type rewriting of length)
    r = await client.request("POST", "/api/session", { body: "héllo" });
    assert.equal(r.data.headers.clen, String(Buffer.byteLength("héllo", "utf8")));
    assert.equal(r.data.bodyText, "héllo");

    // POST Uint8Array body
    const bytes = new Uint8Array(Buffer.from("raw-bytes-→", "utf8"));
    r = await client.request("POST", "/api/session", { body: bytes });
    assert.equal(r.data.headers.clen, String(Buffer.byteLength("raw-bytes-→", "utf8")));
    assert.equal(r.data.bodyText, "raw-bytes-→");

    // PATCH
    r = await client.request("PATCH", "/api/session/abc", { body: { archived: true } });
    assert.equal(r.data.method, "PATCH");
    assert.deepEqual(JSON.parse(r.data.bodyText), { archived: true });

    // DELETE -> 204 empty
    r = await client.request("DELETE", "/api/session/abc");
    assert.equal(r.status, 204);
    assert.equal(r.text, "");
    assert.equal(r.data, undefined);

    assert.equal(seen.length, 6);
  } finally {
    await client.close();
    await srv.close();
  }
});

test("redacted error snippets on 4xx/5xx via public methods (assertOk)", async () => {
  const srv = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "boom Basic abcdef123456789 SECRETLEAK99 failed" }));
  });
  const client = clientFor(srv.url);
  try {
    await assert.rejects(
      client.getSession("sess1"),
      (err) => {
        assert.match(err.message, /500/);
        assert.ok(!err.message.includes("abcdef123456789"), `auth leaked: ${err.message}`);
        assert.match(err.message, /REDACTED/);
        return true;
      },
    );
  } finally {
    await client.close();
    await srv.close();
  }
});

test("loopback-only fail-closed rejection", async () => {
  // Direct helper checks
  assert.equal(assertLoopbackUrl("http://127.0.0.1:49374/").hostname, "127.0.0.1");
  assert.equal(assertLoopbackUrl("http://localhost:49374/").hostname, "localhost");
  assertLoopbackUrl("http://[::1]:49374/");
  assert.throws(() => assertLoopbackUrl("http://example.com:49374/"), /Refusing non-loopback/);
  assert.throws(() => assertLoopbackUrl("https://127.0.0.1:49374/"), /Refusing non-http/);
  assert.throws(() => assertLoopbackUrl("http://192.168.1.10:49374/"), /Refusing non-loopback/);
  assert.throws(() => assertLoopbackUrl("ftp://127.0.0.1:49374/"), /Refusing non-http/);

  for (const bad of ["http://example.com:49374", "https://127.0.0.1:49374"]) {
    const client = new OpenCodeClient({ baseUrl: bad, authHeader: AUTH });
    try {
      await assert.rejects(client.request("GET", "/api/session/active"), /Refusing/);
    } finally {
      await client.close();
    }
  }
  // Also via injected serviceInfo
  const client = clientFor("http://example.com:49374");
  try {
    await assert.rejects(client.request("GET", "/x"), /Refusing non-loopback/);
  } finally {
    await client.close();
  }
});

test("pre-aborted signal rejects immediately without opening a socket", async () => {
  let hits = 0;
  const srv = await startServer(async (req, res) => {
    hits++;
    res.end("{}");
  });
  const client = clientFor(srv.url);
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      client.request("GET", "/api/session/active", { signal: controller.signal }),
      (err) => err.name === "AbortError",
    );
    await sleep(50);
    assert.equal(hits, 0);
  } finally {
    await client.close();
    await srv.close();
  }
});

test("mid-flight abort on hanging endpoint rejects promptly and server sees close", async () => {
  let serverSawClose;
  const sawClose = new Promise((resolve) => {
    serverSawClose = resolve;
  });
  let received;
  const receivedP = new Promise((resolve) => {
    received = resolve;
  });
  const srv = await startServer((req, res) => {
    received();
    req.on("close", () => serverSawClose("req-close"));
    res.on("close", () => serverSawClose("res-close"));
    req.on("aborted", () => serverSawClose("req-aborted"));
    // hang: never respond
  });
  const client = clientFor(srv.url);
  try {
    const controller = new AbortController();
    const pending = client.request("GET", "/hang", { signal: controller.signal });
    pending.catch(() => {});
    await withTimeout(receivedP, 2000, "server to receive request");
    const started = Date.now();
    controller.abort();
    await assert.rejects(withTimeout(pending, 3000, "mid-flight abort rejection"), (err) => {
      assert.equal(err.name, "AbortError");
      return true;
    });
    assert.ok(Date.now() - started < 2000, "abort should be prompt");
    await withTimeout(sawClose, 3000, "server-side close after abort");
  } finally {
    await client.close();
    await srv.close();
  }
});

test("premature server socket drop rejects cleanly (no hang, no truncated 200)", async () => {
  const srv = await startServer((req, res) => {
    if (req.url.startsWith("/partial")) {
      res.writeHead(200, { "content-length": "100", "content-type": "application/json" });
      res.write('{"partial":');
      setTimeout(() => {
        try {
          res.socket?.destroy();
        } catch {}
        try {
          res.destroy();
        } catch {}
      }, 20);
      return;
    }
    // drop before any response
    setTimeout(() => {
      try {
        req.socket?.destroy();
      } catch {}
    }, 20);
  });
  const client = clientFor(srv.url);
  const assertTransportError = (err) => {
    assert.ok(err instanceof Error, String(err));
    assert.ok(!/timeout/i.test(err.message), `expected non-timeout transport error, got: ${err.message}`);
    assert.match(err.message, /premature|socket|close|ECONNRESET|aborted|hang up/i);
    return true;
  };
  try {
    await assert.rejects(
      withTimeout(client.request("GET", "/partial"), 3000, "partial response"),
      assertTransportError,
    );
    await assert.rejects(
      withTimeout(client.request("GET", "/drop"), 3000, "drop before response"),
      assertTransportError,
    );
  } finally {
    await client.close();
    await srv.close();
  }
});

test("SSE: multi-byte UTF-8 split across chunks, CRLF and LF blocks, abort termination", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const payload1 = { type: "server.connected", text: "héllo→😀-one" };
    const payload2 = { type: "test.event", text: "héllo→😀-two" };
    const block1 = Buffer.from(`data: ${JSON.stringify(payload1)}\r\n\r\n`, "utf8");
    const block2 = Buffer.from(`data: ${JSON.stringify(payload2)}\n\n`, "utf8");
    // Split inside a multi-byte sequence of block1 (find lead byte of → or 😀)
    const buf = Buffer.concat([block1, block2]);
    const text = "→";
    const idx = buf.indexOf(Buffer.from(text, "utf8"));
    assert.ok(idx > 0);
    const cut = idx + 1; // split multi-byte char across writes
    res.write(buf.subarray(0, cut));
    setTimeout(() => {
      if (!res.destroyed) res.write(buf.subarray(cut));
    }, 30);
    // stay open until client aborts
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    const events = [];
    for await (const ev of client.openEventStream(controller.signal)) {
      events.push(ev);
      if (events.length >= 2) break;
    }
    // generator paused at yield; abort and ensure next pull terminates cleanly
    controller.abort();
    assert.equal(events[0].type, "server.connected");
    assert.equal(events[0].text, "héllo→😀-one");
    assert.equal(events[1].type, "test.event");
    assert.equal(events[1].text, "héllo→😀-two");
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("SSE: clean generator termination on abort while hanging (no reconnect spam)", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
    // hang open
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    const gen = client.openEventStream(controller.signal);
    const first = await withTimeout(gen.next(), 3000, "first SSE event");
    assert.equal(first.done, false);
    assert.equal(first.value.type, "server.connected");
    controller.abort();
    const second = await withTimeout(gen.next(), 3000, "generator termination after abort");
    assert.equal(second.done, true);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("SSE: MAX_SSE_BUFFER_CHARS oversized block discarded, next valid event delivered", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const giant = "x".repeat(MAX_SSE_BUFFER_CHARS + 4096);
    res.write(`data: ${giant}`); // no blank-line terminator
    setTimeout(() => {
      if (!res.destroyed) {
        res.write(`\n\ndata: ${JSON.stringify({ type: "after.oversized", ok: true })}\n\n`);
      }
    }, 50);
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    const gen = client.openEventStream(controller.signal);
    const first = await withTimeout(gen.next(), 5000, "event after oversized discard");
    assert.equal(first.done, false);
    // The oversized block may be discarded wholesale; the following valid event is first yield.
    assert.equal(first.value.type, "after.oversized");
    controller.abort();
    const second = await withTimeout(gen.next(), 3000, "termination");
    assert.equal(second.done, true);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("SSE: automatic reconnect + onReconnect after server drop", async () => {
  let connections = 0;
  const srv = await startServer((req, res) => {
    connections++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (connections === 1) {
      res.write(`data: ${JSON.stringify({ type: "server.connected", n: 1 })}\n\n`);
      setTimeout(() => {
        try {
          res.socket?.destroy();
        } catch {}
      }, 50);
    } else {
      res.write(`data: ${JSON.stringify({ type: "server.connected", n: 2 })}\n\n`);
      setTimeout(() => {
        if (!res.destroyed) res.write(`data: ${JSON.stringify({ type: "reconnected.event" })}\n\n`);
      }, 30);
    }
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  let reconnects = 0;
  try {
    const events = [];
    const gen = client.openEventStream(controller.signal, () => {
      reconnects++;
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const step = await withTimeout(gen.next(), 8000, "reconnect events");
      if (step.done) break;
      events.push(step.value);
      if (step.value.type === "reconnected.event") break;
    }
    assert.ok(events.some((e) => e.type === "reconnected.event"), JSON.stringify(events));
    assert.equal(reconnects, 1);
    assert.equal(events.filter((e) => e.type === "server.connected").length, 2);
    assert.ok(connections >= 2);
    controller.abort();
    const end = await withTimeout(gen.next(), 3000, "termination after reconnect test");
    assert.equal(end.done, true);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("OpenCodeClient.close() cleanly closes keep-alive sockets", async () => {
  let connectionCount = 0;
  const srv = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  srv.server.on("connection", () => {
    connectionCount++;
  });
  const client = clientFor(srv.url);
  try {
    await client.request("GET", "/api/session/active");
    await client.request("GET", "/api/session/active");
    assert.equal(connectionCount, 1, "keep-alive agent should reuse one socket");
    assert.equal(srv.sockets.size, 1);
    await client.close();
    await pollUntil(() => srv.sockets.size === 0, 3000, "all sockets closed after client.close()");
  } finally {
    await client.close();
    await srv.close();
  }
});

test("B1(a): oversized HTTP response exceeding maxBytes rejects promptly and server sees close", async () => {
  assert.equal(MAX_HTTP_RESPONSE_BYTES, 64 * 1024 * 1024);
  let serverSawClose;
  const sawClose = new Promise((resolve) => { serverSawClose = resolve; });
  let received;
  const receivedP = new Promise((resolve) => { received = resolve; });
  const srv = await startServer((req, res) => {
    received();
    res.on("close", () => serverSawClose("res-close"));
    req.on("close", () => serverSawClose("req-close"));
    res.writeHead(200, { "content-type": "application/json", "content-length": String(4 * 1024 * 1024) });
    res.write("x".repeat(8192));
    // hang open with a declared huge body; client must destroy once capped
  });
  const client = clientFor(srv.url);
  try {
    const started = Date.now();
    await assert.rejects(
      withTimeout(client.request("GET", "/huge", { maxBytes: 1024 }), 3000, "oversized rejection"),
      (err) => {
        assert.match(err.message, /HTTP response body exceeded 1024 bytes/);
        assert.ok(!/timeout/i.test(err.message));
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000, "oversized rejection should be prompt");
    await withTimeout(receivedP, 2000, "server received oversized request");
    await withTimeout(sawClose, 3000, "server-side close after oversized response");
  } finally {
    await client.close();
    await srv.close();
  }
});

test("B1(b): oversized non-2xx SSE error body capped cleanly, then reconnect succeeds", async () => {
  assert.equal(MAX_SSE_ERROR_BYTES, 16 * 1024);
  let connections = 0;
  let firstSawClose;
  const firstClose = new Promise((resolve) => { firstSawClose = resolve; });
  const srv = await startServer((req, res) => {
    connections++;
    if (connections === 1) {
      res.on("close", () => firstSawClose("first-close"));
      res.writeHead(500, { "content-type": "text/plain", "content-length": String(1024 * 1024) });
      // Write far more than MAX_SSE_ERROR_BYTES in chunks; client must cap+destroy.
      res.write("E".repeat(64 * 1024));
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
        try { res.write("E".repeat(64 * 1024)); } catch { clearInterval(timer); }
      }, 10);
      timer.unref?.();
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "after.error.cap" })}\n\n`);
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    const gen = client.openEventStream(controller.signal);
    const first = await withTimeout(gen.next(), 8000, "event after capped SSE error body");
    assert.equal(first.done, false);
    assert.equal(first.value.type, "after.error.cap");
    assert.ok(connections >= 2);
    await withTimeout(firstClose, 3000, "server saw close of oversized SSE error response");
    controller.abort();
    const end = await withTimeout(gen.next(), 3000, "termination after SSE error cap test");
    assert.equal(end.done, true);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("N1(c): MAX_SSE_BUFFER_CHARS crossing-chunk block with delimiter is discarded, not yielded", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const prefix = `data: {"type":"oversized.should.not.yield","pad":"`;
    const suffix = `"}`;
    const firstPadLen = MAX_SSE_BUFFER_CHARS - prefix.length - 8192;
    const chunk1 = prefix + "x".repeat(firstPadLen);
    assert.ok(chunk1.length < MAX_SSE_BUFFER_CHARS);
    res.write(chunk1);
    setTimeout(() => {
      if (res.destroyed) return;
      const chunk2 =
        "x".repeat(16384) + suffix + `\n\ndata: ${JSON.stringify({ type: "after.crossing", ok: true })}\n\n`;
      // Crossing chunk pushes buffer > cap AND contains the delimiter for the oversized block.
      assert.ok(chunk1.length + chunk2.length > MAX_SSE_BUFFER_CHARS);
      res.write(chunk2);
    }, 50);
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    const gen = client.openEventStream(controller.signal);
    const first = await withTimeout(gen.next(), 5000, "event after crossing-chunk discard");
    assert.equal(first.done, false);
    assert.equal(first.value.type, "after.crossing");
    controller.abort();
    const second = await withTimeout(gen.next(), 3000, "termination after crossing discard");
    assert.equal(second.done, true);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("N2(d): mid-body abort preserves AbortError identity", async () => {
  let signalReceived;
  const receivedP = new Promise((resolve) => { signalReceived = resolve; });
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write('{"partial":');
    signalReceived();
    // hang mid-body
  });
  const client = clientFor(srv.url);
  try {
    const controller = new AbortController();
    const reason = new Error("mid-body-stop");
    reason.name = "AbortError";
    const pending = client.request("GET", "/partial-hang", { signal: controller.signal });
    pending.catch(() => {});
    await withTimeout(receivedP, 2000, "server wrote partial body");
    await sleep(30);
    controller.abort(reason);
    await assert.rejects(withTimeout(pending, 3000, "mid-body abort rejection"), (err) => {
      assert.equal(err.name, "AbortError");
      assert.equal(err.message, "mid-body-stop");
      assert.ok(!/Premature close/i.test(err.message), `should not be generic premature close: ${err.message}`);
      return true;
    });
  } finally {
    await client.close();
    await srv.close();
  }
});

test("N2(e): abort while paused at yield suppresses remaining buffered SSE events", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const blocks = [1, 2, 3]
      .map((n) => `data: ${JSON.stringify({ type: `buffered.event`, n })}\n\n`)
      .join("");
    res.write(blocks); // single chunk: events 2,3 remain buffered in client
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    const gen = client.openEventStream(controller.signal);
    const first = await withTimeout(gen.next(), 3000, "first buffered event");
    assert.equal(first.done, false);
    assert.equal(first.value.n, 1);
    controller.abort();
    const second = await withTimeout(gen.next(), 3000, "termination after abort at yield");
    assert.equal(second.done, true);
    assert.equal(second.value, undefined);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("N6(f): early break on SSE generator closes server socket BEFORE client.close()", async () => {
  let serverSawClose;
  const sawClose = new Promise((resolve) => { serverSawClose = resolve; });
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.on("close", () => serverSawClose("res-close"));
    req.socket.on("close", () => serverSawClose("socket-close"));
    res.write(`data: ${JSON.stringify({ type: "first.only" })}\n\n`);
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  try {
    for await (const ev of client.openEventStream(controller.signal)) {
      assert.equal(ev.type, "first.only");
      break;
    }
    // Generator cleanup (req.destroy in finally) must have closed/finishing the
    // server socket before we ever call client.close().
    await withTimeout(sawClose, 3000, "server-side socket close after early break");
    await pollUntil(() => srv.sockets.size === 0, 3000, "server sockets empty after break, before client.close()");
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("N7(g): deterministic event-synchronized SSE reconnect (drop after first receipt)", async () => {
  let connections = 0;
  let firstSocket = null;
  const srv = await startServer((req, res) => {
    connections++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (connections === 1) {
      firstSocket = req.socket;
      res.write(`data: ${JSON.stringify({ type: "server.connected", n: 1 })}\n\n`);
      // Stay open until the test destroys this socket after client receipt.
    } else {
      res.write(`data: ${JSON.stringify({ type: "server.connected", n: 2 })}\n\n`);
      setTimeout(() => {
        if (!res.destroyed) res.write(`data: ${JSON.stringify({ type: "reconnected.event" })}\n\n`);
      }, 20);
    }
  });
  const client = clientFor(srv.url);
  const controller = new AbortController();
  let reconnects = 0;
  try {
    const gen = client.openEventStream(controller.signal, () => { reconnects++; });
    const first = await withTimeout(gen.next(), 3000, "first event before deterministic drop");
    assert.equal(first.done, false);
    assert.equal(first.value.type, "server.connected");
    assert.equal(first.value.n, 1);
    // Client has provably received event 1; now destroy server socket deterministically.
    assert.ok(firstSocket, "server captured first socket");
    firstSocket.destroy();
    const events = [first.value];
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const step = await withTimeout(gen.next(), 8000, "reconnect event after deterministic drop");
      if (step.done) break;
      events.push(step.value);
      if (step.value.type === "reconnected.event") break;
    }
    assert.ok(events.some((e) => e.type === "reconnected.event"), JSON.stringify(events));
    assert.equal(reconnects, 1);
    assert.equal(events.filter((e) => e.type === "server.connected").length, 2);
    controller.abort();
    const end = await withTimeout(gen.next(), 3000, "termination after deterministic reconnect");
    assert.equal(end.done, true);
  } finally {
    controller.abort();
    await client.close();
    await srv.close();
  }
});

test("N3/N7(h): expanded adversarial loopback URL matrix + 302 redirect non-following", async () => {
  const badUrls = [
    "http://localhost.evil.com:49374/",
    "http://127.0.0.1@evil.com:49374/",
    "http://user:pass@127.0.0.1:49374/",
    "http://user@127.0.0.1:49374/",
    "http://0.0.0.0:49374/",
    "http://127.0.0.2:49374/",
    "http://[::ffff:127.0.0.1]:49374/",
    "http://example.com:49374/",
    "https://127.0.0.1:49374/",
  ];
  for (const bad of badUrls) {
    assert.throws(() => assertLoopbackUrl(bad), /Refusing/, bad);
    const client = new OpenCodeClient({ baseUrl: bad, authHeader: AUTH });
    try {
      await assert.rejects(client.request("GET", "/api/session/active"), /Refusing/, bad);
    } finally {
      await client.close();
    }
  }
  // userinfo specifically must be rejected even on an otherwise-loopback host
  assert.throws(() => assertLoopbackUrl("http://user:pass@127.0.0.1:49374/"), /userinfo|username|password|credential/i);
  assert.throws(() => assertLoopbackUrl("http://127.0.0.1@evil.com:49374/"), /Refusing/);

  // 302 must not be followed
  let targetHits = 0;
  const srv = await startServer((req, res) => {
    if (req.url.startsWith("/redirect")) {
      res.writeHead(302, { location: `http://127.0.0.1:${srv.port}/target` });
      res.end("redirecting");
      return;
    }
    if (req.url.startsWith("/target")) {
      targetHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ followed: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const client = clientFor(srv.url);
  try {
    const r = await client.request("GET", "/redirect");
    assert.equal(r.status, 302);
    assert.equal(targetHits, 0, "302 redirect must not be followed");
  } finally {
    await client.close();
    await srv.close();
  }
});

test("N7(i): no abort listeners leak after normal request completion", async () => {
  const srv = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const client = clientFor(srv.url);
  try {
    const controller = new AbortController();
    const r = await client.request("GET", "/api/session/active", { signal: controller.signal });
    assert.equal(r.status, 200);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally {
    await client.close();
    await srv.close();
  }
});

test("N5/N7(j): OpenCodeClient.close() is terminal (subsequent request rejects)", async () => {
  let hits = 0;
  const srv = await startServer(async (req, res) => {
    hits++;
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const client = clientFor(srv.url);
  try {
    const r = await client.request("GET", "/api/session/active");
    assert.equal(r.status, 200);
    assert.equal(hits, 1);
    await client.close();
    await assert.rejects(client.request("GET", "/api/session/active"), /closed/i);
    await assert.rejects(client.request("GET", "/api/session/active"), /closed/i);
    await sleep(50);
    assert.equal(hits, 1, "no new socket/request after terminal close");
    // close is idempotent
    await client.close();
    await assert.rejects(client.request("GET", "/api/session/active"), /closed/i);
  } finally {
    await client.close();
    await srv.close();
  }
});

test("source scan: zero undici imports in src/bridge, plugin, compat client, package.json", () => {
  const roots = [
    path.join(repoRoot, "src", "bridge"),
    path.join(repoRoot, "plugins", "opencode-offload"),
  ];
  const exts = new Set([".ts", ".js", ".mjs", ".sh"]);
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && exts.has(path.extname(entry.name))) files.push(p);
    }
  };
  for (const r of roots) walk(r);
  files.push(path.join(repoRoot, "tests", "compat", "lib", "opencode-client.ts"));
  const importRe = /from\s+["']undici["']|require\s*\(\s*["']undici["']\s*\)|import\s*\(\s*["']undici["']\s*\)/;
  const violations = [];
  for (const f of files) {
    if (importRe.test(fs.readFileSync(f, "utf8"))) {
      violations.push(path.relative(repoRoot, f));
    }
  }
  assert.deepEqual(violations, [], `undici imports remain: ${violations.join(", ")}`);

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.ok(!pkg.dependencies || !("undici" in pkg.dependencies), "package.json must not depend on undici");
  assert.ok(!fs.readFileSync(path.join(repoRoot, "package.json"), "utf8").includes('"undici"'));

  const lock = fs.readFileSync(path.join(repoRoot, "pnpm-lock.yaml"), "utf8");
  assert.ok(!/^\s+undici:\s*$/m.test(lock.split("snapshots:")[0]), "lockfile importer must not list undici");
});
