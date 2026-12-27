/** Pure helpers of the back-office forms: byte limits, number parsing, change detection. No DOM, no JSX. */
import type { BillCycle, BillingMode, Currency, NodeState, SiteState } from "./types";

/** The hub keeps text in fixed buffers of bytes (UTF-8): each limit is its buffer's size minus the terminating NUL. */
export const LIMITS = {
  nodeName: 63,
  remark: 127,
  targetName: 47,
  host: 127,
  siteTitle: 63,
  chatId: 63,
  webhookUrl: 255,
  secret: 127,
  mmdbUrl: 511
} as const;

/** The largest traffic quota the hub takes, in GiB. */
export const QUOTA_MAX_GIB = 1048576;

const enc = new TextEncoder();

/** Length of a string in UTF-8 bytes. */
export const utf8Len = (s: string): number => enc.encode(s).length;

/** The longest prefix of `s` that fits in `max` UTF-8 bytes and never ends in the middle of a character. */
export function clipBytes(s: string, max: number): string {
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > max) break;
    bytes += n;
    end += ch.length;
  }
  return end === s.length ? s : s.slice(0, end);
}

type InputEv = Event & { currentTarget: HTMLInputElement };

/**
 * Props for a text input whose value may be at most `max` UTF-8 bytes: what is typed or pasted beyond
 * that is cut off at once. Text being composed (an IME) is left alone until the composition ends.
 */
export function limited(set: (v: string) => void, max: number) {
  const apply = (el: HTMLInputElement) => {
    const v = clipBytes(el.value, max);
    if (v !== el.value) el.value = v;
    set(v);
  };
  return {
    onInput: (e: InputEv) => {
      if ((e as unknown as InputEvent).isComposing) set(e.currentTarget.value);
      else apply(e.currentTarget);
    },
    onCompositionEnd: (e: Event & { currentTarget: HTMLInputElement }) => apply(e.currentTarget)
  };
}

/** A single POSIX shell argument, including literal single quotes. */
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** The remote agent cannot use an SSH tunnel on the operator's computer. */
export function installHost(raw: string): string {
  const host = raw.trim();
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?$/i.test(host)) return "";
  try {
    const url = new URL("https://" + host);
    const name = url.hostname;
    if (name.length > LIMITS.host || url.port === "0") return "";
    if (name.startsWith("[")) {
      if (name === "[::1]" || name === "[::]" || name.startsWith("[::ffff:")) return "";
    } else {
      if (/(^|\.)localhost$|^(127|0)\./.test(name)) return "";
      if (name.split(".").some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return "";
    }
    return url.host;
  } catch { return ""; }
}

export const validNodeId = (id: string) => /^[A-Za-z0-9_.-]{1,31}$/.test(id) && id !== "." && id !== "..";

export function parsePrice(raw: string): number | null {
  const value = parseOptNonNeg(raw);
  return value !== null && value <= 1_000_000_000 ? value : null;
}

/** Parses an optional non-negative decimal string; empty yields 0, invalid yields null. */
export function parseOptNonNeg(raw: string): number | null {
  const s = raw.trim();
  if (s === "") return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Parses an integer inside [min, max]; null when empty or outside. */
export function parseIntRange(raw: string, min: number, max: number): number | null {
  const s = raw.trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** Admin-only fields absent on older hubs keep new alerts off. */
export function alertNumbersOf(site: SiteState) {
  return {
    offline_grace_sec: String(site.offline_grace_sec ?? 90),
    traffic_warn_pct: String(site.traffic_warn_pct ?? 85),
    daily_warn_gib: String(site.daily_warn_gib ?? 0),
    expiry_warn_days: String(site.expiry_warn_days ?? 7),
    cpu_warn_pct: String(site.cpu_warn_pct ?? 0),
    ram_warn_pct: String(site.ram_warn_pct ?? 0),
    disk_warn_pct: String(site.disk_warn_pct ?? 0),
    rx_warn_mbps: String(site.rx_warn_mbps ?? 0),
    tx_warn_mbps: String(site.tx_warn_mbps ?? 0),
    resource_hold_sec: String(site.resource_hold_sec ?? 300),
    report_hour: String(site.report_hour ?? 9),
    report_utc_offset: String(site.report_utc_offset ?? 8)
  };
}

/** Share validation, dirty checks and the numeric part of the settings payload. */
export function parseAlertNumbers(f: ReturnType<typeof alertNumbersOf>) {
  return {
    offline_grace_sec: parseIntRange(f.offline_grace_sec, 0, 86400),
    traffic_warn_pct: parseIntRange(f.traffic_warn_pct, 0, 100),
    daily_warn_gib: parseIntRange(f.daily_warn_gib, 0, 1_000_000),
    expiry_warn_days: parseIntRange(f.expiry_warn_days, 0, 365),
    cpu_warn_pct: parseIntRange(f.cpu_warn_pct, 0, 100),
    ram_warn_pct: parseIntRange(f.ram_warn_pct, 0, 100),
    disk_warn_pct: parseIntRange(f.disk_warn_pct, 0, 100),
    rx_warn_mbps: parseIntRange(f.rx_warn_mbps, 0, 1_000_000),
    tx_warn_mbps: parseIntRange(f.tx_warn_mbps, 0, 1_000_000),
    resource_hold_sec: parseIntRange(f.resource_hold_sec, 1, 86400),
    report_hour: parseIntRange(f.report_hour, 0, 23),
    report_utc_offset: parseIntRange(f.report_utc_offset, -12, 14)
  };
}

export type QuotaUnit = "GiB" | "TiB" | "GB" | "TB";
export const isDecimal = (unit: QuotaUnit) => unit === "GB" || unit === "TB";

/** Wire writes store whole GB or GiB. All ratios and old readers use binary GiB. */
export function quotaAmount(raw: string, unit: QuotaUnit): number | null {
  const n = parseOptNonNeg(raw);
  if (n === null) return null;
  const value = n * (unit === "TB" ? 1000 : unit === "TiB" ? 1024 : 1);
  const rounded = Math.round(value);
  if (isDecimal(unit) && Math.abs(value - rounded) > 1e-7) return null;
  return rounded <= QUOTA_MAX_GIB ? rounded : null;
}

export function quotaGib(raw: string, unit: QuotaUnit): number | null {
  const n = quotaAmount(raw, unit);
  return n !== null && isDecimal(unit) ? n * 1e9 / 2**30 : n;
}

/** True when two flat records hold the same values (compared with Object.is, key by key). */
export function sameValues(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]));
}

/** A number written the way the form shows it, so "4.50" and "4.5" count as one value; anything else stays as typed. */
export function normNum(raw: string): string | number {
  const s = raw.trim();
  if (s === "") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : s;
}

/** What the editor's inputs hold, as typed. */
export interface NodeFields {
  id: string; name: string; priority: string; hidden: boolean; pubRemark: string; privRemark: string;
  price: string; currency: Currency; cycle: BillCycle; expires: string; autoRenew: boolean;
  quota: string; quotaUnit: QuotaUnit; fullAlert: boolean; resetDay: string; mode: BillingMode;
}

/** The inputs of a node as the saved node fills them (or a new node's defaults). */
export function fieldsOf(node: NodeState | null): NodeFields {
  const gib = node?.cycle_quota_gb ?? 0, decimal = node?.quota_decimal;
  const q = decimal ? Math.round(gib * 2**30 / 1e9) : gib;
  const base = decimal ? 1000 : 1024, large = q >= base && q % base === 0;
  return {
    id: node?.id ?? "",
    name: node?.name ?? "",
    priority: node?.priority ? String(node.priority) : "",
    hidden: node?.hidden ?? false,
    pubRemark: node?.public_remark ?? "",
    privRemark: node?.private_remark ?? "",
    price: node?.price ? String(node.price) : "",
    currency: node?.currency ?? "USD",
    cycle: node?.bill_cycle ?? "month",
    expires: node?.expires_at ?? "",
    autoRenew: node?.auto_renew ?? true,
    quota: q ? String(large ? q / base : q) : "",
    quotaUnit: decimal ? large ? "TB" : "GB" : large ? "TiB" : "GiB",
    fullAlert: !!node?.full_alert,
    resetDay: String(node?.reset_day ?? 1),
    mode: node?.cycle_mode ?? "both"
  };
}

/** What would be saved, in a form where equal things compare equal ("4.50" and "4.5", a blank name and the ID). */
export function snapshotOf(f: NodeFields): Record<string, unknown> {
  return {
    name: f.name.trim() || f.id.trim(),
    priority: normNum(f.priority),
    hidden: f.hidden,
    pubRemark: f.pubRemark.trim(),
    privRemark: f.privRemark.trim(),
    price: normNum(f.price),
    currency: f.currency,
    cycle: f.cycle,
    expires: f.expires,
    autoRenew: f.autoRenew,
    quota: quotaGib(f.quota, f.quotaUnit) ?? `${f.quota}${f.quotaUnit}`,
    decimal: isDecimal(f.quotaUnit),
    fullAlert: f.fullAlert,
    resetDay: normNum(f.resetDay),
    mode: f.mode
  };
}

/* ----------------------------------------------------------- calendar cursor */

export type Ymd = { y: number; m: number; d: number };

/** `base` moved by whole days; Date does the month and year arithmetic. */
export const addDays = ({ y, m, d }: Ymd, n: number): Ymd => {
  const t = new Date(y, m, d + n);
  return { y: t.getFullYear(), m: t.getMonth(), d: t.getDate() };
};

/** `base` moved by whole months; the day is clamped to the length of the month it lands in. */
export const addMonths = ({ y, m, d }: Ymd, n: number): Ymd => {
  const last = new Date(y, m + n + 1, 0);
  return { y: last.getFullYear(), m: last.getMonth(), d: Math.min(d, last.getDate()) };
};

/** The cursor a key moves to, or null when the key is not a calendar key. Weeks run Monday to Sunday. */
export function calendarKey(cur: Ymd, key: string): Ymd | null {
  switch (key) {
    case "ArrowLeft": return addDays(cur, -1);
    case "ArrowRight": return addDays(cur, 1);
    case "ArrowUp": return addDays(cur, -7);
    case "ArrowDown": return addDays(cur, 7);
    case "PageUp": return addMonths(cur, -1);
    case "PageDown": return addMonths(cur, 1);
    case "Home": return addDays(cur, -((new Date(cur.y, cur.m, cur.d).getDay() + 6) % 7));
    case "End": return addDays(cur, 6 - ((new Date(cur.y, cur.m, cur.d).getDay() + 6) % 7));
    default: return null;
  }
}

/* ------------------------------------------------------------------- search */

/** Whether a node matches what was typed in the node list's search box (name, id, region, either address). */
export const nodeMatches = (n: { name: string; id: string; region?: string | null; ip4?: string | null; ip6?: string | null; group?: string; tags?: string[] }, raw: string): boolean => {
  const q = raw.trim().toLowerCase();
  return q === "" || [n.name, n.id, n.region, n.ip4, n.ip6, n.group, ...(n.tags ?? [])].some((v) => (v || "").toLowerCase().includes(q));
};
