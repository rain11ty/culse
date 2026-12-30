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

/** Linear ticks, a compressed tail, or two equal-scale bands separated by an empty gap. */
type Ticks = [number, number, number];
export type LatencyAxis = Ticks | [...Ticks, number] | [...Ticks, number, number];

function linearAxis(lo: number, hi: number, minStep = 5): Ticks {
  const mid = Math.round((hi + lo) / 10) * 5;
  const needed = Math.max(minStep, hi - mid, mid - lo, (hi - lo) * 0.56);
  const step = [5,10,15,20,25,30,40,50,60,80,100,150,200,250,500,750,1000]
    .find(n => n >= needed) ?? Math.ceil(needed / 100) * 100;
  const base = Math.max(0, mid - step);
  return [base, base + step, base + 2 * step];
}

/** Look for an unoccupied interval, independent of how many samples are
 * above it. Leave room for two labels on top and three below the break. */
function gapAxis(values: number[]): LatencyAxis | undefined {
  const lo = values[0], hi = values[values.length - 1];
  let split = 0, gap = 0;
  for (let i = 1; i < values.length; i++) {
    const width = values[i] - values[i-1];
    if (width > gap) { gap = width; split = i; }
  }
  if (gap < Math.max(50, (hi - lo) * .52)) return;
  const first = values[split], center = Math.round((first + hi) / 20) * 10;
  const pad = Math.max(30, Math.ceil((Math.max(hi - center, center - first) + 6) / 10) * 10);
  const body = linearAxis(lo, values[split-1], pad * .65);
  const half = Math.max(pad, Math.ceil((body[2] - body[0]) / 8));
  if (center - half - body[2] < 50) return;
  return [...body, center - half, center + half];
}

export function latencyAxis(points: Reading[], linear = false): LatencyAxis {
  const values = points.flatMap(v => v.ms === null ? [] : [v.ms]);
  if (!values.length) return [0, 50, 100];
  const lo = Math.min(...values), hi = Math.max(...values);
  if (!linear && values.length >= 8) {
    values.sort((a, b) => a - b);
    const separated = gapAxis(values);
    if (separated) return separated;
    // Widely scattered spikes can lack a single dominant empty interval.
    // Prefer the widest gap relative to the spread below it.
    let cutoff = hi, best = 1;
    for (let i = Math.ceil(values.length * .8); i < values.length; i++) {
      const last = values[i-1];
      const gap = (values[i] - last) / Math.max(30, last - lo);
      if (gap > best) { best = gap; cutoff = last; }
    }
    const body = linearAxis(lo, cutoff);
    if (hi - body[2] >= 1.5 * (body[2] - body[0])) {
      const unit = 10 ** (Math.floor(Math.log10(hi)) - 1);
      return [...body, Math.ceil(hi / unit) * unit];
    }
  }
  return linearAxis(lo, hi);
}

export function yAt(ms: number, axis: LatencyAxis) {
  if (axis.length === 5) {
    const [lo, , lower, upper, top] = axis;
    // Reserve 16% for the hatched break. Both occupied bands use the same slope.
    const scale = 72 / (lower - lo + top - upper);
    if (ms <= lower) return 94 - (ms - lo) * scale;
    if (ms >= upper) return 6 + (top - ms) * scale;
    return 94 - (lower - lo) * scale - (ms - lower) * 16 / (upper - lower);
  }
  const [lo, , knee, top] = axis;
  if (top !== undefined && ms > knee) return 28 - (ms - knee) / (top - knee) * 22;
  return 94 - (ms - lo) / (knee - lo) * (top === undefined ? 88 : 66);
}

/** Limit each tangent to the gentler neighbouring slope. A turning point has
 * zero slope, so the curve passes through every sample without overshooting. */
function tangent(prev: number | null, y: number, next: number | null) {
  if (prev == null) return next == null ? 0 : next - y;
  if (next == null) return y - prev;
  const a = y - prev, b = next - y;
  return a * b <= 0 ? 0 : Math.sign(a) * Math.min(Math.abs(a), Math.abs(b));
}

export function latencyPath(points: Reading[], axis: LatencyAxis) {
  const ys = points.map(({ ms }) => ms === null ? null : yAt(ms, axis));
  const dx = 1000 / Math.max(1, points.length - 1);
  const point = (x: number, y: number) => x.toFixed(2) + "," + y.toFixed(2);
  return ys.map((y, i) => {
    if (y === null) return "";
    const prev = ys[i-1], x = i * dx;
    if (prev == null) return "M" + point(x, y);
    if (ys[i-2] == null && ys[i+1] == null) return "L" + point(x, y);
    const left = tangent(ys[i-2], prev, y), right = tangent(prev, y, ys[i+1]);
    return "C" + point(x - 2*dx/3, prev + left/3) + " " +
      point(x - dx/3, y - right/3) + " " + point(x, y);
  }).join("");
}
