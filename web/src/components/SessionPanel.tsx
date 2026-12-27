import { useEffect, useMemo, useState } from "preact/hooks";
import { api, ApiError, installVerifier, type SecurityInventory } from "../api";
import { langTag } from "../i18n";
import { sessions, security } from "../i18n/security";
import { Field } from "./admin-ui";
import { FactorCode } from "./TwoFactor";
import { Checkbox, Modal, PasswordInput } from "./ui";

type Prompt = { factor: boolean; finish: (answer: boolean) => void };

function Confirm({ factor, finish }: Prompt) {
  const t = sessions();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = password && (!factor || code) && !busy;
  async function verify() {
    if (!valid) return;
    setBusy(true);
    setError("");
    try {
      await api.securityAction({ action: "verify", password, code });
      finish(true);
    } catch (e) {
      setCode("");
      setError(e instanceof ApiError && e.status === 403 ? t.wrong :
        e instanceof ApiError && e.status === 429 ? t.limited : t.unavailable);
      setBusy(false);
    }
  }
  return <Modal class="verify-gate" labelledBy="verify-title" onCancel={() => { if (!busy) finish(false); }}>
    <form class="mfa-body" noValidate onSubmit={e => { e.preventDefault(); void verify(); }}>
      <strong id="verify-title">{t.verify}</strong>
      <p class="sec-help">{t.verifyHelp}</p>
      <Field label={security().password}>
        <PasswordInput class="input verify-password" autoComplete="current-password" value={password}
          onInput={e => setPassword(e.currentTarget.value)} />
      </Field>
      {factor && <FactorCode value={code} onInput={setCode} />}
      {error && <div class="note err" role="alert">{error}</div>}
      <div class="mfa-head">
        <button class="btn primary" type="submit" disabled={!valid}>{t.accept}</button>
        <button class="btn" type="button" disabled={busy} onClick={() => finish(false)}>{security().cancel}</button>
      </div>
    </form>
  </Modal>;
}

// Only the current admin page can resume its own operation. Leaving it rejects
// pending requests, including when a late confirmation response arrives.
export function VerifyGate() {
  const [prompt, setPrompt] = useState<Prompt>();
  useEffect(() => {
    let pending: Prompt["finish"] | undefined;
    const remove = installVerifier(factor => new Promise<boolean>(resolve => {
      if (pending) return resolve(false);
      pending = resolve;
      setPrompt({ factor, finish: answer => {
        if (pending !== resolve) return;
        pending = undefined;
        setPrompt(undefined);
        resolve(answer);
      } });
    }));
    return () => { remove(); pending?.(false); pending = undefined; };
  }, []);
  return prompt ? <Confirm {...prompt} /> : null;
}

function Inventory() {
  const t = sessions();
  const [info, setInfo] = useState<SecurityInventory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [count, setCount] = useState(5);
  const locale = langTag();
  const format = useMemo(() => new Intl.DateTimeFormat(locale,
    { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit" }), [locale]);
  function time(sec: number) {
    const date = new Date(sec * 1000);
    return Number.isFinite(date.getTime()) ? format.format(date) : "—";
  }
  async function refresh(action?: Parameters<typeof api.securityAction>[0]) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      if (action) await api.securityAction(action);
      setInfo(await api.security());
    } catch (e) { setError(!(e instanceof ApiError && e.code === "verification_cancelled")); }
    finally { setBusy(false); }
  }
  useEffect(() => { void refresh(); }, []);
  return <div class="mfa-body session-list" aria-busy={busy}>
    {info?.sessions.map(s => <div class="session-row" key={s.ref}>
      <span>{s.device}<span class="i3">{t.started} {time(s.created)} · {t.seen} {time(s.seen)} · {t.expires} {time(s.expires)}</span></span>
      {s.current ? <span class="i3">{t.now}</span> :
        <button class="btn session-end" type="button" disabled={busy}
          onClick={() => void refresh({ action:"revoke", ref:s.ref })}>{t.logout}</button>}
    </div>)}
    <div class="mfa-head">
      <button class="btn" type="button" disabled={busy} onClick={() => void refresh()}>{busy && !info ? t.loading : t.refresh}</button>
      {info && info.sessions.length > 1 && <button class="btn" type="button" disabled={busy}
        onClick={() => void refresh({ action:"others" })}>{t.endOthers}</button>}
    </div>
    {error && <span class="note err" role="alert">{t.unavailable}</span>}
    {info?.available && <>
      <label class="notice-pref"><Checkbox checked={info.notify} disabled={busy}
        onChange={e => { const value = e.currentTarget.checked; e.currentTarget.checked = info.notify;
          void refresh({ action:"notify", enabled:value }); }} /> {t.notices}</label>
      <p class="sec-help">{t.help}</p>
      <strong>{t.recent}</strong>
      {info.events.slice(0, count).map((e, i) => <div class="session-row" key={i}>
        <span>{t.kinds[e.kind as keyof typeof t.kinds] || "—"}{e.attempts && e.attempts > 1 ? ` × ${e.attempts}` : <span class="i3">{e.device}</span>}</span>
        <span class="i3">{time(e.ts)}</span>
      </div>)}
      {!info.events.length && <p class="sec-help">{t.empty}</p>}
      {info.events.length > count && <button class="btn" type="button" onClick={() => setCount(count+10)}>{t.more}</button>}
      <p class="sec-help">{t.privacy}</p>
    </>}
    {info && !info.available && <p class="sec-help">{t.unavailable}</p>}
  </div>;
}

export function SessionPanel() {
  const [open, setOpen] = useState(false);
  return <div class="mfa session-panel">
    <button class="btn session-open" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {sessions().title} <span aria-hidden="true">{open ? "−" : "+"}</span>
    </button>
    {open && <Inventory />}
  </div>;
}
