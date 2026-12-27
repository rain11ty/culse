import { useRef, useState } from "preact/hooks";
import { api } from "../api";
import { availability, bucketTone, percent } from "../history";
import { historyLabels } from "../i18n/history";
import { overview } from "../i18n/overview";
import { lang } from "../i18n";
import { common } from "../i18n/common";
import type { AvailabilityBucket, DurationRange, NodeState } from "../types";
import { Icon } from "./Icon";
import { Seg, Select } from "./ui";
import { rangeLabel, stamp, useScrubber, useWindowData } from "./history-hooks";

export const durations: DurationRange[] = ["24h", "7d", "30d"];

export function duration(seconds: number, spaced = false) {
  const t = historyLabels();
  const gap = spaced && lang() === "zh" ? " " : "";
  const units: [number, string][] = [[86400, t.day], [3600, t.hour], [60, t.minute], [1, t.seconds]];
  const parts: string[] = [];
  for (const [step, unit] of units) {
    if (seconds >= step) parts.push(Math.floor(seconds / step) + gap + unit);
    seconds %= step;
    if (parts.length === 2) break;
  }
  return parts.join(" ") || "0" + gap + t.seconds;
}

function summary(b: AvailabilityBucket) {
  const t = historyLabels(), a = availability([b]);
  if (!a.known) return t.unknown;
  return [
    a.incidents ? t.incidents + " " + a.incidents + t.times : a.continued && t.carried,
    a.down ? t.downtime + " " + duration(a.down) : !a.unknown && t.online,
    !!a.unknown && t.unknown + " " + duration(a.unknown)
  ].filter(Boolean).join(" · ");
}

export function HistoryBand({ nodeId, onRange, adminNode, initial }: {
  nodeId: string; initial?: DurationRange; onRange?: (r: DurationRange) => void; adminNode?: NodeState;
}) {
  const [range, choose] = useState<DurationRange>(initial ?? "30d");
  const setRange = (r: DurationRange) => { choose(r); onRange?.(r); };
  const [open, expand] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const t = historyLabels();
  const key = nodeId + "/" + range;
  const { value: latest, failed, retry } = useWindowData(key, signal => api.getAvailability(nodeId, range, signal));
  const { value, at, props, control, clear } = useScrubber(failed ? undefined : latest, v => v?.buckets.length ?? 0, key, true);
  const bins = value?.buckets ?? [];
  const all = availability(bins);
  const low = all.coverage < 90;
  const incidents = bins.filter(b => b.down || b.up < b.stop - b.start).reverse();
  const count = !all.known ? t.empty : all.incidents ? t.incidents + " " + all.incidents + t.times :
    all.continued ? t.carried : all.unknown ? t.records : t.noIncidents;
  const metrics = [
    t.covered + " " + percent(all.coverage),
    low && !!all.known && t.known + " " + percent(all.rate),
    all.continued && t.carried,
    !!all.down && t.downtime + " " + duration(all.down),
    !!all.unknown && t.unknown + " " + duration(all.unknown)
  ].filter(Boolean).join(" · ");
  const label = (v: DurationRange) => t.recent + " " + rangeLabel(v);
  const zone = value?.utc_offset ?? 8;
  const when = (b: AvailabilityBucket) => stamp(b.start, range === "24h" ? "full" : "date", zone);
  const active = bins[at < 0 ? bins.length - 1 : at];
  const msg = active && when(active) + " · " + summary(active);
  const rate = low ? t.low : percent(all.rate);

  const strip = <div class="hb-slot">
  <div ref={control} class="hb-strip" {...props} aria-label={t.slider} aria-valuetext={msg}>
    {bins.map((b, i) => <i key={b.start} aria-hidden="true" class={bucketTone(b) + (i === at ? " chosen" : "")} />)}
  </div>
  {at >= 0 && <div class="hb-balloon" aria-hidden="true" style={{ "--at": 100 * (at + 0.5) / bins.length + "%" }}>{msg}</div>}
</div>;
  const pending = <>
    <span class="i3" role="status">{failed ? t.failed : value ? t.empty : t.loading}</span>
    {failed && <button type="button" class="btn sm" onClick={retry}>{common().retry}</button>}
  </>;

  if (adminNode) {
    const o = overview(), offline = adminNode.offline_sec != null;
    const elapsed = offline ? adminNode.offline_sec : adminNode.online_sec;
    const coverage = [
      t.covered + " " + percent(bins.length ? all.coverage : null),
      all.unknown > 0 && t.unknown + " " + duration(all.unknown),
      all.continued && t.carried
    ].filter(Boolean).join(" · ");
    const tick = (v: number | undefined) => v == null ? "—" : stamp(v, range === "24h" ? "time" : "date", zone);
    return <section class="hb-admin" aria-label={t.title}>
      <div class="charts-h">
        <h2>{t.title}</h2>
        <Seg label={t.range} value={range} onChange={setRange}
          options={durations.map(v => ({ value: v, label: rangeLabel(v) }))} />
      </div>
      <dl class="hb-measures">
        <div><dt>{offline ? o.outage : o.continuous}</dt><dd>{elapsed == null ? "—" : duration(elapsed,true)}</dd></div>
        <div title={bins.length ? metrics : undefined}><dt>{low && bins.length ? t.known : t.rate}</dt><dd>{percent(all.rate)}</dd></div>
        <div><dt>{t.totalDown}</dt><dd>{all.known ? duration(all.down,true) : "—"}</dd></div>
        <div><dt>{t.breaks}</dt><dd>{all.known ? all.incidents + " " + t.times : "—"}</dd></div>
      </dl>
      {bins.length ? strip : <div class="hb-pending">{pending}</div>}
      <div class="hb-axis">
        <span>{tick(bins[0]?.start)}</span>
        <span class="hb-legend">
          <span>{o.online}</span><span>{t.brief}</span><span>{t.long}</span><span>{t.unknown}</span>
        </span>
        <span>{tick(bins[bins.length - 1]?.stop)}</span>
      </div>
      <p class="sec-help hb-coverage" title={coverage}>{coverage}</p>
    </section>;
  }

  return <div class="history-band" role="group" aria-label={t.title} onKeyDown={e => {
    if (e.key === "Escape" && open && !e.defaultPrevented) { expand(false); toggle.current?.focus(); }
  }}>
    <div class="hb-main">
      <div class="hb-title">
        <h2><span class="hb-full">{t.title}</span><span class="hb-short">{t.rate}</span></h2>
        <Select label={t.range + " · " + label(range)} value={range}
          options={durations.map(v => ({ value: v, label: label(v) }))}
          trigger={{ class: "hb-range", content: <><span class="hb-prefix">{t.recent}</span>{rangeLabel(range)}<Icon name="chevron" size={12} /></> }}
          onChange={setRange} />
      </div>
      {bins.length || open ? <>
        {bins.length ? strip : <div class="hb-slot" aria-hidden="true"><div class="hb-strip" /></div>}
        <button type="button" class="hb-readout" ref={toggle} aria-expanded={open} aria-controls="history-records"
          aria-label={bins.length ? [label(range), t.rate, rate, count, open ? t.collapse : t.records].join(" ") : t.collapse}
          onClick={() => { clear(); expand(!open); }}>
          {bins.length > 0 && <span class="hb-rate">{rate}</span>}
          <span class="hb-count" title={bins.length ? count : undefined}>{bins.length ? count : t.collapse}</span>
          <Icon name="chevron" size={13} />
        </button>
      </> : <div class="hb-pending">{pending}</div>}
    </div>
    <div id="history-records" hidden={!open}>
      {open && (!bins.length ? <div class="hb-wait">{pending}</div> : <>
        <div class="hb-summary">{metrics}</div>
        <div class="hb-log">
          {incidents.length ? incidents.map(b => <div key={b.start}><time>{when(b)}</time><span>{summary(b)}</span></div>) :
            <div>{t.online}</div>}
        </div>
        <p>UTC{zone >= 0 ? "+" : ""}{zone}{all.unknown > 0 && " · " + t.explain}</p>
      </>)}
    </div>
  </div>;
}
