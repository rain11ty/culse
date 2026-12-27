import { savedPlace, useReturnPlace } from "../return-place";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { HubState, NodeState, PingTarget, ThemeId } from "../types";
import {
  compareExpiry, compareQuota, diskPercent, FILTERS, hasLiveMetrics, matchesFilter, type NodeFilter
} from "../monitor";
import { EMPTY_RING, HERO_POINTS, NODE_POINTS, PING_POINTS, ringAt, type LiveTrail, type NodeTrail, type RingBuf } from "../live";
import {
  cyclePct, fmtBytes, fmtDiskPair, fmtGiB, fmtMemPair, fmtOffline, pingGrade
} from "../format";
import { storageGet, storageSet } from "../theme";
import { Globe, summariseRegions, type RegionSummary } from "./Globe";
import { Icon } from "./Icon";
import { Meter } from "./Meter";
import { Bytes, Pct, Rate, RateNone, columnDigits, reducedMotion } from "./Num";
import { Spark } from "./Spark";
import { Seg, Select, memo } from "./ui";
import { follow, navigate } from "../router";
import { lang, regionName } from "../i18n";
import { board } from "../i18n/board";
import { common } from "../i18n/common";

import { overview } from "../i18n/overview";
import { BoardTools, CardFoot, CostSummary, labelFor, Regions, StatusText, TodayLine, type Scope } from "./Overview";

interface BoardViewProps {
  hub: HubState;
  theme: ThemeId;
  trail: LiveTrail;
}

type SortKey = "rank" | "cpu" | "ram" | "traffic" | "uptime" | "quota" | "expiry";
const SORT_KEYS: SortKey[] = ["rank", "cpu", "ram", "traffic", "uptime", "quota", "expiry"];
type ViewKind = "cards" | "table";
type AtlasState = "closed" | "open" | "closing";

const ATLAS_MS = 260;
const ATLAS_KEY = "culse.atlas";
const VIEW_KEY = "culse.view";
const NOOP = () => {};
/** The phone layout's breakpoint, as in app.css. */
const narrowScreen = () => typeof matchMedia === "function" && matchMedia("(max-width: 760px)").matches;
const PING_SLOTS = Array.from({ length: PING_POINTS }, (_, i) => i);
const viewOpts = (): Array<{ value: ViewKind; icon: "grid" | "rows"; tip: string; tipAlign?: "end" }> => [
  { value: "cards", icon: "grid", tip: board().viewCards },
  { value: "table", icon: "rows", tip: board().viewTable, tipAlign: "end" }
];

export const fmtLoad = (v = 0) => (v >= 10 ? v.toFixed(1) : v.toFixed(2));

/** The order the admin set: higher priority first, names break ties. */
export const byRank = (a: NodeState, b: NodeState) =>
  (b.priority ?? 0) - (a.priority ?? 0) || a.name.localeCompare(b.name);

/* ------------------------------------------------------------------ summary */

function Summary({ hub, theme, trail, regions, region, setRegion, scope }: {
  scope: Scope;
  hub: HubState;
  theme: ThemeId;
  trail: LiveTrail;
  regions: RegionSummary[];
  region: string | null;
  setRegion: (r: string | null) => void;
}) {
  const nodes = hub.nodes;
  let onlineCount = 0;
  let rx = 0;
  let tx = 0;
  // Traffic counted so far: this cycle of every node (each on its own reset day), and all time
  let cycleRx = 0;
  let cycleTx = 0;
  let allRx = 0;
  let allTx = 0;
  for (const n of nodes) {
    cycleRx += n.cycle_rx_bytes || 0;
    cycleTx += n.cycle_tx_bytes || 0;
    allRx += n.total_rx_bytes || 0;
    allTx += n.total_tx_bytes || 0;
    if (!n.online) continue;
    onlineCount++;
    if (!hasLiveMetrics(n) || n.net_invalid) continue;
    rx += n.rx_bps || 0;
    tx += n.tx_bps || 0;
  }

  const [atlas, setAtlas] = useState<AtlasState>(() => {
    // The visitor's own choice wins; until they make one a phone starts with the atlas folded
    // (it would push every node below the fold), and a wider screen follows the site setting
    const saved = storageGet(ATLAS_KEY);
    const initialOpen = saved !== null ? saved === "1" : hub.site.globe_open !== false && !narrowScreen();
    return initialOpen ? "open" : "closed";
  });

  useEffect(() => {
    if (atlas !== "closing") return;
    if (reducedMotion()) { setAtlas("closed"); return; }
    const t = window.setTimeout(() => setAtlas("closed"), ATLAS_MS);
    return () => clearTimeout(t);
  }, [atlas]);

  // The region pointed at on the globe or in the list beside it; each side lights it on the other
  const [hover, setHover] = useState<string | null>(null);

  const open = atlas === "open";
  const mounted = atlas !== "closed";

  const toggle = () => {
    const nextOpen = !open;
    setAtlas(nextOpen ? "open" : reducedMotion() ? "closed" : "closing");
    if (!nextOpen) setRegion(null);
    setHover(null);
    storageSet(ATLAS_KEY, nextOpen ? "1" : "0");
  };

  const health = onlineCount === nodes.length ? "" : onlineCount === 0 ? " off" : " part";
  const t = board();

  return (
    <>
      <section class="strip f6-strip" aria-label={t.totals}>
        <span class={`pill lg${health}`}>
          <span class="d" />
          <span>{scope.active && overview().site + " "}<b class="num">{onlineCount}</b> / {nodes.length} {t.onlineOf}</span>
        </span>
        <div class="strip-r">
          <span class="io up" aria-label={t.totalUp}><Icon name="up" size={14} /><Rate bps={tx} /></span>
          <span class="io dn" aria-label={t.totalDown}><Icon name="down" size={14} /><Rate bps={rx} /></span>
        </div>
        <div class="strip-tr"><Spark a={trail.rx} b={trail.tx} cap={HERO_POINTS} tick={trail.seq} hero /></div>
        {nodes.length > 0 ? (
          <dl class="ledger" aria-label={t.ledger}>
            <TodayLine nodes={nodes} />
            <div>
              <dt>{t.thisCycle}</dt>
              <dd class="io up" aria-label={t.upload}><Icon name="up" size={11} /><Bytes bytes={cycleTx} /></dd>
              <dd class="io dn" aria-label={t.download}><Icon name="down" size={11} /><Bytes bytes={cycleRx} /></dd>
            </div>
            <div>
              <dt>{t.allTime}</dt>
              <dd class="io up" aria-label={t.upload}><Icon name="up" size={11} /><Bytes bytes={allTx} /></dd>
              <dd class="io dn" aria-label={t.download}><Icon name="down" size={11} /><Bytes bytes={allRx} /></dd>
            </div>
          </dl>
        ) : null}
        {regions.length > 0 ? (
          <button type="button" class="globe-btn" aria-expanded={open} onClick={toggle}>
            <Globe regions={regions} theme={theme} selected={null} onSelect={NOOP} tick={0} compact paused={open} />
            <span><span class="num">{regions.length}</span>{t.regions(regions.length)} · {overview().summary}</span>
            <Icon name="chevron" size={14} class={open ? "flip" : ""} />
          </button>
        ) : null}
      </section>

      {regions.length > 0 ? (
        <div class={`atlas-w${open ? " open" : ""}`}>
          <div class="atlas-i">
            {mounted ? (
              <section class="atlas a4">
                <Globe regions={regions} theme={theme} selected={region} onSelect={setRegion} hovered={hover} onHover={setHover} tick={trail.seq} />
                <Regions regions={regions} region={region} setRegion={setRegion} hover={hover} setHover={setHover} open={open} />
                <CostSummary scope={scope} size={nodes.length} now={hub.server_ts} fx={hub.site.fx} />
              </section>
            ) : null}
          </div>
        </div>
      ) : nodes.some(n => n.price && n.price > 0 && n.currency) ? (
        <div class="a4 cost-only">
          <CostSummary scope={scope} size={nodes.length} now={hub.server_ts} fx={hub.site.fx} />
        </div>
      ) : null}
    </>
  );
}

/* --------------------------------------------------------------------- card */

const PingStrip = memo(
  function PingStrip({ hist }: { hist: RingBuf | undefined; seq: number }) {
    const len = hist?.len ?? 0;
    const pad = PING_POINTS - len;
    return (
      <span class="strip-p" aria-hidden="true">
        {PING_SLOTS.map((i) => {
          const v = !hist || i < pad ? null : ringAt(hist, i - pad);
          return <i key={i} class={v === null ? undefined : `p-${pingGrade(v)}`} />;
        })}
      </span>
    );
  },
  (a, b) => a.seq === b.seq && a.hist === b.hist
);

function PingRows({ n, t, targetMap }: { n: NodeState; t: NodeTrail | undefined; targetMap: Map<number, PingTarget> }) {
  const labels = overview();
  const rows = [labels.telecom, labels.unicom, labels.mobile];
  return <div class="pings">
    {rows.map((label, i) => {
      const p = n.pings?.find(v => targetMap.get(v.target_id)?.carrier === i + 1);
      const probe = p && targetMap.get(p.target_id);
      return [
        <span key={`k${i}`} class="k" title={probe?.name}>{label}{probe?.protocol === "icmp" ? " · ICMP" : ""}</span>,
        <PingStrip key={`s${i}`} hist={p ? t?.ping.get(p.target_id)?.buf : undefined} seq={t?.pingSeq ?? 0} />,
        !p || p.error || !hasLiveMetrics(n)
          ? <span key={`v${i}`} title={!p ? labels.missingProbe : undefined} class="v i3">{NONE}</span>
          : <span key={`v${i}`} class={`v${p.ok ? "" : " err"}`}>{p.ok ? `${columnDigits(Math.round(p.rtt_ms), 5)} ms` : common().timeout}</span>
      ];
    })}
  </div>;
}

/** A live figure of an offline node: the dash the list shows, in the figure's own box. */
const NONE = "—";

export const NodeCard = memo(function NodeCard({ n, today, warnPct, targetMap, t, preview }: { preview?: boolean; n: NodeState; today: number; warnPct: number; targetMap: Map<number, PingTarget>; t: NodeTrail | undefined; tick: number }) {
  const cp = cyclePct(n.cycle_used_bytes, n.cycle_quota_gb);
  const sys = [n.os_family || "Linux", n.arch, n.virt].filter(Boolean).join(" · ");
  const L = board();
  const c = common();
  const on = hasLiveMetrics(n);
  const net = on && !n.net_invalid;
  const disk = diskPercent(n);
  const diskLabel = !on && disk !== null ? c.lastDisk : c.disk;

  const Frame = preview ? "article" : "a";
  const link = preview ? {} : {
    "data-place": n.id, href: `/node/${encodeURIComponent(n.id)}`, "aria-label": L.openNode(n.name) + " · " + labelFor(n), onClick: follow
  };
  return (
    <Frame class={`nc${n.online ? "" : " off"}`} {...link}>
      <div class="nc-h">
        {n.region ? <span class="tag">{n.region}</span> : null}
        <h3 class="nc-n" title={n.name}>{n.name}</h3>
        <StatusText node={n} />
      </div>
      <div class="nc-sub">
        <span class="nc-sys" title={sys}>{sys}</span>
      </div>

      <div class="mx">
        <div>
          <div class="m-t"><span class="k">CPU{n.cores ? <em>{c.cores(n.cores)}</em> : null}</span>{on ? <Pct column value={n.cpu ?? 0} class="v" /> : <span class="v i3">{NONE}</span>}</div>
          <Meter pct={on ? n.cpu ?? 0 : 0} label="CPU" />
          <div class="m-s"><span>{c.load} {on ? `${fmtLoad(n.load1)} ${fmtLoad(n.load5)} ${fmtLoad(n.load15)}` : NONE}</span></div>
        </div>
        <div>
          <div class="m-t"><span class="k">RAM</span>{on ? <Pct column value={n.ram_pct ?? 0} class="v" /> : <span class="v i3">{NONE}</span>}</div>
          <Meter pct={on ? n.ram_pct ?? 0 : 0} label="RAM" />
          <div class="m-s"><span>{fmtMemPair(on ? n.ram_used_mb : null, n.ram_total_mb)}</span></div>
        </div>
        <div>
          <div class="m-t"><span class="k">{diskLabel}</span>{disk === null ? <span class="v i3">{NONE}</span> : <Pct column value={disk} class="v" />}</div>
          <Meter pct={disk ?? 0} label={diskLabel} />
          <div class="m-s"><span>{disk === null ? NONE : fmtDiskPair(n.disk_used_gb, n.disk_total_gb)}</span></div>
        </div>
        <div>
          <div class="m-t">
            <span class="k">{L.traffic}</span>
            {n.cycle_quota_gb
              ? <Pct column value={cp} class={`v${cp >= warnPct ? " warn" : ""}`} />
              : <span class="v">{L.unlimited}</span>}
          </div>
          <Meter pct={n.cycle_quota_gb ? cp : 0} warnAt={warnPct} errAt={Math.max(warnPct, 97)} marker={n.cycle_quota_gb ? warnPct : undefined} label={L.traffic} />
          <div class="m-s">
            <span>{n.cycle_quota_gb ? `${fmtBytes(n.cycle_used_bytes)} / ${fmtGiB(n.cycle_quota_gb, n.quota_decimal)}` : fmtBytes(n.cycle_used_bytes)}</span>
          </div>
        </div>
      </div>

      <div class="net">
        <div class="rs">
          <span class="io up"><Icon name="up" size={12} />{net ? <Rate bps={n.tx_bps} /> : <RateNone />}</span>
          <span class="io dn"><Icon name="down" size={12} />{net ? <Rate bps={n.rx_bps} /> : <RateNone />}</span>
        </div>
        <div class="tr"><Spark a={(net && t?.rx) || EMPTY_RING} b={(net && t?.tx) || EMPTY_RING} cap={NODE_POINTS} tick={t?.n ?? 0} /></div>
      </div>

      <PingRows n={n} t={t} targetMap={targetMap} />
      <CardFoot node={n} today={today} />
    </Frame>
  );
});

/* --------------------------------------------------------------------- list */

type ColumnKey = Extract<SortKey, "cpu" | "ram" | "quota" | "uptime">;

function NodeTable({ list, hub, sortBy, ascending, sort }: {
  list: NodeState[]; hub: HubState; sortBy: SortKey; ascending: boolean;
  sort: (key: SortKey, ascending?: boolean) => void;
}) {
  const warnPct = (hub.site.traffic_warn_pct ?? 85) || Infinity;
  const t = board();
  const c = common();
  const column = (key: ColumnKey, cls: string, label: string) => {
    const active = sortBy === key;
    const reset = active && ascending;
    return (
      <th class={cls} aria-sort={active ? ascending ? "ascending" : "descending" : undefined}>
        <button type="button" data-sort={key} title={reset ? t.sort.rank : t.sort[key] + (active ? " ↑" : " ↓")}
          onClick={() => sort(reset ? "rank" : key, active && !ascending)}>{label}</button>
      </th>
    );
  };
  return (
    <div class="tbl nodes">
      <table>
        <thead>
          <tr>
            <th>{t.colNode}</th>
            {column("cpu", "r c-m", "CPU")}
            {column("ram", "r c-m", "RAM")}
            <th class="r c-m c-d">{c.disk}</th>
            {column("quota", "r c-m c-x", t.traffic)}
            <th class="r c-r c-x">{t.colUp}</th>
            <th class="r c-r c-x">{t.colDown}</th>
            {column("uptime", "r c-u c-x", t.colUptime)}
          </tr>
        </thead>
        <tbody>
          {list.map((n) => {
            const cp = cyclePct(n.cycle_used_bytes, n.cycle_quota_gb);
            const fresh = hasLiveMetrics(n);
            const stale = n.online && !fresh;
            const waiting = n.metric_age_sec === null ? c.awaiting : c.stale;
            // Bar first, figure last: the figure shares its right edge with the column head.
            const disk = diskPercent(n);
            const diskLabel = fresh ? c.disk : c.lastDisk;
            const none = <span class="i3">{NONE}</span>;
            const bar = (v: number, lbl: string) => <span class="mb"><Meter pct={v} label={lbl} /><Pct column value={v} class="num" /></span>;
            const mb = (v: number, lbl: string) => (fresh ? bar(v, lbl) : none);
            return (
              <tr key={n.id} data-place={n.id} class="click" onClick={() => navigate({ kind: "detail", nodeId: n.id })}>
                <td>
                  <div class="nm">
                    <span class={`sd${stale ? " stale" : n.online ? "" : " off"}`} role="img" title={stale ? waiting : undefined} aria-label={stale ? waiting : n.online ? c.online : c.offline} />
                    {n.region ? <span class="tag">{n.region}</span> : null}
                    <a class="nm-n" href={`/node/${encodeURIComponent(n.id)}`} onClick={(e) => { e.stopPropagation(); follow(e); }}>{n.name}</a>
                  </div>
                </td>
                <td class="r">{mb(n.cpu ?? 0, "CPU")}</td>
                <td class="r">{mb(n.ram_pct ?? 0, "RAM")}</td>
                <td class="r c-d" title={!fresh && disk !== null ? diskLabel : undefined}>{disk === null ? none : bar(disk, diskLabel)}</td>
                <td class="r c-x">
                  {n.cycle_quota_gb ? (
                    <span class="mb">
                      <Meter pct={cp} warnAt={warnPct} errAt={Math.max(warnPct, 97)} label={t.traffic} />
                      <Pct column value={cp} class={`num${cp >= warnPct ? " warn" : ""}`} />
                    </span>
                  ) : <span class="i3">{t.unlimited}</span>}
                </td>
                <td class="r c-x">{fresh && !n.net_invalid ? <Rate bps={n.tx_bps} /> : none}</td>
                <td class="r c-x">{fresh && !n.net_invalid ? <Rate bps={n.rx_bps} /> : none}</td>
                <td class="r c-x num i2">{stale ? <span class="warn">{waiting}</span> : fresh ? labelFor(n) : <span class="err off-t">{fmtOffline(n.last_seen, hub.server_ts)}</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* -------------------------------------------------------------------- board */

export function BoardView({ hub, theme, trail }: BoardViewProps) {
  if (hub.is_admin) hub = { ...hub, nodes: hub.nodes.filter(n => n.access_state !== 3) };
  const saved = savedPlace<{ region: string|null; search: string; group: string; sortBy: SortKey; ascending: boolean; filter: NodeFilter; view: ViewKind }>();
  const [region, setRegion] = useState<string | null>(saved?.region ?? null);
  const [search, setSearch] = useState(saved?.search ?? "");
  const [group, setGroup] = useState(saved?.group ?? "");
  const [sortBy, setSortBy] = useState<SortKey>(saved?.sortBy ?? "rank");
  const [ascending, setAscending] = useState(saved?.ascending ?? false);
  const sort = (key: SortKey, asc = false) => { setSortBy(key); setAscending(asc); };
  const [filter, setFilter] = useState<NodeFilter>(saved?.filter ?? "all");
  const [view, setView] = useState<ViewKind>(() =>
    saved?.view ?? (storageGet(VIEW_KEY) === "table" ? "table" : "cards")
  );
  useReturnPlace({ region, search, group, sortBy, ascending, filter, view });

  const curLang = lang();
  const regions = useMemo(() => summariseRegions(hub.nodes), [hub.nodes, curLang]);
  const targetKey = hub.ping_targets.map(p => [p.id, p.name, p.carrier, p.protocol, p.enabled].join(":")).join("|");
  const targetMap = useMemo(() => new Map(hub.ping_targets.filter(p => p.enabled !== false).map(p => [p.id, p])), [targetKey]);
  const warnPct = (hub.site.traffic_warn_pct ?? 85) || Infinity;

  // Clear stale region filter if that region disappears from the board.
  useEffect(() => {
    if (region !== null && !regions.some((r) => r.code === region)) {
      setRegion(null);
    }
  }, [region, regions]);

  const candidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return hub.nodes
      .filter((n) => {
        if (region !== null && n.region !== region) return false;
        if (group && n.group?.toLowerCase() !== group.toLowerCase()) return false;
        if (q && ![n.group || "", ...(n.tags ?? []), n.name, n.id, n.region, n.region_name || "", regionName(n.region, n.region_name)].some((s) => s.toLowerCase().includes(q))) return false;
        return true;
      });
  }, [hub.nodes, region, search, curLang, group]);

  // Use the hub's business day. Only invalidate memoized cards at midnight UTC+8.
  const today = Math.floor((hub.server_ts + 28800) / 86400) * 86400000;
  const list = useMemo(() => {
    return candidates.filter((n) => matchesFilter(n, filter, warnPct, today))
      .sort((a, b) => {
        if (sortBy === "rank") return byRank(a, b);
        const direction = ascending ? -1 : 1;
        if (sortBy === "quota") {
          const missing = Number(!(a.cycle_quota_gb > 0)) - Number(!(b.cycle_quota_gb > 0));
          return missing || direction * compareQuota(a, b) || byRank(a, b);
        }
        if (sortBy === "expiry") return compareExpiry(a, b, today) || byRank(a, b);
        if (a.online !== b.online) return a.online ? -1 : 1;
        if (sortBy !== "traffic" && hasLiveMetrics(a) !== hasLiveMetrics(b)) return hasLiveMetrics(a) ? -1 : 1;
        if (sortBy !== "traffic" && !hasLiveMetrics(a)) return byRank(a, b);
        if (sortBy === "cpu") return direction * ((b.cpu ?? 0) - (a.cpu ?? 0)) || byRank(a, b);
        if (sortBy === "ram") return direction * ((b.ram_pct ?? 0) - (a.ram_pct ?? 0)) || byRank(a, b);
        if (sortBy === "traffic") return b.cycle_used_bytes - a.cycle_used_bytes || byRank(a, b);
        return direction * ((b.online_sec ?? 0) - (a.online_sec ?? 0)) || byRank(a, b);
      });
  }, [candidates, filter, warnPct, sortBy, ascending, today]);

  const pickView = (v: ViewKind) => { setView(v); storageSet(VIEW_KEY, v); };
  const t = board();
  const filters = [regions.find(r => r.code === region)?.name, group, search.trim(), filter === "all" ? "" : t.filter[filter]].filter(Boolean);
  const scope: Scope = {
    list, active: !!filters.length, label: filters.length > 1 ? overview().result : filters[0] || overview().all,
    clear: () => { setRegion(null); setSearch(""); setGroup(""); setFilter("all"); }
  };
  const sorts = SORT_KEYS.map((k) => ({ value: k, label: t.sort[k] + (ascending && sortBy === k ? " ↑" : "") }));

  return (
    <>
      <Summary hub={hub} theme={theme} trail={trail} regions={regions} region={region} setRegion={setRegion} scope={scope} />

      <div class="bar-h">
        <label class="search">
          <Icon name="search" size={14} />
          <input
            id="culse-search"
            class="input"
            type="text"
            placeholder={t.searchLabel} title={overview().search}
            aria-label={t.searchLabel}
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setSearch(""); (e.target as HTMLInputElement).blur(); } }}
          />
          {search ? null : <kbd>/</kbd>}
        </label>
        <div class="node-filters" role="group" aria-label={t.filterLabel}>
          {FILTERS.map((key) => (
            <button key={key} type="button" aria-pressed={filter === key}
              data-filter={key} onClick={() => setFilter(key)}>
              {t.filter[key]}<span class="num">{candidates.filter((n) => matchesFilter(n, key, warnPct, today)).length}</span>
            </button>
          ))}
        </div>
        <div class="r">
          <BoardTools group={group} nodes={hub.nodes} change={setGroup} sorted={sortBy !== "rank"}
            reset={() => { setGroup(""); sort("rank"); }}>
            <Select label={t.sortLabel} value={sortBy} options={sorts} onChange={k => sort(k)} />
          </BoardTools>
          <Seg label={t.viewLabel} value={view} onChange={pickView} options={viewOpts()} />
        </div>
      </div>

      {list.length === 0 ? (
        <div class="empty f6-empty">{t.none}
          {scope.active && <button type="button" class="btn sm" onClick={scope.clear}>{overview().clear}</button>}
        </div>
      ) : view === "cards" ? (
        <div class="grid f6-grid">
          {list.map((n) => {
            const nt = trail.nodes.get(n.id);
            return <NodeCard key={n.id} n={n} today={today} warnPct={warnPct} targetMap={targetMap} t={nt} tick={(nt?.n ?? 0) + (nt?.pingSeq ?? 0) * 0.0001} />;
          })}
        </div>
      ) : (
        <NodeTable list={list} hub={hub} sortBy={sortBy} ascending={ascending} sort={sort} />
      )}
    </>
  );
}
