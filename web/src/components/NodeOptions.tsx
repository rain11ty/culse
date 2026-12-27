import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { admin } from "../i18n/admin";
import { nodeLabels } from "../i18n/node-options";
import { probeLabels } from "../i18n/probes";
import { nodeGroups } from "../overview";
import { hasLiveMetrics } from "../monitor";
import { fmtBytes } from "../format";
import {
  badGroup, badTags, billed, interfaceInfo, parseTags, resourceKeys, sameSet,
  type NodeOptions, type ResourceInput
} from "../node-options";
import { NODE_LIMIT, toggle } from "../probes";
import type { BillingMode, HubState, NodeState, SiteState } from "../types";
import { Cell, Field, Switch } from "./admin-ui";
import { support } from "./ProbeTargets";
import { Checkbox, Seg } from "./ui";
import { Icon } from "./Icon";

type Change = (patch: Partial<NodeOptions>) => void;
interface Props { hub: HubState; form: NodeOptions; change: Change }

export function GroupInput({ nodes, value, set, batch = false, disabled }: {
  nodes: NodeState[]; value: string; set: (s: string) => void; batch?: boolean; disabled?: boolean;
}) {
  const t = nodeLabels();
  return <Field label={batch ? t.move : t.group} hint={t.newGroup} error={badGroup(value) ? t.badGroup : undefined}>
    <input class="input" list="node-groups" disabled={disabled} placeholder={batch ? t.keep : t.ungrouped}
      value={value} aria-invalid={badGroup(value)} onInput={e => set(e.currentTarget.value)} />
    <datalist id="node-groups">{nodeGroups(nodes).map(g => <option key={g} value={g} />)}</datalist>
  </Field>;
}

export function LabelFields({ hub, form: f, change }: Props) {
  const t = nodeLabels(), tags = parseTags(f.tags);
  return <>
    <div class="fg">
      <GroupInput nodes={hub.nodes} value={f.group} set={group => change({ group })} />
      <Field label={t.tags} w={2} hint={t.tagHint} error={badTags(tags) ? t.badTags : undefined}>
        <input class="input" placeholder={t.tagPh} value={f.tags} aria-invalid={badTags(tags)} onInput={e => change({ tags: e.currentTarget.value })} />
      </Field>
      <Cell label={t.expose}><div class="ctl">
        <Switch label={t.expose} checked={f.expose} onChange={expose => change({ expose })} />
      </div></Cell>
    </div>
    {!!tags.length && <div class="x-inline x-tip">
      {tags.map(v => <button class="btn sm" type="button" key={v} aria-label={admin().remove + " " + v}
        onClick={() => change({ tags: tags.filter(x => x !== v).join(" ") })}>{v} ×</button>)}
    </div>}
  </>;
}

export function TrafficSources({ node: n, hub, form: f, change, mode, quota }: Props & {
  node: NodeState; mode: BillingMode; quota: number;
}) {
  const t = nodeLabels(), p = probeLabels();
  const { ready, choices, excluded } = interfaceInfo(n);
  const rx = n.cycle_rx_bytes, tx = n.cycle_tx_bytes;
  const charge = billed(mode, rx, tx), limit = quota * 1024 ** 3;
  const pct = limit ? charge * 100 / limit : 0;
  const threshold = hub.site.traffic_warn_pct ?? 85;
  const manual = f.manual;
  const confirmed = n.applied_interfaces ?? [];
  const desired = manual ? f.ifaces : [];
  const pending = !sameSet(confirmed, desired);
  const actual = n.effective_interfaces ?? [];
  const list = [...new Set([...choices, ...f.ifaces])];
  const reason = ready ? "" : n.agent_version && !n.net_v1 ? p.blocked : t.noList;
  return <>
    <div class="x-inline x-tip">
      <span>{t.interface}</span>
      <Seg label={t.interface} value={manual ? "manual" : "auto"}
        options={[{ value: "auto", label: t.automatic }, { value: "manual", label: t.manual, disabled: !ready && !manual }]}
        onChange={v => { if (ready || v === "auto") change({ manual: v === "manual", consent: false }); }} />
      {reason && <span class="i3">{reason}</span>}
      {!!actual.length && <span>{hasLiveMetrics(n) ? t.current : t.previous} {actual.join(" + ")}</span>}
      {pending && <span class="warn">→ {t.pending} {manual ? desired.join(" + ") || "—" : t.automatic}</span>}
    </div>
    {manual && <div class="x-inline x-nets x-tip">
      {list.map(name => <label key={name} class="x-check">
        <Checkbox checked={f.ifaces.includes(name)} disabled={!ready || (!choices.includes(name) && !f.ifaces.includes(name))}
          onChange={() => change({ ifaces: toggle(f.ifaces, name), consent: false })} />
        <span class={!choices.includes(name) ? "warn" : ""}>{name}</span>
      </label>)}
      <span class="i3">{t.sum}</span>
      {f.ifaces.length > 1 && !sameSet(n.interfaces ?? [], f.ifaces) &&
        <label class="x-check"><Checkbox checked={f.consent}
          onChange={e => change({ consent: e.currentTarget.checked })} />{t.confirmSum}</label>}
    </div>}
    {excluded.length > 0 && <details class="sec-help x-tip"><summary>{t.excluded}</summary>{excluded.join(" · ")}</details>}
    {n.net_invalid && <p class="sec-help err">{t.unavailable}</p>}
    <p class="sec-help x-tip">↓ {fmtBytes(rx)} · ↑ {fmtBytes(tx)} · {t.charge}{" "}
      {mode !== n.cycle_mode && <>{fmtBytes(n.cycle_used_bytes)} → </>}<b>{fmtBytes(charge)}</b>
      {limit > 0 && <> / {fmtBytes(limit)} ({pct.toFixed(1)}%) · {t.remaining} {fmtBytes(Math.max(0, limit - charge))}</>}
    </p>
    {mode !== n.cycle_mode && threshold > 0 && pct >= threshold && <p class="sec-help warn">{t.crossed}</p>}
    <p class="sec-help x-tip">{t.onlyFuture}</p>
  </>;
}

function Disclosure({ title, summary, children, initial = false }: {
  title: string; summary: string; children: ComponentChildren; initial?: boolean;
}) {
  const [open, expand] = useState(initial);
  return <div class="x-fold">
    <button class="x-disclosure" type="button" aria-expanded={open} onClick={() => expand(!open)}>
      <strong>{title}</strong><span>{summary}</span><Icon name="chevron" size={14} />
    </button>
    {open && <div class="x-inset">{children}</div>}
  </div>;
}

export function RuleFields({ fields, set, base }: {
  fields: ResourceInput; set: (v: ResourceInput) => void; base?: SiteState;
}) {
  const a = admin().alerts;
  const names = [a.cpu, a.ram, a.disk, a.download, a.upload, a.hold];
  return <div class="fg n3">
    {resourceKeys.map((k, i) => {
      const min = i === 5 ? 1 : 0, max = i < 3 ? 100 : i === 5 ? 86400 : 1000000;
      const unit = i < 3 ? "%" : i === 5 ? a.sec : "Mbps";
      return <Field key={k} label={names[i]} hint={unit}>
        <input class="input mono" type="number" min={min} max={max} inputMode="numeric"
          name={k} aria-label={names[i]} placeholder={base ? String(base[k] ?? min) : undefined}
          value={fields[k] ?? ""} onInput={e => set({ ...fields, [k]: e.currentTarget.value })} />
      </Field>;
    })}
  </div>;
}

export function OptionFolds({ node, hub, form: f, change, start }: Props & { node: NodeState | null; start?: boolean }) {
  const t = nodeLabels(), a = admin().alerts, p = probeLabels();
  const count = hub.ping_targets.filter(x => x.enabled !== false && f.probes.includes(x.id)).length;
  const custom = resourceKeys.filter(k => f.fields[k]?.trim()).length;
  const saved = Object.keys(node?.overrides ?? {}).length;
  return <>
    <Disclosure title={p.title} summary={count + " / " + NODE_LIMIT + " " + t.targets}>
      <div class="x-ticks">
        {hub.ping_targets.map(x => {
          const icmp = x.protocol === "icmp";
          const reason = x.enabled === false ? p.inactive : node && support(node, x.id, icmp);
          return <label class="x-check" key={x.id}>
            <Checkbox checked={f.probes.includes(x.id)} onChange={() => change({ probes: toggle(f.probes, x.id) })} />
            <span>{x.name}<small>{icmp ? "ICMP" : "TCPing"}{reason && " · " + reason}</small></span>
          </label>;
        })}
      </div>
      <p class="sec-help">{hub.ping_targets.length ? t.same : t.empty}</p>
    </Disclosure>
    <Disclosure title={a.resources} summary={f.custom ? t.custom + " · " + custom + " " + t.items : t.global} initial={start}>
      <Seg label={a.resources} value={f.custom ? "custom" : "global"} onChange={v => change({ custom: v === "custom" })}
        options={[{ value: "global", label: t.global }, { value: "custom", label: t.custom }]} />
      {f.custom ? <>
        <p class="sec-help x-tip">{t.resourceHint}</p>
        <RuleFields fields={f.fields} set={fields => change({ fields })} base={hub.site} />
      </> : saved > 0 && <p class="sec-help x-tip warn">{t.removeFields} · {saved}</p>}
    </Disclosure>
  </>;
}
