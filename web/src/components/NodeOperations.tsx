import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { follow, navigate } from "../router";
import { api } from "../api";
import type { HubState, NodeState } from "../types";
import { nodeLabels } from "../i18n/node-options";
import { opsText } from "../i18n/operations";
import { common } from "../i18n/common";
import { langTag } from "../i18n";
import { createTrail, recordState } from "../live";
import { NodeCard } from "./BoardView";
import { ActionNote, ArmedButton, Fold } from "./admin-ui";
import { Select, useAction } from "./ui";

function PublicCard({ state }: { state: HubState }) {
  const t = opsText(), node = state.nodes[0];
  const { targetMap, trail } = useMemo(() => {
    const trail = createTrail();
    recordState(trail, state);
    return { targetMap: new Map(state.ping_targets.map(p => [p.id, p])), trail };
  }, [state]);
  if (!node) return <p class="sec-help">{t.hidden}</p>;
  return <div class="draft-grid">
    <div class="p9-public">
      <NodeCard preview n={node} today={Math.floor((state.server_ts + 28800) / 86400) * 86400000}
        warnPct={state.site.traffic_warn_pct ?? 85} targetMap={targetMap} t={trail.nodes.get(node.id)} tick={0} />
    </div>
    <dl>
      <dt>{t.details}</dt><dd>{[node.region_name || node.region, node.os_full, node.arch, node.virt,
        node.cores && common().cores(node.cores), node.ram_total_mb && node.ram_total_mb + " MiB",
        node.disk_total_gb && node.disk_total_gb + " GiB"].filter(Boolean).join(" · ") || "—"}</dd>
      <dt>{t.labels}</dt><dd>{[node.group, ...node.tags ?? []].filter(Boolean).join(" · ") || "—"}</dd>
      <dt>{t.note}</dt><dd>{node.public_remark || t.empty}</dd>
      <dt>{t.current}</dt>
    </dl>
  </div>;
}

/** Only issue a read-only guest projection for the expanded draft. Changing or
 * hiding the draft immediately removes the old result, including a slow response. */
export function GuestReview({ draft, hidden }: { draft: string | null; hidden: boolean }) {
  const t = opsText();
  const [open, setOpen] = useState(false), [version, retry] = useState(0);
  const [result, show] = useState<{ key: string; data?: HubState }>();
  const panel = useRef<HTMLDivElement>(null);
  const lastHeight = useRef(0);
  useLayoutEffect(() => {
    if (!open || hidden || !draft) lastHeight.current = 0;
    else if (result?.key === draft && result.data && panel.current)
      lastHeight.current = panel.current.offsetHeight;
  }, [result, open, hidden, draft]);
  useEffect(() => {
    show(undefined);
    if (!open || !draft || hidden) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.previewNode(draft, controller.signal).then(data => {
        if (!controller.signal.aborted && data.is_admin === false) show({ key: draft, data });
      }).catch(() => {
        if (!controller.signal.aborted) show({ key: draft });
      });
    }, 300);
    const expiry = setTimeout(() => { controller.abort(); show(old => old ?? { key: draft }); }, 15000);
    return () => { clearTimeout(timer); clearTimeout(expiry); controller.abort(); };
  }, [open, draft, hidden, version]);
  return <div class="guest-review"><Fold title={t.preview} onToggle={setOpen}>
    {open && (hidden ? <p class="sec-help">{t.hidden}</p> : !draft ? <p class="sec-help">{t.invalid}</p> :
      result?.key !== draft ? <div style={{ minHeight: `${lastHeight.current}px` }} role="status"><span class="sec-help">{t.loading}</span></div> :
      result.data ? <div ref={panel}><PublicCard state={result.data} /></div> :
        <p class="sec-help" role="alert">{t.failed} <button type="button" class="btn sm" onClick={() => retry(version+1)}>{common().retry}</button></p>)}
  </Fold></div>;
}

const two = (v: number) => String(v).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${two(d.getMonth()+1)}-${two(d.getDate())}`;
const clockText = (d: Date) => `${two(d.getHours())}:${two(d.getMinutes())}`;

function QuietUntil({ now, locked, start }: { now: number; locked: boolean; start: (end: number) => void }) {
  const t = opsText();
  const [day, setDay] = useState(() => localDay(new Date((now+3600)*1000)));
  const [clock, setClock] = useState(() => clockText(new Date((now+3600)*1000)));
  const today = localDay(new Date(now*1000));
  const dates = useMemo(() => {
    const noon = new Date(today + "T12:00");
    // Add calendar days, not 24-hour intervals, across a daylight saving change.
    return Array.from({ length: 8 }, (_, i) => {
      const d = new Date(noon);
      d.setDate(noon.getDate()+i);
      return { value:localDay(d), label:localDay(d) };
    });
  }, [today]);
  const selected = dates.some(d => d.value === day) ? day : today;
  const date = new Date(`${selected}T${clock}`);
  const end = date.getTime()/1000;
  const valid = /^\d\d:\d\d$/.test(clock) && clockText(date) === clock && localDay(date) === selected &&
    end > now && end <= now + 7*86400;
  return <div class="ops-row ops-custom" inert={locked || undefined}>
    <Select label={t.until} options={dates} value={selected} onChange={setDay} />
    <input class="input mono ops-clock" aria-label={t.until + " HH:mm"} placeholder="HH:mm" maxLength={5}
      autoComplete="off" value={clock} aria-invalid={!valid} onInput={e => setClock(e.currentTarget.value)}
      onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
    <button type="button" class="btn ops-start" disabled={locked || !valid} onClick={() => start(end)}>{t.start}</button>
    <span class={valid ? "i3" : "err"}>{t.local}</span>
  </div>;
}

export function NodeOperations({ node, now, revision, disabled, changed }: {
  node: NodeState; now: number; revision?: number; disabled: boolean;
  changed: (revision: number | undefined) => Promise<unknown>
}) {
  const [open, setOpen] = useState(false);
  const [custom, choose] = useState(false);
  const act = useAction(), t = opsText();
  const locked = disabled || act.phase === "busy";
  const until = node.mute_until || 0, paused = node.access_state === 1;
  const status = paused ? t.paused : until ? t.until + " " + new Date(until*1000).toLocaleString(langTag(),
    { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }) :
    node.access_state === 2 ? t.pending : "";
  const send = (value: number | "pause" | "archive") => act.run(async () => {
    const result = await api.nodeOperation(node.id, revision, value === "archive" ? { archive:true } :
      value === "pause" ? { pause:true } : { mute_until:value });
    choose(false);
    if (value === "archive") navigate("/admin/nodes", true);
    await changed(result.revision);
  });
  return <div class="node-operations">
    <Fold title={[t.title, status].filter(Boolean).join(" · ")} onToggle={setOpen}>
      {open && (paused ? <p class="sec-help ops-paused">{t.again}</p> : <>
        <div class="ops-row">
          <span>{t.quiet}</span>
          {until ? <button type="button" class="btn ops-end" disabled={locked} onClick={() => void send(0)}>{t.end}</button> :
            <>
              <button type="button" class="btn ops-30" disabled={locked} onClick={() => void send(now+1800)}>{t.half}</button>
              <button type="button" class="btn ops-120" disabled={locked} onClick={() => void send(now+7200)}>{t.two}</button>
              <button type="button" class="btn ghost" disabled={locked} aria-expanded={custom} onClick={() => choose(!custom)}>{t.custom}</button>
            </>}
        </div>
        {custom && !until && <QuietUntil now={now} locked={locked} start={end => void send(end)} />}
        <p class="sec-help">{t.hint}</p>
        <div class="ops-row">
          <ArmedButton class="btn ops-pause" label={t.pause} confirm={t.confirm} disabled={locked} onConfirm={() => send("pause")} />
          <span class="sec-help">{t.revoke}</span>
        </div>
        {disabled && <p class="sec-help">{t.saveFirst}</p>}
      </>)}
      {open && <div class="ops-row">
        <ArmedButton class="btn ops-archive" label={t.archive} confirm={t.confirmArchive} disabled={locked} onConfirm={() => send("archive")} />
        <span class="sec-help">{t.archiveHint}</span>
      </div>}
      {open && <ActionNote action={act} />}
    </Fold>
  </div>;
}

export function Archive({ nodes, revision, changed }: {
  nodes: NodeState[]; revision?: number; changed: () => Promise<unknown>
}) {
  const t = opsText(), act = useAction();
  if (!nodes.length) return null;
  return <div class="archive-list">
    <Fold title={`${t.archived} · ${nodes.length}`}>
      <p class="sec-help">{t.restoreHint}</p>
      {nodes.map(n => <div class="session-row" key={n.id}>
        <a href={`/node/${encodeURIComponent(n.id)}`} onClick={follow}>{n.name}</a>
        <a href={`/admin/nodes/${encodeURIComponent(n.id)}/events`} onClick={follow}>{nodeLabels().events}</a>
        <ArmedButton class="btn ops-restore" label={t.restore} confirm={t.confirmRestore} disabled={act.phase === "busy"}
          onConfirm={() => act.run(async () => {
            await api.nodeOperation(n.id, revision, {archive:false});
            await changed();
          })} />
      </div>)}
      <ActionNote action={act} />
    </Fold>
  </div>;
}
