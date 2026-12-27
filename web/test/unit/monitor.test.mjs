import assert from "node:assert/strict";
import { test } from "node:test";
import { cyclePct } from "../../src/format.ts";
import { compareExpiry, compareQuota, diskPercent, hasLiveMetrics, matchesFilter, trafficBudget } from "../../src/monitor.ts";

const GiB = 1024 ** 3;
const node = (used, quota = 100) => ({ online: true, reset_day: 21, cycle_quota_gb: quota, cycle_used_bytes: used * GiB });
const utc = (iso) => Date.parse(iso + "Z") / 1000;

test("only fresh metrics are live, with old hubs still supported", () => {
  const n = node(0);
  assert.ok(hasLiveMetrics(n));
  for (const age of [0, 9]) assert.ok(hasLiveMetrics({ ...n, metric_age_sec: age }));
  for (const age of [null, -1, 10, 60]) {
    const stale = { ...n, metric_age_sec: age };
    assert.ok(!hasLiveMetrics(stale));
    assert.ok(!matchesFilter(stale, "offline", 85));
  }
  const off = { ...n, online: false, metric_age_sec: 0 };
  assert.ok(!hasLiveMetrics(off));
  assert.ok(matchesFilter(off, "offline", 85));
});

test("quota order and warning use exact, uncapped ratios, with unmetered nodes last", () => {
  const list = [node(300, 0), node(0), node(84.99), node(85), node(120), { ...node(2, 1), online: false }];
  assert.deepEqual([...list].sort(compareQuota), [...list].reverse());
  assert.deepEqual(list.map(n => matchesFilter(n, "warning", 85)), [false, false, false, true, true, true]);
  assert.ok(!matchesFilter(list[5], "warning", 0));
  assert.equal(cyclePct(84.99 * GiB, 100), 84);
  assert.equal(cyclePct(85 * GiB, 100), 85);
});

test("stale and offline disks keep the last measurement while missing samples stay blank", () => {
  const disk = { online: true, disk_pct: 46, disk_total_gb: 100 };
  assert.equal(diskPercent({ ...disk, metric_age_sec: 10 }), 46);
  assert.equal(diskPercent({ ...disk, online: false }), 46);
  assert.equal(diskPercent({ ...disk, metric_age_sec: null }), null);
  assert.equal(diskPercent({ ...disk, disk_pct: 0 }), 0);
  assert.equal(diskPercent({ ...disk, disk_pct: 0, disk_total_gb: 0 }), null);
  assert.equal(diskPercent({ online: false }), null);
});

test("expiry keeps expired nodes, includes day 14 and sorts unknown dates last", () => {
  const now = Date.UTC(2026, 11, 22, 16);
  const date = (offset) => ({ expires_at: new Date(Date.UTC(2026, 11, 23 + offset)).toISOString().slice(0, 10) });
  const list = [date(-1), date(0), date(14), date(15), {}, { expires_at: "2026-02-29" }];
  assert.deepEqual(list.map(n => matchesFilter(n, "expiring", 85, now)), [true, true, true, false, false, false]);
  assert.deepEqual([list[4], list[3], list[0], list[1], list[2], list[5]].sort((a, b) => compareExpiry(a, b, now)), list);
});

test("remaining is based on the billed counter and daily allowance on fractional UTC days", () => {
  const now = utc("2026-12-19T12:00");
  assert.deepEqual(trafficBudget({ ...node(40), cycle_mode: "outbound", cycle_rx_bytes: 200 * GiB }, now), {
    remaining: 60 * GiB, daily: 40 * GiB, seconds: 129600, reset: utc("2026-12-21T00:00")
  });
  assert.equal(trafficBudget(node(0, 0), now), null);
  assert.equal(trafficBudget(node(150), now).daily, 0);
  assert.equal(trafficBudget(node(150), now).remaining, 0);
  assert.equal(trafficBudget(node(60), now + 43200).daily, 40 * GiB);
  assert.equal(trafficBudget(node(60), now + 43201).daily, null);
});

test("reset is the next boundary across a year change and a leap day", () => {
  const n = { ...node(0), reset_day: 1 };
  assert.equal(trafficBudget(n, utc("2026-12-31T23:59:59")).seconds, 1);
  assert.equal(trafficBudget(n, utc("2027-01-01T00:00")).seconds, 31 * 86400);
  assert.equal(trafficBudget(n, utc("2028-02-01T00:00")).seconds, 29 * 86400);
  assert.equal(trafficBudget({ ...n, reset_day: 29 }, utc("2028-02-29T10:00")).reset, utc("2028-03-01T00:00"));
});

test("agent edition uses negotiated features, never version numbers or address availability", async () => {
  const { agentIdentity } = await import("../../src/node-options.ts");
  const fresh = { online: false, net_v1: false };
  assert.deepEqual(agentIdentity(fresh), { seen: false, edition: "unknown" });
  for (const known of [{online:true}, {last_seen:1}, {total_rx_bytes:12}, {agent_version:"0.2.0"}])
    assert.ok(agentIdentity({ ...fresh, ...known }).seen);
  assert.equal(agentIdentity({ ...fresh, online:true, agent_version:"0.2.0" }).edition, "legacy");
  assert.equal(agentIdentity({ ...fresh, net_v1:true, agent_version:"0.2.0" }).edition, "extended");
  assert.equal(agentIdentity({ online:true, agent_version:"0.2.0" }).edition, "unknown");
});
