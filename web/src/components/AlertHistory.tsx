import { savedPlace, useReturnPlace } from "../return-place";
import { follow } from "../router";
import { historyLabels } from "../i18n/history";
import { useEffect, useMemo, useState } from "preact/hooks";
import { api } from "../api";
import type { AlertEvent, NodeState } from "../types";
import { alertHistory } from "../i18n/alert-history";
import { langTag } from "../i18n";

const PAGE_SIZE = 10;
const describe = (labels: Record<string, string>, key: string) => Object.hasOwn(labels, key) ? labels[key] : key;

export function AlertHistory({ nodes, testPhase }: { nodes: NodeState[]; testPhase: string }) {
  const t = alertHistory();
  const [entries, setEntries] = useState<AlertEvent[]>([]);
  const [page, setPage] = useState(() => savedPlace<{page:number}>()?.page ?? 0);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    let controller: AbortController | undefined;
    let timer = 0, timeout = 0;
    const stop = () => {
      clearTimeout(timer);
      clearTimeout(timeout);
      controller?.abort();
      controller = undefined;
    };
    const load = async () => {
      stop();
      if (document.hidden) return;
      const active = new AbortController();
      controller = active;
      timeout = window.setTimeout(() => active.abort(), 15_000);
      let delay = 60_000;
      try {
        const rows = await api.alertHistory(active.signal);
        if (controller !== active || active.signal.aborted) return;
        setEntries(rows);
        setStatus("ready");
        if (rows.some((r) => r.state === "queued")) delay = 5_000;
      } catch {
        if (controller === active) setStatus("error");
      } finally {
        if (controller === active) {
          clearTimeout(timeout);
          controller = undefined;
          timer = window.setTimeout(load, delay);
        }
      }
    };
    void load();
    document.addEventListener("visibilitychange", load);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", load);
    };
  }, [revision, testPhase]);

  const pages = Math.ceil(entries.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pages - 1));
  useReturnPlace({page:current}, status === "ready");
  const names = new Map(nodes.map((n) => [n.id, n.name]));
  const locale = langTag();
  const time = useMemo(() => new Intl.DateTimeFormat(locale, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }), [locale]);
  const refresh = () => { setStatus("loading"); setRevision((n) => n + 1); setPage(0); };
  return (
    <section class="pane events" aria-labelledby="event-title">
      <div class="events-h">
        <div>
          <h2 id="event-title">{t.title}</h2>
          <p class="sec-help">{t.retention}</p>
        </div>
        <button type="button" class="btn" onClick={refresh} disabled={status === "loading"}>{t.refresh}</button>
      </div>
      {status === "error" && <p role="alert" class="note err">{t.unavailable}</p>}
      {!entries.length && status !== "error" && <p class="events-empty" role="status">
        {status === "loading" ? t.loading : t.empty}
      </p>}
      {entries.length > 0 && (
        <div class="events-list">
          <div class="event-row event-head" aria-hidden="true">
            <span>{t.time}</span><span>{t.node}</span><span>{t.event}</span><span>{t.channel}</span><span>{t.result}</span>
          </div>
          {entries.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map((row) => {
            const outcome = row.state === "sent" ? "ok" :
              row.state === "failed" || row.state === "rejected" ? "err" :
              row.state === "unconfigured" ? "i3" : "warn";
            const date = new Date(row.ts * 1000);
            const validDate = Number.isFinite(date.getTime());
            const name = row.node ? names.get(row.node) || row.node : t.all;
            return (
              <div class="event-row" key={row.id}>
                <time dateTime={validDate ? date.toISOString() : undefined} class="i3 num">{validDate ? time.format(date) : "—"}</time>
                {row.node && names.has(row.node) && validDate && row.ts > 0 ?
                  <a class="event-node inspect-link" data-place={row.id} title={historyLabels().locate + " · " + name}
                    href={`/node/${encodeURIComponent(row.node)}?at=${row.ts}`} onClick={follow}>{name}</a> :
                  <span class="event-node" title={name}>{name}</span>}
                <span class="event-kind">
                  {describe(t.kind, row.kind)}
                  {row.detail && <span class="i3"> · {describe(t.metric, row.detail)}</span>}
                  {(row.kind === "node_recovered" || row.kind === "network_recovered") && <span class="i3"> · {t.duration(row.duration)}</span>}
                </span>
                <span class="event-channel i2">{row.channel === "none" ? t.none : row.channel === "telegram" ? "Telegram" : "Webhook"}</span>
                <span class={`event-result ${outcome}`}>
                  {t.state[row.state]}{row.code >= 300 && <span class="num"> · {row.code}</span>}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {pages > 1 && <div class="events-pages">
        <button type="button" class="btn" disabled={!current} onClick={() => setPage(current - 1)}>{t.previous}</button>
        <span class="num i2">{current + 1} / {pages}</span>
        <button type="button" class="btn" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>{t.next}</button>
      </div>}
    </section>
  );
}
