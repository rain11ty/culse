import { test } from "node:test";
import assert from "node:assert/strict";
import { charts, timeGrid } from "../../src/performance.ts";

const sample = { ts: 3600, cpu: 20, cpu_max: 23, mem: 55, swap: 3, zram: 15, rx: null, tx: null };
test("UTC grid keeps empty bins, unsupported sensors and actual zeros distinct", () => {
  const { rows } = timeGrid({ range: "1h", now: 7200, step: 60, metrics: [
    {...sample, psi: [0, null, 2.5]}, {...sample, ts:3720, psi:[0.01,null,0]}
  ] });
  assert.equal(rows.length,60);
  const [cpu,,disk,psi] = charts(rows,"psi",[-1,-1,-1,-1]);
  assert.equal(cpu.list[2].summary,null);
  assert.ok(disk.empty);
  assert.equal(psi.list[0].dots.length,2);
  assert.equal(psi.list[0].values[0],0);
  assert.equal(psi.list[0].values[1],null);
  assert.equal(psi.list[1].summary,null);
  assert.equal(psi.fmt(0.01),"0.01%");
  assert.equal(psi.list[2].summary,1.25);
});

test("isolated steal rescales independently and network rates do not reuse disk data", () => {
  const rows=[{...sample,steal:2.5,rx:1024,disk:[1048576,0]}];
  const [cpu,,disk,net]=charts(rows,"net",[2,-1,-1,-1]);
  assert.equal(cpu.axis(4),"3.2%");
  assert.equal(net.unit,"KiB/s");
  assert.equal(disk.unit,"MiB/s");
  assert.equal(net.list[1].summary,null);
  assert.equal(disk.list[1].summary,0);
});
