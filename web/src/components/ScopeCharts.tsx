import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { metricAt, metricStep } from "../inspection";
import { useSharedTime, type ChartCursor } from "./history-hooks";
import { getCanvasPalette, syncCanvasSize, withAlpha, type CanvasPalette } from "../canvas";
import type { HistoryRange, NodeHistoryResponse, ThemeId } from "../types";
import {
  axisTicks, decimalAxis, pctAxis, pickTicks, rateAxis, rateTickLabel, timeTickSets, type ValueAxis
} from "../axis";
import { rateDigits, rateUnit, rateUnitLabel } from "../format";
import { RANGE_SPAN } from "../latency";
import { lang, monthName } from "../i18n";
import { common } from "../i18n/common";
import { detail } from "../i18n/detail";

export type ChartViewState =
  | { kind: "loading" }
  /** stale: the previous range, kept on screen while the chosen one loads */
  | { kind: "ready"; history: NodeHistoryResponse; stale?: boolean }
  | { kind: "failed"; message: string };

interface ScopeChartsProps {
  cursor: ChartCursor;
  eventAt: number | null;
  state: ChartViewState;
  theme: ThemeId;
  onRetry: () => void;
}

type Tok = "bar" | "ink3" | "rx" | "tx" | "warn";

interface SeriesSpec {
  label: string;
  tok: Tok;
  values: Array<number | null>;
  dash?: boolean;
  fill?: boolean;
  /** Envelope boundary series: participates in band fill without legend or thick stroke. */
  bound?: boolean;
}

interface BandSpec {
  high: number;
  low: number;
  tok: Tok;
  alpha?: number;
}

/** The value scale of one chart: its gridlines and how a gridline and a hover value are written. */
interface YScale {
  axis: ValueAxis;
  tick: (v: number) => string;
  read: (v: number) => string;
}

const PAD_L = 48;
const PAD_R = 16;
const PAD_T = 8;
const PAD_B = 22;
/** Clear space between two time labels. */
const LABEL_GAP = 14;
/** Two points further apart than this many typical steps have no data between them: the line breaks. */
const GAP_STEPS = 2.5;
const DAY = 86400;
const p2 = (n: number) => String(n).padStart(2, "0");

function fmtTickX(ts: number, range: HistoryRange): string {
  const d = new Date(ts * 1000);
  if (range === "1y") return d.getMonth() === 0 ? String(d.getFullYear()) : monthName(d.getMonth(), "short");
  const day = `${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  if (range === "7d" || range === "30d") return day;
  return d.getHours() === 0 && d.getMinutes() === 0 ? day : `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function fmtHoverTime(ts: number, span: number): string {
  const d = new Date(ts * 1000);
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  if (span <= DAY) return hm;
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hm}`;
}

function tokColor(p: CanvasPalette, tok: Tok): string {
  return p[tok];
}

function Chart({ title, swap, ts, series, bands = [], y, range, domain, theme, viewState, hoverTs, onHover, onRetry }: {
  title: string;
  swap?: { label: string; change: () => void };
  ts: number[];
  series: SeriesSpec[];
  bands?: BandSpec[];
  y: YScale;
  range: HistoryRange;
  /** the requested range, ending at the hub's now: the same for every chart, so they line up */
  domain: [number, number];
  theme: ThemeId;
  viewState: ChartViewState;
  hoverTs: number | null;
  onHover: (t: number | null) => void;
  onRetry: () => void;
}) {
  const cvRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const hasPoints = viewState.kind === "ready" && ts.length > 0 && series.length > 0;
  const legend = useMemo(() => series.filter((s) => !s.bound), [series]);
  const step = (viewState.kind === "ready" && viewState.history.step) || metricStep(range);
  const hoverIdx = hasPoints && hoverTs !== null && hoverTs >= domain[0]
    ? metricAt(ts, hoverTs, step, domain[1]) : -1;

  const drawRef = useRef<() => void>(() => {});
  drawRef.current = () => {
    const cv = cvRef.current;
    if (!cv || !hasPoints) return;
    syncCanvasSize(cv, sizeRef.current, 3);
    const { w, h, dpr } = sizeRef.current;
    if (!w || !h) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    const pal = getCanvasPalette();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const pw = Math.max(1, w - PAD_L - PAD_R);
    const ph = Math.max(1, h - PAD_T - PAD_B);
    const [t0, t1] = domain;
    const span = Math.max(1, t1 - t0);
    const yCap = y.axis.cap;
    const xOf = (t: number) => PAD_L + ((t - t0) / span) * pw;
    const yOf = (v: number) => PAD_T + ph - (Math.min(yCap, Math.max(0, v)) / yCap) * ph;

    // Grid & Y labels: the top gridline is the axis' cap
    ctx.font = `11px ${pal.mono}`;
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1;
    ctx.fillStyle = pal.ink3;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const v of axisTicks(y.axis)) {
      const yy = Math.round(yOf(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(PAD_L, yy);
      ctx.lineTo(PAD_L + pw, yy);
      ctx.stroke();
      ctx.fillText(y.tick(v), PAD_L - 8, yy);
    }

    // X ticks on round local times: the finest set whose labels keep clear of each other
    const ticks = pickTicks(timeTickSets(t0, t1, range), (set) => {
      let widest = 0;
      for (const t of set) widest = Math.max(widest, ctx.measureText(fmtTickX(t, range)).width);
      for (let i = 1; i < set.length; i++) if (xOf(set[i]) - xOf(set[i - 1]) < widest + LABEL_GAP) return false;
      return true;
    });
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const t of ticks) {
      const x = xOf(t);
      const gx = Math.round(x) + 0.5;
      if (gx > PAD_L + 1 && gx < PAD_L + pw - 1) {
        ctx.beginPath();
        ctx.moveTo(gx, PAD_T);
        ctx.lineTo(gx, PAD_T + ph);
        ctx.stroke();
      }
      const label = fmtTickX(t, range);
      const half = ctx.measureText(label).width / 2;
      ctx.fillText(label, Math.min(w - half - 1, Math.max(half + 1, x)), PAD_T + ph + 7);
    }

    // Clip plot area for bands & lines
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD_L, PAD_T - 1, pw, ph + 2);
    ctx.clip();

    // Runs of points to join: a missing value or a stretch without data ends one
    const gap = step * GAP_STEPS;
    const runs = (has: (i: number) => boolean): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      let start = -1;
      for (let i = 0; i <= ts.length; i++) {
        const ok = i < ts.length && has(i);
        const brk = ok && start >= 0 && ts[i] - ts[i - 1] > gap;
        if (start >= 0 && (!ok || brk)) { out.push([start, i]); start = -1; }
        if (ok && start < 0) start = i;
      }
      return out;
    };

    // Envelope bands
    for (const b of bands) {
      const hi = series[b.high]?.values;
      const lo = series[b.low]?.values;
      if (!hi || !lo) continue;
      ctx.fillStyle = withAlpha(tokColor(pal, b.tok), b.alpha ?? 0.09);
      for (const [a, e] of runs((i) => hi[i] !== null && lo[i] !== null)) {
        if (e - a < 2) continue;
        ctx.beginPath();
        for (let k = a; k < e; k++) {
          const x = xOf(ts[k]), yy = yOf(hi[k]!);
          if (k === a) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
        }
        for (let k = e - 1; k >= a; k--) ctx.lineTo(xOf(ts[k]), yOf(lo[k]!));
        ctx.closePath();
        ctx.fill();
      }
    }

    // Series fills & strokes
    for (const s of series) {
      const col = tokColor(pal, s.tok);
      const vals = s.values;
      const segs = runs((i) => vals[i] !== null);
      if (s.fill) {
        ctx.fillStyle = withAlpha(col, 0.08);
        for (const [a, e] of segs) {
          if (e - a < 2) continue;
          ctx.beginPath();
          ctx.moveTo(xOf(ts[a]), PAD_T + ph);
          for (let k = a; k < e; k++) ctx.lineTo(xOf(ts[k]), yOf(vals[k]!));
          ctx.lineTo(xOf(ts[e - 1]), PAD_T + ph);
          ctx.closePath();
          ctx.fill();
        }
      }

      ctx.beginPath();
      for (const [a, e] of segs) {
        // A newly observed node or an isolated sample is a point, not a line across a gap.
        if (e === a + 1) {
          const x = xOf(ts[a]), y = yOf(vals[a]!);
          ctx.moveTo(x + 1.15, y);
          ctx.arc(x, y, 1.15, 0, Math.PI * 2);
          continue;
        }
        ctx.moveTo(xOf(ts[a]), yOf(vals[a]!));
        for (let k = a + 1; k < e; k++) ctx.lineTo(xOf(ts[k]), yOf(vals[k]!));
      }
      ctx.strokeStyle = s.bound ? withAlpha(col, 0.28) : col;
      ctx.lineWidth = s.bound ? 1 : 1.5;
      ctx.lineJoin = "round";
      ctx.setLineDash(s.dash ? [4, 4] : []);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Synced hover crosshair + points
    if (hoverIdx >= 0 && hoverIdx < ts.length) {
      const hx = Math.round(xOf(ts[hoverIdx])) + 0.5;
      ctx.beginPath();
      ctx.strokeStyle = pal.line2;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.moveTo(hx, PAD_T);
      ctx.lineTo(hx, PAD_T + ph);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const s of legend) {
        const v = s.values[hoverIdx];
        if (v === null) continue;
        const py = yOf(v);
        ctx.fillStyle = pal.surface;
        ctx.beginPath();
        ctx.arc(hx, py, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = tokColor(pal, s.tok);
        ctx.beginPath();
        ctx.arc(hx, py, 2.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();
  };

  useEffect(() => {
    const cv = cvRef.current;
    if (!cv || !hasPoints) return;
    const ro = new ResizeObserver(() => drawRef.current());
    ro.observe(cv);
    drawRef.current();
    return () => ro.disconnect();
  }, [hasPoints]);

  useEffect(() => {
    drawRef.current();
  }, [ts, series, bands, y, domain, theme, hoverIdx, hasPoints]);

  const onMove = (e: PointerEvent) => {
    const cv = cvRef.current;
    if (!cv || !hasPoints) return;
    const rc = cv.getBoundingClientRect();
    const pw = Math.max(1, rc.width - PAD_L - PAD_R);
    const ratio = Math.max(0, Math.min(1, (e.clientX - rc.left - PAD_L) / pw));
    onHover(Math.min(domain[1]-1, Math.floor(domain[0] + ratio * (domain[1] - domain[0]))));
  };

  let readout = null;
  if (hoverIdx >= 0) {
    const parts = legend
      .map((s) => {
        const v = s.values[hoverIdx];
        return v === null ? null : `${s.label} ${y.read(v)}`;
      })
      .filter(Boolean);
    const at = fmtHoverTime(ts[hoverIdx], domain[1] - domain[0]);
    readout = <span class="chart-ro">
      {at}{parts.length > 0 && <span class="chart-values">{parts.join(" · ")}</span>}
    </span>;
  }

  return (
    <div class="chart">
      <div class="chart-h">
        {swap ? <button type="button" class="t chart-toggle" title={swap.label} aria-label={swap.label}
          onClick={swap.change}>{title}</button> : <span class="t">{title}</span>}
        {readout ?? (
          <span class="lg">
            {legend.map((s) => (
              <span key={s.label}><i class={s.dash ? "d" : ""} style={{ color: `var(--${s.tok === "ink3" ? "ink-3" : s.tok})` }} />{s.label}</span>
            ))}
          </span>
        )}
      </div>
      {hasPoints ? (
        <div class={`chart-cv${viewState.kind === "ready" && viewState.stale ? " stale" : ""}`} onPointerMove={onMove} onPointerLeave={() => onHover(null)}>
          <canvas ref={cvRef} />
        </div>
      ) : viewState.kind === "failed" ? (
        <div class="nodata">
          <span>{detail().loadFailed(viewState.message)}</span>
          <button type="button" class="btn sm" onClick={onRetry}>{common().retry}</button>
        </div>
      ) : (
        <div class="nodata">{viewState.kind === "loading" ? detail().loading : detail().noData}</div>
      )}
    </div>
  );
}

/** The largest value any series of a chart reaches. */
function peak(series: SeriesSpec[]): number {
  let m = 0;
  for (const s of series) for (const v of s.values) if (v !== null && v > m) m = v;
  return m;
}

const pctScale = (series: SeriesSpec[]): YScale => ({ axis: pctAxis(peak(series)), tick: (v) => `${v}`, read: (v) => `${Math.round(v)}%` });
/** Rates: gridlines on binary steps in the unit of the top one (named in the title); the readout picks its own unit. */
function rateScale(series: SeriesSpec[]): YScale & { unit: number } {
  const axis = rateAxis(peak(series));
  return {
    axis,
    unit: axis.unit,
    tick: (v) => rateTickLabel(v, axis.unit),
    read: (v) => { const u = rateUnit(v); return `${rateDigits(v, u)} ${rateUnitLabel(u)}`; }
  };
}

const connectionScale = (lines: SeriesSpec[]): YScale => ({
  axis: decimalAxis(Math.max(4,peak(lines))),
  tick: v => v >= 1e6 ? `${v/1e6}M` : v >= 1000 ? `${v/1000}k` : String(v),
  read: v => String(v)
});

const EMPTY_TS: number[] = [];

export function ScopeCharts({ state, theme, onRetry, cursor, eventAt }: ScopeChartsProps) {
  const hoverTs = useSharedTime(cursor, "metrics") ?? eventAt;
  const setHoverTs = (t: number | null) => cursor.publish("metrics", t);
  const history = state.kind === "ready" ? state.history : null;
  const curLang = lang();
  const L = detail();
  const S = L.series;
  const [connections, setConnections] = useState(false);

  const d = useMemo(() => {
    if (!history) {
      const none: SeriesSpec[] = [];
      return {
        range: "24h" as HistoryRange,
        domain: [0, 1] as [number, number],
        ts: EMPTY_TS,
        cpuSeries: [{ label: S.avg, tok: "bar" as Tok, values: [], fill: true }],
        cpuBands: [] as BandSpec[],
        cpuY: pctScale(none),
        memSeries: [
          { label: S.mem, tok: "bar" as Tok, values: [], fill: true },
          { label: "ZRAM", tok: "rx" as Tok, values: [] },
          { label: "Swap", tok: "warn" as Tok, values: [], dash: true }
        ],
        memBands: [] as BandSpec[],
        memY: pctScale(none),
        connectionSeries: none,
        connectionY: connectionScale(none),
        netSeries: [
          { label: S.down, tok: "rx" as Tok, values: [], fill: true },
          { label: S.up, tok: "tx" as Tok, values: [], dash: true }
        ],
        netBands: [] as BandSpec[],
        netY: rateScale(none)
      };
    }

    // Every chart spans the requested range up to the hub's now, so they line up and missing edges show as gaps
    const range = history.range;
    const pts = history.metrics || [];
    const end = history.now > 0 ? history.now : (pts[pts.length - 1]?.ts ?? 0);
    const domain: [number, number] = [end - (RANGE_SPAN[range] ?? RANGE_SPAN["24h"]), end];
    const ts = pts.map((p) => p.ts);

    const hasCpuEnv = pts.some((p) => p.cpu_max !== undefined || p.cpu_min !== undefined);
    const cpuSeries: SeriesSpec[] = hasCpuEnv
      ? [
          { label: S.avg, tok: "bar", values: pts.map((p) => p.cpu), fill: true },
          { label: S.peak, tok: "ink3", values: pts.map((p) => p.cpu_max ?? p.cpu), dash: true },
          { label: S.low, tok: "ink3", values: pts.map((p) => p.cpu_min ?? p.cpu), bound: true }
        ]
      : [{ label: S.avg, tok: "bar", values: pts.map((p) => p.cpu), fill: true }];
    const cpuBands: BandSpec[] = hasCpuEnv ? [{ high: 1, low: 2, tok: "bar", alpha: 0.09 }] : [];

    const hasMemEnv = pts.some((p) => p.mem_max !== undefined || p.mem_min !== undefined);
    const memSeries: SeriesSpec[] = [
      { label: S.mem, tok: "bar", values: pts.map((p) => p.mem), fill: true },
      { label: "ZRAM", tok: "rx", values: pts.map((p) => p.zram) },
      { label: "Swap", tok: "warn", values: pts.map((p) => p.swap), dash: true },
      ...(hasMemEnv
        ? [
            { label: S.memPeak, tok: "bar" as Tok, values: pts.map((p) => p.mem_max ?? p.mem), bound: true },
            { label: S.memLow, tok: "bar" as Tok, values: pts.map((p) => p.mem_min ?? p.mem), bound: true }
          ]
        : [])
    ];
    const memBands: BandSpec[] = hasMemEnv ? [{ high: 3, low: 4, tok: "bar", alpha: 0.08 }] : [];

    const connectionSeries: SeriesSpec[] = pts.some(p => p.conns) ? [
      { label:"TCP", tok:"rx", values:pts.map(p => p.conns?.[0] ?? null), fill:true },
      { label:"UDP", tok:"tx", values:pts.map(p => p.conns?.[1] ?? null), dash:true }
    ] : [];
    const hasNetEnv = pts.some((p) => p.rx_max !== undefined || p.tx_max !== undefined);
    const netSeries: SeriesSpec[] = [
      { label: S.down, tok: "rx", values: pts.map((p) => p.rx), fill: true },
      { label: S.up, tok: "tx", values: pts.map((p) => p.tx), dash: true },
      ...(hasNetEnv
        ? [
            { label: S.downPeak, tok: "rx" as Tok, values: pts.map((p) => p.rx_max ?? p.rx), bound: true },
            { label: S.upPeak, tok: "tx" as Tok, values: pts.map((p) => p.tx_max ?? p.tx), bound: true }
          ]
        : [])
    ];
    const netBands: BandSpec[] = hasNetEnv
      ? [{ high: 2, low: 0, tok: "rx", alpha: 0.08 }, { high: 3, low: 1, tok: "tx", alpha: 0.08 }]
      : [];

    return {
      range, domain, ts,
      cpuSeries, cpuBands, cpuY: pctScale(cpuSeries),
      memSeries, memBands, memY: pctScale(memSeries),
      connectionSeries, connectionY: connectionScale(connectionSeries),
      netSeries, netBands, netY: rateScale(netSeries)
    };
  }, [history, curLang]);

  const showConnections = connections && d.connectionSeries.length > 0;
  const swap = d.connectionSeries.length ? {
    label:showConnections ? L.showThroughput : L.showConnections, change:() => setConnections(!showConnections)
  } : undefined;
  const shared = { theme, viewState: state, hoverTs, onHover: setHoverTs, onRetry, range: d.range, domain: d.domain };
  return (
    <div class="charts">
      <Chart title={L.charts.cpu} {...shared} y={d.cpuY} ts={d.ts} series={d.cpuSeries} bands={d.cpuBands} />
      <Chart title={L.charts.mem} {...shared} y={d.memY} ts={d.ts} series={d.memSeries} bands={d.memBands} />
      <Chart title={showConnections ? L.conns : history ? L.netIn(rateUnitLabel(d.netY.unit)) : L.charts.net}
        {...shared} swap={swap} ts={d.ts} y={showConnections ? d.connectionY : d.netY}
        series={showConnections ? d.connectionSeries : d.netSeries} bands={showConnections ? undefined : d.netBands} />
    </div>
  );
}
