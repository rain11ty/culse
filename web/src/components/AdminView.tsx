import { opsText } from "../i18n/operations";
import { GuestReview, NodeOperations } from "./NodeOperations";
import { SessionPanel, VerifyGate } from "./SessionPanel";
import { TwoFactor, FactorCode } from "./TwoFactor";
import { useEffect, useRef, useState } from "preact/hooks";
import { CURRENCY_CODES } from "../types";
import type { AlertChannels, BillCycle, BillingMode, Currency, HubState, NodeState, SiteTheme } from "../types";
import type { Route } from "../router";
import { follow, navigate } from "../router";
import { holdLeave } from "../guard";
import { ApiError, api, downloadBackup } from "../api";
import { fmtBytes } from "../format";
import { LIMITS, alertNumbersOf, fieldsOf, installHost, limited, parseAlertNumbers, parseIntRange, parseOptNonNeg, parsePrice, shellQuote, validNodeId, quotaGib, quotaAmount, isDecimal, type QuotaUnit, sameValues, snapshotOf, type NodeFields } from "../form";
import { AlertHistory } from "./AlertHistory";
import { AgentInfo, NodesAdmin } from "./NodesAdmin";
import { NodeEvents } from "./NodeEvents";
import { RulePanel, Exceptions, type Panel } from "./RulePanel";
import { reminderIssue, reminderPayload, remindersOf } from "../reminders";
import { ruleLabels } from "../i18n/rules";
import { Icon } from "./Icon";
import { ActionButton, PasswordInput, Seg, Select, useAction, type Action } from "./ui";
import { ActionNote, ArmedButton, Cell, CopyButton, DateField, Field, Fold, Sec, SheetNote, Switch, useLeaveGuard } from "./admin-ui";
import { admin } from "../i18n/admin";
import { common } from "../i18n/common";

import { optionsOf, optionsError, optionsPayload } from "../node-options";
import { LabelFields, OptionFolds, TrafficSources } from "./NodeOptions";
import { nodeLabels } from "../i18n/node-options";
import { probeLabels } from "../i18n/probes";
import type { LiveTrail } from "../live";
import { ProbeTargets } from "./ProbeTargets";
import { Enrollment, hasBundle, type EnrollmentStep } from "./Enrollment";
import { grantOf, tick } from "../enrollment";
import { joinText } from "../i18n/enrollment";

interface AdminViewProps {
  trail: LiveTrail;
  hub: HubState;
  route: Route;
  wsLive: boolean;
  onPasswordChange: () => void;
  onRefresh: () => Promise<unknown>;
}

type InputEv = Event & { currentTarget: HTMLInputElement };
const val = (set: (v: string) => void) => (e: InputEv) => set(e.currentTarget.value);

/** How often the hub is asked for the outcome of a test, and how long a test may take (the hub gives up on a channel sooner). */
const TEST_POLL_MS = 500;
const TEST_WAIT_MS = 80_000;

const GIB = 1024 ** 3;
const gib = (bytes = 0) => (bytes / GIB).toFixed(3);
const CURRENCIES = CURRENCY_CODES.map((code) => ({ value: code, label: code }));
const CYCLE_KEYS: BillCycle[] = ["month", "quarter", "halfyear", "year", "2year", "3year", "once"];
const UNITS = (["GiB", "TiB", "GB", "TB"] as const).map(value => ({ value, label:value }));
const MODE_KEYS: BillingMode[] = ["both", "outbound", "inbound", "max"];

/** The first failure among several actions that share one note. */
const firstFailure = (...actions: Action[]): string => actions.find((a) => a.phase === "failed")?.message ?? "";

const BackToNodes = () => (
  <a class="bk" href="/admin/nodes" aria-label={admin().backToNodes} data-tip={common().nav.nodes} onClick={follow}><Icon name="back" size={16} /></a>
);

/* -------------------------------------------------------------- node editor */

function NodeEditor({ hub, node, onRefresh, onIssued, onEnroll, suspended, rules }: {
  hub: HubState;
  rules?: boolean;
  node: NodeState | null;
  onRefresh: () => Promise<unknown>;
  /** a token was issued (a new node, or a reissue): the install step follows; label is what it calls the node */
  onIssued: (token: string, label: string) => void;
  onEnroll: (step: EnrollmentStep) => void;
  /** the install step is on screen over this editor: its unsaved edits are kept but hold nobody back */
  suspended?: boolean;
}) {
  const isNew = node === null;
  const [method, setMethod] = useState<"auto" | "manual">(hasBundle ? "auto" : "manual");
  const join = joinText();
  const [init, setBase] = useState(() => fieldsOf(node));
  const [revision, setRevision] = useState(hub.site.nodes_revision);
  const [baseOptions, setBaseOptions] = useState(() => optionsOf(hub, node));
  const [options, setOptions] = useState(baseOptions);
  const change = (patch: Partial<typeof options>) => setOptions(before => ({ ...before, ...patch }));
  const extra = optionsPayload(options), initialOptions = optionsPayload(baseOptions);
  const changedOptions = (Object.keys(extra) as (keyof typeof extra)[])
    .filter(k => JSON.stringify(extra[k]) !== JSON.stringify(initialOptions[k]));

  const [id, setId] = useState(init.id);
  const [name, setName] = useState(init.name);
  const [priority, setPriority] = useState(init.priority);
  const [hidden, setHidden] = useState(init.hidden);
  const [pubRemark, setPubRemark] = useState(init.pubRemark);
  const [privRemark, setPrivRemark] = useState(init.privRemark);

  const [price, setPrice] = useState(init.price);
  const [currency, setCurrency] = useState<Currency>(init.currency);
  const [cycle, setCycle] = useState<BillCycle>(init.cycle);
  const [expires, setExpires] = useState(init.expires);
  const [dateValid, setDateValid] = useState(true);
  const [autoRenew, setAutoRenew] = useState(init.autoRenew);

  const [quota, setQuota] = useState(init.quota);
  const [quotaUnit, setQuotaUnit] = useState<QuotaUnit>(init.quotaUnit);
  const [fullAlert, setFullAlert] = useState(init.fullAlert);
  const [resetDay, setResetDay] = useState(init.resetDay);
  const [mode, setMode] = useState<BillingMode>(init.mode);

  const [fixTx, setFixTx] = useState(gib(node?.cycle_tx_bytes));
  const [fixRx, setFixRx] = useState(gib(node?.cycle_rx_bytes));
  const [fixTotalTx, setFixTotalTx] = useState(gib(node?.total_tx_bytes));
  const [fixTotalRx, setFixTotalRx] = useState(gib(node?.total_rx_bytes));
  const [fixDirty, setFixDirty] = useState(false);

  const save = useAction();
  const fix = useAction();
  const del = useAction();
  const reissue = useAction();
  const [armedHint, setArmedHint] = useState("");

  const nid = id.trim();
  // A new node may leave its ID blank: the hub then makes one up. An ID it refused as taken stays marked until edited.
  const idOk = nid === "" ? isNew : validNodeId(nid);
  const [takenId, setTakenId] = useState<string | null>(null);
  const dayNum = parseIntRange(resetDay, 1, 28);
  const priceNum = parsePrice(price);
  const quotaNum = quotaGib(quota, quotaUnit);
  const rankNum = priority.trim() === "" ? 0 : parseIntRange(priority, -9999, 9999);
  const rankTypingSign = priority.trim() === "-";
  const failed = save.phase === "failed";

  // Unsaved changes: what the form would save now against what the saved node would fill in. A new node
  // is measured against the blank form, and its button is never quiet: adding needs nothing typed.
  const cur: NodeFields = { id, name, priority, hidden, pubRemark, privRemark, price, currency, cycle, expires, autoRenew, quota, quotaUnit, fullAlert, resetDay, mode };
  const base = init;
  const dirty = changedOptions.length > 0 || options.manual !== baseOptions.manual || !sameValues(snapshotOf(cur), snapshotOf(base)) || (isNew && id.trim() !== "");
  const guard = useLeaveGuard(dirty && !suspended);

  const publicDraft = {
    id: nid, name: name.trim() || nid, priority: rankNum, hidden,
    public_remark: pubRemark.trim(), price: priceNum, currency, bill_cycle: cycle,
    expires_at: expires, traffic_quota_gb: quotaAmount(quota, quotaUnit), quota_decimal: isDecimal(quotaUnit), reset_day: dayNum, billing_mode: mode
  };
  const preview = !idOk || !dateValid || [priceNum, quotaNum, dayNum, rankNum].includes(null) ? null : JSON.stringify({
    ...publicDraft, if_revision: revision, ...(isNew ? {create:true} : {}),
    group: extra.group, tags: extra.tags, public_labels: extra.public_labels, probe_ids: extra.probe_ids
  });

  const doSave = (): Promise<boolean> => {
    if (save.phase === "busy" || del.phase === "busy") return Promise.resolve(false);
    del.reset();
    const bad = (m: () => string) => { save.fail(m); return Promise.resolve(false); };
    if (!idOk) return bad(() => admin().editor.errId);
    if (rankNum === null) return bad(() => common().errors.invalid_priority);
    if (priceNum === null) return bad(() => admin().editor.errPrice);
    if (!dateValid) return bad(() => admin().editor.errDate);
    if (quotaNum === null) return bad(() => admin().editor.errQuota);
    if (dayNum === null) return bad(() => admin().editor.errResetDay);
    const problem = optionsError(options, hub, node, baseOptions);
    if (problem) return bad(() => problem === "duplicate" || problem === "limit" ? probeLabels()[problem] : nodeLabels()[problem]);
    return save.run(async () => {
      const start = tick();
      const res = await api.upsertNode({
        if_revision: revision,
        ...(isNew ? { create: true, ...(method === "auto" && { enroll: true }) } : {}),
        ...(isNew ? extra : Object.fromEntries(changedOptions.map(k => [k, extra[k]]))),
        ...publicDraft,
        private_remark: privRemark.trim(),
        auto_renew: autoRenew, full_alert: fullAlert
      }).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === "id_taken") setTakenId(nid);
        throw err;
      });
      if (isNew && method === "auto") {
        onEnroll({ kind: "join", id: res.id, label: name.trim() || res.id, grant: grantOf(res, start) });
      } else if (isNew && res.token) {
        onIssued(res.token, name.trim() || res.id);
      } else {
        setBase(cur);
        setRevision(res.revision);
        setBaseOptions(options);
      }
      await onRefresh();
    });
  };

  const submit = (e: Event) => {
    e.preventDefault();
    if (!isNew && !dirty) return;
    if (isNew) void doSave(); // The install step owns the leave guard after creation.
    else void guard.saveThenLeave(doSave);
  };

  const writeTraffic = () => {
    const tx = parseOptNonNeg(fixTx);
    const rx = parseOptNonNeg(fixRx);
    const totalTx = parseOptNonNeg(fixTotalTx);
    const totalRx = parseOptNonNeg(fixTotalRx);
    if (tx === null || rx === null || totalTx === null || totalRx === null) {
      fix.fail(() => admin().editor.errFixAll);
      return;
    }
    if (totalTx < tx || totalRx < rx) { fix.fail(() => admin().editor.errFixTotal); return; }
    void fix.run(async () => {
      await api.correctTraffic(node!.id, { tx: tx * GIB, rx: rx * GIB, totalTx: totalTx * GIB, totalRx: totalRx * GIB });
      setFixDirty(false);
      await onRefresh();
    });
  };

  const syncTrafficOnOpen = (open: boolean) => {
    if (!open || fixDirty || !node) return;
    setFixTx(gib(node.cycle_tx_bytes));
    setFixRx(gib(node.cycle_rx_bytes));
    setFixTotalTx(gib(node.total_tx_bytes));
    setFixTotalRx(gib(node.total_rx_bytes));
  };

  const gibInput = (label: string, v: string, set: (s: string) => void) => (
    <Cell label={label}>
      <div class="combo">
        <input
          class="input mono"
          aria-label={label}
          inputMode="decimal"
          value={v}
          onInput={(e) => { set(e.currentTarget.value); setFixDirty(true); }}
        />
        <span class="unit">GiB</span>
      </div>
    </Cell>
  );

  const A = admin();
  const t = A.editor;
  const c = common();

  return (
    <>
      <div class="ph">
        <BackToNodes />
        <h1>{isNew ? t.addNode : node.name}</h1>
        {isNew ? null : (
          <div class="r">
            <a class="btn ghost" href={`/admin/nodes/${encodeURIComponent(node.id)}/events`} onClick={follow}>{nodeLabels().events}</a>
            <a class="btn" href={`/node/${encodeURIComponent(node.id)}`} onClick={follow}>{t.viewDetail}</a>
          </div>
        )}
      </div>

      <form class="pane sheet" noValidate onSubmit={submit}>
        <Sec title={t.basic}>
          {node && <AgentInfo node={node} full />}
          <div class="fg">
            <Field label={t.nodeId} hint={isNew ? t.nodeIdHint : undefined}>
              <input
                class="input mono"
                disabled={!isNew}
                aria-invalid={failed && (!idOk || (takenId !== null && takenId === nid))}
                maxLength={31}
                spellcheck={false}
                value={id}
                onInput={val(setId)}
                placeholder={isNew ? t.nodeIdAuto : undefined}
              />
            </Field>
            <Field label={t.name}>
              <input class="input" autoFocus={isNew} value={name} {...limited(setName, LIMITS.nodeName)} placeholder="Hong Kong · HKT" />
            </Field>
            <Field label={t.priority} hint={t.priorityHint}>
              <input class="input mono" inputMode="numeric" maxLength={5} aria-invalid={rankNum === null && (!rankTypingSign || failed)} value={priority} onInput={val(setPriority)} placeholder="0" />
            </Field>
            <Cell label={t.visibility}>
              <Seg label={t.visibility} value={hidden ? "hidden" : "public"} options={[{ value: "public", label: A.visPublic }, { value: "hidden", label: A.visHidden }]} onChange={(v) => setHidden(v === "hidden")} />
            </Cell>
            <Field label={t.publicNote} w={2}>
              <input class="input" value={pubRemark} {...limited(setPubRemark, LIMITS.remark)} />
            </Field>
            <Field label={t.privateNote} w={2}>
              <input class="input" value={privRemark} {...limited(setPrivRemark, LIMITS.remark)} />
            </Field>
          </div>
          <LabelFields hub={hub} form={options} change={change} />
        </Sec>

        <Sec title={t.billing}>
          <div class="fg">
            <Cell label={t.price}>
              <div class="combo">
                <input class="input mono" aria-label={t.price} inputMode="decimal" aria-invalid={priceNum === null} value={price} onInput={val(setPrice)} placeholder={c.free} />
                <Select label={t.currency} value={currency} options={CURRENCIES} onChange={setCurrency} />
              </div>
            </Cell>
            <Cell label={t.cycle}>
              <Select label={t.cycle} value={cycle} options={CYCLE_KEYS.map((k) => ({ value: k, label: A.cycles[k] }))} onChange={setCycle} />
            </Cell>
            <Cell label={t.expires}>
              <DateField label={t.expires} value={expires} onChange={setExpires} onValidityChange={setDateValid} placeholder={c.noExpiry} />
            </Cell>
            <Cell label={t.autoRenew}>
              <div class="ctl"><Switch label={t.autoRenew} checked={autoRenew} onChange={setAutoRenew} /></div>
            </Cell>
          </div>
        </Sec>

        <Sec title={t.traffic}>
          <div class="fg">
            <Cell label={t.quota}>
              <div class="combo">
                <input class="input mono" aria-label={t.quota} inputMode="decimal" aria-invalid={quotaNum === null} value={quota} onInput={val(setQuota)} placeholder={t.unlimited} />
                <Select label={t.unit} value={quotaUnit} options={UNITS} onChange={setQuotaUnit} />
              </div>
            </Cell>
            <Field label={t.resetDay}>
              <input class="input mono" inputMode="numeric" aria-invalid={dayNum === null && (resetDay.trim() !== "" || failed)} value={resetDay} onInput={val(setResetDay)} />
            </Field>
            <Cell label={t.mode} w={2}>
              <Select label={t.mode} value={mode} options={MODE_KEYS.map((k) => ({ value: k, label: c.billMode[k] }))} onChange={setMode} />
            </Cell>
          </div>

          <div class="ops-row quota-option">
            <Switch label={t.fullAlert} checked={fullAlert} onChange={setFullAlert} />
            <span>{t.fullAlert}</span>
            {!!quotaNum && <span class="sec-help">{isDecimal(quotaUnit)
              ? `≈ ${quotaNum.toFixed(2)} GiB` : `≈ ${(quotaNum * 2**30 / 1e9).toFixed(2)} GB`}</span>}
            {node && !!quotaNum && (quotaUnit !== base.quotaUnit || quota !== base.quota) && <span class="sec-help num">
              {node.cycle_quota_gb ? (100*node.cycle_used_bytes / (node.cycle_quota_gb*2**30)).toFixed(1)+"%" : "—"}
              {" → "}{(100*node.cycle_used_bytes/(quotaNum*2**30)).toFixed(1)}%
            </span>}
          </div>
          {node && <TrafficSources node={node} hub={hub} form={options} change={change} mode={mode} quota={quotaNum ?? 0} />}
          {!isNew ? (
            <Fold title={t.fix} onToggle={syncTrafficOnOpen}>
              <div class="fg">
                {gibInput(t.fixTx, fixTx, setFixTx)}
                {gibInput(t.fixRx, fixRx, setFixRx)}
                {gibInput(t.fixTotalTx, fixTotalTx, setFixTotalTx)}
                {gibInput(t.fixTotalRx, fixTotalRx, setFixTotalRx)}
              </div>
              <div class="fold-f">
                <ActionButton action={fix} done={t.written} onClick={writeTraffic}>{t.write}</ActionButton>
                <ActionNote action={fix} />
              </div>
            </Fold>
          ) : null}
        </Sec>

        <OptionFolds node={node} hub={hub} form={options} change={change} start={rules} />
        {!hidden && !isNew && (base.hidden || (extra.public_labels && !initialOptions.public_labels)) &&
          <p class="note warn disclosure" role="status">
            {base.hidden && opsText().disclosure} {extra.public_labels && opsText().publishLabels}
          </p>}
        <GuestReview hidden={hidden} draft={preview} />
        {node && <NodeOperations node={node} now={hub.server_ts} revision={revision}
          disabled={dirty || [save, del, reissue].some(a => a.phase === "busy")}
          changed={next => { setRevision(next); return onRefresh(); }} />}

        {hasBundle && (isNew || !node.online) && <Sec title={join.title} list>
          {isNew ? <>
            <div class="join-mode">
              <Seg label={join.title} value={method} onChange={setMethod}
                options={[{ value: "auto", label: join.automatic }, { value: "manual", label: join.manual }]} />
            </div>
            <p class="once">{method === "auto" ? join.quick : A.install.once}</p>
          </> : <div class="join-entry">
            <button type="button" class="btn join-start" disabled={save.phase === "busy" || del.phase === "busy" || reissue.phase === "busy"}
              onClick={() => onEnroll({ kind: "join", id: node.id, label: node.name, grant: null })}>{join.automatic}</button>
            <span class="sec-help">{join.resume}</span>
          </div>}
        </Sec>}

        <div class="sheet-f">
          {!isNew ? (
            <div class="arm-g">
              <ArmedButton
                label={t.deleteNode}
                confirm={t.confirmDelete}
                onEngage={(on) => setArmedHint((h) => (on ? t.deleteHint : h === t.deleteHint ? "" : h))}
                disabled={save.phase === "busy" || reissue.phase === "busy"}
                onConfirm={() => {
                  save.reset();
                  reissue.reset();
                  return del.run(async () => {
                    await api.deleteNode(node.id);
                    // Leave the editor immediately before a racing WS frame removes the node and flashes "not found".
                    navigate("/admin/nodes", true);
                    void onRefresh();
                  });
                }}
              />
              <ArmedButton
                label={t.reissue}
                confirm={t.confirmReissue}
                onEngage={(on) => setArmedHint((h) => (on ? t.reissueHint : h === t.reissueHint ? "" : h))}
                disabled={save.phase === "busy" || del.phase === "busy"}
                onConfirm={() => {
                  save.reset();
                  del.reset();
                  return reissue.run(async () => {
                    const res = await api.reissueToken(node.id);
                    onIssued(res.token, node.name);
                  });
                }}
              />
            </div>
          ) : null}
          <SheetNote failure={firstFailure(save, del, reissue)} held={guard.held} hint={armedHint} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} type="submit" class="btn primary" quiet={!isNew && !dirty} disabled={del.phase === "busy"} done={isNew ? A.added : A.saved}>{isNew ? A.add : A.save}</ActionButton>
        </div>
      </form>
    </>
  );
}

/* ------------------------------------------------- install step after adding */

type AddStep =
  | EnrollmentStep
  | { kind: "form" }
  | { kind: "issued"; label: string; token: string; copied: boolean };

declare const __INSTALL_SHA256__: string;

function Install({ label, token, copied, onCopy, onDone }: {
  label: string;
  token: string;
  copied: boolean;
  onCopy: () => void;
  /** where "done" goes when it is not the node list: back to the editor the token was issued from */
  onDone?: () => void;
}) {
  const [init, setInit] = useState<"systemd" | "openrc">("systemd");
  const pre = useRef<HTMLPreElement>(null);
  const tokenEl = useRef<HTMLPreElement>(null);
  const guard = useLeaveGuard(!copied);
  const [endpoint, setEndpoint] = useState(() =>
    import.meta.env.VITE_PUBLIC_HUB || (location.protocol === "https:" ? installHost(location.host) : ""));
  const [source, setSource] = useState<"local" | "upstream">("local");
  const host = installHost(endpoint);
  const hubUrl = "wss://" + host + "/ws/agent";
  const installer = "https://" + host + "/assets/install-" + __INSTALL_SHA256__ + ".txt";
  const lines = [
    "(set -eu; f=$(mktemp); trap 'rm -f \"$f\"' EXIT;",
    "curl --proto '=https' --proto-redir '=https' --tlsv1.2 --compressed -fsSL " + shellQuote(installer) + " -o \"$f\";",
    "printf '%s  %s\\n' " + shellQuote(__INSTALL_SHA256__) + " \"$f\" | sha256sum -c -;",
    'sh "$f" --role agent ' + (source === "local" ? "--binary ./culse-agent " : "") +
      "--token-prompt --hub " + shellQuote(hubUrl) + " --init " + shellQuote(init) + ")"
  ];

  const t = admin().install;

  return (
    <>
      <div class="ph"><h1>{t.title(label)}</h1></div>
      <div class="pane sheet">
        <Sec title={t.system} list>
          <Seg
            label={t.system}
            value={init}
            onChange={setInit}
            options={[{ value: "systemd", label: "Debian · systemd" }, { value: "openrc", label: "Alpine · OpenRC" }]}
          />
        </Sec>
        <Sec title={t.source} list>
          <Seg label={t.source} value={source} onChange={setSource}
            options={[{ value: "local", label: t.local }, { value: "upstream", label: t.upstream }]} />
          <p class="once">{source === "local" ? t.localNote : t.upstreamNote}</p>
        </Sec>
        <Sec title={t.command} list>
          <Field label={t.endpoint} error={endpoint.trim() && !host ? t.invalid : ""}>
            <input name="install-host" class="input mono" spellcheck={false} autoCapitalize="none"
              placeholder="probe.example.com" value={endpoint} onInput={val(setEndpoint)} />
          </Field>
          {host ? <>
            <pre ref={pre} class="codebox">{lines.join(" \\\n  ")}</pre>
            <CopyButton text={lines.join(" ")} target={pre} />
          </> : <p class="once">{t.needHost}</p>}
          <pre ref={tokenEl} class="codebox install-token">{token}</pre>
          <p class="once">{t.once}</p>
        </Sec>
        <div class="sheet-f">
          <span class="note" role="status">{guard.held ? t.leave : ""}</span>
          {guard.held && <button type="button" class="btn discard" onClick={guard.discard}>{admin().discard}</button>}
          <CopyButton text={token} target={tokenEl} onCopy={onCopy} />
          {onDone
            ? <button type="button" class="btn primary" onClick={() => { if (!holdLeave(onDone)) onDone(); }}>{t.done}</button>
            : <a class="btn primary" href="/admin/nodes" onClick={follow}>{t.done}</a>}
        </div>
      </div>
    </>
  );
}

/** Keep an existing editor mounted behind the install step so unsaved edits survive. */
function NodeFlow({ node, hub, onRefresh, rules }: {
  node: NodeState | null;
  hub: HubState;
  rules?: boolean;
  onRefresh: () => Promise<unknown>;
}) {
  const [step, setStep] = useState<AddStep>({ kind: "form" });
  const open = (value: AddStep) => { setStep(value); window.scrollTo(0, 0); };
  const onDone = node ? () => setStep({ kind: "form" }) : undefined;
  const issued = step.kind !== "form";
  return (
    <>
      {(!issued || node) && <div hidden={issued}>
        <NodeEditor hub={hub} node={node} rules={rules} onRefresh={onRefresh} suspended={issued} onEnroll={open}
          onIssued={(token, label) => open({ kind: "issued", label, token, copied: false })} />
      </div>}
      {step.kind === "issued" && <Install label={step.label} token={step.token} copied={step.copied} onDone={onDone}
        onCopy={() => setStep(s => s.kind === "issued" ? { ...s, copied: true } : s)} />}
      {step.kind === "join" && <Enrollment step={step} onDone={onDone}
        online={hub.nodes.some(n => n.id === step.id && n.online)}
        onGrant={grant => setStep(s => s.kind === "join" ? { ...s, grant } : s)} />}
    </>
  );
}

/* Notifications and scheduled traffic reports */
const REPORTS = ["report_daily", "report_weekly", "report_monthly"] as const;

function AlertsAdmin({ hub, onRefresh }: { hub: HubState; onRefresh: () => Promise<unknown> }) {
  const [tgToken, setTgToken] = useState("");
  const [tgChat, setTgChat] = useState(hub.site.telegram_chat_id || "");
  const [whUrl, setWhUrl] = useState(hub.site.webhook_url || "");
  const [whSecret, setWhSecret] = useState("");
  const [numbers, setNumbers] = useState(() => alertNumbersOf(hub.site));
  const [rules, setRules] = useState(() => remindersOf(hub.site));
  const [open, expand] = useState<Panel>("");
  const [reports, setReports] = useState({
    report_daily: hub.site.report_daily ?? false,
    report_weekly: hub.site.report_weekly ?? false,
    report_monthly: hub.site.report_monthly ?? false
  });

  const save = useAction();
  const test = useAction();
  const poll = useRef<AbortController | null>(null);
  const [baseline, setBaseline] = useState(hub.site);

  const runTest = async (channels?: AlertChannels) => {
    const controller = new AbortController();
    const { signal } = controller;
    poll.current = controller;
    const timeout = window.setTimeout(() => controller.abort(new Error("test_timeout")), TEST_WAIT_MS);
    try {
      if (channels) await api.testAlert(channels, signal);
      for (;;) {
        const state = await api.getState(signal);
        if (!state.is_admin) throw new Error("auth_required");
        const res = state.site.alert_test;
        if (res?.state === "ok") { void onRefresh(); return; }
        if (res?.state === "error") throw new Error(res.error || "test_no_result");
        if (res?.state !== "running") throw new Error("test_no_result");
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(signal.reason); };
          const timer = window.setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          }, TEST_POLL_MS);
          signal.addEventListener("abort", abort, { once: true });
        });
      }
    } finally {
      clearTimeout(timeout);
      poll.current = null;
    }
  };

  useEffect(() => {
    if (hub.site.alert_test?.state === "running") void test.run(() => runTest());
    return () => poll.current?.abort();
  }, []);

  const channelValues = (): AlertChannels => ({
    telegram_chat_id: tgChat.trim(),
    webhook_url: whUrl.trim(),
    ...(tgToken.trim() && { telegram_bot_token: tgToken.trim() }),
    ...(whSecret.trim() && { webhook_secret: whSecret.trim() })
  });

  const sendTest = () => {
    if (test.phase === "busy" || save.phase === "busy") return;
    save.reset();
    void test.run(() => runTest(channelValues()));
  };

  const parsed = parseAlertNumbers(numbers);
  const site = baseline;
  const dirty = JSON.stringify(rules) !== JSON.stringify(remindersOf(site))
    || tgToken.trim() !== "" || whSecret.trim() !== ""
    || tgChat.trim() !== (site.telegram_chat_id || "") || whUrl.trim() !== (site.webhook_url || "")
    || !sameValues(parsed, parseAlertNumbers(alertNumbersOf(site)))
    || REPORTS.some((k) => reports[k] !== (site[k] ?? false));
  const guard = useLeaveGuard(dirty);

  const saveAll = (): Promise<boolean> => {
    if (save.phase === "busy") return Promise.resolve(false);
    test.reset();
    const bad = (m: () => string) => { save.fail(m); return Promise.resolve(false); };
    if (parsed.offline_grace_sec === null) return bad(() => admin().alerts.errOffline);
    if (parsed.traffic_warn_pct === null) return bad(() => admin().alerts.errTraffic);
    if (parsed.daily_warn_gib === null) return bad(() => admin().alerts.errDailyTraffic);
    if (parsed.expiry_warn_days === null) return bad(() => admin().alerts.errExpiry);
    const issue = reminderIssue(rules);
    if (issue) {
      expand(issue === "badDays" || issue === "badHour" ? "renewal" : "network");
      return bad(() => ruleLabels()[issue]);
    }
    if (parsed.cpu_warn_pct === null || parsed.ram_warn_pct === null || parsed.disk_warn_pct === null ||
        parsed.rx_warn_mbps === null || parsed.tx_warn_mbps === null || parsed.resource_hold_sec === null) expand("resource");
    if (parsed.cpu_warn_pct === null || parsed.ram_warn_pct === null || parsed.disk_warn_pct === null) return bad(() => admin().alerts.errResource);
    if (parsed.rx_warn_mbps === null || parsed.tx_warn_mbps === null) return bad(() => admin().alerts.errBandwidth);
    if (parsed.resource_hold_sec === null) return bad(() => admin().alerts.errHold);
    if (parsed.report_hour === null) return bad(() => admin().alerts.errHour);
    if (parsed.report_utc_offset === null) return bad(() => admin().alerts.errOffset);
    const schedule = reminderPayload(rules, site);
    const { expiry_warn_days: _legacy, ...validated } = parsed;
    const body = { if_revision: site.settings_revision, ...channelValues(), ...validated, ...reports, ...schedule };
    return save.run(async () => {
      const { revision } = await api.saveSettings(body);
      const next = { ...site, settings_revision: revision, ...validated as Record<string, number>, ...reports, ...schedule,
        telegram_chat_id: tgChat.trim(), webhook_url: whUrl.trim() };
      setBaseline(next);
      setRules(remindersOf(next));
      expand("");
      setTgToken("");
      setWhSecret("");
      await onRefresh();
    });
  };

  const A = admin();
  const L = A.alerts;
  const revert = () => {
    setTgToken(""); setWhSecret(""); setTgChat(site.telegram_chat_id ?? ""); setWhUrl(site.webhook_url ?? "");
    setRules(remindersOf(site)); setNumbers(alertNumbersOf(site)); expand("");
    setReports({ report_daily: !!site.report_daily, report_weekly: !!site.report_weekly, report_monthly: !!site.report_monthly });
    save.reset();
    guard.stay();
  };
  const actions = (channels = false) => <div class={channels ? "sheet-f channel-actions" : "sheet-f x-save"}>
    {channels && <ActionButton action={test} disabled={save.phase === "busy"} class="btn lead" done={L.sent}
      onClick={sendTest}>{L.sendTest}</ActionButton>}
    <SheetNote failure={channels ? firstFailure(save, test) : save.message} held={guard.held} />
    {!channels && dirty && !guard.held && !firstFailure(save,test) && <span role="status" class="x-outcome">{A.unsaved}</span>}
    {(!channels || guard.held) && <button type="button" class={guard.held ? "btn discard" : "btn ghost"} disabled={!dirty || save.phase === "busy"} onClick={guard.held ? guard.discard : revert}>
      {guard.held ? A.discard : A.cancel}
    </button>}
    <ActionButton action={save} disabled={test.phase === "busy"} class="btn primary" quiet={!dirty} done={A.saved}
      onClick={() => { void guard.saveThenLeave(saveAll); }}>{A.save}</ActionButton>
  </div>;
  const numberCell = (key: keyof typeof numbers, label: string, unit: string) => (
    <Cell label={label}>
      <div class="combo">
        <input class="input mono" name={key} aria-label={label} inputMode={key === "report_utc_offset" ? "text" : "numeric"}
          aria-invalid={parsed[key] === null} value={numbers[key]} onInput={val((v) => setNumbers((f) => ({ ...f, [key]: v })))} />
        <span class="unit">{unit}</span>
      </div>
    </Cell>
  );

  return (
    <>
      <div class="ph"><h1>{common().nav.alerts}</h1></div>
      <RulePanel hub={hub} fields={numbers} setFields={v => setNumbers(s => ({ ...s, ...v }))}
        values={rules} set={setRules} open={open} expand={expand}>{actions()}</RulePanel>
      <Exceptions nodes={hub.nodes} />
      <div class="pane sheet">
        <Sec title={L.notify}>
          <div class="fg">
            <Field label="Telegram Bot Token" w={2}><PasswordInput class="input mono" autoComplete="off" value={tgToken} {...limited(setTgToken, LIMITS.secret)} placeholder={hub.site.telegram_token_set ? L.unchanged : ""} /></Field>
            <Field label="Telegram Chat ID" w={2}><input class="input mono" spellcheck={false} value={tgChat} {...limited(setTgChat, LIMITS.chatId)} placeholder="-100…" /></Field>
            <Field label="Webhook" w={2}><input class="input mono" spellcheck={false} value={whUrl} {...limited(setWhUrl, LIMITS.webhookUrl)} placeholder="https://" /></Field>
            <Field label="Webhook Secret" w={2}><PasswordInput class="input mono" autoComplete="off" value={whSecret} {...limited(setWhSecret, LIMITS.secret)} placeholder={hub.site.webhook_secret_set ? L.unchanged : L.optional} /></Field>
          </div>
          {hub.site.webhook_disabled && whUrl.trim() === hub.site.webhook_url &&
            <p class="sec-help err" role="status">{L.webhookDisabled}</p>}
          <p class="sec-help">{L.channelHint}</p>
        </Sec>

        <Sec title={L.thresholds}>
          <div class="fg">
            {numberCell("offline_grace_sec", L.offlineAfter, L.sec)}
            {numberCell("traffic_warn_pct", L.trafficAlert, "%")}
            {numberCell("daily_warn_gib", L.dailyTraffic, "GiB")}
          </div>
          <p class="sec-help">{L.dailyTrafficHint}</p>
        </Sec>

        <Sec title={L.reports}>
          <div class="fg reports">
            {REPORTS.map((k) => (
              <Cell key={k} label={L[k]}>
                <div class="ctl">
                  <Switch label={L[k]} checked={reports[k]} onChange={(v) => setReports((r) => ({ ...r, [k]: v }))} />
                </div>
              </Cell>
            ))}
            {numberCell("report_hour", L.hour, ":00")}
            {numberCell("report_utc_offset", L.offset, L.hours)}
          </div>
          <p class="sec-help">{L.reportsHint}</p>
        </Sec>

        {actions(true)}
      </div>
      <AlertHistory nodes={hub.nodes} testPhase={test.phase} />
    </>
  );
}

/* ----------------------------------------------------------------- settings */

const THEME_KEYS: SiteTheme[] = ["auto", "light", "dark"];

const dlError = (code: string): string => {
  const t = admin().settings;
  return Object.hasOwn(t.dlErrors, code) ? t.dlErrors[code] : (/^http_\d+$/.test(code) ? `HTTP ${code.slice(5)}` : code || t.unknownReason);
};

type MmdbViewState =
  | { kind: "running"; received: number; total: number }
  | { kind: "error"; message: string }
  | { kind: "ready"; active: boolean };

function deriveMmdbState(hub: HubState, dlAction: Action): MmdbViewState {
  const dl = hub.site.mmdb_dl;
  if (dl?.state === "running") return { kind: "running", received: dl.received, total: dl.total };
  if (dlAction.phase === "failed") return { kind: "error", message: dlAction.message };
  if (dl?.state === "error") return { kind: "error", message: admin().settings.dlFailed(dlError(dl.error)) };
  return { kind: "ready", active: !!hub.site.mmdb_active };
}

function MmdbStatus({ hub, dlAction }: { hub: HubState; dlAction: Action }) {
  const st = deriveMmdbState(hub, dlAction);
  if (st.kind === "running") {
    const pct = st.total > 0 ? Math.min(100, (st.received / st.total) * 100) : 0;
    return (
      <output class="calc dl">
        {/* One column wide: a percentage in a fixed box when the size is known, else the bytes so far. */}
        <span class="pct">{st.total > 0 ? `${Math.floor(pct)}%` : fmtBytes(st.received)}</span>
        <span class={`bar${st.total > 0 ? "" : " busy"}`}><i style={st.total > 0 ? { transform: `scaleX(${(pct / 100).toFixed(4)})` } : undefined} /></span>
      </output>
    );
  }
  if (st.kind === "error") return <output class="calc line err" role="alert">{st.message}</output>;
  return (
    <output class="calc">
      <span class={`sd${st.active ? "" : " warn"}`} />
      {st.active ? admin().settings.loaded : admin().settings.notLoaded}
    </output>
  );
}

const CUR_PW_ID = "culse-cur-pw";
const focusCurrent = () => document.getElementById(CUR_PW_ID)?.focus();

function SettingsAdmin({ hub, trail, wsLive, onRefresh, onPasswordChange }: Omit<AdminViewProps, "route">) {
  const [editing, setEditing] = useState(false);
  const site = hub.site;
  const [title, setTitle] = useState(site.title);
  const [theme, setTheme] = useState<SiteTheme>(site.theme || "auto");
  const [globe, setGlobe] = useState(site.globe_open);
  const [mmdbUrl, setMmdbUrl] = useState(site.mmdb_url || "");
  const [user, setUser] = useState(site.admin_username || "admin");
  const [newPw, setNewPw] = useState("");
  const [curPw, setCurPw] = useState("");
  const [protectedAccount, setProtectedAccount] = useState(false);
  const [settingFactor, setSettingFactor] = useState(false);
  const [factorCode, setFactorCode] = useState("");
  const [cpErr, setCpErr] = useState<"" | "required" | "wrong">("");

  const save = useAction();
  const dl = useAction();
  const backup = useAction();
  const [base, setBase] = useState(site);
  const downloading = site.mmdb_dl?.state === "running";

  // Fallback poll while downloading an MMDB if the live WebSocket is interrupted.
  useEffect(() => {
    if (!downloading || wsLive) return;
    const t = window.setInterval(() => { void onRefresh(); }, 2000);
    return () => clearInterval(t);
  }, [downloading, wsLive]);

  const dirty = title.trim() !== base.title || theme !== (base.theme || "auto") || globe !== base.globe_open
    || user.trim() !== (base.admin_username || "admin") || newPw !== "";
  const guard = useLeaveGuard(dirty || settingFactor);

  const saveAll = (): Promise<boolean> => {
    if (save.phase === "busy") return Promise.resolve(false);
    const name = user.trim();
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(name)) { save.fail(() => admin().settings.errUsername); return Promise.resolve(false); }
    const payload: Record<string, unknown> = {
      site_title: title.trim() || "culse",
      theme,
      globe_open: globe
    };
    if (name !== (base.admin_username || "admin")) payload.admin_username = name;
    if (newPw) payload.new_password = newPw;
    // Changing the sign-in needs the current password; nothing is sent without it.
    const credential = "admin_username" in payload || "new_password" in payload;
    if (credential && !curPw) { setCpErr("required"); focusCurrent(); return Promise.resolve(false); }
    if (credential) payload.current_password = curPw;
    if (credential && protectedAccount) payload.code = factorCode;
    let wrong = false;
    return save.run(async () => {
      const { revision } = await api.saveSettings({ ...payload, if_revision: base.settings_revision }).catch((e: unknown) => {
        wrong = e instanceof ApiError && e.code === "invalid_current_password";
        throw e;
      });
      setBase({ ...base, settings_revision: revision, title: title.trim() || "culse", theme, globe_open: globe, admin_username: name });
      setTitle(title.trim() || "culse");
      if (newPw) onPasswordChange();
      await onRefresh();
    }).then((ok) => {
      if (ok) { setNewPw(""); setCurPw(""); setFactorCode(""); setCpErr(""); }
      else if (wrong) { save.reset(); setCpErr("wrong"); focusCurrent(); }
      return ok;
    });
  };

  const download = () => {
    if (downloading || dl.phase === "busy") return;
    const url = mmdbUrl.trim();
    if (!/^https:\/\/\S+$/i.test(url)) { dl.fail(() => admin().settings.errUrl); return; }
    void dl.run(async () => { await api.downloadMmdb(url); await onRefresh(); });
  };

  const A = admin();
  const t = A.settings;
  const c = common();

  return (
    <>
      <ProbeTargets hub={hub} trail={trail} onRefresh={onRefresh} disabled={settingFactor || dirty || save.phase === "busy"} onEditing={setEditing} />
      <div class="ph settings-title"><h1>{c.nav.settings}</h1></div>
      <div class="pane sheet" inert={editing || undefined}>
        <Sec title={t.site}>
          <div class="fg">
            <Field label={t.siteTitle} w={2}><input class="input" value={title} {...limited(setTitle, LIMITS.siteTitle)} /></Field>
            <Cell label={t.defaultTheme}>
              <Seg label={t.defaultTheme} value={theme} options={THEME_KEYS.map((k) => ({ value: k, label: c.mode[k] }))} onChange={setTheme} />
            </Cell>
            <Cell label={t.globe}>
              <Seg label={t.globe} value={globe ? "open" : "shut"} options={[{ value: "open", label: t.globeOpen }, { value: "shut", label: t.globeShut }]} onChange={(v) => setGlobe(v === "open")} />
            </Cell>
          </div>
        </Sec>

        <Sec title={t.region}>
          <div class="fg">
            <Cell label="MMDB"><MmdbStatus hub={hub} dlAction={dl} /></Cell>
            <Cell label={t.fromUrl} w={3}>
              <div class="pair">
                <input
                  class="input mono"
                  aria-label={t.mmdbUrl}
                  spellcheck={false}
                  value={mmdbUrl}
                  {...limited((v) => { setMmdbUrl(v); if (dl.phase === "failed") dl.reset(); }, LIMITS.mmdbUrl)}
                  placeholder="https://"
                />
                <ActionButton action={dl} done={t.started} disabled={downloading} onClick={download}><Icon name="download" size={14} />{t.download}</ActionButton>
              </div>
            </Cell>
          </div>
        </Sec>

        <Sec title={t.admin}>
          {!settingFactor && <div class="fg n3 long">
            <Field label={t.username}>
              <input class="input" autoComplete="username" autoCapitalize="none" spellcheck={false} maxLength={32} value={user} onInput={val(setUser)} />
            </Field>
            <Field label={t.currentPassword} hint={t.currentHint} error={cpErr === "required" ? t.currentRequired : cpErr === "wrong" ? t.currentWrong : ""}>
              <PasswordInput id={CUR_PW_ID} class="input" autoComplete="current-password" aria-invalid={cpErr ? true : undefined} value={curPw} onInput={(e) => { setCurPw(e.currentTarget.value); setCpErr(""); }} />
            </Field>
            <Field label={t.newPassword}>
              <PasswordInput class="input" autoComplete="new-password" value={newPw} onInput={val(setNewPw)} placeholder={A.alerts.unchanged} />
            </Field>
            {protectedAccount && (newPw || user.trim() !== (base.admin_username || "admin")) &&
              <FactorCode value={factorCode} onInput={setFactorCode} />}
          </div>}
          <TwoFactor user={site.admin_username || "admin"} disabled={dirty || save.phase === "busy"}
            onEditing={setSettingFactor} onStatus={setProtectedAccount} />
          <SessionPanel />
        </Sec>

        <Sec title={t.data}>
          <div class="fg data-settings">
            <Cell label={t.dataDir}><output class="calc line pick">{site.data_dir || "—"}</output></Cell>
            <Cell label={t.database}><output class="calc">{fmtBytes(site.sqlite_bytes)}</output></Cell>
            <Cell>
              <ActionButton action={backup} done={t.backup} onClick={() => void backup.run(downloadBackup)}><Icon name="download" size={14} />{t.backup}</ActionButton>
            </Cell>
            <div class="backup-summary">
              <p class="sec-help">{opsText().inventory(hub.nodes.length,hub.ping_targets.length,hub.version ?? "—")}</p>
              <p class="sec-help">{opsText().backup}</p>
              {backup.phase === "failed" && <p class="note err" role="alert">{backup.message}</p>}
            </div>
          </div>
        </Sec>

        <div class="sheet-f">
          <SheetNote failure={save.message} held={guard.held} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} class="btn primary" disabled={settingFactor} quiet={!dirty} done={A.saved} onClick={() => { void guard.saveThenLeave(saveAll); }}>{A.save}</ActionButton>
        </div>
      </div>
    </>
  );
}

/* --------------------------------------------------------------------- root */

export function AdminView(props: AdminViewProps) {
  const r = props.route;
  const key = r.kind === "edit" ? r.nodeId + "/" + r.sub : r.kind === "admin" ? r.tab : r.kind;
  return <><AdminPage {...props} /><VerifyGate key={key} /></>;
}

function AdminPage({ hub, trail, route, wsLive, onRefresh, onPasswordChange }: AdminViewProps) {
  if (route.kind === "add") return <NodeFlow node={null} hub={hub} onRefresh={onRefresh} />;
  if (route.kind === "edit") {
    const node = hub.nodes.find((n) => n.id === route.nodeId);
    if (!node) {
      return <div class="ph"><BackToNodes /><h1>{common().nodeMissing}</h1></div>;
    }
    if (route.sub === "events" || route.sub === "alerts")
      return <NodeEvents key={node.id} node={node} hub={hub} fromAlerts={route.sub === "alerts"} />;
    if (node.access_state === 3) return <div class="ph"><BackToNodes /><h1>{opsText().archived}</h1><p>{opsText().restoreHint}</p></div>;
    return <NodeFlow key={node.id} node={node} hub={hub} rules={route.sub === "rules"} onRefresh={onRefresh} />;
  }
  if (route.kind === "admin" && route.tab === "alerts") return <AlertsAdmin hub={hub} onRefresh={onRefresh} />;
  if (route.kind === "admin" && route.tab === "settings") return <SettingsAdmin hub={hub} trail={trail} wsLive={wsLive} onRefresh={onRefresh} onPasswordChange={onPasswordChange} />;
  return <NodesAdmin hub={hub} onRefresh={onRefresh} />;
}
