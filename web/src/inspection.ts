import type { HistoryRange, LatencyHistory, LatencyRange } from "./types";

export const metricRanges: HistoryRange[] = ["1h", "24h", "7d", "30d", "1y"];
// Legacy hubs used floor(span / 360) with a minimum width of one minute.
export const metricStep = (range: HistoryRange) =>
  ({"1h":60,"24h":240,"7d":1680,"30d":7200,"1y":87840})[range];

export function rangeForEvent(at: number, now: number): HistoryRange {
  const age = now - at;
  return age < 3600 ? "1h" : age < 86400 ? "24h" : age < 7*86400 ? "7d" : age < 30*86400 ? "30d" : "1y";
}
export function eventTime(query: string, now: number) {
  const raw = new URLSearchParams(query).get("at");
  if (!raw || !/^\d{1,11}$/.test(raw)) return null;
  const at = Number(raw);
  return at > 0 && at <= now ? at : null;
}
export function preferred<T extends LatencyRange>(value: string | null, allowed: T[], fallback: T) {
  return allowed.find(r => r === value) ?? fallback;
}

/** Return only the bin that actually contains the cursor. Gaps stay blank. */
export function metricAt(ts: number[], at: number, step: number, end: number) {
  if (!Number.isFinite(at) || at >= end || !ts.length || at < ts[0]) return -1;
  let lo = 0, hi = ts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= at) lo = mid;
    else hi = mid;
  }
  return at < ts[lo]+step ? lo : -1;
}
export function latencyAt(data: LatencyHistory | undefined, at: number | null) {
  if (!data || at == null || at < data.start || at >= (data.end ?? Infinity)) return -1;
  const index = Math.floor((at-data.start)/data.step);
  return index >= 0 && index < data.count ? index : -1;
}

export interface Comparison { carrier: number; peers: string[] }

/** Slot numbers in the combined chart identify VPSs. Never average different
 * targets or shift time bins to make two historical series look aligned. */
export function sameLine(windows: LatencyHistory[], carrier: number): LatencyHistory | null {
  const base = windows[0], first = base?.series.find(r => r.carrier === carrier);
  if (!first?.target_id || !first.protocol || base.epoch == null || windows.length < 2 || windows.length > 3) return null;
  const start = Math.max(...windows.map(w => w.start));
  const ends = windows.map(w => w.end ?? w.start + w.count*w.step);
  let end = Math.min(...ends);
  if (base.step <= 0) return null;
  // A partial last bin is comparable only when all cutoffs match. Its
  // aggregate cannot be split, even if one of the series has no point there.
  if (ends.some(stop => stop !== end)) end -= (end-start) % base.step;
  if (end <= start) return null;
  const count = Math.ceil((end-start)/base.step);
  const series: LatencyHistory["series"] = [];
  for (const w of windows) {
    const offset = (start-w.start)/base.step;
    const row = w.series.find(r => r.carrier === carrier);
    if (w.epoch !== base.epoch || w.step !== base.step || !Number.isInteger(offset) ||
        row?.target_id !== first.target_id || row.protocol !== first.protocol) return null;
    const points: LatencyHistory["series"][number]["points"] = [];
    for (const [i, sent, ok, mean] of row.points) {
      const j = i-offset;
      if (j < 0 || j >= count) continue;
      points.push([j,sent,ok,mean]);
    }
    series.push({ ...row, carrier: (series.length+1) as 1|2|3, points });
  }
  return { ...base, start, end, count, series };
}

/** Export only numeric fields for the visible time buckets. Empty slots are
 * distinct from a sampled timeout. Never interpolate labels, IDs or addresses. */
export function latencyCSV(data: LatencyHistory, first = 0, last = data.count - 1) {
  const rows = ["start_unix_s,end_unix_s,carrier,sent,answered,lost,mean_ms"];
  const safe = (v: number | null) => v !== null && Number.isFinite(v) && v >= 0 ? v : "";
  for (const line of data.series) {
    const byIndex = new Map(line.points.map(point => [point[0], point]));
    for (let i = Math.max(0,first); i <= Math.min(last,data.count-1); ++i) {
      const start = data.start + i*data.step;
      const stop = Math.min(start + data.step, data.end ?? Infinity);
      if (stop <= start) continue;
      const p = byIndex.get(i);
      const nums = p ? [p[1],p[2],p[1]-p[2],p[2] ? p[3] : null] : [null,null,null,null];
      rows.push([start,stop,line.carrier,...nums].map(safe).join(","));
    }
  }
  return rows.join("\r\n") + "\r\n";
}
