import { useState } from "preact/hooks";
import { api } from "../api";
import type { LatencyHistory, LatencyRange, NodeState } from "../types";
import type { Comparison } from "../inspection";
import { historyLabels } from "../i18n/history";
import { overview } from "../i18n/overview";
import { stamp, useWindowData } from "./history-hooks";
import { CompactSelect, Seg } from "./ui";

type Tool = "counts" | "percentiles" | "compare";

interface ToolsProps {
  data: LatencyHistory;
  nodeId: string;
  range: LatencyRange;
  nodes: NodeState[];
  choose: (comparison: Comparison) => void;
  children: preact.ComponentChildren;
}

function Quality({ data, range, nodeId }: Pick<ToolsProps, "data" | "range" | "nodeId">) {
  const t = historyLabels(), o = overview();
  const names = [o.telecom, o.unicom, o.mobile];
  const { value, failed, retry } = useWindowData(nodeId + "/" + range, signal => api.getQuality(nodeId, range, signal), 0);
  if (failed) return <button type="button" class="btn sm" onClick={retry}>{t.failed} ↻</button>;
  if (!value) return <p role="status">{t.loading}</p>;
  const number = (v?:number) => v == null ? "—" : v.toFixed(1);
  // The plot can be pinned while this tab is still closed. Statistics use
  // their own window and never replace a point in the frozen chart.
  const same = data.epoch === value.epoch && value.end - value.start === data.step * data.count;
  const moved = same && value.start !== data.start;
  let partial = !same;
  let few = false;
  return <>
    <table class="t10-stats">
      <caption>{stamp(value.start)} – {stamp(value.end)} · ms</caption>
      <thead><tr><th>{t.replyCount}</th><th>P50</th><th>P95</th><th>{t.variation}</th><th>{t.lastLoss}</th></tr></thead>
      <tbody>{names.map((name,i) => {
        const row = data.series.find(v => v.carrier === i+1);
        const raw = value.series.find(v => v.carrier === i+1 && v.target_id === row?.target_id && v.protocol === row?.protocol);
        const q = same && raw?.complete ? raw : undefined;
        if (row && !q) partial = true;
        // With fewer than 20 successful replies, the nearest-rank P95 is the maximum.
        const sparse = q?.answered != null && q.answered > 0 && q.answered < 20;
        if (sparse) few = true;
        return <tr key={i}><th scope="row">{name} <span class="t10-answered i3">{q?.answered ?? "—"}</span></th>
          <td>{number(q?.p50)}</td><td>{number(q?.p95)}{sparse && q?.p95 != null && "*"}</td>
          <td>{number(q?.variation)}</td><td title={q?.last_loss ? stamp(q.last_loss) : undefined}>
            {q?.last_loss ? stamp(q.last_loss,"time") + ":" + String(q.last_loss%60).padStart(2,"0") : "—"}
          </td></tr>;
      })}</tbody>
    </table>
    {few && <p class="t10-low-count">{t.smallSample}</p>}
    <p class={moved && !partial ? "t10-window-note" : undefined}>
      {partial ? t.partialQuality : moved ? t.movedWindow : t.qualityHelp}
    </p>
  </>;
}

function Peers({ nodes, nodeId, data, choose }: ToolsProps) {
  const t = historyLabels(), o = overview();
  const names = [o.telecom, o.unicom, o.mobile];
  const routes = data.series.filter(r => r.target_id && r.protocol && r.points.length);
  const [carrier, pick] = useState<number>(routes[0]?.carrier ?? 0);
  const [peers, setPeers] = useState<string[]>([]);
  const target = routes.find(r => r.carrier === carrier);
  const choices = nodes.filter(n => n.id !== nodeId && n.access_state !== 3 &&
    n.pings?.some(p => p.target_id === target?.target_id));
  const selected = peers.filter(id => choices.some(n => n.id === id));
  const current = selected.length ? selected : choices.slice(0, 1).map(n => n.id);
  return <div class="t10-peers">
    <Seg label={t.selectLine} value={String(carrier)}
      options={names.map((label, i) => ({value: String(i+1), label, disabled: !routes.some(r => r.carrier === i+1)}))}
      onChange={s => { pick(Number(s)); setPeers([]); }} />
    {!current.length ? <p>{t.noMatch}</p> : <>
      <div class="t10-choice">
        {[0,1].map(i => <CompactSelect key={i} value={current[i] ?? ""} label={t.chooseNodes+" "+(i+1)}
          options={[
            ...(i === 1 ? [{value:"", label:"＋"}] : []),
            ...choices.map(n => ({value:n.id, label:n.name, disabled:n.id === current[1-i]})),
          ]}
          onChange={id => {
            const ids = current.slice();
            ids[i] = id;
            setPeers(ids.filter(Boolean));
          }} />)}
        <button type="button" class="btn sm" onClick={() => choose({carrier, peers:current})}>{t.overlay}</button>
      </div>
      <p>{t.chooseNodes} · {t.lineHelp}</p>
    </>}
  </div>;
}

/** Reuse the plot's existing footprint. No extra query until explicitly opened. */
export function ProbeTools(props: ToolsProps) {
  const [tool, set] = useState<Tool>("counts");
  const t = historyLabels();
  return <div class="t10-samples">
    <Seg<Tool> label={t.samples} value={tool} onChange={set} options={[
      {value:"counts",label:t.counts}, {value:"percentiles",label:t.quantiles}, {value:"compare",label:t.peers}
    ]} />
    {tool === "counts" ? props.children : tool === "compare" ? <Peers {...props}/> :
      props.data.step > 600 ? <p>{t.noQuality}</p> : <Quality {...props}/>}
  </div>;
}
