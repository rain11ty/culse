import assert from "node:assert/strict";
import { test } from "node:test";
import {
  availability, bucketTone, latencyAxis, latencyLevels, latencyPath, latencyRanges, latencySeries, loss, lossSpans, spanReading, percent, yAt
} from "../../src/history.ts";
import { beijingDay, nodeGroups, renewalWindow, summarizeCosts, trafficPair } from "../../src/overview.ts";

const part = (up, down, incidents = 0) => ({ start: 0, stop: 3600, up, down, incidents });
const history = (points, count = 6) => latencySeries({
  series: [{ carrier: 2, points }], start: 0, step: 60, count
});

test("coverage uses the full window but availability only counts known seconds", () => {
  const a = availability([{ ...part(3000, 600), continued: true }, part(2400, 0), part(0, 0)]);
  assert.equal(a.incidents, 0);
  assert.equal(a.continued, true);
  assert.equal(a.known, 6000);
  assert.equal(a.unknown, 4800);
  assert.equal(a.rate, 90);
  assert.equal(a.coverage, 6000 / 10800 * 100);
  assert.equal(availability([part(0, 0)]).rate, null);
  assert.equal(availability([]).coverage, 0);
  assert.equal(percent(null), "—");
  assert.equal(percent(100), "100%");
  assert.equal(percent(99.9999), ">99.99%");
});

test("availability strips distinguish partial outages from missing data", () => {
  assert.equal(bucketTone(part(0,0)), "unknown hatched");
  assert.equal(bucketTone(part(100,0)), "ok hatched");
  assert.equal(bucketTone(part(3550,50)), "partial");
  assert.equal(bucketTone(part(3420,180)), "bad");
  assert.equal(bucketTone(part(100,30)), "bad hatched");
  assert.equal(availability([part(3300,300,2), part(0,0)]).incidents, 2);
});

test("each carrier averages successful samples by count, excluding missing slots from loss", () => {
  const [a,b,c] = history([[0, 2, 1, 55], [1, 3, 3, 15], [3, 1, 0, null]]);
  assert.equal(a.enabled, false);
  assert.equal(c.enabled, false);
  assert.equal(loss(a.total), null);
  assert.equal(b.enabled, true);
  assert.deepEqual(b.total, { sent: 6, answered: 4, ms: 25 });
  assert.equal(loss(b.total), 200 / 6);
  assert.deepEqual(b.points[2], { sent: 0, answered: 0, ms: null });
  assert.equal(loss(b.points[3]), 100);
  assert.equal(b.points[3].ms, null);
});

test("bands merge adjacent lossy buckets across visible lanes and never count gaps as loss", () => {
  const a = history([[0,2,0,null], [1,3,2,50], [3,2,2,10], [5,3,2,30]])[1];
  const b = history([[2,4,3,100], [4,1,1,20]])[1];
  assert.deepEqual(lossSpans([a,b]), [{first:0,last:2}, {first:5,last:5}]);
  assert.deepEqual(lossSpans([a]), [{first:0,last:1}, {first:5,last:5}]);
  assert.deepEqual(lossSpans([b]), [{first:2,last:2}]);
  assert.deepEqual(lossSpans(history([[1,2,2,0]])), []);
  assert.deepEqual(lossSpans([]), []);
});

test("the selected loss span weights replies, preserving timeouts and missing data", () => {
  const r = history([[0,2,0,null], [1,4,3,50], [2,1,1,10], [4,1,1,50]])[1];
  const read = (first,last) => spanReading(r.points,{first,last});
  assert.deepEqual(read(0,3), {sent:7, answered:4, ms:40});
  assert.deepEqual(read(0,0), {sent:2, answered:0, ms:null});
  assert.deepEqual(read(3,3), {sent:0, answered:0, ms:null});
});

test("loss and missing measurements both break a polyline, zero RTT is a real sample", () => {
  const { points } = history([[0,1,1,0], [1,1,1,1], [2,1,0,null], [3,1,1,3], [5,1,1,5000]])[1];
  const axis = latencyAxis(points);
  assert.equal(axis[0], 0);
  assert.ok(axis.at(-1) >= 5000);
  const path = latencyPath(points, axis);
  assert.equal(path.replace(/[^ML]/g, ""), "MLMM");
  assert.doesNotMatch(path, /NaN|Infinity/);
  assert.equal(latencyPath([], latencyAxis([])), "");
});

const readings = values => values.map(ms => ({ ms, sent: 1, answered: ms === null ? 0 : 1 }));

test("a few high latencies share a labelled upper scale without flattening the body", () => {
  const points = readings([...Array.from({ length: 55 }, (_, i) => 152 + i % 17),
    205, 228, 680, 1196, 1231, null]);
  const saved = structuredClone(points);
  const axis = latencyAxis(points);
  assert.equal(axis.length, 4);
  assert.ok(axis[0] <= 152 && axis[2] >= 228 && axis[2] < 680 && axis[3] >= 1231);
  assert.equal(yAt(300, axis), 28);
  assert.ok(yAt(152, axis) - yAt(228, axis) > 16);
  assert.ok(yAt(680, axis) > yAt(1196, axis) && yAt(1196, axis) > yAt(1231, axis));
  assert.equal(yAt(axis[0], axis), 94);
  assert.equal(yAt(axis[3], axis), 6);
  const full = latencyAxis(points, true);
  assert.equal(full.length, 3);
  assert.ok(full[2] >= 1231);
  assert.equal(yAt(full[1], full), 50);
  assert.deepEqual(points, saved);
});

test("stable latency stays on the same zero-based 50 ms grid, even without answers", () => {
  for (const values of [[], [null], [0], [128.9, 150.8], [299, 300]]) {
    const axis = latencyAxis(readings(values));
    assert.deepEqual(latencyLevels(axis), [0, 50, 100, 150, 200, 250, 300]);
    assert.equal(yAt(0, axis), 94);
    assert.equal(yAt(150, axis), 50);
    assert.equal(yAt(300, axis), 6);
  }
});

test("headroom expands in steps and compression starts at 600 ms without clipping", () => {
  for (const [peak, top] of [[300.1,350],[400,400],[450.1,500],[599.9,600],[600,600],
    [610,650],[1000,1000],[1000.1,1100],[1231,1300],[5000,5000]]) {
    const ps = readings([140, null, peak]);
    for (const linear of [true, false]) {
      const axis = latencyAxis(ps, linear);
      const levels = latencyLevels(axis);
      assert.equal(axis.at(-1), top);
      if (peak >= 600 && !linear) assert.deepEqual(levels, [0,100,200,300,top]);
      else assert.equal(axis.length, 3);
      assert.ok(levels.every((v,i) => !i || yAt(v,axis) < yAt(levels[i-1],axis)));
      assert.ok(yAt(peak,axis) >= 6);
      assert.equal(yAt(top,axis), 6);
    }
  }
});

test("a sustained slow lane uses the same scale as a short spike", () => {
  for (const minutes of [1,35,36,37,45,60]) {
    const points = readings(Array.from({length:180}, (_,i) =>
      i < minutes ? 610 : i < 60 ? 160 : i < 120 ? 210 : 190));
    const axis = latencyAxis(points);
    assert.deepEqual(latencyLevels(axis), [0,100,200,300,650]);
    assert.ok(yAt(190,axis) > yAt(210,axis));
    assert.ok(yAt(610,axis) < yAt(300,axis));
  }
});

test("the smooth path visits every reading without overshooting or crossing gaps", () => {
  const points = readings([160,170,225,225,189,1231,160,160,null,180,190,null,205]);
  const axis = latencyAxis(points);
  const segments = latencyPath(points, axis).match(/[MLC][^MLC]+/g);
  assert.equal(segments.map(s => s[0]).join(""), "MCCCCCCCMLM");
  let lastY;
  points.forEach(({ms}, i) => {
    if (ms === null) { lastY = undefined; return; }
    const part = segments.shift(), coords = part.slice(1).trim().split(/[ ,]+/).map(Number);
    assert.equal(coords.at(-2), +(1000 * i / (points.length-1)).toFixed(2));
    const y = +yAt(ms, axis).toFixed(2);
    assert.equal(coords.at(-1), y);
    if (part[0] === "C") {
      const [,a,,b] = coords;
      assert.ok(lastY <= y ? lastY <= a && a <= b && b <= y : lastY >= a && a >= b && b >= y);
    }
    lastY = y;
  });
  assert.equal(segments.length, 0);
});

test("the yearly window is bounded and bad or repeated bins cannot inflate averages", () => {
  assert.deepEqual(latencyRanges, ["10m","30m","1h","6h","12h","24h","2d","4d","7d","30d","1y"]);
  const s = history([[365,4,2,30], [365,1,1,89], [366,1,1,70], [-1,1,1,3], [0,1,2,3],
    [1,1,1,NaN], [2,1,1,null], [3,1,1,-1]], 366)[1];
  assert.deepEqual(s.total, { sent: 4, answered: 2, ms: 30 });
  assert.deepEqual(history([], 367), []);
  assert.deepEqual(history([], 0), []);
});

const at = Date.parse("2026-12-23T08:00:00Z") / 1000;
const cad = { price: 45, currency: "CAD", bill_cycle: "year" };
const yuan = { price: 24, currency: "CNY", bill_cycle: "quarter" };

test("the overview converts prices once and spreads only unexpired recurring charges", () => {
  const fx = { CAD: 7.1692 / 1.5345, USD: 7.1692 / 1.069 };
  const list = [cad, { price: 5, currency: "USD", bill_cycle: "month" },
    { ...cad, price: 28, bill_cycle: "once" }, {}, { ...cad, price: 0 }];
  const summary = summarizeCosts(list, at, fx);
  assert.equal(summary.priced, 3);
  assert.equal(summary.total.toFixed(2), "374.59");
  assert.equal(summary.monthly.toFixed(2), "51.05");
  assert.equal(summarizeCosts([cad], at, fx).total.toFixed(2), "210.24");
  assert.equal(summarizeCosts([cad], at, fx).monthly.toFixed(2), "17.52");
  assert.equal(summarizeCosts(list, at, { CAD: 7.1782 / 1.5431, USD: 7.1782 / 1.0707 }).total.toFixed(2), "373.10");
});

test("no misleading partial totals without a quote, still allow CNY amounts", () => {
  const x = summarizeCosts([yuan, cad], at);
  assert.equal(x.total, null);
  assert.equal(x.monthly, null);
  assert.equal(summarizeCosts([yuan], at).monthly, 8);
  assert.equal(summarizeCosts([yuan, { ...cad, expires_at: "2026-12-22" }], at).monthly, 8);
  assert.equal(summarizeCosts([{ ...yuan, expires_at: "2026-12-23" }], at).monthly, 8);
  assert.equal(summarizeCosts([], at).total, null);
  assert.equal(beijingDay(Date.parse("2026-12-31T16:00:00Z") / 1000), "2027-01-01");
});

test("today sums both directions of all measured nodes even after disconnect and marks gaps", () => {
  const list = [[12.5,18], [1.5,3], [6,4]].map(([rx, tx]) => ({
    today_tx_bytes: tx * 2 ** 30, today_rx_bytes: rx * 2 ** 30,
    billing_mode: "inbound", cycle_rx_bytes: 91, online: false
  }));
  const pair = trafficPair([...list, {}], "today");
  assert.deepEqual(pair, { tx: 25 * 2 ** 30, rx: 20 * 2 ** 30, total: 45 * 2 ** 30, count: 3, partial: false });
  assert.equal(trafficPair([{}], "today").total, null);
  assert.equal(trafficPair([{today_tx_bytes:0, today_rx_bytes:0}], "today").total, 0);
  assert.equal(trafficPair([{...list[0], today_incomplete:true}], "today").partial, true);
  assert.deepEqual(nodeGroups([{group:"VPS"}, {group:"vps"}, {}]), ["VPS"]);
});

test("time coverage is independent of attempts, losses and missing bins", async () => {
  const { observed } = await import("../../src/history.ts");
  const line = history([[0,2,1,10],[1,1,0,null],[3,9,9,12]], 4)[1];
  assert.deepEqual(observed(line.points), { bins:4, missing:1, coverage:75 });
  assert.equal(line.total.sent, 12);
  assert.equal(line.total.answered, 10);
  assert.deepEqual(observed(line.points, {first:1,last:2}), { bins:2, missing:1, coverage:50 });
  assert.deepEqual(observed(line.points, {first:1,last:1}), { bins:1, missing:0, coverage:100 });
});

test("30-day renewal estimate counts due dates in UTC+8 and marks incomplete amounts", () => {
  const start = Date.parse("2027-01-31T16:00:00Z") / 1000;
  const monthly = {price:10,currency:"CAD",bill_cycle:"month",expires_at:"2027-02-01"};
  const rows = [monthly, {...monthly,bill_cycle:"once"}, {...monthly,expires_at:"2027-02-31"},
    {...monthly,access_state:3}, {...monthly,expires_at:"2027-03-03"}, {...monthly,expires_at:"2027-01-31"},
    {...monthly,expires_at:"2027-03-02",currency:"CNY",bill_cycle:"year"}];
  const result = renewalWindow(rows,start,{CAD:4.5});
  assert.deepEqual(result.rows.map(r => r.due),["2027-02-01","2027-03-01","2027-03-02"]);
  assert.equal(result.total,100);
  const absent = renewalWindow([...rows,{...monthly,price:0,bill_cycle:"year"}],start);
  assert.equal(absent.missing,3);
  assert.equal(absent.total,null);
  assert.equal(renewalWindow([],start).total,null);
});
