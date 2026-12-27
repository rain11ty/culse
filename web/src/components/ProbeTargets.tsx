import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { LIMITS, limited, parseIntRange } from "../form";
import { DEFAULT_PROBE_INTERVAL_SEC, type LiveTrail } from "../live";
import { hasLiveMetrics } from "../monitor";
import {
  assigned, capacity, endpoint, icmpBlocked, matchesTarget, probeEditor, toggle, trace, trend,
  TARGET_LIMIT, type ProbeEditor
} from "../probes";
import type { Carrier, HubState, NodeState, PingTarget, ProbeScope } from "../types";
import { admin } from "../i18n/admin";
import { common } from "../i18n/common";
import { overview } from "../i18n/overview";
import { probeLabels } from "../i18n/probes";
import { Icon } from "./Icon";
import { columnDigits } from "./Num";
import { Checkbox, ActionButton, Seg, Select, useAction, type Action } from "./ui";
import { ArmedButton, Cell, Field, Sec, SheetNote, Switch, useLeaveGuard } from "./admin-ui";

type Kind = "all" | "tcp" | "icmp";
type Patch = (v: Partial<ProbeEditor>) => void;

function Delay({ target, hub, trail }: { target: PingTarget; hub: HubState; trail: LiveTrail }) {
  const data = trend(hub.nodes, target, trail), t = probeLabels();
  return <span class={data ? "p9-delay" : "p9-delay muted"} aria-label={data ? undefined : t.noSample}
    title={data ? t.trend + " · " + data.count + " " + t.unit : t.noSample}>
    <svg width="74" height="20" viewBox="0 0 100 26" aria-hidden="true">
      {data && <path d={trace(data.points)} fill="none" stroke="currentColor" stroke-width="1.25"
        stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />}
      {data?.losses.map(i => <circle key={i} cx={1 + i * 98 / 23} cy="24" r="1.5" fill="var(--err)" />)}
    </svg>
    <span>{data?.latest != null ? <>{columnDigits(Math.round(data.latest), 5)} <small>ms</small></> : "—"}</span>
  </span>;
}

function scopeText(p: PingTarget, nodes: NodeState[]) {
  const t = probeLabels();
  if (p.enabled === false) return t.inactive;
  if (!p.scope || p.scope === "all") return t.all;
  const group = nodes.filter(n => p.ids?.includes(n.id));
  return (p.scope === "only" ? "" : t.except + " ") +
    (group.length === 1 ? group[0].name : group.length + " " + t.unit);
}

export function support(n: NodeState, id: number, icmp: boolean) {
  const t = probeLabels();
  if (icmp && !n.net_v1) return n.agent_version ? t.blocked : t.missing;
  if (icmp && icmpBlocked(n)) return t.permission;
  const error = hasLiveMetrics(n) && n.pings.find(p => p.target_id === id)?.error;
  if (!error) return "";
  if (error === "dns") return t.dns;
  if (!icmp) return t.unavailable;
  return error === "permission" ? t.permission : t.unsupported;
}

function Fields({ edit, original, nodes, patch }: {
  edit: ProbeEditor; original?: PingTarget; nodes: NodeState[]; patch: Patch;
}) {
  const t = probeLabels(), a = admin().targets, o = overview();
  const tcp = edit.protocol === "tcp";
  const changed = original && ((original.protocol ?? "tcp") !== edit.protocol ||
    original.host?.toLowerCase() !== edit.host.trim().toLowerCase() || (tcp && original.port !== +edit.port));
  const selected = nodes.filter(n => assigned(edit, n.id));
  const reason = (n: NodeState) => support(n, changed ? 0 : edit.id, !tcp);
  const issues = new Map<string, string[]>();
  if (edit.enabled) for (const n of selected) {
    const message = reason(n);
    if (!message) continue;
    const group = issues.get(message);
    if (group) group.push(n.name);
    else issues.set(message, [n.name]);
  }
  return <>
    <Sec title={edit.id ? t.edit : t.add}>
      <div class="fg">
        <Field w={2} label={a.name}><input class="input" placeholder={a.namePh} value={edit.name}
          {...limited(name => patch({ name }), LIMITS.targetName)} /></Field>
        <Cell w={2} label={t.protocol}>
          <Seg label={t.protocol} value={edit.protocol} onChange={protocol => patch({ protocol, port: protocol === "icmp" ? "" : edit.port || "443" })}
            options={[{ value: "tcp", label: "TCPing" }, { value: "icmp", label: "ICMP Ping" }]} />
        </Cell>
        <Field w={tcp ? 2 : 3} label={a.host}><input class="input mono" value={edit.host} spellcheck={false}
          {...limited(host => patch({ host }), LIMITS.host)} /></Field>
        {tcp && <Field label={a.port}><input class="input mono" type="number" min={1} max={65535} value={edit.port}
          onInput={e => patch({ port: e.currentTarget.value })} /></Field>}
        <Field label={a.interval} hint={a.sec}><input class="input mono" type="number" aria-label={t.interval} min={5} max={3600}
          value={edit.interval} onInput={e => patch({ interval: e.currentTarget.value })} /></Field>
        <Cell label={t.role} w={2}>
          <Select label={t.role} value={String(edit.carrier)}
            options={[t.custom, o.telecom, o.unicom, o.mobile].map((label, i) => ({ value: String(i), label }))}
            onChange={v => patch({ carrier: Number(v) as Carrier })} />
        </Cell>
        <Cell label={t.active}><div class="ctl"><Switch label={t.active} checked={edit.enabled} onChange={enabled => patch({ enabled })} /></div></Cell>
      </div>
      {changed && <p class="sec-help x-tip">{t.changed}</p>}
    </Sec>
    <Sec title={t.scope}>
      <Seg<ProbeScope> label={t.scope} value={edit.scope} options={[
        { value: "all", label: t.all }, { value: "only", label: t.only }, { value: "exclude", label: t.exclude }
      ]} onChange={scope => patch({ scope, ids: [] })} />
      {edit.scope !== "all" && <div class="x-ticks x-tgap">
        {nodes.map(n => {
          const issue = reason(n);
          return <label class="x-check" key={n.id}>
            <Checkbox checked={edit.ids.includes(n.id)} onChange={() => patch({ ids: toggle(edit.ids, n.id) })} />
            <span>{n.name}{issue && <small>{issue}</small>}</span>
          </label>;
        })}
      </div>}
      <p class="sec-help x-tip">
        {t.selected} {edit.enabled ? selected.length : 0} {t.unit}
        {edit.enabled && selected.length <= 3 && " · " + (selected.map(n => n.name).join(", ") || t.none)}
        {" · "}{edit.scope === "only" ? t.fixed : t.future}
      </p>
      {[...issues].map(([message, names]) => <p key={message} class="sec-help x-tip warn">
        {message} · {names.length > 3 ? names.length + " " + t.unit : names.join(", ")}
      </p>)}
    </Sec>
  </>;
}

function validated(edit: ProbeEditor, hub: HubState, action: Action) {
  const error = (message: string) => { action.fail(() => message); return null; };
  const t = probeLabels(), a = admin().targets;
  const host = edit.host.trim(), name = edit.name.trim();
  const port = edit.protocol === "tcp" ? parseIntRange(edit.port, 1, 65535) : 0;
  const interval = parseIntRange(edit.interval, 5, 3600);
  if (!name) return error(t.unnamed);
  if (!host || /[\s/]/.test(host)) return error(a.errHost);
  if (port === null) return error(a.errPort);
  if (interval === null) return error(a.errInterval);
  if (edit.scope === "only" && !edit.ids.length && edit.enabled) return error(t.required);
  const { id, enabled, carrier, protocol, scope, ids } = edit;
  const target = { id, enabled, name, host, port, carrier, protocol, scope, ids, interval_sec: interval };
  const next = [...hub.ping_targets.filter(p => p.id !== id), target];
  const previous = hub.ping_targets.find(p => p.id === id);
  const sameIcmp = previous?.protocol === "icmp" && previous.enabled !== false &&
    previous.host?.toLowerCase() === host.toLowerCase();
  const future = capacity(next.filter(p => assigned(p, "")));
  if (future) return error(t.future + " · " + t[future]);
  for (const n of hub.nodes) {
    if (enabled && protocol === "icmp" && assigned(target, n.id) && icmpBlocked(n) &&
        !(sameIcmp && assigned(previous!, n.id))) return error(n.name + " · " + common().errors.icmp_blocked);
    const problem = capacity(next.filter(p => assigned(p, n.id)));
    if (problem) return error(n.name + " · " + t[problem]);
  }
  return target;
}

interface Props {
  hub: HubState;
  trail: LiveTrail;
  disabled: boolean;
  onEditing: (active: boolean) => void;
  onRefresh: () => Promise<unknown>;
}

export function ProbeTargets({ hub, trail, onEditing, disabled, onRefresh }: Props) {
  const t = probeLabels(), a = admin(), c = common(), targets = hub.ping_targets;
  const [kind, choose] = useState<Kind>("all"), [query, search] = useState("");
  const [edit, setEdit] = useState<ProbeEditor | null>(null);
  const field = useRef<HTMLInputElement>(null), panel = useRef<HTMLFormElement>(null);
  const baseline = useRef(""), trigger = useRef<HTMLButtonElement>(null);
  const action = useAction();
  const busy = action.phase === "busy";
  const active = !!edit, creating = edit?.id === 0;
  const original = targets.find(p => p.id === edit?.id);
  const dirty = active && (creating || JSON.stringify(edit) !== JSON.stringify(probeEditor(original)));
  const guard = useLeaveGuard(dirty);
  const filtered = targets.filter(p => (kind === "all" || kind === (p.protocol ?? "tcp")) && matchesTarget(p, query));
  const signature = () => JSON.stringify([targets, hub.nodes.map(n => n.id).sort()]);
  const clear = () => { choose("all"); search(""); };
  const finish = () => {
    setEdit(null);
    onEditing(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const cancel = () => { if (!busy) { action.reset(); finish(); } };
  const begin = (button: HTMLButtonElement, p?: PingTarget) => {
    if (edit && edit.id === p?.id) return cancel();
    if (dirty || busy || disabled) return;
    baseline.current = signature();
    trigger.current = button;
    action.reset();
    setEdit(probeEditor(p, kind === "icmp"));
    onEditing(true);
  };
  useLayoutEffect(() => {
    if (!active) return;
    const el = panel.current;
    el?.querySelector("input")?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }, [edit?.id]);
  useEffect(() => {
    if (!active || busy || guard.held) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) cancel();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [active, busy, guard.held]);

  const save = (remove: boolean) => {
    if (!edit || baseline.current !== signature()) {
      action.fail(() => t.stale);
      return Promise.resolve(false);
    }
    const target = remove ? null : validated(edit, hub, action);
    if (!target && !remove) return Promise.resolve(false);
    const next: Record<string, unknown>[] = [];
    for (const p of targets) {
      if (p.id !== edit.id) next.push({ id: p.id });
      else if (target) next.push(target);
    }
    if (creating && target) next.push(target);
    const index = creating ? next.length - 1 : targets.indexOf(original!);
    const reset = target && (!matchesTarget(target, query) || (kind !== "all" && kind !== target.protocol));
    return action.run(async () => {
      await api.savePings(next, hub.site.nodes_revision);
      await onRefresh();
      if (reset) clear();
      finish();
      if (target) requestAnimationFrame(() => {
        const rows = document.querySelectorAll<HTMLButtonElement>(".p9-line");
        const position = reset ? index : creating ? rows.length - 1 : filtered.indexOf(original!);
        rows[position]?.focus();
      });
    });
  };

  const form = edit && <form class="sheet p9-editor" id="probe-editor" ref={panel} noValidate aria-label={creating ? t.add : t.edit}
    onSubmit={e => { e.preventDefault(); if (!busy) void guard.saveThenLeave(() => save(false)); }}>
    <Fields edit={edit} original={original} nodes={hub.nodes}
      patch={v => { if (!busy) { action.reset(); setEdit({ ...edit, ...v }); } }} />
    <div class="x-save">
      {!creating && <ArmedButton label={t.remove} confirm={a.confirm} disabled={busy} onConfirm={() => save(true)} />}
      <SheetNote failure={action.message} held={guard.held} />
      {dirty && !guard.held && !action.message && <span class="note held" role="status">{a.unsaved}</span>}
      <button type="button" class="btn" disabled={busy} onClick={guard.held ? guard.discard : cancel}>{guard.held ? a.discard : a.cancel}</button>
      <ActionButton action={action} done={a.saved} type="submit" class="btn primary" quiet={!dirty}>{t.save}</ActionButton>
    </div>
  </form>;
  const stale = active && signature() !== baseline.current;
  const creatingOrMoved = creating || (active && !filtered.some(p => edit.id === p.id));
  return <>
    <div class="ph x-heading">
      <h1>{t.title}<span class="num">{targets.length}</span></h1>
      <div class="r"><button class="btn" type="button" disabled={disabled || active || targets.length >= TARGET_LIMIT}
        title={targets.length >= TARGET_LIMIT ? t.max : undefined} onClick={e => begin(e.currentTarget)}>
        <Icon name="plus" />{t.add}</button></div>
    </div>
    <div class="p9-controls">
      <div inert={active || undefined} class={active ? "pending" : ""}>
        <Seg<Kind> label={t.filter} value={kind} onChange={choose} options={[
          { value: "all", label: t.allKinds }, { value: "tcp", label: "TCPing" }, { value: "icmp", label: "ICMP" }
        ]} />
      </div>
      <div class="p9-query">
        <Icon name="search" size={15} />
        <input type="text" id="culse-search" aria-label={t.search} placeholder={t.placeholder} aria-keyshortcuts="/"
          ref={field} value={query} disabled={active} onInput={e => search(e.currentTarget.value)}
          onKeyDown={e => { if (e.key === "Escape") { search(""); field.current?.blur(); } }} />
        {query ? <button type="button" class="btn ghost sq" disabled={active} aria-label={t.clear}
          onClick={() => { search(""); field.current?.focus(); }}>×</button> : <kbd aria-hidden="true">/</kbd>}
      </div>
    </div>
    <section class="pane p9-probes" aria-label={t.title}>
      {stale && <p class="sec-help err" role="alert">{t.stale}</p>}
      {creatingOrMoved && form}
      {filtered.map(p => {
        const opened = edit?.id === p.id, addr = endpoint(p), scope = scopeText(p, hub.nodes);
        return <div key={p.id} class={"p9-probe" + (opened ? " editing" : "")}>
          <button type="button" id={"probe-" + p.id} class="p9-line" aria-expanded={opened}
            aria-label={(opened ? dirty ? t.close : t.collapse : c.edit) + " " + p.name} aria-describedby={"info-" + p.id}
            aria-controls={opened ? "probe-editor" : undefined} disabled={disabled || busy || (dirty && !opened)}
            onClick={e => begin(e.currentTarget, p)}>
            <span class="p9-addr"><strong title={p.name}>{p.name}</strong><span title={addr}>{addr}</span></span>
            <span class="p9-data" id={"info-" + p.id}>
              <span class="p9-method">{p.protocol === "icmp" ? "ICMP" : "TCPing"}<span> · </span>{a.targets.secN(p.interval_sec ?? DEFAULT_PROBE_INTERVAL_SEC)}</span>
              <span class="p9-scope" title={scope}>{scope}</span>
              <Delay target={p} hub={hub} trail={trail} />
            </span>
            <Icon name="chevron" size={15} />
          </button>
          {opened && form}
        </div>;
      })}
      {!filtered.length && !active && <div class="p9-empty" role="status">{targets.length ? t.noMatch : t.empty}
        {!!targets.length && <button type="button" class="btn" onClick={clear}>{t.clear}</button>}
      </div>}
    </section>
    <div class="p9-caption"><span>{t.trend}</span><span>{t.limit}</span></div>
  </>;
}
