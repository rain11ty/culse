import { useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { FxRates, NodeState } from "../types";
import { lang } from "../i18n";
import { board } from "../i18n/board";
import { common } from "../i18n/common";
import { overview } from "../i18n/overview";
import { daysLeft, fmtDaysLeft, fmtPrice, bytesParts, fmtUptime } from "../format";
import { hasLiveMetrics, EXPIRY_SOON_DAYS } from "../monitor";
import { nodeGroups, summarizeCosts, trafficPair } from "../overview";
import { Icon } from "./Icon";
import { Bytes, Rate } from "./Num";
import { Select, useDismiss } from "./ui";
import type { RegionSummary } from "./Globe";

export interface Scope {
  list: NodeState[];
  label: string;
  active: boolean;
  clear: () => void;
}

function current(n: NodeState): [string, string, number | undefined] {
  const t = overview();
  if (n.offline_sec !== undefined) return ["off", t.offline, n.offline_sec];
  if (!n.online) return n.last_seen ? ["off", t.offline, undefined] : ["idle", t.idle, undefined];
  if (!hasLiveMetrics(n)) return n.metric_age_sec === null ?
    ["idle", common().awaiting, undefined] : ["stale", common().stale, undefined];
  return ["on", t.online, n.online_sec];
}

export function labelFor(n: NodeState) {
  const [, label, seconds] = current(n);
  if (seconds == null) return label;
  const days = Math.floor(seconds / 86400);
  return label + (days ? ` ${days}${lang() === "zh" ? " 天" : "d"}` : (lang() === "zh" ? "" : " ") + overview().short);
}

export function StatusText({ node, detail }: { node: NodeState; detail?: boolean }) {
  const [state, label, seconds] = current(node);
  const full = seconds == null ? label : (state === "on" ? overview().continuous : overview().outage) + " " + fmtUptime(seconds);
  return <span class={`x-age tone-${state}${detail ? " top-age" : ""}`} title={full}>
    <i aria-hidden="true" /><span>{labelFor(node)}</span>
  </span>;
}

function TodayLabel({ partial }: { partial: boolean }) {
  const t = overview();
  return <span class={partial ? "today-partial" : undefined}>
    {t.today}{partial && <span class="sr"> · {t.partial}</span>}
  </span>;
}

export function TodayLine({ nodes }: { nodes: NodeState[] }) {
  const { rx, tx, count, partial } = trafficPair(nodes, "today");
  const t = overview(), b = board();
  const tip = `${t.since} · ${count}/${nodes.length} ${t.unit}${partial ? " · " + t.partial : ""}`;
  return <div class="today-row" title={tip}>
    <dt><TodayLabel partial={partial} /></dt>
    <dd class="io up" aria-label={t.today + " " + b.upload}><Icon name="up" size={11} />{count ? <Bytes bytes={tx} /> : "—"}</dd>
    <dd class="io dn" aria-label={t.today + " " + b.download}><Icon name="down" size={11} />{count ? <Bytes bytes={rx} /> : "—"}</dd>
  </div>;
}

export function CardFoot({ node, today }: { node: NodeState; today: number }) {
  const bill = fmtPrice(node.price, node.currency, node.bill_cycle, "compact");
  const left = daysLeft(node.expires_at, today);
  const { total, partial } = trafficPair([node], "today");
  const t = overview();
  return <div class="nc-bill f6-foot">
    <span class="f6-today" title={partial ? t.todayTip + " · " + t.partial : t.todayTip}>
      <TodayLabel partial={partial} /><b>{total === null ? "—" : bytesParts(total).join(" ")}</b>
    </span>
    {bill && <span class="f6-price" title={bill}>{bill}</span>}
    {left !== null && <span class={"f6-expiry" + (left < 0 ? " err" : left <= EXPIRY_SOON_DAYS ? " warn" : "")}>
      {fmtDaysLeft(left)}
    </span>}
  </div>;
}

const yuan = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function Estimate({ value }: { value: number | null }) {
  return value === null ? <>—</> : <><span class="p9-yuan">¥</span>{yuan.format(value)}</>;
}

function Amount({ bytes }: { bytes: number | null }) {
  if (bytes === null) return <>—</>;
  const [value, unit] = bytesParts(bytes);
  return <span class="a4-amount"><span>{value}</span> <small>{unit}</small></span>;
}

export function CostSummary({ scope, now, size, fx }: { scope: Scope; now: number; size: number; fx?: FxRates }) {
  const t = overview();
  const { list, active } = scope;
  const cost = summarizeCosts(list, now, fx);
  return <section class="a4-summary a5-summary" aria-label={t.metrics}>
    <div class="a4-head a4-between">
      <span class="a4-scope f6-scope">
        <span class="f6-name">{scope.label}</span>
        <small>{list.length}{active ? "/" + size : ""} {t.unit}</small>
        {active && <button type="button" class="f6-clear" title={t.clear} aria-label={t.clear} onClick={scope.clear}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M3 3l6 6m0-6L3 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>}
      </span>
      {cost.foreign && <small class={`f6-rate${!fx || fx.cached ? " f6-warn" : ""}`} title={fx?.date}>
        {fx ? (fx.cached ? t.cached : t.rates) + " " + fx.date.slice(5).replace("-", "/") : t.missing}
      </small>}
    </div>
    {!list.length ? <p class="a4-metrics f6-noresult">{board().none}</p> :
      <div class="a4-metrics">
        {cost.priced > 0 && <div class="a4-pair a5-money" role="group" aria-label={t.cost}>
          <span>{t.price}{cost.priced < list.length && <small class="a4-covered"> · {cost.priced} {t.priced}</small>}
            <b><Estimate value={cost.total} /></b></span>
          <span>{t.monthly}<b><Estimate value={cost.monthly} /></b></span>
        </div>}
        <div class="a4-pair a5-traffic">
          {(["cycle", "total"] as const).map((k) => {
            const { total, tx, rx } = trafficPair(list, k);
            return <span key={k}>{k === "cycle" ? t.current : t.lifetime}
              <b><Amount bytes={total} /></b>
              {!cost.priced && <span class="a4-flow">
                <span class="io up"><Icon name="up" size={12} /><Amount bytes={tx} /></span>
                <span class="io dn"><Icon name="down" size={12} /><Amount bytes={rx} /></span>
              </span>}
            </span>;
          })}
        </div>
      </div>}
  </section>;
}

interface RegionProps {
  regions: RegionSummary[];
  region: string | null;
  setRegion: (value: string | null) => void;
  hover: string | null;
  setHover: (v: string | null | ((v: string | null) => string | null)) => void;
  open: boolean;
}
export function Regions({ regions, region, setRegion, hover, setHover, open }: RegionProps) {
  const t = overview(), b = board();
  return <div class="a4-regions" role="group" aria-label={b.regionFilter}>
    <div class="a4-cols a4-head">
      <span>{t.location}</span><span>{t.online}</span>
      <span class="io up"><Icon name="up" size={12} />{b.upload}</span>
      <span class="io dn"><Icon name="down" size={12} />{b.download}</span>
    </div>
    <div class="a4-list">
      {regions.map((r) => {
        const active = region === r.code, fresh = r.nodes.some(n => hasLiveMetrics(n) && !n.net_invalid);
        return <button key={r.code} type="button" class={"a4-cols" + (r.code === hover ? " lit" : "")}
          aria-pressed={active} tabIndex={open ? 0 : -1} onClick={() => setRegion(active ? null : r.code)}
          onPointerEnter={e => { if (e.pointerType !== "touch") setHover(r.code); }}
          onPointerLeave={() => setHover(v => v === r.code ? null : v)}
          onFocus={() => setHover(r.code)} onBlur={() => setHover(null)}>
          <span class="a4-place"><span class="tag">{r.code}</span><span>{r.name}</span></span>
          <span class={"num a4-count" + (!r.online ? " off" : r.online < r.nodes.length ? " some" : "")}>
            <i />{r.online}<span>/{r.nodes.length}</span>
          </span>
          <span>{fresh ? <Rate bps={r.tx} /> : <span class="a4-mute">—</span>}</span>
          <span>{fresh ? <Rate bps={r.rx} /> : <span class="a4-mute">—</span>}</span>
        </button>;
      })}
    </div>
  </div>;
}

export function GroupPicker({ value, nodes, change }: { value: string; nodes: NodeState[]; change: (v: string) => void }) {
  const groups = nodeGroups(nodes), t = overview();
  return groups.length ? <div class="x-group"><Select label={t.group} value={value}
    options={[{ value: "", label: t.groups }, ...groups.map(g => ({ value: g, label: g }))]} onChange={change} /></div> : null;
}

export function BoardTools({ group, nodes, change, sorted, reset, children }: {
  group: string; nodes: NodeState[]; change: (v: string) => void;
  sorted: boolean; reset: () => void; children: ComponentChildren;
}) {
  const [open, setOpen] = useState(false), box = useRef<HTMLDivElement>(null);
  useDismiss(box, open, () => setOpen(false));
  const count = Number(!!group) + Number(sorted), t = overview();
  return <div class="x-board-tools" ref={box}>
    <button type="button" class="btn x-filter-open" aria-expanded={open} onClick={() => setOpen(!open)}>
      {t.filters}{count ? " · " + count : ""}<Icon name="chevron" size={12} />
    </button>
    <div class={"x-choices" + (open ? " shown" : "")}>
      <GroupPicker value={group} nodes={nodes} change={change} />
      {children}
      <div class="x-between x-apply">
        <button type="button" class="btn ghost sm" onClick={reset}>{t.reset}</button>
        <button type="button" class="btn primary sm" onClick={() => setOpen(false)}>{t.done}</button>
      </div>
    </div>
  </div>;
}
