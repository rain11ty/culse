import { useState } from "preact/hooks";
import { renewalText, releaseText } from "../i18n/operations";
import { storageGet, storageSet } from "../theme";
import { renewalWindow } from "../overview";
import { fmtMoney, fmtPrice } from "../format";
import { overview } from "../i18n/overview";
import { AgentVersions } from "./AgentVersions";
import { Archive } from "./NodeOperations";
import { api } from "../api";
import { nodeMatches } from "../form";
import { admin } from "../i18n/admin";
import { board } from "../i18n/board";
import { common } from "../i18n/common";
import { nodeLabels } from "../i18n/node-options";
import { agentIdentity, badGroup, badTags, normalized, parseTags, previewLabels } from "../node-options";
import { toggle } from "../probes";
import { follow, navigate } from "../router";
import type { HubState, NodeState } from "../types";
import { CopyIcon, Field, Fold, Sec, SheetNote, useLeaveGuard } from "./admin-ui";
import { byRank } from "./BoardView";
import { Icon } from "./Icon";
import { GroupInput } from "./NodeOptions";
import { GroupPicker, StatusText } from "./Overview";
import { Checkbox, ActionButton, useAction } from "./ui";

const display = (group = "", tags: string[] = []) => [group || nodeLabels().ungrouped, ...tags].join(" · ");
const visibility = (n: NodeState) => n.public_labels && !n.hidden ? nodeLabels().public : nodeLabels().private;

export function AgentInfo({ node: n, full }: { node: NodeState; full?: boolean }) {
  const t = nodeLabels(), { edition } = agentIdentity(n);
  const features = [n.net_v1 && t.nic, n.net_v1 && "ICMP", n.disk_read_bps != null && t.io,
    n.processes != null && t.proc].filter(Boolean).join(" · ");
  const label = `Agent ${n.agent_version ? "v" + n.agent_version : "—"} · ${t[edition]}`;
  const hint = [features && t.features + " · " + features, n.net_v1 && t.icmpHint].filter(Boolean).join("\n");
  return full ? <p class="sec-help agent-info" title={n.net_v1 ? t.icmpHint : undefined}>
    {label}{features && <span> · {features}</span>}
  </p> : <small title={hint || undefined}>{label}</small>;
}

const MASK = "culse.hide.addresses";
function Identity({ node: n, masked }: { node: NodeState; masked: boolean }) {
  return <div class="p9-ident">
    {masked && (n.ip4 || n.ip6) && <span class="i3" aria-label={releaseText().private}>••••••</span>}
    {!masked && n.ip4 && <div class="ip"><span>{n.ip4}</span><CopyIcon text={n.ip4} label="IPv4" /></div>}
    {!masked && n.ip6 && <div class="ip"><span>{n.ip6}</span><CopyIcon text={n.ip6} label="IPv6" /></div>}
    {!n.ip4 && !n.ip6 && <span class="i3">{agentIdentity(n).seen ? nodeLabels().noAddress : admin().nodes.neverConnected}</span>}
    <AgentInfo node={n} />
  </div>;
}

function RenewalPlan({ nodes, hub }: { nodes: NodeState[]; hub: HubState }) {
  const { fx } = hub.site, t = renewalText(), o = overview();
  const [open, toggle] = useState(false);
  const {rows,total,missing} = renewalWindow(nodes,hub.server_ts,fx);
  if (!rows.length) return null;
  const amount = (value:number) => fmtMoney(value, "CNY");
  const converted = fx && rows.some(r => r.node.price && r.node.currency !== "CNY" && r.value !== null);
  return <div class="renewal-plan">
    <Fold onToggle={toggle} title={`${t.title} · ${total === null ? t.incomplete(missing) : amount(total)}`}>
      {open && <>
        <p class="sec-help">{t.help}{converted && ` ${fx.cached ? o.cached : o.rates} ${fx.date}`}</p>
        {rows.map(({node:n,due,value}) => <div class="session-row" key={n.id + due}>
          <time dateTime={due}>{due.slice(5).replace("-","/")}</time>
          <a href={`/admin/nodes/${encodeURIComponent(n.id)}`} onClick={follow}>{n.name}</a>
          <span>{fmtPrice(n.price,n.currency,n.bill_cycle) || t.unpriced}</span>
          <span>{value !== null ? amount(value) : n.price ? t.rate : "—"}</span>
        </div>)}
      </>}
    </Fold>
  </div>;
}

export function NodesAdmin({ hub, onRefresh }: { hub: HubState; onRefresh: () => Promise<unknown> }) {
  const a = admin(), t = nodeLabels(), c = common(), b = board();
  const archived = hub.nodes.filter(n => n.access_state === 3);
  const active = hub.nodes.filter(n => n.access_state !== 3);
  const [masked, mask] = useState(() => storageGet(MASK) === "1");
  const [group, choose] = useState(""), [query, search] = useState("");
  const [batch, bulk] = useState(false), [picked, select] = useState<string[]>([]);
  const [next, move] = useState(""), [ungroup, clearGroup] = useState(false);
  const [add, append] = useState(""), [remove, drop] = useState("");
  const [review, preview] = useState("");
  const action = useAction();
  const busy = action.phase === "busy";
  const rows = [...active].sort(byRank).filter(n => (!group || n.group?.toLowerCase() === group.toLowerCase()) && nodeMatches(n, query));
  const selected = rows.filter(n => picked.includes(n.id));
  const dest = ungroup ? "" : next.trim() || undefined;
  const plus = parseTags(add), minus = parseTags(remove);
  const changes = previewLabels(selected, dest, plus, minus);
  const touched = changes.filter(v => v.changed).length;
  const signature = JSON.stringify(changes.map(v => [v.node.id, v.node.group, v.node.tags, visibility(v.node), v.node.name]));
  const conflict = plus.some(tag => minus.some(r => normalized(r) === normalized(tag)));
  const error = conflict ? t.conflict : badGroup(dest ?? "") ? t.badGroup :
    badTags(plus) || badTags(minus) || changes.some(v => v.invalid) ? t.badTags :
    review && signature !== review ? t.refresh : "";
  const guard = useLeaveGuard(batch && (!!next || ungroup || !!add || !!remove));
  const reset = () => {
    select([]); preview(""); move(""); clearGroup(false); append(""); drop(""); bulk(false);
  };
  const apply = () => action.run(async () => {
    await api.batchLabels({
      if_revision: hub.site.nodes_revision,
      ids: selected.map(n => n.id), group: dest,
      ...(plus.length ? { add_tags: plus } : {}), ...(minus.length ? { remove_tags: minus } : {})
    });
    reset();
    await onRefresh();
  });
  const click = (n: NodeState) => (e: MouseEvent) => {
    if ((e.target as Element).closest("a, button, input, label") || window.getSelection()?.toString()) return;
    if (batch) select(toggle(picked, n.id));
    else navigate("/admin/nodes/" + encodeURIComponent(n.id));
  };
  return <>
    <div class="ph x-heading">
      <h1>{c.nav.nodes}<span class="num">{active.length}</span></h1>
      <div class="r">
        {active.length > 0 && <button type="button" class="btn" disabled={busy}
          onClick={() => { action.reset(); if (batch) reset(); else bulk(true); }}>{batch ? t.exit : t.batch}</button>}
        {!batch && <a class="btn primary" href="/admin/add" onClick={follow}><Icon name="plus" size={14} />{a.editor.addNode}</a>}
      </div>
    </div>
    {!!active.length && !review && <div class="x-filter">
      <label class="search">
        <Icon name="search" size={14} />
        <input type="text" class="input" id="culse-search" placeholder={b.search} aria-label={b.searchLabel} value={query}
          onInput={e => { search(e.currentTarget.value); select([]); }}
          onKeyDown={e => { if (e.key === "Escape") { search(""); select([]); e.currentTarget.blur(); } }} />
        {!query && <kbd>/</kbd>}
      </label>
      <GroupPicker value={group} nodes={active} change={v => { choose(v); select([]); }} />
      {!batch && <button class="btn ghost mask-address" type="button" aria-pressed={masked}
        onClick={() => { mask(!masked); storageSet(MASK,masked ? "0" : "1"); }}>
        {masked ? releaseText().reveal : releaseText().private}</button>}
      {batch && <label class="x-check"><Checkbox checked={rows.length > 0 && selected.length === rows.length}
        disabled={!rows.length} onChange={e => select(e.currentTarget.checked ? rows.map(n => n.id) : [])} />
        {t.selectAll} · {selected.length}/{rows.length}</label>}
    </div>}
    {!review && <section class={"x-table p9-nodes" + (batch ? " bulk" : "")} aria-label={c.nav.nodes}>
      {rows.map(n => <div key={n.id} class={"x-node" + (picked.includes(n.id) ? " x-picked" : "")} onClick={click(n)}>
        {batch && <Checkbox aria-label={t.select + " " + n.name} checked={picked.includes(n.id)}
          onChange={() => select(toggle(picked,n.id))} />}
        <div class="x-id">
          {n.region && <span class="tag">{n.region}</span>}
          <div><b title={n.id}>{n.name}</b><span title={display(n.group, n.tags)}>{display(n.group, n.tags)}</span></div>
        </div>
        <Identity node={n} masked={masked} />
        <StatusText node={n} />
        {batch ? <span class="i3">{visibility(n)}</span> : <span class="p9-actions">
          <a class="btn ghost" href={`/admin/nodes/${encodeURIComponent(n.id)}/events`} aria-label={n.name + " " + t.timeline}
            onClick={follow}>{t.events}</a>
          <a class="btn ghost" href={`/admin/nodes/${encodeURIComponent(n.id)}`} onClick={follow}>{c.edit}</a>
        </span>}
      </div>)}
      {!rows.length && <div class="empty">{active.length ? b.none : a.nodes.empty}</div>}
    </section>}
    {batch && <div class="pane sheet">
      <Sec title={review ? t.preview : t.batch}>
        {review ? <>
          <p class="sec-help">{t.selected} {selected.length} · {t.changedCount} {touched}</p>
          {changes.map(({ node: n, tags, group: g, changed }) => <div class="x-diff" key={n.id}>
            <b>{n.name}<small>{visibility(n)}</small></b>
            <span>{display(n.group, n.tags)}</span><span>→</span><span>{changed ? display(g, tags) : t.unchanged}</span>
          </div>)}
        </> : <>
          <div class="fg n3">
            <GroupInput nodes={active} batch value={next} set={move} disabled={ungroup} />
            <Field label={t.addTags}><input class="input" placeholder={t.tagPh} value={add} onInput={e => append(e.currentTarget.value)} /></Field>
            <Field label={t.removeTags}><input class="input" placeholder={t.tagPh} value={remove} onInput={e => drop(e.currentTarget.value)} /></Field>
          </div>
          <label class="x-check"><Checkbox checked={ungroup} onChange={() => clearGroup(!ungroup)} />{t.ungroup}</label>
        </>}
        <p class="sec-help x-tip">{t.labelsOnly}</p>
      </Sec>
      <div class="sheet-f">
        <SheetNote failure={error || action.message} held={guard.held} />
        {guard.held && <button type="button" class="btn" onClick={guard.discard}>{a.discard}</button>}
        {review ? <>
          <button type="button" class="btn" disabled={busy} onClick={() => { preview(""); action.reset(); }}>{t.back}</button>
          <ActionButton action={action} done={a.saved} class="btn primary" disabled={!!error || !touched}
            onClick={() => { void guard.saveThenLeave(apply); }}>{t.apply} · {touched}</ActionButton>
        </> : <button type="button" class="btn primary" disabled={!!error || !touched} onClick={() => preview(signature)}>{t.preview}</button>}
      </div>
    </div>}
    {!batch && <RenewalPlan nodes={active} hub={hub} />}
    {!batch && <AgentVersions release={hub.agent_release} nodes={active} />}
    {!batch && <Archive nodes={archived} revision={hub.site.nodes_revision} changed={onRefresh} />}
    {!batch && action.phase === "done" && <p role="status" class="x-caption">{a.saved}</p>}
  </>;
}
