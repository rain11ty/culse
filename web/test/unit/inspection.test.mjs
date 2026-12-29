import assert from "node:assert/strict";
import { test } from "node:test";
import { eventTime, latencyAt, latencyCSV, metricAt, metricRanges, preferred, rangeForEvent, sameLine } from "../../src/inspection.ts";

const windowOf = (start, carrier = 2) => ({
  epoch: 24, start, end:start+180, step:60, count:3,
  series:[{ carrier, target_id:130, protocol:"icmp", points:[[0,2,1,50],[1,1,0,null],[2,1,1,40]] }]
});

test("inspection matches the containing bin only and never bridges missing intervals", () => {
  const ts = [60,120,300];
  for (const [t,i] of [[0,-1],[60,0],[119,0],[120,1],[179,1],[180,-1],[275,-1],[300,2],[329,2],[330,-1]])
    assert.equal(metricAt(ts,t,60,330),i);
  const w = windowOf(60);
  for (const [t,i] of [[0,-1],[119,0],[120,1],[239,2],[240,-1]]) assert.equal(latencyAt(w,t),i);
});

test("comparison intersects exact windows and preserves gaps and losses", () => {
  const a = windowOf(60), b = windowOf(120);
  const c = sameLine([a,b],2);
  assert.equal(c.start,120);
  assert.equal(c.count,2);
  assert.deepEqual(c.series[0].points, [[0,1,0,null],[1,1,1,40]]);
  assert.deepEqual(c.series[1].points, [[0,2,1,50],[1,1,0,null]]);
  assert.equal(a.series[0].carrier,2);
  for (const other of [windowOf(61),windowOf(300),windowOf(60,1),{...b,step:120},{...b,epoch:17},
    {...b,series:[{...b.series[0],protocol:"tcp"}]}, {...b,series:[{...b.series[0],target_id:42}]}])
    assert.equal(sameLine([a,other],2),null);
  assert.equal(sameLine([a,b,a,b],2),null);
});

test("different cutoffs drop only the partially shared trailing bin, even when sparse", () => {
  const a = {...windowOf(0), step:3600, end:7800};
  const b = {...windowOf(0), step:3600, end:7860};
  const c = sameLine([a,b],2);
  assert.equal(c?.end,7200);
  assert.equal(c.count,2);
  assert.deepEqual(c.series[0].points,a.series[0].points.slice(0,2));
  assert.deepEqual(c.series[1].points,b.series[0].points.slice(0,2));
  assert.equal(sameLine([a,a],2).count,3);
  b.series[0].points.pop();
  assert.equal(sameLine([b,a],2).end,7200);
  assert.equal(sameLine([{...a,end:60},{...b,end:120}],2),null);
});

test("event time overrides only valid saved ranges", () => {
  assert.equal(eventTime("?at=900",901),900);
  for (const t of ["-1","1e3","999999999999","902","3.5","0",""]) assert.equal(eventTime("?at="+t,901),null);
  assert.equal(rangeForEvent(900,901),"1h");
  assert.equal(rangeForEvent(5,86409),"7d");
  assert.equal(preferred("7d",metricRanges,"24h"),"7d");
  assert.equal(preferred("6h",metricRanges,"24h"),"24h");
});

test("CSV exports just the selected numeric observations and distinguishes gaps from timeouts", () => {
  const w = windowOf(60);
  const row = w.series[0];
  row.name = "=private";
  row.points.pop();
  w.end = 230;
  const rows = latencyCSV(w).trimEnd().split("\r\n");
  assert.deepEqual(rows.slice(1),["60,120,2,2,1,1,50","120,180,2,1,0,1,","180,230,2,,,,"]);
  assert.equal(latencyCSV(w,1,1),rows[0]+"\r\n"+rows[2]+"\r\n");
  row.points[0][3] = "=1+1";
  assert.doesNotMatch(latencyCSV(w),/private|[=+@]/);
});
