import assert from "node:assert/strict";
import { test } from "node:test";
import {
  badGroup, badTags, billed, interfaceInfo, optionsError, optionsOf, optionsPayload,
  parseOverrides, parseTags, previewLabels
} from "../../src/node-options.ts";
import {
  assigned, capacity, endpoint, matchesTarget, median, probeEditor, probeIds, trace, trend
} from "../../src/probes.ts";
import { nextReminder, offsetsOf, reminderIssue, reminderPayload, remindersOf } from "../../src/reminders.ts";

const hub = { ping_targets: [
  { id: 1, scope: "all", carrier: 1 },
  { id: 2, scope: "only", ids: ["east"] },
  { id: 3, scope: "exclude", ids: ["east"] }
] };
const node = { id: "east", net_v1: true, online: true, metric_age_sec: 0,
  available_interfaces: ["eth0","enp2s0","!br0"], group:"Asia", tags:["SG","Test"] };

test("probe scopes also resolve for future nodes, explicit empty assignments remain empty", () => {
  assert.deepEqual(probeIds(hub,node), [1,2]);
  assert.deepEqual(probeIds(hub,null), [1,3]);
  assert.deepEqual(probeIds(hub,{ ...node, probe_ids: [] }), []);
  assert.equal(assigned(hub.ping_targets[2],"east"), false);
  assert.equal(assigned(hub.ping_targets[1],"west"), false);
  assert.equal(probeEditor().interval, "30");
  assert.equal(probeEditor(undefined, true).interval, "30");
  assert.equal(probeEditor({ ...hub.ping_targets[0], interval_sec: 60 }).interval, "60");
  assert.equal(probeEditor().scope, "only");
  assert.equal(probeEditor(undefined,true).protocol, "icmp");
});

test("at most eight active targets per node and one active target per carrier", () => {
  const eight = Array.from({length:8}, (_,i) => ({id:i+1}));
  assert.equal(capacity(eight), "");
  assert.equal(capacity([...eight, {enabled:false}]), "");
  assert.equal(capacity([...eight, {}]), "limit");
  assert.equal(capacity([{carrier:1},{carrier:1}]), "duplicate");
  assert.equal(capacity([{carrier:1},{carrier:1,enabled:false}]), "");
});

test("endpoint and protocol filters support IPv6 with no port for ICMP", () => {
  const target = { protocol:"tcp", host:"2001:db8::2", port:443, name:"West" };
  assert.equal(endpoint(target), "[2001:db8::2]:443");
  const ping = { ...target, protocol:"icmp" };
  assert.equal(endpoint(ping), ping.host);
  assert.equal(matchesTarget(ping, " icMP "), true);
  assert.equal(matchesTarget(ping, "443"), false);
  assert.equal(matchesTarget(target, "west"), true);
});

test("overview trends include only current successful measurements from assigned nodes", () => {
  const ping = (id, ms, other={}) => ({ ...node, id, pings:[{target_id:1,ok:true,rtt_ms:ms}], ...other });
  const rows = [ping("a",0),ping("b",30),ping("c",90,{metric_age_sec:10}),ping("d",80),
    ping("e",60,{pings:[{target_id:1,ok:false}]}),ping("f",31,{online:false})];
  const tr = trend(rows, {id:1,scope:"exclude",ids:["d"]}, {nodes:new Map()});
  assert.equal(tr.latest, 15);
  assert.equal(tr.count, 2);
  assert.equal(tr.points.length, 24);
  const records = new Map([["a", { ping: new Map([[1, { buf: { buf: new Float64Array([-1,0]), len:2, cap:2, head:0 } }]]) }]]);
  const recent = trend([rows[0]], {id:1}, {nodes:records});
  assert.deepEqual(recent.losses, [22]);
  // After a hub restart the last minute can contain a loss and a successful last RTT.
  records.get("a").ping.get(1).buf.buf[1] = -1;
  assert.deepEqual(trend([rows[0]], {id:1}, {nodes:records}).losses, [22,23]);
  assert.equal(trend([ping("a",0,{pings:[{target_id:1,ok:false,error:"dns"}]})],
    {id:1}, {nodes:records}), null);
  assert.deepEqual(tr.losses, [23]);
  const outage = trend([rows[4]], {id:1}, {nodes:new Map()});
  assert.equal(outage.latest, null);
  assert.deepEqual(outage.losses, [23]);
  assert.equal(median([-1, NaN, 45, 12, 16]), 16);
  assert.equal(median([-1, NaN]), null);
  assert.equal(trace([0, 3, null, 2]).replace(/[^ML]/g, ""), "MLM");
});

test("batch label previews are immutable, bounded by Unicode characters, and de-duplicate ASCII", () => {
  assert.deepEqual(parseTags("HK hk，线路、A, 低价"), ["HK","线路","A","低价"]);
  assert.equal(badGroup("台".repeat(16)), false);
  assert.equal(badGroup("台".repeat(17)), true);
  assert.equal(badTags(["🚀".repeat(12)]), false);
  assert.equal(badTags(["🚀".repeat(13)]), true);
  assert.equal(badTags(Array.from({length:7},(_,i)=>String(i))), true);
  const [result] = previewLabels([node], "", ["sg","Production"], ["test"]);
  assert.equal(result.group, "");
  assert.equal(result.changed, true);
  assert.deepEqual(result.tags, ["SG","Production"]);
  assert.deepEqual(node.tags, ["SG","Test"]);
  assert.equal(previewLabels([node],undefined,["sg"],[])[0].changed, false);
});

test("interface changes require a current listing, explicit consent and independent links", () => {
  const base = optionsOf(hub,node);
  const issue = (change, n = node) => optionsError({...base, manual:true,...change},hub,n,base);
  assert.deepEqual(interfaceInfo(node), {choices:["eth0","enp2s0","br0"],excluded:["br0"],ready:true});
  assert.equal(issue({ifaces:["eth0"]}), "");
  assert.equal(issue({ifaces:["eth0"]}, {...node, net_v1:false}), "badInterface");
  assert.equal(issue({ifaces:["eth0"]}, {...node, online:false}), "badInterface");
  assert.equal(issue({ifaces:["unknown"]}), "badInterface");
  assert.equal(issue({ifaces:["eth0","enp2s0"]}), "confirmSum");
  assert.equal(issue({ifaces:["br0","eth0"],consent:true}), "dependent");
  assert.equal(issue({ifaces:["eth0","enp2s0"],consent:true}), "");
  assert.equal(issue({manual:false,probes:[2,77]}), "changed");
  assert.deepEqual(optionsPayload({...base,ifaces:["eth0"]}).interfaces, []);
});

test("empty overrides inherit, zero switches off a threshold and hold time stays positive", () => {
  assert.deepEqual(parseOverrides({cpu_warn_pct:"  ",rx_warn_mbps:"0",disk_warn_pct:"95"}),
    {rx_warn_mbps:0,disk_warn_pct:95});
  assert.equal(parseOverrides({resource_hold_sec:"0"}), null);
  assert.equal(parseOverrides({cpu_warn_pct:"101"}), null);
  assert.equal(parseOverrides({ram_warn_pct:"7.5"}), null);
  const base = optionsOf(hub,{...node,overrides:{cpu_warn_pct:0}});
  assert.equal(base.custom,true);
  assert.deepEqual(optionsPayload(base).overrides,{cpu_warn_pct:0});
  assert.deepEqual(optionsPayload({...base,custom:false}).overrides,{});
});

test("billing previews never rewrite direction counters", () => {
  assert.deepEqual(["inbound","outbound","max","both"].map(m => billed(m,14,20)), [14,20,20,34]);
});

test("editing another rule leaves disabled and legacy single reminders untouched", () => {
  for (const d of [0,3,14]) {
    const site = {expiry_warn_days:d};
    const values = remindersOf(site);
    assert.equal(values.renewal,d!==0);
    assert.deepEqual(offsetsOf(values),d ? [d] : [7,3,1]);
    assert.deepEqual(reminderPayload({...values, network:true},site),
      {network_enabled:true,network_count:3,network_ms:250,network_mask:7});
  }
});

test("renewals allow day zero plus one distinct custom day and validate all ranges", () => {
  const values = remindersOf({renewal_days:[1,3,7,0]});
  assert.deepEqual(offsetsOf({...values,custom:"14"}), [14,7,3,1,0]);
  for (const custom of ["1","0","366","-1","2.5"]) assert.equal(reminderIssue({...values,custom}),"badDays");
  assert.equal(reminderIssue({...values,network:true,mask:0}),"badMask");
  assert.equal(reminderIssue({...values,ms:"0",count:"2",hour:"0"}),"");
  assert.equal(reminderIssue({...values,ms:"5001"}),"badMs");
  assert.equal(reminderIssue({...values,count:"11"}),"badCount");
  assert.equal(reminderIssue({...values,hour:"24"}),"badHour");
  assert.deepEqual(reminderPayload({...values,renewal:false},{renewal_days:[1,3,7,0]}).renewal_days,[]);
});

test("next reminder uses Beijing time, skips one-off purchases and works without prices", () => {
  const n = { expires_at:"2027-01-01", bill_cycle:"year" };
  const now = Date.parse("2026-12-29T01:00:00Z") / 1000;
  const rule = remindersOf({renewal_days:[7,3,1,0]});
  assert.deepEqual(nextReminder([{}, {...n,bill_cycle:"once",expires_at:"2026-12-30"}, n],now,rule),
    {node:n,when:now+2*86400,offset:1});
  assert.equal(nextReminder([n],now+2*86400,rule).offset,0);
  assert.equal(nextReminder([n],now+3*86400,rule),null);
});

test("known unsupported agents cannot gain ICMP assignments but keep existing ones", () => {
  const legacy = { ...node, net_v1:false, agent_version:"0.2.0", probe_ids:[] };
  const state = { ping_targets:[{ id: 2, enabled:true, protocol:"icmp" }] };
  const form = optionsOf(state, legacy);
  assert.equal(optionsError({ ...form, probes:[2] }, state, legacy, form), "icmpBlocked");
  const assigned = { ...form, probes:[2] };
  assert.equal(optionsError(assigned, state, legacy, assigned), "");
  const current = { ...legacy, net_v1:true, pings:[{ error:"permission" }] };
  assert.equal(optionsError(assigned, state, current, form), "icmpBlocked");
  assert.equal(optionsError(assigned, state, { ...current, pings:[] }, form), "");
});
