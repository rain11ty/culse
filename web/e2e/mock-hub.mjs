import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "../dist");
export const BUNDLED = fs.readdirSync(path.join(DIST_DIR, "assets")).some(n => /^culse-agent-linux-.+\.bin$/.test(n));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8"
};

const CURRENCIES = ["USD", "EUR", "CNY", "GBP", "JPY", "CAD"];
const REGIONS = [
  { code: "DE", name: "德国", lat: 51.16, lon: 10.45, count: 6 },
  { code: "JP", name: "日本", lat: 35.68, lon: 139.76, count: 3 },
  { code: "US", name: "美国", lat: 37.77, lon: -122.41, count: 3 },
  { code: "SG", name: "新加坡", lat: 1.35, lon: 103.82, count: 2 },
  { code: "HK", name: "香港", lat: 22.31, lon: 114.17, count: 2 },
  { code: "GB", name: "英国", lat: 51.50, lon: -0.12, count: 1 },
  { code: "FR", name: "法国", lat: 48.85, lon: 2.35, count: 1 },
  { code: "NL", name: "荷兰", lat: 52.37, lon: 4.89, count: 1 },
  { code: "KR", name: "韩国", lat: 37.56, lon: 126.97, count: 1 },
  { code: "AU", name: "澳大利亚", lat: -33.86, lon: 151.20, count: 1 }
];

function encodeWsText(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = 0x81;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, payload]);
}

function loadDistAssets(dir, base = "", out = new Map()) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) loadDistAssets(full, rel, out);
    else out.set(`/${rel}`, { data: fs.readFileSync(full), mime: MIME[path.extname(ent.name)] || "application/octet-stream" });
  }
  return out;
}
function makePingTargets() {
  return [
    { id: 1, name: "电信", host: "ct.example.com", port: 443, interval_sec: 30, enabled: true },
    { id: 2, name: "联通", host: "cu.example.com", port: 443, interval_sec: 30, enabled: true },
    { id: 3, name: "移动", host: "cm.example.com", port: 443, interval_sec: 30, enabled: true },
    { id: 4, name: "Cloudflare", host: "1.1.1.1", port: 443, interval_sec: 30, enabled: true }
  ].map(t => ({ ...t, protocol: "tcp", scope: "all", ids: [], carrier: t.id <= 3 ? t.id : 0 }));
}

/** The offline node stopped reporting this long before the hub's clock. */
export const OFFLINE_FOR_SEC = 3 * 3600 + 600;

function buildNodes(tick, scale, includeHist, isAdmin, now = Math.floor(Date.now() / 1000)) {
  const nodes = [];
  let idx = 0;
  for (const r of REGIONS) {
    for (let k = 0; k < r.count; k++) {
      idx++;
      const online = !(r.code === "AU" && k === 0);
      const currency = CURRENCIES[idx % CURRENCIES.length];
      const id = `${r.code.toLowerCase()}-0${k + 1}`;
      const wave = 0.55 + 0.45 * Math.sin(tick * 0.7 + idx * 0.9);
      const rx = online ? Math.round((120_000 + idx * 25_000) * wave * scale) : 0;
      const tx = online ? Math.round((85_000 + idx * 18_000) * (1.2 - wave * 0.6) * scale) : 0;
      const node = {
        id,
        name: `${r.name} · ${r.code} Node ${k + 1} Enterprise`,
        priority: 100 - idx,
        region: r.code,
        region_name: r.name,
        lat: r.lat,
        lon: r.lon,
        online,
        ...(online ? { online_sec: idx * 86400 + 1234 } : { offline_sec: OFFLINE_FOR_SEC }),
        today_rx_bytes: 1024 ** 3 * idx, today_tx_bytes: 1024 ** 3,
        group: r.code, tags: [k === 0 ? "Premium" : "Standard"],
        // Like the hub: an offline node keeps its last report (stale figures the UI must not show) and says when that was
        ...(online ? {} : { last_seen: now - OFFLINE_FOR_SEC }),
        public_remark: k === 0 ? "BGP Premium Route" : "",
        cycle_mode: "both",
        cycle_quota_gb: k % 2 === 0 ? 1024 : 0,
        reset_day: 1,
        cycle_used_bytes: k % 2 === 0 ? Math.round(1024 ** 3 * (220 + idx * 24)) : Math.round(1024 ** 3 * 48),
        cycle_rx_bytes: 0,
        cycle_tx_bytes: 0,
        total_rx_bytes: Math.round(1024 ** 3 * (800 + idx * 35)),
        total_tx_bytes: Math.round(1024 ** 3 * (650 + idx * 28)),
        price: currency === "JPY" ? 1200 : 4.5 + k * 2,
        currency,
        bill_cycle: "month",
        expires_at: "2027-06-15",
        os_family: "Debian",
        os_full: "Debian GNU/Linux 13 (trixie)",
        arch: "x86_64",
        virt: "KVM",
        cores: 4,
        cpu: Math.round(14 + ((idx * 11 + tick * 3) % 68)),
        ram_pct: Math.round(32 + ((idx * 7) % 45)),
        ram_used_mb: 1480 + idx * 60,
        ram_total_mb: 4096,
        swap_pct: 4,
        swap_used_mb: 64,
        swap_total_mb: 1024,
        zram_pct: 18,
        zram_orig_mb: 256,
        zram_compr_mb: 88,
        zram_total_mb: 1024,
        disk_pct: 41 + (idx % 30),
        disk_used_gb: 18.4,
        disk_total_gb: 40.0,
        // One older agent sends no disk rates or process count. An idle disk reports a real zero.
        ...(id === "de-02" ? {} : { disk_read_bps: 0, disk_write_bps: 2048, processes: 123 }),
        rx_bps: rx,
        tx_bps: tx,
        load1: 0.42 + (idx % 5) * 0.15,
        load5: 0.38,
        load15: 0.31,
        tcp: 142 + idx * 5,
        udp: 18 + idx,
        uptime: online ? 86400 * (12 + idx) : 0,
        pings: [1, 2, 3, 4].map((tid) => ({
          target_id: tid,
          rtt_ms: 28 + tid * 35 + ((idx * 7 + tick) % 19),
          ok: !(tid === 3 && k === 2),
          ...(includeHist
            ? { hist: Array.from({ length: 24 }, (_, j) => (tid === 3 && j === 10 ? -1 : 30 + tid * 32 + ((j * 5 + idx) % 25))) }
            : {})
        }))
      };
      node.cycle_rx_bytes = Math.round(node.cycle_used_bytes * 0.6);
      node.cycle_tx_bytes = Math.round(node.cycle_used_bytes * 0.4);
      if (isAdmin) {
        node.hidden = false;
        node.public_labels = true;
        node.net_v1 = id !== "de-02";
        node.available_interfaces = node.net_v1 ? ["eth0", "eth1", "!br0"] : [];
        node.effective_interfaces = node.net_v1 ? ["eth0"] : [];
        node.interfaces = [];
        node.applied_interfaces = [];
        node.overrides = {};
        node.ip4 = `198.51.100.${10 + idx}`;
        node.ip6 = `2001:db8:1::${idx}`;
        node.kernel = "6.12.11-amd64";
        node.agent_version = "0.2.0";
        node.auto_renew = true;
      }
      nodes.push(node);
    }
  }
  return nodes;
}

const RANGE_SPAN = { "1h": 3600, "24h": 86400, "7d": 604800, "30d": 2592000, "1y": 366 * 86400 };

function buildHistory(nodeId, range) {
  const now = Math.floor(Date.now() / 1000);
  const span = RANGE_SPAN[range] || RANGE_SPAN["24h"];
  const count = 60;
  const step = Math.floor(span / count);
  const metrics = [];
  const pings = [];
  // Pings come in the hub's buckets: a 120th of the range, at least a minute, on whole multiples.
  // 联通 drops the odd probe, 移动 loses a few percent now and then and one whole bucket; the last hour lost nothing.
  const bucket = Math.max(60, Math.floor(span / 120));
  const clean = range === "1h";
  const first = Math.ceil((now - span) / bucket) * bucket;
  for (let b = first; b <= now; b += bucket) {
    const i = Math.round((b - first) / bucket);
    for (const tid of [1, 2, 3, 4]) {
      const rtt = 32 + tid * 28 + 8 * Math.sin(i * 0.2 + tid);
      const loss = clean ? 0 : tid === 3 && i === 100 ? 100 : tid === 3 && i % 23 === 7 ? 4 : tid === 2 && i % 37 === 11 ? 0.8 : 0;
      // A bucket in which nothing answered has no latency at all, as the hub sends it
      pings.push(loss >= 100
        ? { ts: b, target_id: tid, loss }
        : { ts: b, target_id: tid, rtt_ms: Number(rtt.toFixed(1)), rtt_min: Number((rtt - 6).toFixed(1)), rtt_max: Number((rtt + 12).toFixed(1)), loss });
    }
  }
  for (let i = 0; i < count; i++) {
    const ts = now - span + i * step;
    const base = 24 + 18 * Math.sin(i * 0.25);
    metrics.push({
      ts,
      cpu: Number(base.toFixed(1)),
      disk: [Math.round(108000 * base), Math.round(34000 * base)],
      iops: [base * 2, base], load: [base / 12, base / 18, base / 24],
      psi: [base / 3, i === 4 ? null : base / 8, base / 7], retrans: base / 20, steal: base / 10,
      conns: i === 3 ? undefined : [Math.round(138 + base * 2), Math.round(14 + base / 2)],
      cpu_min: Number(Math.max(2, base - 7).toFixed(1)),
      cpu_max: Number(Math.min(99, base + 14).toFixed(1)),
      mem: Math.round(45 + 10 * Math.cos(i * 0.15)),
      mem_min: 38,
      mem_max: 62,
      zram: 16,
      swap: 4,
      rx: Math.round(450_000 + 380_000 * Math.abs(Math.sin(i * 0.3))),
      tx: Math.round(280_000 + 220_000 * Math.abs(Math.cos(i * 0.27))),
      rx_max: Math.round(980_000 + 400_000 * Math.abs(Math.sin(i * 0.3))),
      tx_max: Math.round(620_000 + 250_000 * Math.abs(Math.cos(i * 0.27)))
    });
  }
  return { node_id: nodeId, range, now, step, fine: true, metrics, pings };
}

/** The admin password of the mock hub: what a settings change must present as `current_password`. */
export const MOCK_PASSWORD = "secret";

const ALERT_DEFAULTS = {
  offline_grace_sec: 90, expiry_warn_days: 7,
  network_enabled: false, network_mask: 7, network_ms: 250, network_count: 3,
  renewal_days: [7, 3, 1], renewal_hour: 9,
  daily_warn_gib: 0,
  cpu_warn_pct: 0, ram_warn_pct: 0, disk_warn_pct: 0,
  rx_warn_mbps: 0, tx_warn_mbps: 0, resource_hold_sec: 300,
  report_daily: false, report_weekly: false, report_monthly: false,
  report_hour: 9, report_utc_offset: 8
};

const initialSite = () => ({
  title: "culse",
  theme: "light",
  globe_open: true,
  traffic_warn_pct: 85,
  ...ALERT_DEFAULTS,
  telegram_chat_id: "",
  webhook_url: "",
  mmdb_url: "https://example.com/GeoLite2-City.mmdb"
});

const readBody = (req) => new Promise((resolve) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); }
  });
});

const send = (res, status, obj) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
};

/** Editor fields -> the node fields the hub projects them to. */
const NODE_FIELD = { traffic_quota_gb: "cycle_quota_gb", billing_mode: "cycle_mode" };
const EDITABLE = ["group", "tags", "public_labels", "interfaces", "probe_ids", "overrides", "name", "priority", "hidden", "public_remark", "private_remark", "price", "currency", "bill_cycle", "expires_at", "auto_renew", "traffic_quota_gb", "quota_decimal", "full_alert", "reset_day", "billing_mode"];

/**
 * A hub that keeps what the back office writes, and follows the shared contracts: a settings change
 * of the admin username or password must present `current_password` (C4), a token can be reissued (C5),
 * and a test notification reports its outcome in `site.alert_test` (C6). A bot token `bad` fails with
 * telegram_http_401, a webhook URL containing `down` with webhook_failed and one containing `404`
 * with webhook_http_404; anything else succeeds after `setAlertTestDelay` ms.
 */
export async function startMockHub() {
  const assets = loadDistAssets(DIST_DIR);
  let isAdmin = false;
  let factor = false;
  let confirmed = false, another = true, notices = false;
  let tick = 1;
  let trafficScale = 1;
  let serverTs = Math.floor(Date.now() / 1000);
  const sockets = new Set();
  let pingTargets = makePingTargets();

  let site = initialSite();
  let secrets = { telegramToken: "", webhookSecret: "", username: "admin", password: MOCK_PASSWORD };
  let alertTest = { state: "idle", error: "" };
  let alertTestDelay = 250;
  let alertTestPoll;
  let edits = new Map();
  let created = [];
  let removed = new Set();
  let tokenSeq = 0;
  const grants = new Map();
  let seq = 0;
  const issue = (id) => {
    const ref = (++seq).toString(16).padStart(16, "0");
    grants.set(id, ref);
    return { ok: true, id, ref, expires_in: 600, code: "culse_join_" + ref.repeat(4) };
  };
  let faults = [];
  let events = [], subset = null;
  let latencyOverride;
  let recovered = false;
  let availabilityOverride;
  const requests = [];

  const reset = () => {
    factor = false;
    confirmed = notices = false; another = true;
    site = initialSite();
    secrets = { telegramToken: "", webhookSecret: "", username: "admin", password: MOCK_PASSWORD };
    alertTest = { state: "idle", error: "" };
    alertTestDelay = 250;
    alertTestPoll = undefined;
    edits = new Map();
    created = [];
    removed = new Set();
    tokenSeq = 0;
    grants.clear();
    faults = [];
    events = [];
    subset = null;
    latencyOverride = undefined;
    recovered = false;
    availabilityOverride = undefined;
    requests.length = 0;
    pingTargets = makePingTargets();
  };

  const allNodes = (includeHist) => {
    const base = buildNodes(tick, trafficScale, includeHist, isAdmin, serverTs).filter((n) => !removed.has(n.id));
    return [...base, ...created.filter(n => !removed.has(n.id))].filter(n => (!subset || subset.includes(n.id)) && (isAdmin || edits.get(n.id)?.access_state !== 3)).map(raw => {
      const n = { ...raw, ...(edits.get(raw.id) || {}) };
      if (n.quota_decimal) n.cycle_quota_gb = n.cycle_quota_gb * 1e9 / 2**30;
      const allowed = t => t.scope === "all" || t.ids.includes(n.id) === (t.scope === "only");
      const ids = n.probe_ids ?? pingTargets.filter(allowed).map(t => t.id);
      n.pings = n.pings.filter(p => ids.includes(p.target_id) && pingTargets.some(t => t.enabled && t.id === p.target_id));
      if (isAdmin) n.probe_ids = ids;
      else {
        if (n.public_labels === false) { delete n.group; delete n.tags; }
        for (const k of ["cpu_quota_milli","disk_free_mib","steal_permille","full_alert","mute_until","access_state","probe_ids","interfaces","overrides","private_remark","public_labels","net_v1","ip4","ip6",
          "effective_interfaces","available_interfaces","applied_interfaces","auto_renew","hidden","kernel","agent_version"]) delete n[k];
      }
      return n;
    });
  };
  const nodeExists = (id) => allNodes(false).some((n) => n.id === id);

  const makeState = (includeHist) => ({
    ...(isAdmin ? { version: "0.2.0", agent_release:"0.2.0+ext7" } : {}),
    is_admin: isAdmin,
    server_ts: serverTs,
    site: {
      title: site.title,
      theme: site.theme,
      globe_open: site.globe_open,
      traffic_warn_pct: site.traffic_warn_pct,
      fx: "fx" in site ? site.fx : { CNY: 1, USD: 6.7, CAD: 4.67, EUR: 7.17, GBP: 8.57, JPY: 0.041, date: "2026-12-22", cached: false },
      ...(isAdmin
        ? {
            admin_username: secrets.username,
            nodes_revision: site.nodes_revision, settings_revision: site.settings_revision,
            data_dir: "/var/lib/culse",
            sqlite_bytes: 1_842_000,
            mmdb_active: true,
            mmdb_url: site.mmdb_url,
            mmdb_dl: { state: "idle", received: 0, total: 0, error: "" },
            ...Object.fromEntries(Object.keys(ALERT_DEFAULTS).map((k) => [k, site[k]])),
            telegram_chat_id: site.telegram_chat_id,
            telegram_token_set: secrets.telegramToken !== "",
            webhook_url: site.webhook_url,
            webhook_secret_set: secrets.webhookSecret !== "",
            alert_test: alertTest
          }
        : {})
    },
    ping_targets: isAdmin ? pingTargets : pingTargets.filter(t => t.carrier && t.enabled)
      .map(({ id, name, carrier, interval_sec }) => ({ id, name, carrier, interval_sec })),
    nodes: allNodes(includeHist)
  });

  const pushState = () => {
    const frame = encodeWsText(JSON.stringify(makeState(false)));
    for (const sock of sockets) {
      try { sock.write(frame); } catch { /* ignore */ }
    }
  };

  /** C6: the channels after merging the request over the saved values; the first failure is the error. */
  const runAlertTest = (body) => {
    const pick = (given, saved) => (typeof given === "string" ? given : saved);
    const token = pick(body.telegram_bot_token, secrets.telegramToken);
    const chat = pick(body.telegram_chat_id, site.telegram_chat_id);
    const url = pick(body.webhook_url, site.webhook_url);
    const tg = token !== "" && chat !== "";
    const wh = url !== "";
    if (!tg && !wh) return { status: 400, error: "no_channel" };
    if (alertTest.state === "running") return { status: 409, error: "test_running" };
    alertTest = { state: "running", error: "" };
    const outcome = tg && token === "bad" ? "telegram_http_401"
      : wh && url.includes("404") ? "webhook_http_404"
      : wh && url.includes("down") ? "webhook_failed"
      : "";
    setTimeout(() => {
      alertTest = outcome ? { state: "error", error: outcome } : { state: "ok", error: "" };
      pushState();
    }, alertTestDelay);
    return { status: 200 };
  };

  /** A fault queued with `hub.fault(...)` answers the next matching request instead of the route. */
  const takeFault = (method, pathname) => {
    const i = faults.findIndex((f) => f.method === method && f.path.test(pathname));
    if (i < 0) return null;
    const [f] = faults.splice(i, 1);
    return f;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/state") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      const state = makeState(true);
      if (alertTestPoll && alertTest.state !== "idle") {
        state.is_admin = alertTestPoll.is_admin;
        state.site.alert_test = alertTestPoll.alert_test;
      }
      res.end(JSON.stringify(state));
      return;
    }
    const histMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/history$/);
    if (histMatch) {
      const range = url.searchParams.get("range") || "24h";
      if (range.startsWith("up")) {
        if (availabilityOverride) return send(res, availabilityOverride.status, availabilityOverride.data);
        const count = parseInt(range.slice(2), 10);
        const step = count === 24 ? 3600 : 86400;
        return send(res, 200, { now: serverTs, utc_offset: 8, buckets: Array.from({ length: count }, (_, i) => {
          const stop = serverTs - (count - i - 1) * step;
          const down = i === 2 ? 380 : 0;
          return { start: stop - step, stop, down, up: step - down - (i === 0 ? step / 3 : 0), incidents: down ? 1 : 0 };
        }) });
      }
      if (range.startsWith("p") || range.startsWith("q")) {
        const window = ({p10m:[60,10],p30m:[60,30],p1h:[60,60],p6h:[180,120],p12h:[300,144],
          p24h:[600,144],p2d:[1200,144],p4d:[2400,144],p7d:[3600,168],p30d:[14400,180],p1y:[86400,365]})[range.replace(/^q/,"p")];
        if (!window || (range.startsWith("q") && window[0] > 600)) return send(res,400,{error:"bad_range"});
        if (latencyOverride && range.startsWith("p")) return send(res, 200, latencyOverride);
        const [step, count] = window;
        const node = allNodes(false).find(n => n.id === histMatch[1]);
        if (!node) return send(res,404,{error:"not_found"});
        const sparse = node.id === "de-02" && step === 60 && count === 60;
        const observed = sparse ? 4 : count;
        const end = Math.floor(serverTs/60)*60;
        const boundary = step >= 3600 ? Math.ceil((end+28800)/step)*step-28800 : end;
        const meta = { epoch:7, step, count, end, start:boundary-count*step };
        if (range.startsWith("q")) return send(res,200,{...meta, series:pingTargets
          .filter(t => t.enabled && t.carrier && node.pings?.some(p => p.target_id === t.id))
          .map(({carrier,id,protocol}) => {
            const sent = 3 * (observed - (carrier === 2 && observed > 4 ? 1 : 0));
            const lost = carrier === 3;
            return {carrier,target_id:id,protocol,complete:true, sent, answered:sent - (lost ? 3 : 0),
              p50:86+carrier*16, p95:carrier===3 ? 169.4 : 93+carrier*16, variation:1.5+carrier*0.6,
              ...(lost ? {last_loss:meta.start+step*3-1} : {})};
          })});
        return send(res, 200, { ...meta, series: pingTargets
          .filter(t => t.enabled && t.carrier && node.pings?.some(p => p.target_id === t.id))
          .map(({carrier,id,protocol}) => ({ carrier, target_id:id, protocol, points: Array.from({length: count}, (_,i) => {
            if (i === 2 && carrier === 3) return [i, 3, 0, null];
            const offset = node.id.endsWith("01") ? 0 : node.id.endsWith("03") ? 27 : 14;
            const ms = 86 + offset + carrier * 16 + Math.sin(i * 0.31) * 4 + Math.sin(i + carrier) * 2 + (i % 57 === 15 ? 15 : 0);
            return [i, 3, 3, ms];
          }).filter(([i]) => i < observed && (i !== 4 || carrier !== 2)) })) });
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      const data = buildHistory(decodeURIComponent(histMatch[1]), range.replace(/^m/, ""));
      if (range.startsWith("m")) data.pings = [];
      res.end(JSON.stringify(data));
      return;
    }
    if (url.pathname === "/api/login" && req.method === "POST") {
      if (factor) {
        void readBody(req).then(({ code }) => {
          if (code === "123456") isAdmin = true;
          send(res, isAdmin ? 200 : 401, isAdmin ? { ok: true } : { error: code ? "invalid_credentials" : "factor_required" });
        });
        return;
      }
      isAdmin = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === "/api/logout" && req.method === "POST") {
      isAdmin = false;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === "/api/admin/nodes/events" && req.method === "GET") {
      if (!isAdmin) return send(res, 401, { error: "auth_required" });
      const before = Number(url.searchParams.get("before")), kind = url.searchParams.get("kind");
      const rows = Array.from({ length: 14 }, (_,i) => {
        const [k, detail, reason] = [["network","mobile","timeout"],["resource","CPU","limit"],
          ["renewal","2027-01-01","3"],["presence","offline","lost"]][i % 4];
        const start = serverTs - (i+1)*3000;
        return { id: 14-i, kind: k, start, detail, reason, stop: i || recovered ? start+480 : 0,
          ...(k === "network" ? { consecutive:3, threshold:250, protocol:"tcp" } : {}),
          ...(k === "resource" ? { hold_sec:300, threshold:80, observed:94, threshold_override:true, hold_override:false } : {}),
          status: k === "renewal" ? 3 : i || recovered ? 1 : 0 };
      }).filter(e => (!kind || e.kind === kind) && (!before || e.id < before));
      return send(res, 200, { events: rows.slice(0,5), more: rows.length > 5 });
    }
    if (url.pathname === "/api/admin/security") {
      if (!isAdmin) return send(res, 401, { error:"unauthorized" });
      const current = { ref:1, device:"Browser · Linux", created:serverTs - 40, seen:serverTs, expires:serverTs+3600, current:true };
      if (req.method === "GET") return send(res, 200, {
        available:true, notify:notices, sessions:another ? [current, {...current,ref:2,current:false}] : [current],
        events:[{ts:serverTs,kind:"new_device",device:current.device}]
      });
      void readBody(req).then(({ action, password, code, enabled }) => {
        if (action === "verify") {
          if (password !== MOCK_PASSWORD || code !== "123456") return send(res,403,{error:"invalid_factor"});
          confirmed = true;
        } else if (!confirmed) return send(res,403,{error:"verify_required",factor:true});
        else if (action === "notify") notices = enabled;
        else if (action === "revoke" || action === "others") another = false;
        return send(res,200,{ok:true});
      });
      return;
    }
    if (url.pathname === "/api/admin/mfa") {
      if (!isAdmin) return send(res, 401, { error: "auth_required" });
      if (req.method === "GET") return send(res, 200, { supported: true, enabled: factor, remaining: factor ? 6 : 0 });
      void readBody(req).then(({ action, password, code }) => {
        if (action === "cancel") return send(res, 200, { ok: true });
        if ((action !== "enable" && password !== MOCK_PASSWORD) || (action !== "begin" && code !== "123456"))
          return send(res, 403, { error: "invalid_factor" });
        if (action === "begin" || action === "renew") return send(res, 200, {
          secret: action === "begin" ? "ABCDEFGH".repeat(4) : "",
          codes: Array.from({length:6}, (_,i) => String(i+1).repeat(32))
        });
        factor = action === "enable";
        return send(res, 200, { ok: true });
      });
      return;
    }
    if (url.pathname === "/api/admin/alerts/history" && req.method === "GET") {
      if (!isAdmin) return send(res, 401, { error: "unauthorized" });
      const fault = takeFault(req.method, url.pathname);
      return fault ? send(res, fault.status, { error: fault.code }) : send(res, 200, events);
    }
    const join = url.pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/enrollment$/);
    if (join && !isAdmin) return send(res, 401, { error: "unauthorized" });
    if (join && req.method === "GET") {
      const ref = grants.get(join[1]) || "";
      return send(res, 200, { ref, expires_in: ref ? 600 : 0 });
    }
    if (url.pathname.startsWith("/api/admin/") && req.method !== "GET") {
      void (async () => {
        const body = await readBody(req);
        requests.push({ method: req.method, path: url.pathname, body });
        const domain = url.pathname === "/api/admin/settings" ? "settings_revision" : "nodes_revision";
        if (body.if_revision !== undefined && body.if_revision !== site[domain]) {
          send(res, 409, { error: "config_changed" });
          return;
        }
        const bump = () => site[domain] === undefined ? undefined : ++site[domain];
        const fault = takeFault(req.method, url.pathname);
        if (fault) { send(res, fault.status, { error: fault.code }); return; }
        if (join) {
          const id = join[1];
          if (req.method === "POST") return send(res, 200, issue(id));
          if (!body.ref || grants.get(id) !== body.ref) return send(res, 409, { error: "enrollment_changed" });
          grants.delete(id);
          return send(res, 200, { ok: true });
        }
        const tokenRoute = url.pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/token$/);
        const nodeRoute = url.pathname.match(/^\/api\/admin\/nodes\/([^/]+)$/);

        const op = url.pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/operations$/);
        if (op) {
          const id = op[1];
          edits.set(id, { ...edits.get(id), mute_until: body.mute_until ?? 0,
            ...(body.archive != null ? { access_state:body.archive ? 3 : 1, hidden:true, online:false } : body.pause ? { access_state:1, online:false } : {}) });
          send(res, 200, { ok:true, revision:bump() });
          pushState();
          return;
        }
        if (url.pathname === "/api/admin/nodes/preview") {
          const n = buildNodes(tick, trafficScale, true, false, serverTs).find(v => v.id === body.id) || { pings:[], online:false };
          for (const key of ["id","name","public_remark","price","currency","expires_at","bill_cycle"])
            if (key in body) n[key] = body[key];
          n.group = body.public_labels ? body.group : "";
          n.tags = body.public_labels ? body.tags : [];
          return send(res, 200, { is_admin:false, server_ts:serverTs, site:{}, nodes:body.hidden ? [] : [n],
            ping_targets:pingTargets.filter(t => t.carrier).map(({id,carrier,name})=>({id,carrier,name})) });
        }
        if (url.pathname === "/api/admin/nodes/batch") {
          const nodes = allNodes(false);
          for (const id of body.ids) {
            const n = nodes.find(node => node.id === id);
            const tags = (n.tags ?? []).filter(tag => !body.remove_tags?.includes(tag));
            edits.set(id, { ...edits.get(id), group: body.group ?? n.group, tags: [...new Set([...tags, ...(body.add_tags ?? [])])] });
          }
          send(res, 200, { ok: true, revision: bump() });
          pushState();
          return;
        }
        if (url.pathname === "/api/admin/nodes" && req.method === "POST") {
          // Adding ("create") makes up an id when none is given and refuses one already in use
          const id = typeof body.id === "string" ? body.id : "";
          if (body.create && id && nodeExists(id)) { send(res, 409, { error: "id_taken" }); return; }
          if (body.create) {
            const made = id || (created.length === 0 ? "k7x2m9" : `k7x2m${created.length + 1}`);
            const node = { ...buildNodes(tick, trafficScale, false, true, serverTs)[0], id: made, region: "", region_name: "", online: false, cycle_used_bytes: 0 };
            delete node.last_seen;
            delete node.lat;
            delete node.lon;
            created.push(node);
            edits.set(made, Object.fromEntries(EDITABLE.filter((k) => k in body).map((k) => [NODE_FIELD[k] || k, body[k]])));
            send(res, 200, body.enroll ? issue(made) : { ok: true, id: made, token: "test-token" });
            pushState();
            return;
          }
          if (!nodeExists(id)) { send(res, 404, { error: "invalid_node" }); return; }
          edits.set(id, { ...(edits.get(id) || {}), ...Object.fromEntries(EDITABLE.filter((k) => k in body).map((k) => [NODE_FIELD[k] || k, body[k]])) });
          send(res, 200, { ok: true, id, revision: bump() });
          pushState();
          return;
        }
        // C5
        if (tokenRoute && req.method === "POST") {
          const id = decodeURIComponent(tokenRoute[1]);
          if (!nodeExists(id)) { send(res, 404, { error: "invalid_node" }); return; }
          send(res, 200, { ok: true, token: `reissued-${id}-${++tokenSeq}` });
          return;
        }
        if (nodeRoute && req.method === "DELETE") {
          removed.add(decodeURIComponent(nodeRoute[1]));
          send(res, 200, { ok: true });
          pushState();
          return;
        }
        if (url.pathname === "/api/admin/pings" && req.method === "POST") {
          if (!Array.isArray(body.targets)) { send(res, 400, { error: "missing_targets" }); return; }
          let next = Math.max(0, ...pingTargets.map((p) => p.id));
          pingTargets = body.targets.map(t => {
            const old = pingTargets.find(p => p.id === t.id);
            const target = { ...old, ...t };
            if (!old || old.protocol !== target.protocol || old.host !== target.host || old.port !== target.port)
              target.id = ++next;
            return target;
          });
          send(res, 200, { ok: true, revision: bump() });
          pushState();
          return;
        }
        // C4: a change of username or password must come with the current password, or nothing is saved
        if (url.pathname === "/api/admin/settings" && req.method === "POST") {
          if (("admin_username" in body || "new_password" in body) && body.current_password !== secrets.password) {
            send(res, 403, { error: "invalid_current_password" });
            return;
          }
          if (typeof body.site_title === "string" && body.site_title) site.title = body.site_title;
          if (typeof body.theme === "string") site.theme = body.theme;
          if (typeof body.globe_open === "boolean") site.globe_open = body.globe_open;
          if (Number.isInteger(body.traffic_warn_pct)) site.traffic_warn_pct = body.traffic_warn_pct;
          if (Array.isArray(body.renewal_days)) site.renewal_days = body.renewal_days;
          for (const [k, initial] of Object.entries(ALERT_DEFAULTS)) {
            if (typeof initial === "boolean" ? typeof body[k] === "boolean" : Number.isInteger(body[k])) site[k] = body[k];
          }
          for (const k of ["telegram_chat_id", "webhook_url"]) if (typeof body[k] === "string") site[k] = body[k];
          if (typeof body.telegram_bot_token === "string") secrets.telegramToken = body.telegram_bot_token;
          if (typeof body.webhook_secret === "string") secrets.webhookSecret = body.webhook_secret;
          if (typeof body.admin_username === "string") secrets.username = body.admin_username;
          if (typeof body.new_password === "string" && body.new_password) secrets.password = body.new_password;
          send(res, 200, { ok: true, revision: bump() });
          pushState();
          return;
        }
        // C6
        if (url.pathname === "/api/admin/alerts/test" && req.method === "POST") {
          const out = runAlertTest(body);
          send(res, out.status, out.error ? { error: out.error } : { ok: true });
          pushState();
          return;
        }
        send(res, 200, { ok: true, id: "new-node", token: "test-token" });
      })();
      return;
    }

    // Serve preloaded production bundle from web/dist/ with SPA fallback (zero dynamic path lookup)
    const entry = assets.get(url.pathname) || assets.get("/index.html");
    res.writeHead(200, { "Content-Type": entry.mime });
    res.end(entry.data);
  });

  server.on("upgrade", (req, socket) => {
    if (!req.url?.startsWith("/ws/live")) {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
    socket.write(encodeWsText(JSON.stringify(makeState(false))));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const pushTick = (nextScale = trafficScale) => {
    tick++;
    serverTs += 2;
    trafficScale = nextScale;
    pushState();
  };

  const setAdmin = (v) => { isAdmin = v; };

  const close = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });

  return {
    url: `http://127.0.0.1:${port}`,
    pushTick,
    setAdmin,
    close,
    /** Back to the state a fresh hub starts in: nodes, targets, settings, queued faults and the request log. */
    reset,
    /** Every admin write the hub has taken since the last reset: { method, path, body }. */
    requests,
    /** Answers the next request whose method and path match with `status` and { error: code }. */
    fault: (method, path, status, code) => { faults.push({ method, path, status, code }); },
    setEvents: (rows) => { events = rows; },
    recoverIncident: () => { recovered = true; },
    replaceEnrollment: (id) => issue(id),
    setLatency: (history) => { latencyOverride = history; },
    setAvailability: (data, status = 200) => { availabilityOverride = data && { data, status }; },
    setNode: (id, fields) => { edits.set(id, fields); },
    setSite: (fields) => { Object.assign(site, fields); },
    showOnly: (ids) => { subset = ids; },
    setAlertTestDelay: (ms) => { alertTestDelay = ms; },
    /** Simulate a lost result or an expired session while polling after an accepted test. */
    setAlertTestPoll: (reply) => { alertTestPoll = reply; }
  };
}
