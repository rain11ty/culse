import type { Carrier, HubState, NodeState, PingTarget, ProbeScope } from "./types";
import { DEFAULT_PROBE_INTERVAL_SEC, type LiveTrail, ringAt } from "./live";
import { hasLiveMetrics } from "./monitor";

export const TARGET_LIMIT = 32;
export const NODE_LIMIT = 8;
export const IFACE_LIMIT = 8;
export const toggle = <T>(arr: T[], item: T) => arr.includes(item) ? arr.filter(x => x !== item) : [...arr, item];

export function assigned(t: Pick<PingTarget, "scope" | "ids">, id: string) {
  const listed = t.ids?.includes(id) ?? false;
  return t.scope === "only" ? listed : t.scope === "exclude" ? !listed : true;
}

/** Unknown until the first report. Keep existing assignments editable when a
 * node goes offline, loses permission or falls back to an older agent. */
export function icmpBlocked(n: NodeState) {
  return (!n.net_v1 && !!n.agent_version) ||
    (n.online && !!n.pings?.some(p => p.error === "permission"));
}

export function probeIds(hub: HubState, node: NodeState | null) {
  return node?.probe_ids ?? hub.ping_targets.filter(t => assigned(t, node?.id ?? "")).map(t => t.id);
}

/** Roles are unique per node. Different regions may use different targets for the same carrier. */
export function capacity(targets: PingTarget[]) {
  const active = targets.filter(t => t.enabled !== false);
  const roles = active.flatMap(t => t.carrier ? [t.carrier] : []);
  if (active.length > NODE_LIMIT) return "limit";
  if (new Set(roles).size !== roles.length) return "duplicate";
  return "";
}

export function probeEditor(p?: PingTarget, icmp = false) {
  return {
    id: p?.id ?? 0, name: p?.name ?? "", host: p?.host ?? "",
    port: String(p?.port || 443), interval: String(p?.interval_sec ?? DEFAULT_PROBE_INTERVAL_SEC),
    scope: p?.scope ?? "only" as ProbeScope, ids: p?.ids ?? [],
    carrier: p?.carrier ?? 0 as Carrier,
    enabled: p?.enabled !== false, protocol: p?.protocol ?? (icmp ? "icmp" : "tcp")
  };
}
export type ProbeEditor = ReturnType<typeof probeEditor>;

export function endpoint(t: PingTarget) {
  const host = t.host ?? "";
  return t.protocol === "icmp" ? host : (host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host) + ":" + t.port;
}

export function matchesTarget(t: PingTarget, query: string) {
  return [t.name, endpoint(t), t.protocol === "icmp" ? "ICMP Ping" : "TCPing"]
    .some(v => v.toLowerCase().includes(query.trim().toLowerCase()));
}

export function median(values: number[]) {
  const sorted = values.filter(v => Number.isFinite(v) && v >= 0).sort((a,b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[i] + sorted[sorted.length - i - 1]) / 2 : null;
}

export function trend(nodes: NodeState[], t: PingTarget, trail: LiveTrail) {
  if (t.enabled === false) return null;
  const samples = nodes.flatMap(n => {
    if (!hasLiveMetrics(n) || !assigned(t, n.id)) return [];
    const sample = n.pings.find(p => p.target_id === t.id);
    if (!sample || sample.error) return [];
    const last = sample.ok && Number.isFinite(sample.rtt_ms) && sample.rtt_ms >= 0
      ? sample.rtt_ms : -1;
    return [{ last, buf: trail.nodes.get(n.id)?.ping.get(t.id)?.buf }];
  });
  if (!samples.length) return null;
  const losses: number[] = [];
  const points = Array.from({ length: 24 }, (_, i) => {
    const slot = samples.flatMap(({ last, buf }) => i === 23 ? [last] :
      buf && buf.len >= 24 - i ? [ringAt(buf, buf.len + i - 24)] : []);
    // A seeded minute can have a successful last RTT and still have lost packets.
    const partial = i === 23 && samples.some(({ buf }) => buf && buf.len > 0 && ringAt(buf, buf.len - 1) < 0);
    if (partial || slot.some(v => v < 0)) losses.push(i);
    return median(slot);
  });
  return { count: samples.filter(p => p.last >= 0).length, latest: points[23], points, losses };
}

export function trace(points: (number | null)[]) {
  const good = points.filter((v): v is number => v != null && Number.isFinite(v));
  if (!good.length) return "";
  const high = Math.max(...good), low = Math.min(...good);
  const center = (low + high) / 2, height = Math.max(32, high - low);
  let drawing = false;
  return points.map((v, i) => {
    if (v == null || !Number.isFinite(v)) { drawing = false; return ""; }
    const prefix = drawing ? "L" : "M";
    drawing = true;
    return prefix + (1 + i * 98 / Math.max(1, points.length - 1)).toFixed(1) + "," +
      (13 - (v - center) * 22 / height).toFixed(1);
  }).join("");
}
