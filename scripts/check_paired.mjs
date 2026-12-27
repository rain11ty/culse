/** Exercise a paired Hub in isolation. Never log credentials, responses or database contents. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";

const [binary, agents, native, manifest] = process.argv.slice(2);
assert(binary && agents);
const hubArch = { x64: "amd64", arm64: "arm64" }[process.arch];
assert(hubArch);
const definitions = await readFile(new URL("../include/culse/version.h", import.meta.url), "utf8");
const version = definitions.match(/^#define CULSE_VERSION\s+"([^"]+)"/m)[1];
const release = version + definitions.match(/^#define CULSE_AGENT_RELEASE\s+CULSE_VERSION\s+"([^"]+)"/mi)[1];
const wire = Number(definitions.match(/^#define CULSE_WIRE_VERSION\s+(\d+)U/m)[1]);
const details = execFileSync(resolve(binary), ["--version"], {encoding:"utf8", timeout:5000});
assert(details.startsWith(`culse-hub ${version} (wire=${wire},`));
assert(/sqlite3=\d/.test(details) && /mbedtls=\d/.test(details));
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
async function entrySize() {
  const page = await (await request("/")).text();
  assert.match(page, /<!doctype html/i);
  const parts = [...page.matchAll(/(?:src|href)="(\/assets\/index-[\w-]+\.(?:js|css))"/g)];
  assert(parts.some(m => m[1].endsWith(".js")) && parts.some(m => m[1].endsWith(".css")));
  const sizes = { html: gzipSync(page).length };
  for (const [,path] of parts) {
    const bytes = Buffer.from(await (await request(path)).arrayBuffer());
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
  for (let i=0; i<150; ++i) {
    if (proc.exitCode != null) throw Error("Hub exited");
    if (await fetch(origin + "/api/state", {signal:AbortSignal.timeout(1500)}).then(async r => {
      await r.arrayBuffer();
      return r.ok;
    }).catch(() => false)) break;
    await delay(50);
  }
  assert.equal((await (await request("/api/state")).json()).is_admin, false);
  const readyMs = Math.round(performance.now() - start);
  await (await request("/api/admin/security", {}, 401)).arrayBuffer();
  const entryGzipBytes = await entrySize();
  const pair = {};
  for (const arch of ["amd64","arm64"]) {
    const name = "culse-agent-linux-" + arch, input = await readFile(join(agents,name));
    const digest = fingerprint(input);
    const res = await request(`/assets/${name}-${digest.sha256}.bin`);
    const actual = Buffer.from(await res.arrayBuffer());
    assert(actual.equals(input), "embedded bytes differ");
    pair[arch] = digest;
  }
  const session = await submit("/api/login", {username:"admin", password});
  const cookie = session.headers.get("set-cookie")?.split(";")[0];
  assert(cookie);
  await session.arrayBuffer();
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
    commit, wire, hub, expectedAgentRelease:release, agents:pair, addedBytesVsNative:diff, smoke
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
    await done;
  }
  await rm(dir,{recursive:true,force:true});
}
