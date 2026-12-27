import { capacity, icmpBlocked, IFACE_LIMIT, probeIds } from "./probes";
import { parseIntRange } from "./form";
import { hasLiveMetrics } from "./monitor";
import type { BillingMode, HubState, NodeState, OverrideKey, Overrides } from "./types";

export const resourceKeys: OverrideKey[] = [
  "cpu_warn_pct", "ram_warn_pct", "disk_warn_pct", "rx_warn_mbps", "tx_warn_mbps", "resource_hold_sec"
];
export type ResourceInput = Partial<Record<OverrideKey, string>>;

export function parseOverrides(fields: ResourceInput) {
  const overrides: Overrides = {};
  for (const key of resourceKeys) {
    const text = fields[key]?.trim();
    if (!text) continue;
    const hold = key === "resource_hold_sec";
    const value = parseIntRange(text, hold ? 1 : 0, hold ? 86400 : key.endsWith("pct") ? 100 : 1000000);
    if (value === null) return null;
    overrides[key] = value;
  }
  return overrides;
}

export const normalized = (s: string) => s.replace(/[A-Z]/g, letter => letter.toLowerCase());
export function uniqueLabels(items: string[]) {
  const seen = new Set<string>();
  return items.filter(word => {
    const k = normalized(word);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export const parseTags = (s: string) => uniqueLabels(s.trim().split(/[,，、\s]+/));
const invalid = (s: string, limit: number) => Array.from(s).length > limit || /[,\x00-\x1f\x7f]/.test(s);
export const badGroup = (group: string) => invalid(group.trim(), 16);
export const badTags = (tags: string[]) => tags.length > 6 || tags.some(t => invalid(t, 12));

export function billed(mode: BillingMode, rx: number, tx: number) {
  return mode === "inbound" ? rx : mode === "outbound" ? tx : mode === "max" ? Math.max(rx, tx) : rx + tx;
}

export function optionsOf(hub: HubState, node: NodeState | null) {
  const fields: ResourceInput = {};
  for (const k of resourceKeys) if (node?.overrides?.[k] != null) fields[k] = String(node.overrides[k]);
  return {
    group: node?.group ?? "", tags: (node?.tags ?? []).join(" "), expose: !!node?.public_labels,
    manual: !!node?.interfaces?.length, ifaces: node?.interfaces ?? [], consent: false,
    probes: probeIds(hub, node), custom: !!Object.keys(fields).length, fields
  };
}
export type NodeOptions = ReturnType<typeof optionsOf>;

export function sameSet<T>(a: T[], b: T[]) {
  return a.length === b.length && a.every(k => b.includes(k));
}

export function optionsPayload(v: NodeOptions) {
  return {
    group: v.group.trim(), tags: parseTags(v.tags), public_labels: v.expose,
    interfaces: v.manual ? [...v.ifaces].sort() : [],
    overrides: v.custom ? parseOverrides(v.fields) : {},
    probe_ids: [...v.probes].sort((a,b) => a-b)
  };
}

export function interfaceInfo(n: NodeState | null) {
  const raw = n?.available_interfaces ?? [];
  const excluded = raw.filter(s => s.startsWith("!")).map(s => s.slice(1));
  const choices = raw.map(s => s.replace(/^!/, ""));
  return { excluded, choices, ready: !!(n?.net_v1 && hasLiveMetrics(n) && choices.length) };
}

export function optionsError(v: NodeOptions, hub: HubState, n: NodeState | null, base: NodeOptions) {
  const payload = optionsPayload(v);
  if (badGroup(payload.group)) return "badGroup";
  if (badTags(payload.tags)) return "badTags";
  if (!payload.overrides) return "badRule";
  const { ready, choices, excluded } = interfaceInfo(n);
  if (v.manual && (!base.manual || !sameSet(base.ifaces, v.ifaces))) {
    if (!ready || !v.ifaces.length || v.ifaces.length > IFACE_LIMIT || v.ifaces.some(s => !choices.includes(s))) return "badInterface";
    if (v.ifaces.length > 1 && v.ifaces.some(s => excluded.includes(s))) return "dependent";
    if (v.ifaces.length > 1 && !v.consent) return "confirmSum";
  }
  const selected = hub.ping_targets.filter(t => v.probes.includes(t.id));
  if (selected.length !== v.probes.length) return "changed";
  if (n && icmpBlocked(n) && selected.some(t => t.protocol === "icmp" && t.enabled !== false &&
    !base.probes.includes(t.id))) return "icmpBlocked";
  return capacity(selected);
}

export function previewLabels(nodes: NodeState[], group: string | undefined, add: string[], remove: string[]) {
  const removed = new Set(remove.map(normalized));
  return nodes.map(n => {
    const before = n.tags ?? [];
    const tags = uniqueLabels([...before.filter(t => !removed.has(normalized(t))), ...add]);
    const next = group ?? n.group ?? "";
    return {
      node: n, group: next, tags, invalid: badGroup(next) || badTags(tags),
      changed: next !== (n.group ?? "") || tags.join(",") !== before.join(",")
    };
  });
}

/** The protocol handshake, not a shared semantic version string, identifies extensions. */
export function agentIdentity(n: NodeState) {
  const seen = !!(n.online || n.last_seen || n.agent_version || n.net_v1 || n.ip4 || n.ip6 ||
    n.total_rx_bytes || n.total_tx_bytes || n.metric_age_sec != null || n.processes != null || n.disk_read_bps != null);
  const edition = n.net_v1 ? "extended" : n.agent_version && n.net_v1 === false ? "legacy" : "unknown";
  return { seen, edition } as const;
}
