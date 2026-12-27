import { parseIntRange } from "./form";
import type { SiteState, NodeState } from "./types";

export const commonOffsets = [7, 3, 1, 0];
const order = (xs: number[]) => xs.sort((a,b) => b - a);
export function remindersOf(site: SiteState) {
  const offsets = site.renewal_days ?? (site.expiry_warn_days === 0 ? [] : [site.expiry_warn_days ?? 7]);
  const custom = offsets.find(d => !commonOffsets.includes(d));
  return {
    network: site.network_enabled ?? false,
    count: String(site.network_count ?? 3), ms: String(site.network_ms ?? 250), mask: site.network_mask ?? 7,
    renewal: !!offsets.length, hour: String(site.renewal_hour ?? 9),
    days: order((offsets.length ? offsets : [7,3,1]).filter(d => d !== custom)),
    custom: custom == null ? "" : String(custom)
  };
}
export type Reminders = ReturnType<typeof remindersOf>;

export function offsetsOf(r: Reminders): number[] | null {
  if (!r.custom.trim()) return order([...r.days]);
  const extra = parseIntRange(r.custom, 1, 365);
  return extra === null || r.days.includes(extra) ? null : order([...r.days, extra]);
}

export function reminderIssue(r: Reminders) {
  if (parseIntRange(r.count, 2, 10) === null) return "badCount";
  if (parseIntRange(r.ms, 0, 5000) === null) return "badMs";
  if (r.network && !r.mask) return "badMask";
  const days = offsetsOf(r);
  if (!days || days.length > 5 || (r.renewal && !days.length)) return "badDays";
  if (parseIntRange(r.hour, 0, 23) === null) return "badHour";
  return "";
}

/** Omit an unchanged legacy reminder. Saving another rule must not switch it to an exact-day plan. */
export function reminderPayload(r: Reminders, site: SiteState) {
  const base = remindersOf(site);
  const offsets = r.renewal ? offsetsOf(r) ?? [] : [];
  const changed = r.renewal !== base.renewal || r.hour !== base.hour ||
    (r.renewal && String(offsets) !== String(offsetsOf(base)));
  return {
    network_enabled: r.network, network_count: Number(r.count), network_ms: Number(r.ms), network_mask: r.mask || 7,
    ...(changed ? { renewal_days: offsets, renewal_hour: Number(r.hour) } : {})
  };
}

export function nextReminder(nodes: NodeState[], now: number, r: Reminders) {
  const hour = parseIntRange(r.hour, 0, 23);
  const days = offsetsOf(r);
  if (!days || hour === null) return null;
  let next: { node: NodeState; when: number; offset: number } | null = null;
  for (const n of nodes) {
    if (!n.expires_at || n.bill_cycle === "once") continue;
    const expiry = Date.parse(n.expires_at + "T00:00:00Z") / 1000;
    if (!Number.isFinite(expiry)) continue;
    for (const offset of days) {
      const when = expiry + (hour - 8) * 3600 - offset * 86400;
      if (when > now && (!next || next.when > when)) next = { node: n, when, offset };
    }
  }
  return next;
}
