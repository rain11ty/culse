import { clearPlace, savedPlace, useReturnPlace } from "../return-place";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { follow } from "../router";
import type { DurationRange, HubState, NodeEvent, NodeState } from "../types";
import { eventLabels } from "../i18n/events";
import { overview } from "../i18n/overview";
import { common } from "../i18n/common";
import { lang } from "../i18n";
import { nodeLabels } from "../i18n/node-options";
import { historyLabels } from "../i18n/history";
import { admin } from "../i18n/admin";
import { HistoryBand, duration } from "./HistoryBand";
import { stamp, useWindowData } from "./history-hooks";
import { Icon } from "./Icon";
import { Seg, Select } from "./ui";

type Filter = NodeEvent["kind"] | "";
interface JournalPlace { range: DurationRange; kind: Filter; previous: NodeEvent[]; open: number }
const kinds: Filter[] = ["", "presence", "network", "resource", "renewal", "access"];

function resourceUnit(e: NodeEvent) {
  return ["Upload", "Download"].includes(e.detail) ? " Mbps" : "%";
}

function measurement(e: NodeEvent) {
  if (e.observed == null || !Number.isFinite(e.observed) || e.observed <= 0) return "";
  const t = eventLabels();
  const unit = e.kind === "network" ? " ms" : resourceUnit(e);
  const value = +e.observed.toFixed(e.kind === "network" ? 3 : 2);
  const source = e.kind === "resource" && e.threshold_override != null && e.hold_override != null
    ? " · " + t.origins[Number(e.threshold_override) + 2 * Number(e.hold_override)] : "";
  return t.measured + " " + value + unit + source;
}

function describe(e: NodeEvent) {
  const t = eventLabels(), o = overview(), a = admin().alerts;
  const resources: Record<string, string> = { CPU: "CPU", RAM: a.ram, Disk: a.disk, Upload: a.upload, Download: a.download };
  const carriers: Record<string, string> = { telecom: o.telecom, unicom: o.unicom, mobile: o.mobile };
  switch (e.kind) {
    case "access": return [Object.hasOwn(t.actions, e.detail) ? t.actions[e.detail as keyof typeof t.actions] : t.access, t.access];
    case "presence": return e.detail === "reboot" ? [t.reboot, t.boot] : [t.offline, t.lost];
    case "resource": {
      const unit = resourceUnit(e);
      const text = e.hold_sec && e.threshold != null ?
        "≥ " + e.threshold + unit + " · " + duration(e.hold_sec,true) : t.limit;
      return [resources[e.detail] ?? t.resource, text];
    }
    case "network": {
      const name = carriers[e.detail] ?? t.network;
      const slow = e.reason === "latency";
      const title = name + (lang() === "zh" ? "" : " · ") + (slow ? t.slow : t.timeout);
      const detail = (e.protocol === "icmp" ? "ICMP" : "TCPing") +
        (slow && e.threshold ? " > " + e.threshold + " ms" : "") + (e.consecutive ? " × " + e.consecutive : "");
      return [title, detail];
    }
    case "renewal": return [t.reminder, e.detail + " · " +
      (e.reason === "0" ? t.onDay : t.advance + " " + e.reason + historyLabels().day)];
  }
}

function Journal({ node, now, zone, range, kind }: {
  node: NodeState; now: number; zone: number; range: DurationRange; kind: Filter;
}) {
  const place = savedPlace<JournalPlace>();
  const saved = place?.range === range && place.kind === kind ? place : undefined;
  const [previous, store] = useState<NodeEvent[]>(saved?.previous ?? []);
  const loaded = useRef(previous);
  loaded.current = previous;
  const [open, expand] = useState(saved?.open ?? 0);
  const before = previous.at(-1)?.id ?? 0;
  const { value, failed, retry } = useWindowData(String(before), async signal => {
    const page = await api.getEvents(node.id, range, kind, before, signal);
    // The earlier pages can contain ongoing incidents. Anchor each refresh at
    // its original first id so newly arrived rows cannot shift the cursor.
    const updates = new Map<number, NodeEvent>();
    const earlier = loaded.current;
    for (let i = 0; i < earlier.length; i += 5) {
      const chunk = earlier.slice(i, i + 5);
      if (!chunk.some(e => e.status === 0)) continue;
      const fresh = await api.getEvents(node.id, range, kind, chunk[0].id + 1, signal);
      for (const event of fresh.events) if (event.status !== 0) updates.set(event.id, event);
    }
    if (!signal.aborted && updates.size) {
      store(old => old === earlier ? old.map(e => e.status === 0 ? updates.get(e.id) ?? e : e) : old);
    }
    return page;
  });
  const t = eventLabels(), h = historyLabels();
  const start = range === "24h" ? now - 86400 :
    (Math.floor((now + zone * 3600) / 86400) - (range === "7d" ? 6 : 29)) * 86400 - zone * 3600;
  const rows = [...previous, ...(value?.events ?? [])];
  useLayoutEffect(() => {
    if (place && (!saved || failed)) clearPlace();
  }, [place, saved, failed]);
  useReturnPlace({range, kind, previous, open}, !!value);
  const when = (v: number) => stamp(v, "full", zone);
  const day = (v: number) => Math.floor((v + zone * 3600) / 86400);
  const date = (v: number) => day(now) === day(v) ? t.today :
    day(now) === day(v) + 1 ? t.yesterday : stamp(v, "date", zone);
  return <>
    <ol class="r7-line">
      {rows.map(e => {
        const [label, detail] = describe(e);
        const active = e.status === 0, single = e.status === 3;
        const elapsed = single ? "" : duration(Math.max(0, (active ? now : e.stop) - e.start));
        const state = e.kind === "renewal" ? t.triggered : [t.status0, t.status1, t.status2, t.status3][e.status];
        const tone = e.kind === "renewal" || e.kind === "access" ? "notice" : active ? "bad" : e.kind === "presence" ? "down" : "warn";
        return <li class={"r7-item type-" + tone} key={e.id} data-place={e.id}>
          <button type="button" class="r7-event" aria-expanded={open === e.id} onClick={() => expand(open === e.id ? 0 : e.id)}>
            <time>{date(e.start)} <span>{stamp(e.start, "time", zone)}</span></time>
            <i aria-hidden="true" /><strong title={label}>{label}</strong><span class="r7-detail">{detail}</span>
            <span class={"r7-state" + (active ? " err" : "")}>{elapsed && <span>{elapsed}</span>}{state}</span>
            <Icon name="chevron" size={13} />
          </button>
          {open === e.id && <div class="r7-story">
            {elapsed && <span class="r7-elapsed">{t.duration} {elapsed}</span>}
            <span>{when(e.start)}{!single && " – " + (active ? t.now : when(e.stop))}</span>
            <span>{label} · {detail}</span>
            {e.observed != null && <span>{measurement(e)}</span>}
            {e.status === 2 && <span>{t.ended}</span>}
            {e.start < start && <span>{t.since}</span>}
            {(e.kind === "network" || e.kind === "resource" || e.kind === "presence") &&
              <a class="inspect-link" onClick={follow}
                href={`/node/${encodeURIComponent(node.id)}?at=${e.start}`}>{h.locate} ↗</a>}
          </div>}
        </li>;
      })}
    </ol>
    {failed ? <p role="alert">{h.failed} <button type="button" class="btn sm" onClick={retry}>{common().retry}</button></p> :
      !value ? <p role="status" class="r7-empty">{h.loading}</p> : !rows.length && <p class="r7-empty">{t.empty}</p>}
    <div class="r7-jfoot">
      <span>UTC{zone >= 0 ? "+" : ""}{zone} · {t.explain}</span>
      <div>
        <button class="btn ghost sm" type="button" onClick={() => { expand(0); if (before) store([]); else retry(); }}>
          {before ? t.latest : t.refresh}
        </button>
        {value?.more && <button class="btn ghost sm" type="button" onClick={() => store(rows)}>{t.more}</button>}
      </div>
    </div>
  </>;
}

export function NodeEvents({ node, hub, fromAlerts }: { node: NodeState; hub: HubState; fromAlerts: boolean }) {
  const saved = savedPlace<JournalPlace>();
  const [range, setRange] = useState<DurationRange>(saved?.range ?? "30d"), [kind, filter] = useState<Filter>(saved?.kind ?? "");
  const t = eventLabels(), title = nodeLabels().timeline;
  const options = kinds.map(value => ({ value, label: value ? t[value] : t.all }));
  const tab = fromAlerts ? "alerts" : "nodes";
  return <>
    <div class="ph">
      <a class="bk" href={"/admin/" + tab} onClick={follow} aria-label={fromAlerts ? t.returnAlerts : admin().backToNodes}>
        <Icon name="back" size={16} />
      </a>
      <h1>{node.name}</h1>
      <div class="r"><a class="btn" href={"/admin/nodes/" + encodeURIComponent(node.id)} onClick={follow}>{common().edit}</a></div>
    </div>
    <div class="pane r7-history">
      <HistoryBand initial={range} nodeId={node.id} adminNode={node} onRange={setRange} />
      <section class="r7-journal" aria-label={title}>
        <div class="r7-jhead">
          <h2>{title}</h2>
          <div class="r7-tabs"><Seg label={t.filter} options={options} value={kind} onChange={filter} /></div>
          <div class="r7-sel"><Select label={t.filter} options={options} value={kind} onChange={filter} /></div>
        </div>
        <Journal key={node.id + "/" + range + kind} node={node} now={hub.server_ts} zone={hub.site.report_utc_offset ?? 8} range={range} kind={kind} />
      </section>
    </div>
    <p class="sec-help hb-admin-hint">{t.privacy}</p>
  </>;
}
