import type { AvailabilityBucket, LatencyHistory, LatencyRange } from "./types";

export const latencyRanges: LatencyRange[] = ["10m", "30m", "1h", "6h", "12h", "24h", "2d", "4d", "7d", "30d", "1y"];

export function availability(buckets: AvailabilityBucket[]) {
  let up = 0, down = 0, incidents = 0, span = 0;
  for (const v of buckets) {
    up += v.up;
    down += v.down;
    incidents += v.incidents;
    span += v.stop - v.start;
  }
  const known = up + down;
  return {
    up, down, incidents, known, unknown: Math.max(0, span - known),
    rate: known ? up / known * 100 : null,
    coverage: span ? known / span * 100 : 0,
    continued: !!buckets[0]?.continued
  };
}

export const percent = (n: number | null) => n === null ? "—"
  : n === 100 ? "100%" : n > 99.99 ? ">99.99%" : n.toFixed(2) + "%";

export function bucketTone(v: AvailabilityBucket) {
  const a = availability([v]);
  const tone = !a.known ? "unknown" : !a.down ? "ok" :
    a.down >= 3600 || a.down / a.known >= 0.05 ? "bad" : "partial";
  return tone + (a.unknown ? " hatched" : "");
}

export interface Reading {
  sent: number;
  answered: number;
  ms: number | null;
}
export const loss = (v: Reading) => v.sent ? (v.sent - v.answered) * 100 / v.sent : null;

export interface LossSpan { first: number; last: number }

/** Inclusive buckets. Adjacent failures on visible lanes share one interval on the time axis. */
export function lossSpans(lines: { points: Reading[] }[]): LossSpan[] {
  const spans: LossSpan[] = [];
  const count = lines[0]?.points.length ?? 0;
  for (let i = 0; i < count; i++) {
    if (!lines.some(r => r.points[i].sent > r.points[i].answered)) continue;
    const previous = spans.at(-1);
    if (previous && previous.last === i - 1) previous.last = i;
    else spans.push({ first: i, last: i });
  }
  return spans;
}

/** Count the replies, not the buckets, when averaging a selected interval. */
export function spanReading(points: Reading[], span?: LossSpan): Reading {
  let sent = 0, answered = 0, sum = 0;
  const last = span?.last ?? points.length - 1;
  for (let i = span?.first ?? 0; i <= last; i++) {
    const v = points[i];
    sent += v.sent;
    answered += v.answered;
    if (v.ms !== null) sum += v.ms * v.answered;
  }
  return { sent, answered, ms: answered ? sum / answered : null };
}

/** A slot with only timeouts is observed. A gap is not a loss. Projecting today's
 * interval onto older configurations would invent an expected number of packets. */
export function observed(points: Reading[], span?: LossSpan) {
  const first = span?.first ?? 0, last = span?.last ?? points.length - 1;
  const bins = last - first + 1;
  let missing = 0;
  for (let i = first; i <= last; i++) if (!points[i].sent) ++missing;
  return { bins, missing, coverage: bins ? 100 * (bins - missing) / bins : 0 };
}

export function latencySeries(h: LatencyHistory) {
  if (!Array.isArray(h.series) || !Number.isInteger(h.count) || h.count <= 0 || h.count > 366 ||
      !Number.isFinite(h.start) || !Number.isFinite(h.step) || h.step <= 0) return [];
  return [1, 2, 3].map((carrier) => {
    const line = h.series.find(s => s.carrier === carrier);
    const points: Reading[] = Array.from({ length: h.count }, () => ({ sent: 0, answered: 0, ms: null }));
    for (const [i, n, good, avg] of line?.points ?? []) {
      if (!Number.isInteger(i) || i < 0 || i >= h.count || points[i].sent ||
          !Number.isSafeInteger(n) || !Number.isSafeInteger(good) || n <= 0 || good < 0 || good > n ||
          (good && (avg === null || !Number.isFinite(avg) || avg < 0))) continue;
      points[i] = { sent: n, answered: good, ms: good ? avg : null };
    }
    return { carrier, points, enabled: !!line, total: spanReading(points) };
  });
}

/** Keep isolated peaks in view without drawing negative milliseconds. */
export function latencyAxis(points: Reading[]) {
  const values = points.flatMap(v => v.ms === null ? [] : [v.ms]);
  if (!values.length) return [0, 50, 100];
  const lo = Math.min(...values), hi = Math.max(...values);
  const mid = Math.round((hi + lo) / 10) * 5;
  const needed = Math.max(hi - mid, mid - lo, (hi - lo) * 0.56);
  const step = [5,10,15,20,25,30,40,50,60,80,100,150,200,250,500,750,1000]
    .find(n => n >= needed) ?? Math.ceil(needed / 100) * 100;
  const base = Math.max(0, mid - step);
  return [base, base + step, base + 2 * step];
}

export function latencyPath(points: Reading[], axis: number[]) {
  let join = false;
  return points.map(({ ms }, i) => {
    if (ms === null) { join = false; return ""; }
    const cmd = join ? "L" : "M";
    join = true;
    return cmd + (1000 * i / Math.max(1, points.length - 1)).toFixed(2) + "," + yAt(ms, axis).toFixed(2);
  }).join("");
}
export const yAt = (ms: number, axis: number[]) => 94 - (ms - axis[0]) / (axis[2] - axis[0]) * 88;
