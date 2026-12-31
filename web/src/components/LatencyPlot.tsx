import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { fmtLoss } from "../format";
import { latencyAxis, latencyLevels, latencyPath, latencyRanges, latencySeries, loss, lossSpans, observed, spanReading, yAt, type LatencyAxis, type LossSpan, type Reading } from "../history";
import { historyLabels } from "../i18n/history";
import { overview } from "../i18n/overview";
import { common } from "../i18n/common";
import type { LatencyHistory, LatencyRange, NodeState } from "../types";
import { latencyAt, latencyCSV, preferred, sameLine, type Comparison } from "../inspection";
import { storageGet, storageSet } from "../theme";
import { ProbeTools } from "./ProbeTools";
import { Icon } from "./Icon";
import { Modal, Seg, Select } from "./ui";
import { rangeLabel, stamp, useScrubber, useWindowData, useSharedTime, type ChartCursor } from "./history-hooks";

const quick: LatencyRange[] = ["1h", "6h", "24h", "7d"];
const other = latencyRanges.filter(r => !quick.includes(r));
const x = (i: number, count: number) => 100 * i / Math.max(count - 1, 1) + "%";
const fmt = (ms: number) => ms >= 1000 ? Math.round(ms) : ms.toFixed(1);
type Line = ReturnType<typeof latencySeries>[number];

function Period({ range, set }: { range: LatencyRange; set: (v: LatencyRange) => void }) {
  const t = historyLabels(), extra = !quick.includes(range);
  const name = (r: LatencyRange) => <><span class="t10-long">{rangeLabel(r)}</span><span class="t10-short">{r}</span></>;
  return <div class="t10-time">
    <Seg<LatencyRange> label={t.period} value={range} onChange={set}
      options={quick.map(r => ({ value: r, label: name(r), tip: rangeLabel(r) }))} />
    <Select<LatencyRange> label={t.more + " · " + rangeLabel(range)} value={range} onChange={set}
      options={other.map(r => ({ value: r, label: rangeLabel(r) }))}
      trigger={{ tip: t.more, class: "t10-choose" + (extra ? " longer" : ""),
        content: <>{extra && name(range)}<Icon name="chevron" size={13} /></> }} />
  </div>;
}

function Axes({ data, range }: { data: LatencyHistory; range: LatencyRange }) {
  const t = historyLabels();
  return <div class={"t10-ticks span-" + range} aria-hidden="true">
    {[0, 1, 2, 3, 4].map(i => {
      const index = Math.round((data.count - 1) * i / 4);
      const time = Math.min(data.end ?? Infinity, data.start + Math.round(data.count * i / 4) * data.step);
      const label = range === "1y" ? stamp(time, "month") : range.endsWith("d") ?
        stamp(time, range === "2d" && i % 2 ? "time" : "date") :
        (range === "24h" && (i === 0 || i === 4) ? (i ? t.today : t.yesterday) + " " : "") + stamp(time, "time");
      return <span key={i} style={{ left: x(index, data.count) }}>{label}</span>;
    })}
  </div>;
}

function Stroke({ row, axis, at }: { row: Line; axis: LatencyAxis; at: number }) {
  const { points } = row;
  const path = useMemo(() => latencyPath(points, axis), [points, axis]);
  const markers = useMemo(() => points.map(({ ms }, i) =>
    ms !== null && points[i-1]?.ms == null && points[i+1]?.ms == null
      ? <i key={i} class="t10-dot" style={{ left: x(i, points.length), top: yAt(ms, axis) + "%" }} />
      : null), [points, axis]);
  const hit = points[at]?.ms;
  return <div class={"t10-stroke lane" + (row.carrier - 1)} aria-hidden="true">
    <svg viewBox="0 0 1000 100" preserveAspectRatio="none">
      <path d={path} stroke="currentColor" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round" fill="none" />
    </svg>
    {markers}
    {hit != null && <i class="t10-dot hot" style={{ left: x(at, points.length), top: yAt(hit, axis) + "%" }} />}
  </div>;
}

/** Draw behind the series. The boundaries sit halfway between neighbouring sample centres. */
function LossBands({ spans, count, active }: { spans: LossSpan[]; count: number; active: number }) {
  return <div class="t10-bands" aria-hidden="true">
    {spans.map(({ first, last }, i) => (
      <i key={first} class={"t10-miss" + (i === active ? " active" : "")}
        style={{ "--start": x(Math.max(0, first - .5), count), right: x(Math.max(0, count - 1.5 - last), count) }} />
    ))}
  </div>;
}

function interval(data: LatencyHistory, first: number, last = first) {
  const start = data.start + first * data.step;
  if (data.step >= 86400) {
    return stamp(start, "date") + (last > first ? "–" + stamp(data.start + last * data.step, "date") : "");
  }
  const stop = Math.min(data.end ?? Infinity, data.start + (last + 1) * data.step);
  const crossesDate = stamp(start, "date") !== stamp(stop, "date");
  return stamp(start) + "–" + stamp(stop, crossesDate ? "full" : "time");
}

function reading(r: Line, v: Reading) {
  const t = historyLabels();
  return !r.enabled ? t.unassigned : !v.sent ? t.missing : v.ms === null ? t.timeout : fmt(v.ms) + " ms";
}

function Sampling({ data, span }: { data: LatencyHistory; span?: LossSpan }) {
  const t = historyLabels(), o = overview();
  const names = [o.telecom, o.unicom, o.mobile];
  const lines = useMemo(() => latencySeries(data), [data]);
  const first = span?.first ?? 0, last = span?.last ?? data.count-1;
  const download = () => {
    const link = document.createElement("a");
    const blob = new Blob([latencyCSV(data,first,last)], {type:"text/csv;charset=utf-8"});
    link.href = URL.createObjectURL(blob);
    link.download = `culse-latency-${data.start + first*data.step}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  };
  return <>
    <table>
      <caption><button class="t10-csv" type="button" title={t.exportCSV} aria-label={t.exportCSV} onClick={download}>CSV ↓</button>
        {t.samples} · {interval(data, first, last)}</caption>
      <thead><tr><th></th><th>{t.replies}</th><th>{t.dropped}</th><th>{t.gaps}</th><th>{t.covered}</th></tr></thead>
      <tbody>{lines.map(line => {
        const v = spanReading(line.points, span), c = observed(line.points, span);
        return <tr key={line.carrier}><th>{names[line.carrier-1]}</th>
          {line.enabled ? <>
            <td>{v.answered} / {v.sent}</td><td class={v.sent > v.answered ? "err" : ""}>{v.sent-v.answered}</td>
            <td>{c.missing}</td><td>{Number(c.coverage.toFixed(1))}%</td>
          </> : <td colSpan={4}>{t.unassigned}</td>}
        </tr>;
      })}</tbody>
    </table>
    <p>{t.sampleHelp(last-first+1, data.step)}</p>
  </>;
}

interface PlotProps {
  nodeId: string;
  nodes: NodeState[];
  clock: ChartCursor;
  eventAt: number | null;
  initial?: LatencyRange;
}
const RANGE_PREF = "culse.latency.range";
export function LatencyPlot({ nodeId, nodes, clock, eventAt, initial }: PlotProps) {
  const t = historyLabels(), o = overview();
  const [comparison, compare] = useState<Comparison>();
  const carriers = [o.telecom, o.unicom, o.mobile];
  const names = comparison ? [nodeId, ...comparison.peers].map(id => nodes.find(n => n.id === id)?.name ?? "—") : carriers;
  const [range, setRange] = useState<LatencyRange>(() => initial ?? preferred(storageGet(RANGE_PREF), latencyRanges, "24h"));
  const [solo, setSolo] = useState(0);
  const zone = useRef<HTMLDivElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const [inlineHeight, setInlineHeight] = useState(0);
  const enlarged = inlineHeight > 0;
  const switchingSize = useRef(false);
  useLayoutEffect(() => {
    if (switchingSize.current && !enlarged) expand.current?.focus({ preventScroll: true });
    switchingSize.current = false;
  }, [enlarged]);
  const [linear, setLinear] = useState(false);
  const [report, setReport] = useState<{ key: string; data: LatencyHistory; span?: LossSpan }>();
  const key = JSON.stringify([nodeId, range, comparison]);
  const samples = report?.key === key ? report : undefined;
  const {value: latest, failed, retry} = useWindowData(key, async signal => {
    if (!comparison) return api.getLatency(nodeId, range, signal);
    const ids = [nodeId, ...comparison.peers];
    const read = (id: string) => api.getLatency(id, range, signal);
    const windows = await Promise.all(ids.map(read));
    // Rolling aggregates move by a minute even when each bin spans several
    // minutes. Retry just the older reads once, never shift their samples.
    const { step, epoch } = windows[0];
    if (step > 60 && step < 3600 && windows.every(w => w.step === step && w.epoch === epoch)) {
      const latestStart = Math.max(...windows.map(w => w.start));
      await Promise.all(windows.map(async (w, i) => {
        if (latestStart - w.start === 60) windows[i] = await read(ids[i]);
      }));
    }
    return sameLine(windows, comparison.carrier);
  }, range === "1y" ? 3600000 : range.endsWith("d") ? 600000 : 60000);
  const { value, at: cursor, control, locked, clear, props } =
    useScrubber(samples?.data ?? (failed ? undefined : latest ?? undefined), v => v?.count ?? 0, key);
  const lines = useMemo(() => value ? latencySeries(value).slice(0,names.length) : [], [value, names.length]);
  const focus = lines.find(r => r.carrier === solo && r.total.sent);
  const visible = useMemo(() => focus ? [focus] : lines, [focus, lines]);
  const scales = useMemo(() => {
    const points = visible.flatMap(r => r.points);
    const auto = latencyAxis(points);
    return { auto, full: auto.length > 3 ? latencyAxis(points, true) : auto };
  }, [visible]);
  const axis = linear ? scales.full : scales.auto;
  const scaleLabel = linear ? t.linear : t.split;
  const scaleHelp = linear ? t.toSplit : t.toLinear(scales.auto[2]);
  const spans = useMemo(() => lossSpans(visible), [visible]);
  const synced = useSharedTime(clock, "latency");
  const external = latencyAt(value, synced ?? eventAt);
  const at = cursor >= 0 ? cursor : enlarged ? -1 : external;
  const timeAt = value && cursor >= 0 && !samples ? value.start + cursor*value.step : null;
  useEffect(() => clock.publish("latency", timeAt), [clock,timeAt]);
  const active = spans.findIndex(s => at >= s.first && at <= s.last);
  const item = (r: Line) => at < 0 ? r.total : r.points[at];
  const selectedSlots = at >= 0 ? { first: at, last: at } : undefined;
  const detail = (r: Line) => t.sampleText(item(r).answered, item(r).sent, observed(r.points, selectedSlots).missing);
  const newer = !!value && !!latest && (latest.end ?? latest.start) > (value.end ?? value.start);
  const drop = (r: Line) => t.loss + " " + fmtLoss(loss(item(r)) ?? 0);
  const lossLines = comparison ? visible : visible.filter(r => r.total.sent > r.total.answered);
  const hasData = lines.some(r => r.total.sent);
  const name = (r: Line) => names[r.carrier - 1];
  const time = value && at >= 0 ? interval(value, at) : t.avg;
  const text = visible.map(r => name(r) + " " + reading(r, item(r)) + (item(r).sent ? " " + drop(r) + " · " + detail(r) : "")).join(", ");

  const switchMode = (next?: Comparison) => {
    clear();
    setReport(undefined);
    setSolo(0);
    compare(next);
  };
  const toggleSize = () => {
    // Moving the slider into a dialog blurs it before focus enters the dialog.
    switchingSize.current = true;
    setInlineHeight(enlarged ? 0 : zone.current?.getBoundingClientRect().height ?? 0);
  };
  const zoomLabel = enlarged ? t.closePlot : t.expandPlot;
  const zoom = <button type="button" class="t10-zoom" ref={expand} title={zoomLabel} aria-label={zoomLabel}
    data-keep-reading="" aria-haspopup={enlarged ? undefined : "dialog"} onMouseDown={e => e.preventDefault()}
    onClick={toggleSize}>
    <Icon name={enlarged ? "shrink" : "enlarge"} size={16} />
  </button>;

  // The dialog and the compact view share a single subscription and cursor.
  const chart = <>
    <div class="t10-head">
      <h2 id={enlarged ? "latency-title" : undefined}>{comparison ? <button class="t10-sample-button t10-exit" type="button" onClick={() => switchMode()}
        aria-label={t.leaveCompare}>{carriers[comparison.carrier-1]}<span aria-hidden="true">×</span></button> : hasData && value ? <button type="button" class="t10-sample-button" aria-expanded={!!samples}
        aria-label={samples ? t.backPlot : t.latency + " · " + t.samples} title={samples ? t.backPlot : t.samples}
        onMouseDown={e => e.preventDefault()}
        onClick={() => setReport(samples ? undefined : { key, data: value, span: selectedSlots })}>
        {samples ? t.backPlot : t.latency}<span aria-hidden="true">{samples ? "‹" : "ⓘ"}</span>
      </button> : t.latency}{!samples && <small><span>{at < 0 ? t.avg : t.selected}</span><span class="t10-unit">ms</span></small>}</h2>
      {!samples && scales.auto.length > 3 && <button type="button" class="t10-scale"
        title={scaleHelp} aria-label={scaleLabel + " · " + scaleHelp} onClick={() => setLinear(!linear)}>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none"
          stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d={linear ? "M4 2v12M4 2h7M4 8h5M4 14h7" : "M4 2h7M4 2v3M4 10v4h7M2 8l4-2M2 11l4-2"} />
        </svg>
        <span>{scaleLabel}</span>
      </button>}
      <Period range={range} set={r => { setReport(undefined); setRange(r); storageSet(RANGE_PREF, r); }} />
      {!enlarged && !samples && zoom}
    </div>
    {hasData && value ? <div class="t10-body">
      {samples && <ProbeTools data={samples.data} nodeId={nodeId} range={range} nodes={nodes} choose={switchMode}>
        <Sampling data={samples.data} span={samples.span} />
      </ProbeTools>}
      <div class="t10-legend">
        {lines.map(r => {
          const v = item(r), selected = focus === r;
          const label = reading(r, v) + (v.sent ? " · " + drop(r) + " · " + detail(r) : "");
          return <button type="button" key={r.carrier} title={name(r) + " · " + label}
            aria-label={(selected ? (comparison ? t.peers : t.compare) : t.one + " " + name(r)) + " · " + label}
            class={"t10-legend-key lane" + (r.carrier - 1) + (focus && !selected ? " faded" : "")}
            aria-pressed={selected} disabled={!r.total.sent} onClick={() => { clear(); setSolo(selected ? 0 : r.carrier); }}>
            <span class="t10-name"><i />{comparison && <small aria-hidden="true">{r.carrier}</small>}<span>{name(r)}</span></span>
            <span class={"t10-ms" + (v.sent && v.ms === null ? " bad" : "")}>
              {v.ms == null ? (v.sent ? t.timeout : "—") : <>{fmt(v.ms)}<small> ms</small></>}
            </span>
          </button>;
        })}
      </div>
      <div class="t10-plot-shell">
        <div ref={control} class="t10-plot" {...props} onBlur={() => { if (!switchingSize.current) clear(); }}
          aria-label={t.scrub} aria-valuetext={time + " " + text}>
          {axis[3] !== undefined && <i class="t10-upper" aria-hidden="true"
            style={{ top: yAt(axis[3],axis) + "%", bottom: 100 - yAt(axis[2],axis) + "%" }} />}
          <LossBands spans={spans} count={value.count} active={active} />
          {latencyLevels(axis).map(v => <div key={v} class="t10-level" style={{ top: yAt(v, axis) + "%" }}><span>{v}</span></div>)}
          {at >= 0 && <i class="t10-marker" style={{ left: x(at, value.count) }} />}
          {visible.map(r => <Stroke key={r.carrier} row={r} axis={axis} at={at} />)}
          <Axes data={value} range={range} />
          {at >= 0 && <div aria-hidden="true" class={"t10-stamp" + (active >= 0 ? " loss" : "")}
            style={{ "--spot": x(at, value.count) }}>{time}</div>}
        </div>
        {locked && <button type="button" title={newer ? t.updated : undefined} class={"t10-return" + (at >= value.count / 2 ? " left" : "")}
          onPointerDown={e => e.preventDefault()} onClick={clear}>{t.reset}</button>}
      </div>
      <div class="t10-loss">
        {spans.length ? <>
          <span class="t10-loss-count">{t.lossCount(spans.length)}</span>
          <div class={"t10-loss-note" + (active >= 0 ? " active" : "")}>
            {lossLines.map(r => {
              const v = item(r);
              const lost = v.sent - v.answered;
              return <span key={r.carrier} class={"lane" + (r.carrier - 1)}
                title={lost || comparison ? name(r) + " · " + (v.sent ? drop(r) : t.missing) + " · " + detail(r) : undefined}>
                {(comparison || lost > 0) && <><b>{comparison ? r.carrier : name(r)}</b> {v.sent ? fmtLoss(loss(v)!) : "—"}</>}
              </span>;
            })}
          </div>
        </> : <span>{t.noLoss}</span>}
      </div>
    </div> : <div class="t10-blank" role="status">
      {failed ? <span>{t.failed} <button type="button" class="btn sm" onClick={retry}>{common().retry}</button></span> :
        latest === null ? t.noMatch : !value ? t.loading : lines.some(r => r.enabled) ? t.noSamples : t.noTargets}
    </div>}
  </>;
  return <div ref={zone} class={"t10-zone" + (comparison ? " comparing" : "")}
    style={enlarged ? { height: inlineHeight + "px" } : undefined} role="group" aria-label={t.latency}>
    {enlarged ? <Modal class="t10-large" labelledBy="latency-node latency-title" onCancel={toggleSize}>
      <div class="t10-caption">
        <strong id="latency-node">{nodes.find(n => n.id === nodeId)?.name ?? nodeId}</strong>
        {zoom}
      </div>
      {chart}
    </Modal> : chart}
  </div>;
}
