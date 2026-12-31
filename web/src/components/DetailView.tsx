import { createCursor, stamp } from "./history-hooks";
import { eventTime, metricRanges as RANGES, preferred, rangeForEvent } from "../inspection";
import { storageGet, storageSet } from "../theme";
import { sourcePage } from "../return-place";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { HistoryRange, HubState, NodeHistoryResponse, ThemeId } from "../types";
import { EMPTY_RING, NODE_POINTS, type LiveTrail } from "../live";
import { HistoryBand } from "./HistoryBand";
import { LatencyPlot } from "./LatencyPlot";
import { StatusText } from "./Overview";
import { historyLabels } from "../i18n/history";
import { api } from "../api";
import {
  billingLabel, cyclePct, daysLeft, fmtBytes, fmtDaysLeft, fmtDiskPair, fmtGiB, fmtMemPair, fmtMoney, fmtPrice,
  fmtUptime, monthlyPrice, zramRatio
} from "../format";
import { fmtLoad } from "./BoardView";
import { diskPercent, EXPIRY_SOON_DAYS, hasLiveMetrics, nextReset, trafficBudget } from "../monitor";
import { Icon } from "./Icon";
import { Meter } from "./Meter";
import { Bytes, Pct, Rate, RateNone, columnDigits } from "./Num";
import { Spark } from "./Spark";
import { Seg, errText, useLazyChunk } from "./ui";
import { follow } from "../router";
import type { ChartViewState } from "./ScopeCharts";
import { lang } from "../i18n";
import { common } from "../i18n/common";
import { detail } from "../i18n/detail";

interface DetailViewProps {
  hub: HubState;
  theme: ThemeId;
  trail: LiveTrail;
  nodeId: string;
}

const loadCharts = () => import("./ScopeCharts");

type HistoryState =
  /** prev: the range shown before, kept on screen until this one arrives */
  | { kind: "loading"; range: HistoryRange; prev?: NodeHistoryResponse }
  | { kind: "ready"; range: HistoryRange; data: NodeHistoryResponse }
  | { kind: "failed"; range: HistoryRange; message: string };

const Back = () => {
  const source = sourcePage() ?? "/";
  const label = source.startsWith("/admin/") ? historyLabels().backEvent : detail().allNodes;
  return <a class="bk" href={source} aria-label={label} data-tip={label} onClick={follow}><Icon name="back" size={16} /></a>;
};

/** The performance panels, named here so their boxes hold their place while the chart chunk loads. */
const CHART_KEYS = ["cpu", "mem", "disk", "psi"] as const;

const RANGE_PREF = "culse.resources.range";
/** A range gains a point as often as the tier behind it is written: every minute, ten minutes or hour. */
const REFRESH_MS: Record<HistoryRange, number> = { "1h": 60_000, "24h": 60_000, "7d": 600_000, "30d": 600_000, "1y": 3_600_000 };

const NONE = "—";

/** Sets technical values in the detail mono+CJK face: crisp monospace for Latin/digits, clean CJK sans for Chinese. */
function Row({ k, m, children }: { k: string; m?: boolean; children: ComponentChildren }) {
  return <div><dt>{k}</dt><dd class={m ? "detail-mono m" : "detail-mono"}>{children}</dd></div>;
}

function Gauge({ k, note, hint, v, pct, warnAt, errAt, marker, children }: {
  k: string; note?: string; hint?: string; v: ComponentChildren; pct: number; warnAt?: number; errAt?: number; marker?: number; children: ComponentChildren;
}) {
  return (
    <div class="gz">
      <div class="g-k">{k}{note ? <em title={hint || note}>{note}</em> : null}</div>
      <div class="g-v">{v}</div>
      <Meter pct={pct} warnAt={warnAt} errAt={errAt} marker={marker} label={k} />
      <div class="g-s">{children}</div>
    </div>
  );
}

export function DetailView({ hub, trail, nodeId }: DetailViewProps) {
  const node = hub.nodes.find((n) => n.id === nodeId);
  const clock = useMemo(createCursor, [nodeId]);
  const [eventAt, setEventAt] = useState(() => eventTime(location.search, hub.server_ts));
  const [initial] = useState(() => eventAt ? rangeForEvent(eventAt,hub.server_ts) : undefined);
  const [range, setRange] = useState<HistoryRange>(() => initial ?? preferred(storageGet(RANGE_PREF), RANGES, "24h"));
  const [historyState, setHistoryState] = useState<HistoryState>({ kind: "loading", range });
  const [chunk, retryChunk] = useLazyChunk(true, loadCharts);
  const [histTry, setHistTry] = useState(0);

  // History keeps up with the hub: aborted cleanly on range switch or unmount, and refreshed
  // as often as its tier gains a point or when returning to the tab.
  useEffect(() => {
    if (!node) return;
    const id = node.id;
    let alive = true;
    let seq = 0, loaded = false;
    let timer = 0, timeout = 0;
    let activeAc: AbortController | null = null;

    const load = (first: boolean) => {
      const mine = ++seq;
      activeAc?.abort();
      clearTimeout(timeout);
      const ac = new AbortController();
      timeout = window.setTimeout(() => ac.abort(new DOMException("Request timed out", "TimeoutError")), 15_000);
      activeAc = ac;
      const current = () => alive && mine === seq;
      // A range switch keeps what is on screen (dimmed) until the new range arrives, never a blank.
      if (first) {
        setHistoryState((s) => {
          const shown = s.kind === "ready" ? s.data : s.kind === "loading" ? s.prev : undefined;
          return { kind: "loading", range, prev: shown && shown.node_id === id ? shown : undefined };
        });
      }
      api
        .getHistory(id, range, ac.signal)
        .then((data) => {
          if (current()) {
            loaded = true;
            setHistoryState({ kind: "ready", range, data });
          }
        })
        .catch((err) => {
          if (!current() || (err instanceof DOMException && err.name === "AbortError")) return;
          // A background refresh failure keeps the curves already on screen; an initial/switch failure surfaces an error.
          // The raw code is kept and put into words when shown, so it follows a language switch.
          if (first) {
            const msg = err instanceof Error ? err.message : "Failed to fetch";
            setHistoryState({ kind: "failed", range, message: msg });
          }
        }).finally(() => { if (current()) clearTimeout(timeout); });
    };

    const arm = () => {
      clearInterval(timer);
      timer = window.setInterval(() => { if (!document.hidden) load(false); }, REFRESH_MS[range]);
    };
    const onShow = () => {
      if (!document.hidden) { load(!loaded); arm(); return; }
      ++seq;
      clearTimeout(timeout);
      clearInterval(timer);
      activeAc?.abort();
    };
    if (!document.hidden) { load(true); arm(); }
    document.addEventListener("visibilitychange", onShow);
    return () => {
      alive = false;
      clearTimeout(timeout);
      activeAc?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [node?.id, range, hub.is_admin, histTry]);

  const retryHistory = useCallback(() => setHistTry((n) => n + 1), []);

  const curLang = lang();
  const chartView: ChartViewState = useMemo(() => {
    const s = historyState;
    if (s.kind === "ready" && s.data.node_id === nodeId) {
      return s.range === range ? { kind: "ready", history: s.data } : { kind: "ready", history: s.data, stale: true };
    }
    if (s.kind === "loading" && s.prev && s.prev.node_id === nodeId) return { kind: "ready", history: s.prev, stale: true };
    if (s.kind === "failed" && s.range === range) return { kind: "failed", message: errText(s.message) };
    return { kind: "loading" };
  }, [historyState, range, nodeId, curLang]);

  const t = detail();
  const c = common();

  if (!node) {
    return <div class="ph"><Back /><h1>{c.nodeMissing}</h1></div>;
  }

  const warnPct = (hub.site.traffic_warn_pct ?? 85) || Infinity;
  const cp = cyclePct(node.cycle_used_bytes, node.cycle_quota_gb);
  const nt = trail.nodes.get(node.id);
  const on = hasLiveMetrics(node);
  const rates = on && !node.net_invalid;
  const disk = diskPercent(node);
  const quota = hub.is_admin && node.cpu_quota_milli && node.cores && node.cpu_quota_milli < node.cores*1000
    ? c.cpuLimit + " " + c.cores(node.cpu_quota_milli/1000) : undefined;
  const free = hub.is_admin && disk !== null && node.disk_free_mib != null
    ? c.diskFree + " " + columnDigits(fmtBytes(node.disk_free_mib * 2**20),8) : undefined;
  const budget = trafficBudget(node, hub.server_ts);
  const forecast = on && budget?.remaining && node.forecast_day && node.forecast_days &&
    node.forecast_days >= 3 && node.forecast_days <= 7 &&
    node.forecast_day >= Math.floor(hub.server_ts / 86400) * 86400 && node.forecast_day < budget.reset
    ? new Date(node.forecast_day * 1000).toISOString().slice(5,10).replace("-", "/") : null;

  const price = fmtPrice(node.price, node.currency, node.bill_cycle);
  const perMonth = monthlyPrice(node.price, node.bill_cycle);
  const left = daysLeft(node.expires_at, hub.server_ts * 1000);
  const hasBilling = !!price || left !== null || !!node.public_remark || !!(hub.is_admin && node.private_remark);

  return (
    <div class="detail net-first v10">
      {eventAt != null && <div class="inspect-time" role="status">
        <span>{historyLabels().locate} · {stamp(eventAt)} UTC+8</span>
        {hub.server_ts-eventAt >= 365*86400 ? <span>{historyLabels().expired}</span> :
          eventAt >= Math.floor(hub.server_ts/60)*60 ? <span>{historyLabels().waitMinute}</span> : null}
        <button type="button" class="btn ghost sm" onClick={() => {
          history.replaceState(history.state, "", location.pathname);
          setEventAt(null);
        }}>{historyLabels().clearEvent} ×</button>
      </div>}
      <div class="ph">
        <Back />
        {node.region ? <span class="tag">{node.region}</span> : null}
        <h1 title={node.name}>{node.name}</h1>
        <StatusText node={node} detail />
        {hub.is_admin ? (
          <div class="r">
            <a class="btn" href={`/admin/nodes/${encodeURIComponent(node.id)}`} onClick={follow}>{c.edit}</a>
          </div>
        ) : null}
      </div>

      <section class="pane gauges">
        <Gauge k="CPU" note={quota || (node.cores ? c.cores(node.cores) : undefined)}
          hint={quota && node.cores ? c.cores(node.cores) + " · " + quota : undefined} v={on ? <Pct value={node.cpu ?? 0} /> : <span class="i3">{NONE}</span>} pct={on ? node.cpu ?? 0 : 0}>
          {c.load} {on ? `${fmtLoad(node.load1)} ${fmtLoad(node.load5)} ${fmtLoad(node.load15)}` : NONE}
        </Gauge>
        <Gauge k="RAM" v={on ? <Pct value={node.ram_pct ?? 0} /> : <span class="i3">{NONE}</span>} pct={on ? node.ram_pct ?? 0 : 0}>
          {fmtMemPair(on ? node.ram_used_mb : null, node.ram_total_mb)}
        </Gauge>
        <Gauge k={!on && disk !== null ? c.lastDisk : c.disk} note={free}
          hint={free ? free + " · " + c.diskFreeHint : undefined} v={disk === null ? NONE : <Pct value={disk} />} pct={disk ?? 0}>
          {disk === null ? NONE : fmtDiskPair(node.disk_used_gb, node.disk_total_gb)}
        </Gauge>
        <Gauge
          k={t.cycleTraffic}
          note={budget ? historyLabels().remaining + " " + columnDigits(fmtBytes(budget.remaining), 8) : undefined}
          v={node.cycle_quota_gb ? <Pct value={cp} class={cp >= warnPct ? "warn" : ""} /> : fmtBytes(node.cycle_used_bytes)}
          pct={node.cycle_quota_gb ? cp : 0}
          warnAt={warnPct}
          errAt={Math.max(warnPct, 97)}
          marker={node.cycle_quota_gb ? warnPct : undefined}
        >
          {node.cycle_quota_gb ? <>
            <span class="scope-amount"><span class="scope-used">{fmtBytes(node.cycle_used_bytes)}</span> / {fmtGiB(node.cycle_quota_gb, node.quota_decimal)}</span>
          </> : t.noQuota}
          {forecast ? <span class="scope-forecast warn"
            title={`${billingLabel(node.cycle_mode)} · ${historyLabels().basedOn(node.forecast_days!)}`}>
            {historyLabels().forecast(forecast)}
          </span> : <span class="scope-period"> · {billingLabel(node.cycle_mode)}</span>}
        </Gauge>
        <HistoryBand nodeId={node.id} key={node.id} />
      </section>

      <div class="duo">
        <section class="pane">
          <h2>{t.system}</h2>
          <dl class="kv">
            {(node.group || node.tags?.length) ? <Row k={historyLabels().classification}>
              {[node.group, ...(node.tags ?? [])].filter(Boolean).join(" · ")}
            </Row> : null}
            <Row k={t.os}>{node.os_full || node.os_family || "—"}</Row>
            <Row k={t.arch}>{[node.arch, node.virt].filter(Boolean).join(" · ") || "—"}</Row>
            {hub.is_admin && node.kernel ? <Row k={t.kernel}>{node.kernel}</Row> : null}
            <Row k={t.uptime}>{on ? fmtUptime(node.uptime) : "—"}</Row>
            <Row k={t.processes} m>{on ? node.processes ?? NONE : NONE}</Row>
            {hub.is_admin ? <Row k="CPU steal" m>{on && node.steal_permille != null
              ? `${(node.steal_permille / 10).toFixed(1)}%` : NONE}</Row> : null}
            <Row k={t.diskRead} m>{on && node.disk_read_bps != null ? <Rate bps={node.disk_read_bps} /> : NONE}</Row>
            <Row k={t.diskWrite} m>{on && node.disk_write_bps != null ? <Rate bps={node.disk_write_bps} /> : NONE}</Row>
            <Row k="Swap" m>{node.swap_total_mb ? fmtMemPair(on ? node.swap_used_mb : null, node.swap_total_mb) : <span class="i3">{t.off}</span>}</Row>
            <Row k="ZRAM" m>
              {node.zram_total_mb || node.zram_orig_mb || node.zram_orig_bytes ? (() => {
                if (!on) return NONE;
                const orig = node.zram_orig_bytes ?? node.zram_orig_mb ?? 0;
                const compr = node.zram_compr_bytes ?? node.zram_compr_mb ?? 0;
                const ratio = orig > 0 && compr > 0 ? zramRatio(orig, compr) : "";
                const pair = fmtMemPair(node.zram_orig_mb, node.zram_total_mb || node.zram_orig_mb);
                return ratio ? `${pair} · ${t.zramRatio(ratio)}` : pair;
              })() : <span class="i3">{t.off}</span>}
            </Row>
          </dl>

          {hasBilling ? (
            <>
              <h2>{t.billing}</h2>
              <dl class="kv">
                <Row k={t.price} m>
                  {price || c.free}
                  {perMonth !== null ? <span class="i3">{t.perMonth(fmtMoney(perMonth, node.currency))}</span> : null}
                </Row>
                <Row k={t.expires} m>
                  {left === null ? c.noExpiry : (
                    <>
                      {node.expires_at}
                      <span class={left < 0 ? "err" : left <= EXPIRY_SOON_DAYS ? "warn" : "i3"}>{fmtDaysLeft(left)}</span>
                    </>
                  )}
                </Row>
                {node.public_remark ? <Row k={t.note}>{node.public_remark}</Row> : null}
                {hub.is_admin && node.private_remark ? <Row k={t.privateNote}>{node.private_remark}</Row> : null}
              </dl>
            </>
          ) : null}
        </section>

        <section class="pane net-pane">
          <h2>{t.network}</h2>
          <div class="d-net">
            <span class="io up"><Icon name="up" size={14} />{rates ? <Rate bps={node.tx_bps} /> : <RateNone />}</span>
            <span class="io dn"><Icon name="down" size={14} />{rates ? <Rate bps={node.rx_bps} /> : <RateNone />}</span>
          </div>
          <div class="d-tr"><Spark a={(rates && nt?.rx) || EMPTY_RING} b={(rates && nt?.tx) || EMPTY_RING} cap={NODE_POINTS} tick={nt?.n ?? 0} hero /></div>
          <dl class="kv">
            <Row k={t.conns} m>{on ? <>
              <span class="connections">TCP {columnDigits(node.tcp ?? 0, 6)}</span>
              <span class="connections i3">UDP {columnDigits(node.udp ?? 0, 6)}</span>
            </> : NONE}</Row>
            <Row k={t.resetAt} m>
              <time>{new Date(nextReset(node, hub.server_ts) * 1000).toISOString().slice(0, 10)} 00:00 UTC</time>
            </Row>
            <Row k={t.totalTraffic} m>
              <span class="io up"><Icon name="up" size={12} /><Bytes bytes={node.total_tx_bytes} /></span>
              <span class="io dn"><Icon name="down" size={12} /><Bytes bytes={node.total_rx_bytes} /></span>
            </Row>
          </dl>

          <LatencyPlot nodeId={node.id} key={node.id} nodes={hub.nodes} clock={clock} eventAt={eventAt} initial={initial} />
        </section>
      </div>

      <section class="pane">
        <div class="charts-h">
          <h2>{t.history}</h2><span class="pf-caption">{t.perf.clock}</span>
          <Seg label={t.rangeLabel} value={range} onChange={r => { setRange(r); storageSet(RANGE_PREF, r); }} options={RANGES.map((r) => ({ value: r, label: t.range[r] }))} />
        </div>
        {chunk.kind === "ready" ? (
          <chunk.mod.ScopeCharts cursor={clock} eventAt={eventAt} state={chartView} key={node.id}
            node={node.name} range={range} onChange={r => { setRange(r); storageSet(RANGE_PREF, r); }} onRetry={retryHistory} />
        ) : (
          <div class="charts">
            {CHART_KEYS.map((k) => (
              <div key={k} class="chart">
                <div class="chart-h"><span class="t">{t.charts[k]}</span></div>
                <div class="nodata">
                  {chunk.kind === "failed" ? (
                    <>
                      <span>{t.chartsFailed}</span>
                      <button type="button" class="btn sm" onClick={retryChunk}>{c.retry}</button>
                    </>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
