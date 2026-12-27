import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";
import { fmtPrice } from "../format";
import { admin } from "../i18n/admin";
import { common } from "../i18n/common";
import { historyLabels } from "../i18n/history";
import { nodeLabels } from "../i18n/node-options";
import { overview } from "../i18n/overview";
import { ruleLabels } from "../i18n/rules";
import { parseOverrides, type ResourceInput } from "../node-options";
import { toggle } from "../probes";
import { commonOffsets, nextReminder, offsetsOf, type Reminders } from "../reminders";
import { follow } from "../router";
import type { HubState, NodeState } from "../types";
import { Switch } from "./admin-ui";
import { duration } from "./HistoryBand";
import { stamp } from "./history-hooks";
import { Icon } from "./Icon";
import { RuleFields } from "./NodeOptions";

export type Panel = "resource" | "network" | "renewal" | "";
interface Disclosure {
  open: Panel;
  expand: (key: Panel) => void;
}

function Entry({ name, title, summary, enabled, onChange, children, open, expand }: Disclosure & {
  name: Panel; title: string; summary: string; enabled?: boolean; onChange?: (value: boolean) => void; children: ComponentChildren;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const t = ruleLabels(), active = open === name;
  return <section class={"r7-entry" + (name === "resource" ? " p9-resource" : "") + (active ? " expanded" : "")}
    onKeyDown={e => { if (e.key === "Escape" && active) { expand(""); button.current?.focus(); } }}>
    <div class="r7-main">
      <button type="button" ref={button} class="r7-disclose" aria-expanded={active} aria-controls={"rule-" + name}
        aria-label={(active ? t.collapse : t.adjust) + " " + title} onClick={() => expand(active ? "" : name)}>
        <strong>{title}</strong><span>{enabled === false ? t.off : summary}</span><Icon name="chevron" size={14} />
      </button>
      {onChange && <Switch label={title} checked={!!enabled} onChange={v => { onChange(v); if (!v && active) expand(""); }} />}
    </div>
    <div id={"rule-" + name} class="r7-options" hidden={!active}>
      {active && children}
      {active && enabled === false && <p class="sec-help r7-note">{t.preconfigure}</p>}
    </div>
  </section>;
}

function resourceText(fields: ResourceInput) {
  const a = admin().alerts, t = ruleLabels();
  const rules = parseOverrides(fields);
  if (!rules) return nodeLabels().badRule;
  const { cpu_warn_pct: cpu, ram_warn_pct: ram, disk_warn_pct: disk, rx_warn_mbps: rx,
    tx_warn_mbps: tx, resource_hold_sec: hold } = rules;
  const usage = cpu && cpu === ram && cpu === disk ? ["CPU / RAM / " + common().disk + " " + cpu + "%"] :
    [cpu && "CPU " + cpu + "%", ram && "RAM " + ram + "%", disk && common().disk + " " + disk + "%"];
  const labels = [...usage, rx && a.download + " " + rx + " Mbps", tx && a.upload + " " + tx + " Mbps"].filter(Boolean);
  return !labels.length ? t.off : labels.join(" · ") + " · " + t.hold + " " + duration(hold ?? 0);
}

function NumberField({ value, set, label, unit, min, max }: {
  value: string; set: (s: string) => void; label: string; unit: string; min: number; max: number;
}) {
  return <label class="r7-custom"><span class="r7-label">{label}</span>
    <input class="input mono" type="number" min={min} max={max} inputMode="numeric" aria-label={label}
      value={value} onInput={e => set(e.currentTarget.value)} />{unit}
  </label>;
}

export function RulePanel({ hub, fields, setFields, values: r, set, open, expand, children }: Disclosure & {
  hub: HubState; fields: ResourceInput; setFields: (v: ResourceInput) => void;
  values: Reminders; set: (v: Reminders) => void; children: ComponentChildren;
}) {
  const t = ruleLabels(), a = admin().alerts, o = overview(), n = nodeLabels();
  const disclosure = { open, expand };
  const labels = [o.telecom, o.unicom, o.mobile];
  const carriers = labels.filter((_,i) => r.mask & (1 << i));
  const change = (update: Partial<Reminders>) => set({ ...r, ...update });
  const routes = carriers.length === 3 ? t.carriers : carriers.join(" / ") || t.badMask;
  const condition = Number(r.ms) ? t.either + " > " + r.ms + " ms" : t.timeout;
  const network = routes + " · " + t.continuous + " " + r.count + " " + t.count + " · " + condition;
  const days = offsetsOf(r) ?? [];
  const label = (d: number) => d === 0 ? t.today : d + " " + historyLabels().day;
  const renewal = (days.map(label).join(" / ") || t.badDays) + " · " + r.hour.padStart(2, "0") + ":00 UTC+8";
  const next = nextReminder(hub.nodes, hub.server_ts, r);
  const overrides = hub.nodes.filter(node => Object.keys(node.overrides ?? {}).length).length;
  return <section class="pane sheet r7-sheet">
    <Entry name="resource" title={a.resources} summary={resourceText(fields)} {...disclosure}>
      <RuleFields fields={fields} set={setFields} />
      <p class="sec-help">{a.resourcesHint}</p>
      <p class="sec-help">{n.global} {hub.nodes.length - overrides} · {n.custom} {overrides}</p>
    </Entry>
    <Entry name="network" title={t.network} enabled={r.network} summary={network}
      onChange={network => change({ network })} {...disclosure}>
      <div class="r7-pair">
        <NumberField label={t.continuous} value={r.count} set={count => change({ count })} min={2} max={10} unit={t.count} />
        <NumberField label={t.threshold} value={r.ms} set={ms => change({ ms })} min={0} max={5000} unit="ms" />
      </div>
      <div class="r7-picker" role="group" aria-label={t.targets}>
        {labels.map((s,i) => <button key={i} type="button" class="r7-chip" aria-pressed={!!(r.mask & (1 << i))}
          onClick={() => change({ mask: r.mask ^ (1 << i) })}>{s}</button>)}
      </div>
      <p class="sec-help r7-note">{t.recovered}</p><p class="sec-help">{t.reuse}</p>
    </Entry>
    <Entry name="renewal" title={t.renewal} enabled={r.renewal} summary={renewal}
      onChange={renewal => change({ renewal })} {...disclosure}>
      <div class="r7-remind-days">
        <div class="r7-picker" role="group" aria-label={t.days}>
          {commonOffsets.map(d => <button key={d} type="button" class="r7-chip" aria-pressed={r.days.includes(d)}
            onClick={() => change({ days: toggle(r.days, d) })}>{label(d)}</button>)}
        </div>
        <NumberField label={t.custom} value={r.custom} set={custom => change({ custom })} min={1} max={365} unit="" />
        <NumberField label={t.at} value={r.hour} set={hour => change({ hour })} min={0} max={23} unit=":00" />
      </div>
      <div class="r7-next" role="status">
        <span>{t.next}</span>
        {next ? <span><time>{stamp(next.when)}</time><b>{next.node.name}</b>
          <span>{next.node.expires_at} {admin().editor.expires} · {label(next.offset)}</span>
          {(next.node.price ?? 0) > 0 && <span>{fmtPrice(next.node.price, next.node.currency, next.node.bill_cycle)}</span>}
        </span> : <span>{t.noDate}</span>}
      </div>
      <p class="sec-help">{t.skip}</p>
    </Entry>
    {children}
  </section>;
}

export function Exceptions({ nodes }: { nodes: NodeState[] }) {
  const t = nodeLabels(), r = ruleLabels();
  return <section class="p9-exceptions">
    <div class="p9-subhead">
      <h2>{r.overrides}</h2>
      <a class="x-link" href="/admin/nodes" onClick={follow}>{common().nav.nodes}<Icon name="chevron" size={13} /></a>
    </div>
    <div class="pane">
      {nodes.map(node => {
        const count = Object.keys(node.overrides ?? {}).length;
        const path = "/admin/nodes/" + encodeURIComponent(node.id);
        return <div class="x-exception r7-x" key={node.id}>
          <b>{node.name}</b><span class="i3">{count ? t.custom + " · " + count + " " + t.items : t.global}</span>
          <a class="btn ghost sm" href={path + "/alerts"} aria-label={node.name + " " + t.timeline} onClick={follow}>{t.events}</a>
          <a class="btn ghost sm" href={path + "/rules"} aria-label={r.adjust + " " + node.name} onClick={follow}>{r.adjust}</a>
        </div>;
      })}
      {!nodes.length && <p class="empty">{admin().nodes.empty}</p>}
    </div>
  </section>;
}
