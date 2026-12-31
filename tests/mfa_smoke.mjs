/** Loopback only. Runs against the actual TLS-enabled binary, without any external services. */
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { request as loopbackRequest } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

const binary = resolve(process.argv[2] || "build/culse-hub");
const host = "127.0.0.1";
const listener = createServer().listen(0, host);
await once(listener, "listening");
const port = listener.address().port;
await new Promise(done => listener.close(done));
const base = `http://${host}:${port}`;
const dir = await mkdtemp(join(tmpdir(), "culse-check-"));
const password = randomBytes(18).toString("hex");
const credentials = { username: "admin", password };
const mfa = "/api/admin/mfa", login = "/api/login";
let proc;
const log = [];
async function start() {
  proc = spawn(binary, ["-c", join(dir, "test.ini")], { cwd: dir, env: {
    ...process.env, CULSE_ADMIN_USER: "admin", CULSE_ADMIN_PASSWORD: password, CULSE_DISABLE_FX: "1"
  } });
  for (const stream of [proc.stderr, proc.stdout]) stream.on("data", buf => log.push(buf.toString()));
  for (let i = 0; i < 100; ++i) {
    if (proc.exitCode !== null) throw new Error("Hub did not start");
    try { if ((await fetch(base + "/api/state")).ok) return; } catch { /* binding */ }
    await wait(50);
  }
  throw new Error("Hub startup timed out");
}
async function stop() {
  if (proc && proc.exitCode == null && proc.signalCode == null) {
    const done = once(proc, "exit");
    proc.kill("SIGTERM");
    await done;
  }
}
// Use a plain HTTP authority that is not a local-forwarding name. All TCP
// connections stay on the test process' actual loopback listening socket.
async function requirePrivateChannel(path, cookie, body) {
  const raw = JSON.stringify(body);
  const res = await new Promise((resolve, reject) => {
    const req = loopbackRequest({ host, port, method:"POST", path, signal:AbortSignal.timeout(5000),
      headers: { Host:"hub.example.test", Origin:"http://hub.example.test", Cookie:cookie,
        "Content-Type":"application/json", "Content-Length":Buffer.byteLength(raw) } }, resolve);
    req.on("error", reject);
    req.end(raw);
  });
  let reply = "";
  for await (const chunk of res) reply += chunk;
  assert.equal(res.statusCode, 403, "requires a private channel");
  assert.equal(JSON.parse(reply).error, "secure_channel_required");
}

async function request(path, cookie, body, expected = 200) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET", headers: { Origin: base, "Content-Type": "application/json", Cookie: cookie || "" },
    redirect: "error", body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000)
  });
  assert.equal(res.status, expected, `${path} HTTP ${res.status}, expected ${expected}`);
  if (path === mfa) assert.match(res.headers.get("cache-control") || "", /no-store/);
  if (expected !== 200) assert(!res.headers.has("set-cookie"));
  return { data: await res.json(), cookie: res.headers.get("set-cookie")?.split(";")[0] };
}
function otp(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret].map(c => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map(x => parseInt(x, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
}

try {
  await writeFile(join(dir, "test.ini"), `[hub]\nlisten_addr = ${host}\nlisten_port = ${port}\nsqlite_path = ${dir}/state.db\nsecrets_file = ${dir}/local.ini\n`);
  await start();
  await request(mfa, "", null, 401);
  const { cookie } = await request(login, "", credentials);
  const second = (await request(login, "", credentials)).cookie;
  const security = "/api/admin/security";
  await request(security, "", null, 401);
  await request(security, "", { action:"verify", password }, 401);
  const sessionList = (await request(security, cookie)).data;
  assert.equal(sessionList.sessions.length, 2);
  assert.ok(sessionList.sessions.every(s => s.expires > s.seen && s.seen >= s.created));
  assert.equal(sessionList.sessions.filter(x => x.current).length, 1);
  assert.equal(sessionList.notify, false);
  assert(!JSON.stringify(sessionList).includes(cookie.split("=")[1]));
  assert.equal(sessionList.events[0].kind, "new_device");
  const temporary = (await request(login, "", credentials)).cookie;
  const toEnd = (await request(security, temporary)).data.sessions.find(x => x.current).ref;
  await request(security, cookie, { action:"revoke", ref:toEnd });
  await request(security, temporary, null, 401);
  await request(security, cookie, { action:"revoke", ref:toEnd }, 409);
  await request(security, cookie, { action:"verify", password:"wrong" }, 403);
  await request(security, cookie, { action:"verify", password:"wrong" }, 403);
  const failures = (await request(security,cookie)).data.events.filter(e => e.kind === "failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].attempts, 2);
  assert.equal(failures[0].device, "");
  await request(security, cookie, { action:"verify", password });
  await request(security, cookie, { action:"notify", enabled:true });
  assert.equal((await request(security, cookie)).data.notify, true);
  // The preview must exercise the same public projection without creating a node.
  const preview = "/api/admin/nodes/preview";
  const draft = { id:"draft", name:"Preview", create:true, traffic_quota_gb:1000, quota_decimal:true, full_alert:true, private_remark:"private-test",
    public_remark:"public-test", price:12, currency:"CAD", group:"restricted", public_labels:false };
  await request(preview, "", draft, 401);
  const shown = (await request(preview, cookie, draft)).data;
  assert.equal(shown.nodes.length, 1);
  assert(!shown.is_admin && shown.nodes[0].price === 12 && shown.nodes[0].currency === "CAD");
  assert.equal(shown.nodes[0].public_remark, "public-test");
  for (const field of ["private_remark", "agent_version", "ip4", "ip6", "group", "interfaces", "access_state"]) {
    assert(!(field in shown.nodes[0]));
  }
  assert(!JSON.stringify(shown).includes("private-test"));
  const hidden = (await request(preview, cookie, { ...draft, hidden:true })).data;
  assert.equal(hidden.nodes.length + hidden.ping_targets.length, 0);
  assert.equal((await request("/api/state", cookie)).data.nodes.length, 0);
  await requirePrivateChannel("/api/admin/nodes", cookie, { ...draft, enroll:true });
  await requirePrivateChannel("/api/admin/nodes", cookie, draft);
  assert.equal((await request("/api/state", cookie)).data.nodes.length, 0);
  const created = (await request("/api/admin/nodes", cookie, { ...draft, enroll:true })).data;
  assert(created.code && !created.token);
  await requirePrivateChannel("/api/admin/nodes/draft/enrollment", cookie, {});
  await requirePrivateChannel("/api/admin/nodes/draft/token", cookie, {});
  const before = await request("/api/admin/nodes/draft/enrollment", cookie);
  assert.equal(before.data.ref, created.ref);

  const ops = "/api/admin/nodes/draft/operations";
  const until = Math.floor(Date.now()/1000) + 1800;
  await request(ops, cookie, { mute_until: until });
  assert.equal((await request("/api/state", cookie)).data.nodes[0].mute_until, until);
  await request(ops, cookie, { mute_until: until + 8*86400 }, 400);
  await request(ops, cookie, { pause:true });
  const state = (await request("/api/state", cookie)).data;
  assert.equal(state.nodes[0].access_state, 1);
  assert.equal((await request("/api/admin/nodes/draft/enrollment", cookie)).data.expires_in, 0);
  const events = (await request("/api/admin/nodes/events?node=draft&kind=access&range=7d&before=0", cookie)).data.events;
  assert(events.some(e => e.detail === "issued") && events.some(e => e.detail === "paused"));
  assert(!JSON.stringify(events).includes(created.code));
  const action = (action, extra = {}) => ({ action, ...extra });
  await request(mfa, cookie, action("begin", { password: "wrong" }), 403);
  const { secret, codes } = (await request(mfa, cookie, action("begin", { password }))).data;
  assert(/^[A-Z2-7]{32}$/.test(secret) && new Set(codes).size === 6);
  const code = otp(secret);
  await request(mfa, second, action("enable", { code }), 403);
  await request(mfa, cookie, action("enable", { code }));
  await request(mfa, second, null, 401);
  assert.equal((await request(mfa, cookie)).data.remaining, 6);
  assert.equal((await request(login, "", credentials, 401)).data.error, "factor_required");
  await request(login, "", { ...credentials, code }, 401);
  const session = (await request(login, "", { ...credentials, code: codes[0] })).cookie;
  assert.equal((await request(mfa, session)).data.remaining, 5);
  await stop();
  await start();
  await request(login, "", { ...credentials, code: codes[0] }, 401);
  const again = (await request(login, "", { ...credentials, code: codes[1] })).cookie;
  const audit = (await request(security, again)).data;
  assert(audit.notify && audit.events.filter(x => x.kind === "recovery").length >= 2);
  await request(security, again, { action:"verify", password }, 403);
  await request(security, again, { action:"verify", password, code:codes[1] }, 403);
  await request(mfa, again, action("disable", { password }), 403);
  const renewed = (await request(mfa, again, action("renew", { password, code: codes[2] }))).data;
  await request(login, "", { ...credentials, code: codes[3] }, 401);
  assert.equal((await stat(join(dir, "local.ini"))).mode & 0o777, 0o600);
  const leaks = [log.join(""), JSON.stringify((await request("/api/state", "")).data),
    JSON.stringify((await request("/api/state", again)).data), await readFile(join(dir, "state.db"), "latin1")];
  const privateFile = await readFile(join(dir, "local.ini"), "utf8");
  for (const input of [secret, ...codes, ...renewed.codes, password]) {
    assert(!leaks.some(x => x.includes(input)) && !privateFile.includes(input), "unexpected plaintext");
  }
  const settings = "/api/admin/settings";
  const other = (await request(login, "", { ...credentials, code: renewed.codes[1] })).cookie;
  const rename = { admin_username:"operator", current_password:password };
  await request(settings, again, rename, 403);
  await request(settings, again, { ...rename, code:renewed.codes[2] });
  await request(mfa, other, null, 401);
  assert((await request(mfa, again)).data.enabled);
  const replacement = randomBytes(18).toString("hex");
  const edit = { current_password:password, new_password:replacement };
  await request(settings, again, { ...edit, code:renewed.codes[2] }, 403);
  await request(settings, again, { ...edit, code:renewed.codes[3] });
  await request(mfa, again, null, 401);
  const current = { username:"operator", password:replacement };
  await request(login, "", current, 401);
  const admin = (await request(login, "", { ...current, code:renewed.codes[4] })).cookie;
  await request(mfa, admin, action("disable", { password:replacement, code:renewed.codes[5] }));
  await request(login, "", current);
  // The archived node remains in the admin list, never in guest state or enrollment.
  const operator = (await request(login, "", current)).cookie;
  await request("/api/admin/nodes", operator, {id:"draft", name:"Preview", hidden:true});
  const publicDraft = {id:"draft", name:"Preview", hidden:false};
  await requirePrivateChannel("/api/admin/nodes", operator, publicDraft);
  assert.equal((await request("/api/state")).data.nodes.length, 0);
  await request("/api/admin/nodes", operator, publicDraft);
  assert.equal((await request(security,operator)).data.events[0].kind, "publish");
  await request(ops, operator, { archive:true });
  assert.equal((await request("/api/state", operator)).data.nodes[0].access_state, 3);
  assert.equal((await request("/api/state")).data.nodes.length, 0);
  await request("/api/admin/nodes/draft/enrollment", operator, {}, 409);
  await request("/api/admin/nodes/draft/token", operator, {}, 409);
  const backup = await fetch(base+"/api/admin/backup", { headers:{Cookie:operator} });
  assert.equal(backup.status,200);
  const copy = Buffer.from(await backup.arrayBuffer());
  assert.equal(copy.subarray(0,15).toString(), "SQLite format 3");
  await stop();
  // Boot a separate restored database with matching private credentials, never overwrite the original.
  await writeFile(join(dir,"restored.db"),copy,{ mode:0o600 });
  const checker = process.env.CULSE_BACKUP_CHECK || fileURLToPath(new URL("../scripts/check_backup.py", import.meta.url));
  const valid = spawnSync("python3", [checker, join(dir,"restored.db")], {encoding:"utf8",timeout:20000});
  if (valid.error) throw valid.error;
  assert.equal(valid.status, 0, "detached backup verification failed");
  const manifest = JSON.parse(valid.stdout);
  assert(manifest.ok && manifest.schema === 11 && manifest.counts.nodes === 1);
  assert(!valid.stdout.includes("draft") && !valid.stdout.includes(password));
  assert(copy.equals(await readFile(join(dir,"restored.db"))));
  console.log("PASS detached backup inventory and assignment checks");
  await writeFile(join(dir,"restored.ini"),await readFile(join(dir,"local.ini")),{ mode:0o600 });
  await writeFile(join(dir, "test.ini"), `[hub]\nlisten_addr = ${host}\nlisten_port = ${port}\nsqlite_path = ${dir}/restored.db\nsecrets_file = ${dir}/restored.ini\n`);
  await start();
  assert.equal((await request("/api/state")).data.nodes.length, 0);
  const restored = (await request(login, "", current)).cookie;
  assert.equal((await request("/api/state", restored)).data.nodes[0].access_state, 3);
  const restoredEvents = (await request(security, restored)).data.events;
  assert(restoredEvents.some(e => e.kind === "failed" && e.attempts >= 2));
  assert(restoredEvents.some(e => e.kind === "disable"));
  await request(ops, restored, { archive:false });
  const back = (await request("/api/state",restored)).data.nodes[0];
  assert.equal(back.access_state, 1);
  assert(back.quota_decimal && back.full_alert);
  assert.equal(back.cycle_quota_gb * 2**30, 1e12);
  assert(back.hidden);
  assert.equal((await request("/api/state")).data.nodes.length, 0);
  console.log("PASS archive, revoke, backup and restore on a separate database");
  console.log("PASS MFA HTTP lifecycle, restart and response isolation");
} finally {
  await stop();
  await rm(dir, { recursive: true, force: true });
}
