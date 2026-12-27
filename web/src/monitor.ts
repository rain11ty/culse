import type { NodeState } from "./types";
import { daysLeft } from "./format";

export const EXPIRY_SOON_DAYS = 14;
export const FILTERS = ["all", "offline", "warning", "expiring"] as const;
export type NodeFilter = typeof FILTERS[number];

const GiB = 1024 ** 3;
const DAY = 86400;

// Older hubs omit the age. null means this session has yet to send a metric.
export function hasLiveMetrics(n: NodeState): boolean {
  return n.online && (n.metric_age_sec === undefined ||
    (n.metric_age_sec !== null && n.metric_age_sec >= 0 && n.metric_age_sec < 10));
}

// A previous disk sample is useful while stale or offline. Missing readings
// and a connection still waiting for its first sample must not look like 0%.
export function diskPercent(n: NodeState): number | null {
  if (n.online && n.metric_age_sec === null) return null;
  return n.disk_pct != null && (n.disk_total_gb || n.disk_pct) ? n.disk_pct : null;
}

function fraction(n: NodeState): number {
  return n.cycle_quota_gb > 0 ? n.cycle_used_bytes / (n.cycle_quota_gb * GiB) : -1;
}

export function compareQuota(a: NodeState, b: NodeState): number {
  return fraction(b) - fraction(a);
}

export function compareExpiry(a: NodeState, b: NodeState, now = Date.now()): number {
  const left = daysLeft(a.expires_at, now), right = daysLeft(b.expires_at, now);
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  return left - right;
}

export function matchesFilter(n: NodeState, filter: NodeFilter, warnPct: number, now = Date.now()): boolean {
  if (filter === "offline") return !n.online;
  if (filter === "warning") return warnPct > 0 && fraction(n) >= warnPct / 100;
  if (filter === "expiring") {
    const days = daysLeft(n.expires_at, now);
    return days !== null && days <= EXPIRY_SOON_DAYS;
  }
  return true;
}

export function nextReset(n: NodeState, now: number) {
  const day = Number.isInteger(n.reset_day) && n.reset_day >= 1 && n.reset_day <= 28 ? n.reset_day : 1;
  const date = new Date(now * 1000);
  const month = date.getUTCMonth() + Number(date.getUTCDate() >= day);
  return Date.UTC(date.getUTCFullYear(), month, day) / 1000;
}

/** Match the UTC monthly boundary used by the hub, independently of the report timezone. */
export function trafficBudget(n: NodeState, now: number) {
  if (!(n.cycle_quota_gb > 0) || !Number.isFinite(now) || !Number.isFinite(n.cycle_used_bytes)) return null;
  const reset = nextReset(n, now);
  const seconds = reset - now;
  const remaining = Math.max(0, n.cycle_quota_gb * GiB - n.cycle_used_bytes);
  const daily = seconds >= DAY ? remaining / (seconds / DAY) : null;
  return { remaining, daily, seconds, reset };
}
