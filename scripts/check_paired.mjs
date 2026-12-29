/** Exercise a paired Hub in isolation. Never log credentials, responses or database contents. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { get } from "node:http";
import { createServer } from "node:net";
import { buffer } from "node:stream/consumers";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { bundleAgents } from "../web/scripts/agent-assets.mjs";

const [binary, agents, native, manifest] = process.argv.slice(2);
assert(binary && agents);
const hubArch = { x64: "amd64", arm64: "arm64" }[process.arch];
assert(hubArch);
const definitions = await readFile(new URL("../include/culse/version.h", import.meta.url), "utf8");
const version = definitions.match(/^#define CULSE_VERSION\s+"([^"]+)"/m)[1];
const release = version + definitions.match(/^#define CULSE_AGENT_RELEASE\s+CULSE_VERSION\s+"([^"]+)"/mi)[1];
const wire = Number(definitions.match(/^#define CULSE_WIRE_VERSION\s+(\d+)U/m)[1]);
const elf = execFileSync("readelf", ["-lWd", resolve(binary)], {encoding:"utf8", timeout:5000});
assert.doesNotMatch(elf, /^\s*INTERP\b|\(NEEDED\)/m, "expected a static Hub");
const details = execFileSync(resolve(binary), ["--version"], {encoding:"utf8", timeout:5000});
assert(details.startsWith(`culse-hub ${version} (wire=${wire},`));
assert.match(details, /sqlite3=\d/);
assert.match(details, /mbedtls=\d/);
assert.match(details, /maxminddb=\d/);
const commit = process.env.GITHUB_SHA || null;
if (commit) assert.match(commit, /^[a-f\d]{40}$/);
const host = "127.0.0.1", server = createServer().listen(0, host);
await once(server, "listening");
const port = server.address().port;
await new Promise(done => server.close(done));
const origin = `http://${host}:${port}`;
const fingerprint = bin => ({ bytes: bin.length, sha256: createHash("sha256").update(bin).digest("hex") });
const dir = await mkdtemp(join(tmpdir(), "culse-pair-"));

async function request(path, options, status = 200) {
  const res = await fetch(origin + path, { ...options, redirect:"error", signal:AbortSignal.timeout(5000) });
  assert.equal(res.status, status, path);
  return res;
}
function submit(path, data, cookie = "") {
  return request(path, { method:"POST", headers:{Origin:origin, Cookie:cookie, "Content-Type":"application/json"},
    body:JSON.stringify(data) });
}
async function waitForHub(proc) {
  await once(proc, "spawn");
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (proc.exitCode != null || proc.signalCode != null) throw Error("Hub exited before becoming ready");
    const res = await fetch(origin + "/api/state", {redirect:"error", signal:AbortSignal.timeout(1500)})
      .catch(() => null);
    if (res?.ok) {
      const state = await res.json();
      assert.equal(state.is_admin, false);
      assert.equal(state.agent_release, undefined);
      return;
    }
    await res?.body?.cancel();
    await delay(50);
  }
  throw Error("Hub did not become ready within 10 seconds");
}
// Stream large, close-delimited downloads through node:http and compare
// the same decompressed bytes the installer checks on disk.
async function download(path) {
  const res = await new Promise((resolve, reject) => {
    get(origin + path, {headers:{"Accept-Encoding":"gzip"}, signal:AbortSignal.timeout(5000)}, resolve)
      .on("error", reject);
  });
  const data = await buffer(res);
  assert.equal(res.statusCode, 200, path);
  return res.headers["content-encoding"] === "gzip" ? gunzipSync(data) : data;
}
async function verifyDownloads() {
  const template = await readFile(new URL("../packaging/install.sh", import.meta.url), "utf8");
  const bundle = bundleAgents(agents, template.replace(/\r\n/g, "\n"));
  assert.equal(bundle.files.length, 2, "expected both native Agents");
  const expected = Buffer.from(bundle.installer);
  const installer = fingerprint(expected);
  const actual = await download(`/assets/install-${installer.sha256}.txt`);
  assert(actual.equals(expected), "embedded installer differs from the paired build");
  const pair = {};
  for (const {arch, fileName, source} of bundle.files) {
    const digest = fingerprint(source);
    assert(actual.includes(`BUNDLE_${arch.toUpperCase()}='${digest.sha256}'`), `wrong ${arch} installer digest`);
    const bytes = await download("/" + fileName);
    assert(bytes.equals(source), `embedded ${arch} Agent differs from its input`);
    pair[arch] = digest;
  }
  return {installer, pair};
}
async function entrySize() {
  const page = await (await request("/")).text();
  assert.match(page, /<!doctype html/i);
  const parts = [...page.matchAll(/(?:src|href)="(\/assets\/index-[\w-]+\.(?:js|css))"/g)];
  assert(parts.some(m => m[1].endsWith(".js")) && parts.some(m => m[1].endsWith(".css")));
  const sizes = { html: gzipSync(page).length };
  for (const [,path] of parts) {
    const bytes = await download(path);
    const key = path.endsWith(".js") ? "js" : "css";
    sizes[key] = (sizes[key] || 0) + gzipSync(bytes).length;
  }
  return sizes;
}
// Count one minute after the initial snapshot. These are idle synthetic nodes.
// Values include full resyncs but exclude WebSocket, TCP and TLS overhead.
function sampleStream(delta) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:${port}/ws/live` + (delta ? "?delta=1" : ""));
    const frames = [];
    let timer = setTimeout(() => finish(Error("WebSocket timeout")), 20000);
    let initialBytes = 0;
    function finish(err) {
      clearTimeout(timer);
      ws.onclose = ws.onerror = ws.onmessage = null;
      ws.close();
      if (err) reject(err);
      else if (frames.length < 2) reject(Error("live updates did not advance"));
      else resolve({initialBytes,frames:frames.length,bytes:frames.reduce((a,b) => a+b,0)});
    }
    ws.onerror = ws.onclose = () => finish(Error("WebSocket unavailable"));
    ws.onmessage = ({data}) => {
      try {
        const msg = JSON.parse(data);
        assert.notEqual(msg.is_admin, true, "administrator data on public stream");
        assert.equal(msg.agent_release, undefined);
        if (!initialBytes || !delta) {
          assert.equal(msg.is_admin, false);
          assert.equal(msg.nodes?.length, 3);
        }
        if (!initialBytes) {
          initialBytes = Buffer.byteLength(data);
          clearTimeout(timer);
          timer = setTimeout(() => finish(), 60_000);
        } else frames.push(Buffer.byteLength(data));
      } catch (err) { finish(err); }
    };
  });
}
let proc;
try {
  const ini = join(dir, "test.ini"), password = randomBytes(24).toString("hex");
  await writeFile(ini, `[hub]\nlisten_addr = ${host}\nlisten_port = ${port}\nsqlite_path = ${dir}/hub.db\nsecrets_file = ${dir}/private.ini\n`);
  const start = performance.now();
  proc = spawn(resolve(binary), ["-c",ini], {cwd:dir, stdio:"ignore",
    env:{CULSE_DISABLE_FX:"1", CULSE_ADMIN_USER:"admin", CULSE_ADMIN_PASSWORD:password}});
  await waitForHub(proc);
  const readyMs = Math.round(performance.now() - start);
  await (await request("/api/admin/security", {}, 401)).arrayBuffer();
  const entryGzipBytes = await entrySize();
  const {installer, pair} = await verifyDownloads();
  const session = await submit("/api/login", {username:"admin", password});
  const cookie = session.headers.get("set-cookie")?.split(";")[0];
  assert(cookie);
  await session.arrayBuffer();
  const admin = await (await request("/api/state", {headers:{Cookie:cookie}})).json();
  assert.equal(admin.is_admin, true);
  assert.equal(admin.agent_release, release);
  for (const id of ["one","two","three"])
    await (await submit("/api/admin/nodes", {id,name:id,create:true,enroll:true}, cookie)).arrayBuffer();
  const [full, delta] = await Promise.all([sampleStream(false),sampleStream(true)]);
  const rss = (await readFile(`/proc/${proc.pid}/status`, "utf8")).match(/^VmRSS:\s+(\d+) kB/m);
  const hub = {arch:hubArch, version, ...fingerprint(await readFile(binary))};
  const diff = native ? hub.bytes - (await stat(native)).size : null;
  const smoke = {readyMs, rssKiB:rss ? Number(rss[1]) : null, entryGzipBytes,
    idleThreeNodes:{seconds:60,full,delta}, databaseBytes:(await stat(join(dir,"hub.db"))).size,
    walBytes:await stat(join(dir,"hub.db-wal")).then(st => st.size).catch(err => {
      if (err.code === "ENOENT") return 0;
      throw err;
    })};
  if (manifest) await writeFile(manifest, JSON.stringify({
    commit, wire, hub, expectedAgentRelease:release, agents:pair, installer, addedBytesVsNative:diff, smoke
  }, null, 2) + "\n", {flag:"wx"});
  const total = arr => arr.reduce((a,b) => a+b, 0);
  const summary = [
    `Paired Hub · ${hub.arch} · ${version} · ${hub.bytes} B (${diff == null ? "n/a" : diff+" B added"})`,
    `Agents · ${release} · amd64 ${pair.amd64.bytes} B · arm64 ${pair.arm64.bytes} B · each download matches its input`,
    `Loopback sample · ready ${readyMs} ms · Hub RSS ${smoke.rssKiB} KiB · entry HTML/JS/CSS gzip ${total(Object.values(entryGzipBytes))} B`,
    `Three idle nodes, 60 s after first frame · full ${full.bytes} B (${full.frames}) · delta ${delta.bytes} B (${delta.frames})`
  ].join("\n\n");
  console.log("PASS", summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary+"\n\n");
} finally {
  if (proc?.pid && proc.exitCode == null && proc.signalCode == null) {
    const done = once(proc,"exit");
    proc.kill("SIGTERM");
    const force = setTimeout(() => proc.kill("SIGKILL"), 5000);
    try { await done; } finally { clearTimeout(force); }
  }
  await rm(dir,{recursive:true,force:true});
}
