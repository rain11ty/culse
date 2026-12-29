import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { api, installVerifier, jsonReq, isHubState, downloadBackup, connectLiveStream } from "../../src/api.ts";
import { remaining } from "../../src/enrollment.ts";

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
  const sockets = [], statuses = [], frames = [], states = [];
  const tasks = new Map();
  const win = new EventTarget(), doc = new EventTarget();
  let now = 0, sequence = 0, refreshes = 0;
  win.setTimeout = (fn, delay) => {
    tasks.set(++sequence, { at: now + delay, fn });
    return sequence;
  };
  class Socket {
    constructor(url) {
      assert.equal(url, "wss://mock/ws/live?delta=1");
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
  const stop = connectLiveStream(s => { frames.push(s.server_ts); states.push(s); }, s => statuses.push(s), () => refreshes++);
  return {
    sockets, frames, states, statuses, tasks, stop, refreshes: () => refreshes,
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

test("live deltas require this socket's exact base and preserve immutable frames", t => {
  const h = liveHarness(t);
  const socket = h.sockets[0];
  const full = {server_ts:12,is_admin:false,site:{title:"t"},ping_targets:[],
    nodes:[{id:"a",name:"alpha",online:true,cpu:7,metric_age_sec:3,pings:[]}]};
  const send = value => socket.onmessage({data:JSON.stringify(value)});
  send(full);
  send({base_ts:12,server_ts:14,changes:[{id:"a",cpu:0,metric_age_sec:null}]});
  assert.deepEqual(h.frames,[12,14]);
  assert.equal(h.states[0].nodes[0].cpu,7);
  assert.deepEqual(h.states[1].nodes[0],{...full.nodes[0],cpu:0,metric_age_sec:null});
  send({base_ts:12,server_ts:16,changes:[{id:"a",cpu:99}]});
  assert.ok(socket.closed);
  assert.equal(h.states.length,2);
  h.advance(1300);
  h.sockets[1].onmessage({data:JSON.stringify({base_ts:14,server_ts:18,changes:[{id:"a"}]})});
  assert.ok(h.sockets[1].closed);
  h.stop();
});

test("a different node order or a new field requires a full live snapshot", t => {
  const h = liveHarness(t);
  const socket = h.sockets[0];
  socket.tick(1);
  socket.onmessage({data:JSON.stringify({base_ts:1,server_ts:3,changes:[{id:"extra"}]})});
  assert.ok(socket.closed);
  assert.deepEqual(h.frames,[1]);
  h.stop();
});

test("history requests reuse only exact ranges and rebuild both rolling edges", async () => {
  const rev = n => String(n).padStart(16, "0");
  const payloads = [
    {metrics:[{ts:1},{ts:2},{ts:3},{ts:4}]},
    {metrics:[{ts:2,rx:8},{ts:5}],_reuse:[[1,2,2]]},
    {unchanged:true},
    {metrics:[]}
  ];
  let i = 0;
  globalThis.fetch = async url => {
    assert.equal(url, "/api/nodes/demo/history?range=" + (i < 3 ? "m24h" : "m1h") +
      (i === 1 || i === 2 ? "&since=" + rev(i) : ""));
    return Response.json(payloads[i++], {headers:{"X-Culse-Revision":rev(Math.min(i,2))}});
  };
  const a = await api.getHistory("demo", "24h");
  const b = await api.getHistory("demo", "24h");
  assert.deepEqual(a.metrics.map(r=>r.ts), [1,2,3,4]);
  assert.deepEqual(b, {metrics:[{ts:2,rx:8},{ts:3},{ts:4},{ts:5}]});
  assert.deepEqual(await api.getHistory("demo","24h"), b);
  assert.deepEqual(await api.getHistory("demo","1h"), {metrics:[]});
});

test("partial windows can only reuse complete rows from the matching carrier and revision", async () => {
  const b = {start:1,stop:60,up:10,down:0,incidents:0};
  const line = {carrier:2,points:[[0,2,2,13],[1,2,1,12]]};
  const next = {carrier:2,points:[[1,2,0,null]]};
  let seq = 0;
  const responses = [
    {buckets:[b]}, {buckets:[],_reuse:[[0,0,1]]},
    {series:[line]}, {series:[next],_reuse:[[0,0,1]]},
    {series:[{...next,carrier:3}],_reuse:[[0,0,1]]},
    {series:[]}
  ];
  globalThis.fetch = async url => {
    assert.equal(url.includes("&since="), [1,3,4].includes(seq));
    return Response.json(responses[seq++], {headers:{"X-Culse-Revision":String(seq).padStart(16,"0")}});
  };
  await api.getAvailability("n","30d");
  assert.deepEqual(await api.getAvailability("n","30d"),{buckets:[b]});
  await api.getLatency("n","24h");
  const value = await api.getLatency("n","24h");
  assert.deepEqual(value.series[0].points,[line.points[0],next.points[0]]);
  await assert.rejects(api.getLatency("n","24h"),/invalid_history_carrier/);
  assert.deepEqual(await api.getLatency("n","24h"),{series:[]});
});

test("session changes clear chart revisions including pending responses", async () => {
  const urls = [];
  let release;
  globalThis.fetch = url => {
    urls.push(url);
    const body = Response.json({ metrics:[] }, { headers:{"X-Culse-Revision":"abcd001234567890"} });
    return urls.length === 2 ? new Promise(resolve => { release = () => resolve(body); }) : body;
  };
  await api.getHistory("private", "1h");
  const pending = api.getHistory("private", "1h");
  api.clearHistory();
  release();
  await pending;
  await api.getHistory("private", "1h");
  assert.match(urls[1], /since=/);
  assert.equal(urls[0], urls[2]);
});

test("enrollment grants a fresh request timeout after the administrator finishes verification", async () => {
  const original = AbortSignal.timeout;
  const timers = [];
  const unbind = installVerifier(async () => { timers[0].abort(); return true; });
  try {
    AbortSignal.timeout = ms => {
      assert.equal(ms, 15000);
      const c = new AbortController();
      timers.push(c);
      return c.signal;
    };
    let calls = 0;
    globalThis.fetch = async (_url, init) => {
      assert.ok(!init.signal.aborted);
      return ++calls === 1
        ? Response.json({ error:"verify_required", factor:true }, { status:403 })
        : Response.json({ expires_in:600 });
    };
    const operation = new AbortController();
    assert.equal((await api.issueEnrollment("test", operation.signal)).expires_in, 600);
    assert.ok(!operation.signal.aborted);
    assert.deepEqual([calls,timers.length], [2,2]);
  } finally { unbind(); AbortSignal.timeout = original; }
});

test("a revocation deadline still stops the request with a live panel and never retries", async t => {
  const deadline = new AbortController();
  const panel = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  let calls = 0, prompts = 0;
  t.after(installVerifier(async () => { ++prompts; return true; }));
  globalThis.fetch = async (_url, init) => {
    ++calls;
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    init.signal.throwIfAborted();
    return Response.json({error:"verify_required"}, {status:403});
  };
  await assert.rejects(api.revokeEnrollment("a", "old", panel.signal), {name:"TimeoutError"});
  assert.ok(!panel.signal.aborted);
  assert.deepEqual([calls, prompts], [1, 0]);
});

test("only the successful attempt counts against a created or reissued grant", async t => {
  let wall = 1000, calls = 0;
  t.mock.method(Date, "now", () => wall);
  const unbind = installVerifier(async () => { wall += 601000; return true; });
  t.after(unbind);
  globalThis.fetch = async () => {
    if (++calls % 2) return Response.json({error:"verify_required"}, {status:403});
    wall += 2000;
    return Response.json({id:"demo", code:"culse_join_"+"1".repeat(64), ref:"a".repeat(16), expires_in:600});
  };
  for (const send of [() => api.upsertNode({create:true,enroll:true}), () => api.issueEnrollment("demo")]) {
    const {grant} = await send();
    assert.equal(remaining(grant, {wall,mono:0}), 598);
  }
});

test("concurrent operations share a page's pending verification and cancel together", async t => {
  let prompts = 0, calls = 0, answer;
  const visible = new Promise(resolve => { answer = resolve; });
  const unbind = installVerifier(() => { ++prompts; return visible; });
  t.after(unbind);
  globalThis.fetch = async () => {
    ++calls;
    return Response.json({error:"verify_required",factor:true}, {status:403});
  };
  const pending = Promise.allSettled([api.issueEnrollment("a"),api.issueEnrollment("b")]);
  await new Promise(resolve => setImmediate(resolve));
  answer(false);
  const results = await pending;
  assert.deepEqual(results.map(r => r.reason?.code), ["verification_cancelled","verification_cancelled"]);
  assert.deepEqual([calls,prompts],[2,1]);
});

test("one successful verification replays each pending operation exactly once", async t => {
  let prompts = 0, answer;
  const prompt = new Promise(resolve => { answer = resolve; });
  t.after(installVerifier(() => { ++prompts; return prompt; }));
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(url);
    if (calls.length <= 2) return Response.json({error:"verify_required",factor:true}, {status:403});
    return Response.json({ok:true});
  };
  const both = Promise.all([api.issueEnrollment("a"), api.issueEnrollment("b")]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  answer(true);
  await both;
  assert.equal(prompts, 1);
  assert.equal(calls.length, 4);
  assert.notEqual(calls[0], calls[1]);
  assert.deepEqual(calls.slice(2), calls.slice(0,2));
});

test("closing a panel during shared verification cancels only its issue and revoke retries", async t => {
  let prompts = 0, answer;
  const prompt = new Promise(resolve => { answer = resolve; });
  t.after(installVerifier(() => { ++prompts; return prompt; }));
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([init.method, url]);
    return calls.length <= 3
      ? Response.json({error:"verify_required"}, {status:403})
      : Response.json({ok:true});
  };
  const closed = new AbortController();
  const results = Promise.allSettled([
    api.issueEnrollment("a", closed.signal),
    api.revokeEnrollment("b", "old", closed.signal),
    api.issueEnrollment("c", new AbortController().signal)
  ]);
  await new Promise(resolve => setImmediate(resolve));
  closed.abort();
  answer(true);
  const [issue, revoke, active] = await results;
  assert.equal(issue.reason?.code, "verification_cancelled");
  assert.equal(revoke.reason?.code, "verification_cancelled");
  assert.equal(active.status, "fulfilled");
  assert.equal(prompts, 1);
  assert.deepEqual(calls.slice(3), [["POST", "/api/admin/nodes/c/enrollment"]]);
});

test("a late challenge cannot open a prompt on a different page", async t => {
  let prompts = 0, calls = 0;
  const prompt = async () => { ++prompts; return true; };
  const unbind = installVerifier(prompt);
  globalThis.fetch = async () => {
    ++calls;
    unbind();
    t.after(installVerifier(prompt));
    return Response.json({error:"verify_required"}, {status:403});
  };
  await assert.rejects(api.issueEnrollment("a"), {code:"verification_cancelled"});
  assert.deepEqual([calls,prompts], [1,0]);
});

test("reverification may replay only one rejected operation, never the challenge or an expired view", async () => {
  const challenge = () => Response.json({error:"verify_required",factor:true}, {status:403});
  const request = () => api.securityAction({ action:"others" });
  let prompts = 0, calls = 0;
  let unbind = installVerifier(async factor => { assert.ok(factor); ++prompts; return true; });
  try {
    globalThis.fetch = async () => { ++calls; return challenge(); };
    await assert.rejects(request, {code:"verify_required"});
    assert.deepEqual([calls,prompts],[2,1]);
    await assert.rejects(api.securityAction({action:"verify",password:"dummy"}), {code:"verify_required"});
    assert.deepEqual([calls,prompts],[3,1]);
    unbind();
    unbind = installVerifier(async () => { unbind(); return true; });
    await assert.rejects(request,{code:"verification_cancelled"});
    assert.equal(calls,4);
    unbind = installVerifier(async () => { ++prompts; return true; });
    globalThis.fetch = async () => { ++calls; throw new Error("offline"); };
    await assert.rejects(request,/offline/);
    assert.deepEqual([calls,prompts],[5,1]);
  } finally { unbind(); }
});
