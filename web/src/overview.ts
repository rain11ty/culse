import type { BillCycle, FxRates, NodeState } from "./types";

const months: Record<BillCycle, number> = { month: 1, quarter: 3, halfyear: 6, year: 12, "2year": 24, "3year": 36, once: 0 };

export function beijingDay(sec: number): string {
  return new Date((sec + 28800) * 1000).toISOString().slice(0, 10);
}

/** A listed price contributes once. Monthly spend only includes active recurring
 * contracts. Never silently skip a foreign currency when the quote is missing. */
export function summarizeCosts(nodes: NodeState[], now: number, fx?: FxRates) {
  let total = 0, monthly = 0, priced = 0, foreign = false, recurring = 0;
  let totalKnown = true, monthlyKnown = true;
  const today = beijingDay(now);
  for (const n of nodes) {
    if (!n.price || !Number.isFinite(n.price) || n.price < 0 || !n.currency) continue;
    ++priced;
    const rate = n.currency === "CNY" ? 1 : fx?.[n.currency];
    foreign ||= n.currency !== "CNY";
    const term = months[n.bill_cycle];
    const active = !!term && (!n.expires_at || n.expires_at >= today);
    if (!rate || !Number.isFinite(rate) || rate < 0) {
      totalKnown = false;
      if (active) monthlyKnown = false;
      continue;
    }
    total += n.price * rate;
    if (active) { ++recurring; monthly += n.price * rate / term; }
  }
  return { priced, foreign, total: priced && totalKnown ? total : null,
    monthly: recurring && monthlyKnown ? monthly : null };
}

/** Next 30 calendar dates in UTC+8, including today. Estimate scheduled renewals from
 * listed prices, not automatic date extension or actual payment activity. */
export function renewalWindow(nodes: NodeState[], now: number, fx?: FxRates) {
  const today = beijingDay(now), end = beijingDay(now + 30*86400);
  const rows: { node: NodeState; due: string; value: number | null }[] = [];
  for (const node of nodes) {
    const due = node.expires_at;
    if (node.access_state === 3 || !due || !months[node.bill_cycle] || due < today || due >= end) continue;
    const date = new Date(due + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== due) continue;
    const { total:value } = summarizeCosts([node], now, fx);
    rows.push({node,due,value});
    if (node.bill_cycle === "month") {
      // A short month can produce a second renewal inside a 30-day window.
      const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth()+2, 0));
      next.setUTCDate(Math.min(date.getUTCDate(),next.getUTCDate()));
      const again = next.toISOString().slice(0,10);
      if (again < end) rows.push({node,due:again,value});
    }
  }
  rows.sort((a,b) => a.due < b.due ? -1 : a.due > b.due ? 1 : 0);
  const missing = rows.filter(r => r.value === null).length;
  return { rows, missing, total:missing || !rows.length ? null : rows.reduce((sum,r) => sum + r.value!,0) };
}

export function trafficPair(nodes: NodeState[], period: "today" | "cycle" | "total") {
  let tx = 0, rx = 0, count = 0, partial = false;
  for (const node of nodes) {
    const up = node[`${period}_tx_bytes`], down = node[`${period}_rx_bytes`];
    partial ||= period === "today" && !!node.today_incomplete;
    if (up == null || down == null || !Number.isFinite(up + down) || up < 0 || down < 0) continue;
    ++count;
    tx += up;
    rx += down;
  }
  return { tx, rx, count, partial, total: count ? tx + rx : null };
}

export function nodeGroups(nodes: NodeState[]): string[] {
  const found = new Map<string, string>();
  for (const n of nodes) if (n.group && !found.has(n.group.toLowerCase())) found.set(n.group.toLowerCase(), n.group);
  return [...found.values()].sort((a, b) => a.localeCompare(b));
}
