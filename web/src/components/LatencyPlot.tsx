import { useMemo, useState } from "preact/hooks";
import { api } from "../api";
import { fmtLoss } from "../format";
import { latencyAxis, latencyPath, latencyRanges, latencySeries, loss, lossSpans, observed, spanReading, yAt, type LossSpan, type Reading } from "../history";
import { historyLabels } from "../i18n/history";
import { overview } from "../i18n/overview";
import { common } from "../i18n/common";
import type { LatencyHistory, LatencyRange } from "../types";
import { Icon } from "./Icon";
import { Seg, Select } from "./ui";
import { rangeLabel, stamp, useScrubber, useWindowData } from "./history-hooks";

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

function Stroke({ row, axis, at }: { row: Line; axis: number[]; at: number }) {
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
  return <div class="t10-samples">
    <table>
      <caption>{t.samples} · {interval(data, first, last)}</caption>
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
  </div>;
}

export function LatencyPlot({ nodeId }: { nodeId: string }) {
  const t = historyLabels(), o = overview();
  const names = [o.telecom, o.unicom, o.mobile];
  const [range, setRange] = useState<LatencyRange>("24h");
  const [solo, setSolo] = useState(0);
  const [report, setReport] = useState<{ key: string; data: LatencyHistory; span?: LossSpan }>();
  const samples = report?.key === nodeId + "/" + range ? report : undefined;
  const key = nodeId + "/" + range;
  const { value: latest, failed, retry } = useWindowData(key, signal => api.getLatency(nodeId, range, signal),
    range === "1y" ? 3600000 : range.endsWith("d") ? 600000 : 60000);
  // The hub advances its bucket boundaries every minute. Keep the selected window
  // and its packet counts together until the reader returns to the live averages.
  const [picked, pick] = useState<{ key: string; window: LatencyHistory; group: number } | null>(null);
  const pinned = picked?.key === key ? picked : null;
  const { value, at: cursor, control, locked, clear, props } =
    useScrubber(pinned?.window ?? (failed ? undefined : latest), v => v?.count ?? 0, key);
  const lines = useMemo(() => value ? latencySeries(value) : [], [value]);
  const focus = lines.find(r => r.carrier === solo && r.total.sent);
  const visible = useMemo(() => focus ? [focus] : lines, [focus, lines]);
  const axis = useMemo(() => latencyAxis(visible.flatMap(r => r.points)), [visible]);
  const spans = useMemo(() => lossSpans(visible), [visible]);
  const group = pinned?.group ?? -1;
  const span = spans[group];
  const at = span ? -1 : cursor;
  const active = span ? group : spans.findIndex(s => at >= s.first && at <= s.last);
  const readings = lines.map(r => span ? spanReading(r.points, span) : at < 0 ? r.total : r.points[at]);
  const item = (r: Line) => readings[r.carrier - 1];
  const selectedSlots = span ?? (at >= 0 ? { first: at, last: at } : undefined);
  const detail = (r: Line) => t.sampleText(item(r).answered, item(r).sent, observed(r.points, selectedSlots).missing);
  const newer = !!value && !!latest && (latest.end ?? latest.start) > (value.end ?? value.start);
  const drop = (r: Line) => t.loss + " " + fmtLoss(loss(item(r)) ?? 0);
  const lossLines = visible.filter(r => r.total.sent > r.total.answered);
  const hasData = lines.some(r => r.total.sent);
  const name = (r: Line) => names[r.carrier - 1];
  const time = !value ? t.avg : span ? interval(value, span.first, span.last) : at >= 0 ? interval(value, at) : t.avg;
  const text = visible.map(r => name(r) + " " + reading(r, item(r)) + (item(r).sent ? " " + drop(r) + " · " + detail(r) : "")).join(", ");
  const singleSelected = !!span && spans.length === 1;
  const jumpLabel = !span ? t.locateLoss : singleSelected ? t.reset : t.nextLoss;
  const jump = (direction: number) => {
    if (!value || !spans.length) return;
    const next = group < 0 ? (direction > 0 ? 0 : spans.length - 1) : (group + direction + spans.length) % spans.length;
    clear();
    pick({ key, window: value, group: next });
  };

  return <div class="t10-zone" role="group" aria-label={t.latency}>
    <div class="t10-head">
      <h2>{hasData && value ? <button type="button" class="t10-sample-button" aria-expanded={!!samples}
        aria-label={samples ? t.backPlot : t.latency + " · " + t.samples} title={samples ? t.backPlot : t.samples}
        onMouseDown={e => e.preventDefault()}
        onClick={() => setReport(samples ? undefined : { key, data: value, span: selectedSlots })}>
        {samples ? t.backPlot : t.latency}<span aria-hidden="true">{samples ? "‹" : "ⓘ"}</span>
      </button> : t.latency}{!samples && <small><span>{at < 0 && !span ? t.avg : t.selected}</span><span class="t10-unit">ms</span></small>}</h2>
      <Period range={range} set={r => { setReport(undefined); setRange(r); }} />
    </div>
    {hasData && value ? <div class="t10-body">
      {samples && <Sampling data={samples.data} span={samples.span} />}
      <div class="t10-legend">
        {lines.map(r => {
          const v = item(r), selected = focus === r;
          const label = reading(r, v) + (v.sent ? " · " + drop(r) + " · " + detail(r) : "");
          return <button type="button" key={r.carrier} title={name(r) + " · " + label}
            aria-label={(selected ? t.compare : t.one + " " + name(r)) + " · " + label}
            class={"t10-legend-key lane" + (r.carrier - 1) + (focus && !selected ? " faded" : "")}
            aria-pressed={selected} disabled={!r.total.sent} onClick={() => { pick(null); clear(); setSolo(selected ? 0 : r.carrier); }}>
            <span class="t10-name"><i />{name(r)}</span>
            <span class={"t10-ms" + (v.sent && v.ms === null ? " bad" : "")}>
              {v.ms == null ? (v.sent ? t.timeout : "—") : <>{fmt(v.ms)}<small> ms</small></>}
            </span>
          </button>;
        })}
      </div>
      <div class="t10-plot-shell">
        <div ref={control} class="t10-plot" {...props} aria-label={t.scrub} aria-valuetext={time + " " + text}>
          <LossBands spans={spans} count={value.count} active={active} />
          {axis.map(v => <div key={v} class="t10-level" style={{ top: yAt(v, axis) + "%" }}><span>{v}</span></div>)}
          {at >= 0 && <i class="t10-marker" style={{ left: x(at, value.count) }} />}
          {visible.map(r => <Stroke key={r.carrier} row={r} axis={axis} at={at} />)}
          <Axes data={value} range={range} />
          {(span || at >= 0) && <div aria-hidden="true" class={"t10-stamp" + (active >= 0 ? " loss" : "")}
            style={{ "--spot": x(span ? (span.first + span.last) / 2 : at, value.count) }}>{time}</div>}
        </div>
        {(locked || span) && <button type="button" title={newer ? t.updated : undefined} class={"t10-return" + ((span?.first ?? at) >= value.count / 2 ? " left" : "")}
          onPointerDown={e => e.preventDefault()} onClick={() => { pick(null); clear(); }}>{t.reset}</button>}
      </div>
      <div class="t10-loss">
        {spans.length ? <>
          <button type="button" class="t10-jump" onBlur={() => pick(null)}
            title={jumpLabel}
            aria-label={[jumpLabel, t.lossCount(spans.length), span ? time + " " + text : ""].join(" ")}
            onClick={e => {
              e.currentTarget.focus({ preventScroll: true });
              if (singleSelected) pick(null);
              else jump(1);
            }}
            onKeyDown={e => {
              if (e.key === "Escape") { e.preventDefault(); pick(null); }
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); jump(e.key === "ArrowLeft" ? -1 : 1); }
            }}>
            <i />{group < 0 ? t.lossCount(spans.length) : t.loss + " " + (group + 1) + "/" + spans.length}
            <Icon name="chevron" size={12} />
          </button>
          <div class={"t10-loss-note" + (active >= 0 ? " active" : "")}>
            {lossLines.map(r => {
              const v = item(r);
              const lost = v.sent - v.answered;
              return <span key={r.carrier} class={"lane" + (r.carrier - 1)}
                title={lost ? name(r) + " · " + drop(r) + " · " + detail(r) : undefined}>
                {lost > 0 && <><b>{name(r)}</b> {fmtLoss(loss(v)!)}</>}
              </span>;
            })}
          </div>
        </> : <span>{t.noLoss}</span>}
      </div>
    </div> : <div class="t10-blank" role="status">
      {failed ? <span>{t.failed} <button type="button" class="btn sm" onClick={retry}>{common().retry}</button></span> :
        !value ? t.loading : lines.some(r => r.enabled) ? t.noSamples : t.noTargets}
    </div>}
  </div>;
}
