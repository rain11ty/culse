import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { api, jsonReq, isHubState, downloadBackup, connectLiveStream } from "../../src/api.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const answer = (init) => new Promise((resolve) => {
  globalThis.fetch = async (_url, req) => {
    resolve(req);
    return new Response("{}", { status: 200 });
  };
  jsonReq("/x", init);
});

test("a request carries the JSON content type by default", async () => {
  const req = await answer({ method: "POST", body: "{}" });
  assert.equal(req.headers.get("Content-Type"), "application/json");
  assert.equal(req.credentials, "same-origin");
});

test("headers a caller passes are added to the content type, not instead of it", async () => {
  const req = await answer({ method: "POST", body: "{}", headers: { "X-Probe": "1" } });
  assert.equal(req.headers.get("Content-Type"), "application/json");
  assert.equal(req.headers.get("X-Probe"), "1");
});

test("a caller may still choose its own content type", async () => {
  const req = await answer({ method: "POST", body: "x", headers: { "Content-Type": "text/plain" } });
  assert.equal(req.headers.get("Content-Type"), "text/plain");
});

test("state snapshots validate nested arrays before rendering", () => {
  const st = { server_ts: 0, is_admin: false, site: { title: "t" }, ping_targets: [], nodes: [] };
  assert.equal(isHubState(st), true);
  for (const value of [null, {}, { ...st, nodes: [null] }, { ...st, site: null }, { ...st, ping_targets: "x" }]) {
    assert.equal(isHubState(value), false);
  }
});

test("alert history rejects out-of-range dates before formatting them", async () => {
  const row = { id: 1, ts: 8640000000000, node: "demo", kind: "node_offline", detail: "",
    duration: 5, code: 200, channel: "webhook", state: "sent" };
  const signal = new AbortController().signal;
  globalThis.fetch = async () => Response.json([row]);
  assert.equal((await api.alertHistory(signal)).length, 1);
  row.ts++;
  await assert.rejects(api.alertHistory(signal), /invalid_history/);
});

test("download refuses JSON errors and non-SQLite responses", async () => {
  globalThis.fetch = async () => Response.json({ error: "backup_running" }, { status: 409 });
  await assert.rejects(downloadBackup, { code: "backup_running" });
  globalThis.fetch = async () => new Response("{}", { headers: { "Content-Type": "application/octet-stream" } });
  await assert.rejects(downloadBackup, /bad_backup/);
});

test("backup accepts case-insensitive MIME with whitespace and still checks the SQLite signature", async t => {
  const saved = ["window", "document"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  t.after(() => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });
  let clicked = false;
  globalThis.window = { setTimeout: fn => fn() };
  globalThis.document = { createElement: () => ({ click: () => { clicked = true; } }) };
  globalThis.fetch = async () => new Response("SQLite format 3\0", {
    headers: { "Content-Type": "Application/Octet-Stream   ; name=backup.db" }
  });
  await downloadBackup();
  assert.ok(clicked);
});

// A deterministic browser clock lets us exercise the five-minute pause without real timers.
function liveHarness(t) {
  const sockets = [], statuses = [], frames = [];
  const tasks = new Map();
  const win = new EventTarget(), doc = new EventTarget();
  let now = 0, sequence = 0, refreshes = 0;
  win.setTimeout = (fn, delay) => {
    tasks.set(++sequence, { at: now + delay, fn });
    return sequence;
  };
  class Socket {
    constructor(url) {
      assert.equal(url, "wss://mock/ws/live");
      sockets.push(this);
    }
    close() { this.closed = true; this.onclose?.(); }
    tick(ts) {
      this.onmessage({ data: JSON.stringify({ server_ts: ts, is_admin: false, site: { title: "t" }, ping_targets: [], nodes: [] }) });
    }
  }
  for (const [name, value] of Object.entries({
    window: win, document: doc, WebSocket: Socket, clearTimeout: id => tasks.delete(id),
    location: { protocol: "https:", host: "mock" }, performance: { now: () => now }
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => saved ? Object.defineProperty(globalThis, name, saved) : delete globalThis[name]);
  }
  const stop = connectLiveStream(s => frames.push(s.server_ts), s => statuses.push(s), () => refreshes++);
  return {
    sockets, frames, statuses, tasks, stop, refreshes: () => refreshes,
    hide(v) { doc.hidden = v; doc.dispatchEvent(new Event("visibilitychange")); },
    advance(ms, frozen = false) {
      const end = now + ms;
      while (!frozen) {
        const next = [...tasks].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        tasks.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].fn();
      }
      now = end;
    }
  };
}

test("an open socket needs advancing, valid snapshots to stay live", (t) => {
  const h = liveHarness(t), ws = h.sockets[0];
  ws.onopen();
  assert.deepEqual(h.statuses, ["connecting"]);
  ws.onmessage({ data: "bad json" });
  h.advance(6000);
  assert.equal(h.statuses.at(-1), "delayed");
  ws.tick(15);
  assert.equal(h.statuses.at(-1), "open");
  h.advance(5999);
  ws.tick(15);
  h.advance(1);
  ws.tick(14);
  ws.onmessage({ data: '{"server_ts":16}' });
  assert.equal(h.statuses.at(-1), "delayed");
  assert.deepEqual(h.frames, [15]);
  h.advance(9000);
  assert.ok(ws.closed);
  assert.equal(h.statuses.at(-1), "reconnecting");
  h.advance(1250);
  assert.equal(h.sockets.length, 2);
  ws.tick(30);
  h.sockets[1].tick(4);
  assert.deepEqual(h.frames, [15, 4]);
  h.stop();
  assert.equal(h.tasks.size, 0);
});

test("one-frame disconnects back off and sustained progress restores the initial retry delay", t => {
  const h = liveHarness(t);
  t.mock.method(Math, "random", () => 0.5);
  h.sockets[0].tick(1);
  h.sockets[0].close();
  h.advance(1000);
  h.sockets[1].tick(2);
  h.sockets[1].close();
  h.advance(1999);
  assert.equal(h.sockets.length, 2);
  h.advance(1);
  const stable = h.sockets[2];
  stable.tick(3);
  h.advance(3000);
  stable.tick(4);
  h.advance(3000);
  stable.tick(5);
  stable.close();
  h.advance(1000);
  assert.equal(h.sockets.length, 4);
  h.stop();
});

test("hidden tabs pause after five minutes, cancel retries and wake once", (t) => {
  const h = liveHarness(t);
  h.hide(true);
  h.advance(299999);
  assert.ok(!h.statuses.includes("paused"));
  h.advance(1);
  assert.equal(h.statuses.at(-1), "paused");
  assert.ok(h.sockets.every(s => s.closed));
  assert.equal(h.tasks.size, 0);
  const n = h.sockets.length;
  h.advance(120000);
  h.hide(false);
  h.hide(false);
  assert.equal(h.refreshes(), 1);
  assert.equal(h.sockets.length, n + 1);
  h.sockets.at(-1).close();
  h.stop();
  h.advance(15000);
  h.hide(false);
  assert.equal(h.sockets.length, n + 1);
  assert.equal(h.tasks.size, 0);
});

test("a frozen tab resumes with fresh history, while brief switches reuse the socket", (t) => {
  const h = liveHarness(t);
  h.hide(true);
  h.advance(3000);
  h.hide(false);
  assert.equal(h.refreshes(), 0);
  h.hide(true);
  h.advance(300001, true);
  h.hide(false);
  assert.equal(h.refreshes(), 1);
  assert.equal(h.sockets.length, 2);
  assert.ok(h.sockets[0].closed);
  h.stop();
  assert.equal(h.tasks.size, 0);
});
