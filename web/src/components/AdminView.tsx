import { useEffect, useRef, useState } from "preact/hooks";
import type { AlertChannels, BillCycle, BillingMode, Currency, HubState, NodeState, PingTarget, SiteTheme } from "../types";
import type { Route } from "../router";
import { follow, navigate } from "../router";
import { holdLeave } from "../guard";
import { ApiError, api, downloadBackup } from "../api";
import { fmtBytes } from "../format";
import { LIMITS, alertNumbersOf, clipBytes, fieldsOf, installHost, limited, nodeMatches, parseAlertNumbers, parseIntRange, parseOptNonNeg, parsePrice, shellQuote, validNodeId, quotaGib, sameValues, snapshotOf, type NodeFields } from "../form";
import { AlertHistory } from "./AlertHistory";
import { byRank } from "./BoardView";
import { Icon } from "./Icon";
import { ActionButton, PasswordInput, Seg, Select, useAction, type Action } from "./ui";
import { ActionNote, ArmedButton, Cell, CopyButton, CopyIcon, DateField, Field, Fold, Sec, SheetNote, Switch, useLeaveGuard } from "./admin-ui";
import { admin } from "../i18n/admin";
import { board } from "../i18n/board";
import { common } from "../i18n/common";

interface AdminViewProps {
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
const CURRENCIES: Array<{ value: Currency; label: string }> = (["USD", "CNY", "EUR", "GBP", "JPY"] as Currency[]).map((c) => ({ value: c, label: c }));
const CYCLE_KEYS: BillCycle[] = ["month", "quarter", "halfyear", "year", "2year", "3year", "once"];
const UNITS: Array<{ value: "GiB" | "TiB"; label: string }> = [{ value: "GiB", label: "GiB" }, { value: "TiB", label: "TiB" }];
const MODE_KEYS: BillingMode[] = ["both", "max", "outbound"];

/** The first failure among several actions that share one note. */
const firstFailure = (...actions: Action[]): string => actions.find((a) => a.phase === "failed")?.message ?? "";

const BackToNodes = () => (
  <a class="bk" href="/admin/nodes" aria-label={admin().backToNodes} data-tip={common().nav.nodes} onClick={follow}><Icon name="back" size={16} /></a>
);

/* -------------------------------------------------------------- node editor */

function NodeEditor({ node, onRefresh, onIssued, suspended }: {
  node: NodeState | null;
  onRefresh: () => Promise<unknown>;
  /** a token was issued (a new node, or a reissue): the install step follows; label is what it calls the node */
  onIssued: (token: string, label: string) => void;
  /** the install step is on screen over this editor: its unsaved edits are kept but hold nobody back */
  suspended?: boolean;
}) {
  const isNew = node === null;
  const [init, setBase] = useState(() => fieldsOf(node));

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
  const [quotaUnit, setQuotaUnit] = useState<"GiB" | "TiB">(init.quotaUnit);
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
  const cur: NodeFields = { id, name, priority, hidden, pubRemark, privRemark, price, currency, cycle, expires, autoRenew, quota, quotaUnit, resetDay, mode };
  const base = init;
  const dirty = !sameValues(snapshotOf(cur), snapshotOf(base)) || (isNew && id.trim() !== "");
  const guard = useLeaveGuard(dirty && !suspended);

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
    return save.run(async () => {
      const res = await api.upsertNode({
        ...(isNew ? { create: true } : {}),
        id: nid,
        name: name.trim() || nid,
        priority: rankNum,
        hidden,
        public_remark: pubRemark.trim(),
        private_remark: privRemark.trim(),
        price: priceNum,
        currency,
        bill_cycle: cycle,
        expires_at: expires,
        auto_renew: autoRenew,
        traffic_quota_gb: quotaNum,
        reset_day: dayNum,
        billing_mode: mode
      }).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === "id_taken") setTakenId(nid);
        throw err;
      });
      if (isNew && res.token) onIssued(res.token, name.trim() || res.id);
      else setBase(cur);
      await onRefresh();
    });
  };

  const submit = (e: Event) => {
    e.preventDefault();
    if (!isNew && !dirty) return;
    if (isNew) void doSave(); // A newly issued token must be acknowledged before leaving.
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
            <a class="btn" href={`/node/${encodeURIComponent(node.id)}`} onClick={follow}>{t.viewDetail}</a>
          </div>
        )}
      </div>

      <form class="pane sheet" noValidate onSubmit={submit}>
        <Sec title={t.basic}>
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
              <Seg label={t.mode} value={mode} options={MODE_KEYS.map((k) => ({ value: k, label: c.billMode[k] }))} onChange={setMode} />
            </Cell>
          </div>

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

function AddFlow({ onRefresh }: { onRefresh: () => Promise<unknown> }) {
  const [step, setStep] = useState<AddStep>({ kind: "form" });
  return step.kind === "issued"
    ? <Install label={step.label} token={step.token} copied={step.copied} onCopy={() => setStep((s) => (s.kind === "issued" ? { ...s, copied: true } : s))} />
    : <NodeEditor node={null} onRefresh={onRefresh} onIssued={(token, label) => { setStep({ kind: "issued", label, token, copied: false }); window.scrollTo(0, 0); }} />;
}

/**
 * Editing a node. A reissued token is shown on the install step in place of the editor, which stays
 * mounted behind it, so edits not yet saved are still there when "done" returns to it.
 */
function EditFlow({ node, onRefresh }: { node: NodeState; onRefresh: () => Promise<unknown> }) {
  const [step, setStep] = useState<AddStep>({ kind: "form" });
  const issued = step.kind === "issued";
  return (
    <>
      <div hidden={issued}>
        <NodeEditor node={node} onRefresh={onRefresh} suspended={issued} onIssued={(token, label) => { setStep({ kind: "issued", label, token, copied: false }); window.scrollTo(0, 0); }} />
      </div>
      {step.kind === "issued" ? (
        <Install
          label={step.label}
          token={step.token}
          copied={step.copied}
          onCopy={() => setStep((s) => (s.kind === "issued" ? { ...s, copied: true } : s))}
          onDone={() => setStep({ kind: "form" })}
        />
      ) : null}
    </>
  );
}

/* -------------------------------------------------------------------- nodes */

/** A click on the row itself opens the editor; clicks on its own links and buttons, or ending a text selection, do not. */
const openRow = (id: string) => (e: MouseEvent) => {
  if ((e.target as Element).closest("a, button, input")) return;
  if (window.getSelection()?.toString()) return;
  navigate(`/admin/nodes/${encodeURIComponent(id)}`);
};

function NodesAdmin({ hub }: { hub: HubState }) {
  const A = admin();
  const c = common();
  const [query, setQuery] = useState("");
  const rows = [...hub.nodes].sort(byRank).filter((n) => nodeMatches(n, query));
  return (
    <>
      <div class="ph">
        <h1>{c.nav.nodes}<span class="num">{hub.nodes.length}</span></h1>
        <div class="r">
          {hub.nodes.length > 0 ? (
            <label class="search">
              <Icon name="search" size={14} />
              <input
                id="culse-search"
                class="input"
                type="text"
                placeholder={board().search}
                aria-label={board().searchLabel}
                value={query}
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); } }}
              />
              {query ? null : <kbd>/</kbd>}
            </label>
          ) : null}
          <a class="btn primary" href="/admin/add" onClick={follow}><Icon name="plus" size={14} />{A.editor.addNode}</a>
        </div>
      </div>

      {hub.nodes.length === 0 ? (
        <div class="empty">{A.nodes.empty}</div>
      ) : rows.length === 0 ? (
        <div class="empty">{board().none}</div>
      ) : (
        <div class="tbl stack">
          <table>
            <thead>
              <tr>
                <th>{c.nav.nodes}</th>
                <th>IP</th>
                <th>Agent</th>
                <th class="r" />
              </tr>
            </thead>
            <tbody>
              {rows.map((n) => (
                <tr key={n.id} onClick={openRow(n.id)}>
                  <td class="c-name">
                    <div class="nm">
                      <span class={`sd${n.online ? "" : " off"}`} role="img" aria-label={n.online ? c.online : c.offline} />
                      {n.region ? <span class="tag">{n.region}</span> : null}
                      <div class="nm-t">
                        <div class="nm-n">{n.name}</div>
                        <div class="sub">{n.id}</div>
                      </div>
                    </div>
                  </td>
                  <td class="ips">
                    {n.ip4 || n.ip6 ? (
                      <>
                        {n.ip4 ? <div class="ip"><span>{n.ip4}</span><CopyIcon text={n.ip4} label="IPv4" /></div> : null}
                        {n.ip6 ? <div class="ip"><span>{n.ip6}</span><CopyIcon text={n.ip6} label="IPv6" /></div> : null}
                      </>
                    ) : <span class="i3">{A.nodes.neverConnected}</span>}
                  </td>
                  <td class="ver">{n.agent_version ? `v${n.agent_version}` : <span class="i3">—</span>}</td>
                  <td class="r c-act">
                    <a class="btn" href={`/admin/nodes/${encodeURIComponent(n.id)}`} onClick={follow}>{c.edit}</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------ TCPing targets */

function PingTargets({ hub, onRefresh }: { hub: HubState; onRefresh: () => Promise<unknown> }) {
  const [pName, setPName] = useState("");
  const [pHost, setPHost] = useState("");
  const [pPort, setPPort] = useState("443");
  const [pIv, setPIv] = useState("30");
  const [editId, setEditId] = useState<number | null>(null);
  const [eName, setEName] = useState("");
  const [eHost, setEHost] = useState("");
  const [ePort, setEPort] = useState("443");
  const [eIv, setEIv] = useState("30");

  const add = useAction();
  const edit = useAction();
  const rm = useAction();

  // Serialise all TCPing target list writes so concurrent edit/add/delete never races.
  const targetsBusy = add.phase === "busy" || edit.phase === "busy" || rm.phase === "busy";

  const targetIdsKey = hub.ping_targets.map((x) => x.id).join(",");
  useEffect(() => {
    if (editId !== null && !hub.ping_targets.some((x) => x.id === editId)) {
      setEditId(null);
      edit.reset();
    }
  }, [editId, targetIdsKey]);

  const putTargets = async (next: unknown[]) => {
    await api.savePings(next as Array<Record<string, unknown>>);
    await onRefresh();
  };

  const startEdit = (t: PingTarget) => {
    if (targetsBusy) return;
    add.reset();
    edit.reset();
    rm.reset();
    setEditId(t.id);
    setEName(t.name);
    setEHost(t.host || "");
    setEPort(String(t.port ?? 443));
    setEIv(String(t.interval_sec ?? 30));
  };

  const cancelEdit = () => {
    if (edit.phase === "busy") return;
    edit.reset();
    setEditId(null);
  };

  const parseTargetInput = (hRaw: string, pRaw: string, ivRaw: string, act: Action) => {
    const host = hRaw.trim();
    const port = parseIntRange(pRaw, 1, 65535);
    const iv = parseIntRange(ivRaw, 5, 3600);
    if (!host) { act.fail(() => admin().targets.errHost); return null; }
    if (port === null) { act.fail(() => admin().targets.errPort); return null; }
    if (iv === null) { act.fail(() => admin().targets.errInterval); return null; }
    return { host, port, iv };
  };

  const saveEdit = (e: Event) => {
    e.preventDefault();
    if (targetsBusy || editId === null) return;
    add.reset();
    rm.reset();
    const parsed = parseTargetInput(eHost, ePort, eIv, edit);
    if (!parsed) return;
    const id = editId;
    const next = hub.ping_targets.map((x) =>
      x.id === id
        ? { ...x, id: x.id, name: eName.trim() || clipBytes(parsed.host, LIMITS.targetName), host: parsed.host, port: parsed.port, interval_sec: parsed.iv, enabled: x.enabled ?? true }
        : x
    );
    void edit.run(() => putTargets(next)).then((ok) => {
      if (ok) setEditId(null);
    });
  };

  const addTarget = (e: Event) => {
    e.preventDefault();
    if (targetsBusy) return;
    edit.reset();
    rm.reset();
    const parsed = parseTargetInput(pHost, pPort, pIv, add);
    if (!parsed) return;
    void add.run(() => putTargets([...hub.ping_targets, { name: pName.trim() || clipBytes(parsed.host, LIMITS.targetName), host: parsed.host, port: parsed.port, interval_sec: parsed.iv, enabled: true }]))
      .then((ok) => { if (ok) { setPName(""); setPHost(""); } });
  };

  const listFailure = firstFailure(add, edit, rm);
  const editFailed = edit.phase === "failed";
  const ePortOk = parseIntRange(ePort, 1, 65535) !== null;
  const eIvOk = parseIntRange(eIv, 5, 3600) !== null;
  const A = admin();
  const T = A.targets;

  return (
    <Sec title={T.title} list>
      {/* One grid for the head, every row, the row being edited and the new row: a value and the
          input that replaces it share a box, so editing changes no height, edge or column. */}
      <div class="tg">
        <div class="tg-r tg-h" aria-hidden="true">
          <span>{T.name}</span><span>{T.host}</span><span>{T.port}</span><span>{T.interval}</span><span />
        </div>
        {hub.ping_targets.map((t) =>
          editId === t.id ? (
            <form
              key={t.id}
              class="tg-r tg-f"
              noValidate
              onSubmit={saveEdit}
              onKeyDown={(e) => { if (e.key === "Escape") cancelEdit(); }}
            >
              <input class="input n" aria-label={T.name} autoFocus value={eName} {...limited(setEName, LIMITS.targetName)} placeholder={T.namePh} />
              <input class="input mono h" aria-label={T.host} spellcheck={false} aria-invalid={editFailed && !eHost.trim()} value={eHost} {...limited(setEHost, LIMITS.host)} placeholder="ct.example.com" />
              <input class="input mono p" aria-label={T.port} inputMode="numeric" maxLength={5} aria-invalid={editFailed && !ePortOk} value={ePort} onInput={val(setEPort)} />
              <div class="combo i">
                <input class="input mono" aria-label={T.intervalLabel} inputMode="numeric" aria-invalid={editFailed && !eIvOk} value={eIv} onInput={val(setEIv)} />
                <span class="unit">{T.sec}</span>
              </div>
              <div class="tg-a">
                <button type="submit" class="btn primary" aria-busy={edit.phase === "busy"} disabled={targetsBusy}>{A.save}</button>
                <button type="button" class="btn" disabled={targetsBusy} onClick={cancelEdit}>{A.cancel}</button>
              </div>
            </form>
          ) : (
            <div key={t.id} class="tg-r">
              <span class="tg-v n">{t.name}</span>
              <span class="tg-v h">{t.host}</span>
              <span class="tg-v p">{t.port}</span>
              <span class="tg-v i">{T.secN(t.interval_sec ?? 30)}</span>
              <div class="tg-a">
                <button type="button" class="btn" disabled={targetsBusy} onClick={() => startEdit(t)}>{common().edit}</button>
                <ArmedButton
                  label={A.remove}
                  confirm={A.confirm}
                  disabled={targetsBusy}
                  onConfirm={() => {
                    add.reset();
                    edit.reset();
                    return rm.run(() => putTargets(hub.ping_targets.filter((x) => x.id !== t.id)));
                  }}
                />
              </div>
            </div>
          )
        )}
        {hub.ping_targets.length < 8 ? (
          <form class="tg-r tg-f tg-new" noValidate onSubmit={addTarget}>
            <input class="input n" aria-label={T.name} value={pName} {...limited(setPName, LIMITS.targetName)} placeholder={T.namePh} />
            <input class="input mono h" aria-label={T.host} spellcheck={false} value={pHost} {...limited(setPHost, LIMITS.host)} placeholder="ct.example.com" />
            <input class="input mono p" aria-label={T.port} inputMode="numeric" maxLength={5} value={pPort} onInput={val(setPPort)} />
            <div class="combo i">
              <input class="input mono" aria-label={T.intervalLabel} inputMode="numeric" value={pIv} onInput={val(setPIv)} />
              <span class="unit">{T.sec}</span>
            </div>
            <div class="tg-a">
              <ActionButton action={add} type="submit" disabled={targetsBusy} done={A.added}><Icon name="plus" size={14} />{A.add}</ActionButton>
            </div>
          </form>
        ) : null}
      </div>
      {listFailure ? <p class="sec-e" role="alert">{listFailure}</p> : null}
    </Sec>
  );
}

/* ------------------------------------------------------------------- alerts */

const REPORTS = ["report_daily", "report_weekly", "report_monthly"] as const;

function AlertsAdmin({ hub, onRefresh }: { hub: HubState; onRefresh: () => Promise<unknown> }) {
  const [tgToken, setTgToken] = useState("");
  const [tgChat, setTgChat] = useState(hub.site.telegram_chat_id || "");
  const [whUrl, setWhUrl] = useState(hub.site.webhook_url || "");
  const [whSecret, setWhSecret] = useState("");
  const [numbers, setNumbers] = useState(() => alertNumbersOf(hub.site));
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
  const dirty = tgToken.trim() !== "" || whSecret.trim() !== ""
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
    if (parsed.cpu_warn_pct === null || parsed.ram_warn_pct === null || parsed.disk_warn_pct === null) return bad(() => admin().alerts.errResource);
    if (parsed.rx_warn_mbps === null || parsed.tx_warn_mbps === null) return bad(() => admin().alerts.errBandwidth);
    if (parsed.resource_hold_sec === null) return bad(() => admin().alerts.errHold);
    if (parsed.report_hour === null) return bad(() => admin().alerts.errHour);
    if (parsed.report_utc_offset === null) return bad(() => admin().alerts.errOffset);
    const body = { ...channelValues(), ...parsed, ...reports };
    return save.run(async () => {
      await api.saveSettings(body);
      setBaseline({ ...site, ...parsed as Record<string, number>, ...reports, telegram_chat_id: tgChat.trim(), webhook_url: whUrl.trim() });
      setTgToken("");
      setWhSecret("");
      await onRefresh();
    });
  };

  const A = admin();
  const L = A.alerts;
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
            {numberCell("expiry_warn_days", L.expiryAlert, L.days)}
          </div>
          <p class="sec-help">{L.dailyTrafficHint}</p>
        </Sec>

        <Sec title={L.resources}>
          <div class="fg resources">
            {numberCell("cpu_warn_pct", L.cpu, "%")}
            {numberCell("ram_warn_pct", L.ram, "%")}
            {numberCell("disk_warn_pct", L.disk, "%")}
            {numberCell("rx_warn_mbps", L.download, "Mbps")}
            {numberCell("tx_warn_mbps", L.upload, "Mbps")}
            {numberCell("resource_hold_sec", L.hold, L.sec)}
          </div>
          <p class="sec-help">{L.resourcesHint}</p>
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

        <div class="sheet-f">
          <ActionButton action={test} disabled={save.phase === "busy"} class="btn lead" done={L.sent} onClick={sendTest}>{L.sendTest}</ActionButton>
          <SheetNote failure={firstFailure(save, test)} held={guard.held} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} disabled={test.phase === "busy"} class="btn primary" quiet={!dirty} done={A.saved} onClick={() => { void guard.saveThenLeave(saveAll); }}>{A.save}</ActionButton>
        </div>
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

function SettingsAdmin({ hub, wsLive, onRefresh, onPasswordChange }: Omit<AdminViewProps, "route">) {
  const site = hub.site;
  const [title, setTitle] = useState(site.title);
  const [theme, setTheme] = useState<SiteTheme>(site.theme || "auto");
  const [globe, setGlobe] = useState(site.globe_open);
  const [mmdbUrl, setMmdbUrl] = useState(site.mmdb_url || "");
  const [user, setUser] = useState(site.admin_username || "admin");
  const [newPw, setNewPw] = useState("");
  const [curPw, setCurPw] = useState("");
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
  const guard = useLeaveGuard(dirty);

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
    let wrong = false;
    return save.run(async () => {
      try { await api.saveSettings(payload); } catch (e) { wrong = e instanceof ApiError && e.code === "invalid_current_password"; throw e; }
      setBase({ ...base, title: title.trim() || "culse", theme, globe_open: globe, admin_username: name });
      setTitle(title.trim() || "culse");
      if (newPw) onPasswordChange();
      await onRefresh();
    }).then((ok) => {
      if (ok) { setNewPw(""); setCurPw(""); setCpErr(""); }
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
      <div class="ph"><h1>{c.nav.settings}</h1></div>
      <div class="pane sheet">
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

        <PingTargets hub={hub} onRefresh={onRefresh} />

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
          <div class="fg n3 long">
            <Field label={t.username}>
              <input class="input" autoComplete="username" autoCapitalize="none" spellcheck={false} maxLength={32} value={user} onInput={val(setUser)} />
            </Field>
            <Field label={t.currentPassword} hint={t.currentHint} error={cpErr === "required" ? t.currentRequired : cpErr === "wrong" ? t.currentWrong : ""}>
              <PasswordInput id={CUR_PW_ID} class="input" autoComplete="current-password" aria-invalid={cpErr ? true : undefined} value={curPw} onInput={(e) => { setCurPw(e.currentTarget.value); setCpErr(""); }} />
            </Field>
            <Field label={t.newPassword}>
              <PasswordInput class="input" autoComplete="new-password" value={newPw} onInput={val(setNewPw)} placeholder={A.alerts.unchanged} />
            </Field>
          </div>
        </Sec>

        <Sec title={t.data}>
          <div class="fg">
            <Cell label={t.dataDir} w={2}><output class="calc line pick">{site.data_dir || "—"}</output></Cell>
            <Cell label={t.database}><output class="calc">{fmtBytes(site.sqlite_bytes)}</output></Cell>
            <Cell>
              <ActionButton action={backup} done={t.backup} onClick={() => void backup.run(downloadBackup)}><Icon name="download" size={14} />{t.backup}</ActionButton>
              {backup.phase === "failed" && <p class="note err" role="alert">{backup.message}</p>}
            </Cell>
          </div>
        </Sec>

        <div class="sheet-f">
          <SheetNote failure={save.message} held={guard.held} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} class="btn primary" quiet={!dirty} done={A.saved} onClick={() => { void guard.saveThenLeave(saveAll); }}>{A.save}</ActionButton>
        </div>
      </div>
    </>
  );
}

/* --------------------------------------------------------------------- root */

export function AdminView({ hub, route, wsLive, onRefresh, onPasswordChange }: AdminViewProps) {
  if (route.kind === "add") return <AddFlow onRefresh={onRefresh} />;
  if (route.kind === "edit") {
    const node = hub.nodes.find((n) => n.id === route.nodeId);
    if (!node) {
      return <div class="ph"><BackToNodes /><h1>{common().nodeMissing}</h1></div>;
    }
    return <EditFlow key={node.id} node={node} onRefresh={onRefresh} />;
  }
  if (route.kind === "admin" && route.tab === "alerts") return <AlertsAdmin hub={hub} onRefresh={onRefresh} />;
  if (route.kind === "admin" && route.tab === "settings") return <SettingsAdmin hub={hub} wsLive={wsLive} onRefresh={onRefresh} onPasswordChange={onPasswordChange} />;
  return <NodesAdmin hub={hub} />;
}
