import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError } from "../api";
import { security } from "../i18n/security";
import { Field } from "./admin-ui";
import { Checkbox, PasswordInput, useAction } from "./ui";

type State = Awaited<ReturnType<typeof api.factor>>;
type Mode = "begin" | "enable" | "renew" | "disable" | "receipt";
type Codes = Awaited<ReturnType<typeof api.updateFactor>>;

/** Render the matrix locally. No service, URL request, HTML insertion, storage or clipboard write. */
function Qr({ secret, user }: { secret: string; user: string }) {
  const [matrix, setMatrix] = useState<boolean[][]>([]);
  useEffect(() => {
    let alive = true;
    const label = encodeURIComponent(`${user}@${location.host}`);
    void import("uqr").then(({ encode }) => {
      if (alive) setMatrix(encode(`otpauth://totp/Culse:${label}?secret=${secret}&issuer=Culse&algorithm=SHA1&digits=6&period=30`,
        { border: 4 }).data);
    }).catch(() => { /* The setup key is always available. */ });
    return () => { alive = false; };
  }, [secret, user]);
  return <svg role="img" aria-label={security().qr} width="176" height="176" viewBox={`0 0 ${matrix.length || 1} ${matrix.length || 1}`}
    shape-rendering="crispEdges">
    <rect width="100%" height="100%" fill="white" />
    <path fill="black" d={matrix.map((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : "").join("")).join("")} />
  </svg>;
}

export function FactorCode({ value, onInput, setup = false }: { value: string; onInput: (v: string) => void; setup?: boolean }) {
  return <Field label={setup ? security().code : security().proof}>
    <input class="input mono mfa-code" type="password" inputMode={setup ? "numeric" : "text"} autoComplete="one-time-code"
      spellcheck={false} maxLength={setup ? 6 : 32} value={value} onInput={e => onInput(e.currentTarget.value.trim())} />
  </Field>;
}

export function TwoFactor({ user, disabled, onStatus, onEditing }: {
  user: string; disabled: boolean; onStatus: (enabled: boolean) => void; onEditing: (active: boolean) => void
}) {
  const t = security();
  const [status, setStatus] = useState<State>();
  const [mode, setMode] = useState<Mode>();
  const [password, setPassword] = useState(""), [code, setCode] = useState("");
  const [saved, setSaved] = useState(false), [receipt, setReceipt] = useState<Codes>();
  const [refresh, setRefresh] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  const clearAt = useRef(0);
  const [notice, setNotice] = useState<"acknowledged" | "uncertain">();
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  const act = useAction();
  const busy = act.phase === "busy";
  useEffect(() => {
    const ac = new AbortController();
    const timer = window.setTimeout(() => ac.abort(), 15000);
    void act.run(async () => {
      try {
        const state = await api.factor(ac.signal);
        if (!ac.signal.aborted) { setStatus(state); onStatus(state.enabled); }
      } finally { clearTimeout(timer); }
    });
    return () => { clearTimeout(timer); ac.abort(); };
  }, [refresh]);

  function switchMode(next?: Mode, data?: Codes) {
    setNotice(undefined);
    clearAt.current = data ? Date.now() + 300000 : 0;
    setMode(next); setReceipt(data); setCode(""); setPassword(""); setSaved(false);
    onEditing(!!next);
  }
  useEffect(() => {
    if (!receipt || busy) return;
    const timer = window.setTimeout(() => {
      switchMode();
      if (mode === "enable") act.fail(() => security().expired);
    }, Math.max(0, clearAt.current - Date.now()));
    return () => clearTimeout(timer);
  }, [receipt, busy]);
  const cancel = () => {
    if (mode === "enable") void api.updateFactor("cancel", undefined, undefined, AbortSignal.timeout(15000)).catch(() => {});
    switchMode(); act.reset();
  };
  useEffect(() => {
    if (mode) controls.current?.querySelector<HTMLInputElement>(".mfa-password, .mfa-code")?.focus({ preventScroll:true });
  }, [mode]);
  const valid = mode === "enable" ? saved && /^\d{6}$/.test(code) :
    !!password && (mode === "begin" || /^(?:\d{6}|[\da-fA-F]{32})$/.test(code));
  const submit = () => {
    if (!mode || mode === "receipt" || !valid || busy) return;
    void act.run(async () => {
      const ac = new AbortController();
      pending.current = ac;
      const timer = window.setTimeout(() => ac.abort(), 15000);
      try {
        const result = await api.updateFactor(mode, password || undefined, code || undefined, ac.signal);
        if (pending.current !== ac) return;
        if (mode === "begin") { switchMode("enable", result); return; }
        const enabled = mode !== "disable";
        setStatus({ supported: true, enabled, remaining: enabled ? result.codes?.length ?? receipt?.codes?.length ?? 0 : 0 });
        onStatus(enabled);
        if (mode === "renew") switchMode("receipt", result);
        else switchMode();
        if (mode === "enable") setNotice("acknowledged");
      } catch (err) {
        if (pending.current !== ac) return;
        if (err instanceof ApiError) { setCode(""); throw err; }
        // A lost response can follow a successful change. Only retry the read.
        switchMode();
        setNotice("uncertain");
        setStatus(undefined);
        setRefresh(n => n+1);
      } finally {
        clearTimeout(timer);
        if (pending.current === ac) pending.current = null;
      }
    });
  };
  return <div class="mfa">
    <div class="mfa-head">
      <span>{t.title}</span>
      {status?.supported && <span class="i3">{status.enabled ? `${t.on} · ${t.left(status.remaining)}` : t.off}</span>}
      {!status && act.message && <button type="button" class="btn" onClick={() => setRefresh(refresh+1)}>{t.retry}</button>}
      {!mode && status?.supported && (status.enabled ? <>
        <button class="btn mfa-renew" type="button" disabled={disabled} onClick={() => switchMode("renew")}>{t.renew}</button>
        <button class="btn mfa-disable" type="button" disabled={disabled} onClick={() => switchMode("disable")}>{t.disable}</button>
      </> : <button class="btn mfa-begin" type="button" disabled={disabled} onClick={() => switchMode("begin")}>{t.begin}</button>)}
      {status && !status.supported && <span class="i3">{t.unavailable}</span>}
    </div>
    {status?.enabled && status.remaining <= 2 && !mode && <p class="note warn" role="status">{t.low}</p>}
    {mode && <div class="mfa-body" ref={controls}>
      {mode === "disable" && <span>{t.disableHelp}</span>}
      {mode === "renew" && <span>{t.renewHelp}</span>}
      {receipt?.secret && <div class="mfa-qr">
        <Qr user={user} secret={receipt.secret} />
        <div>{t.scan}<code>{receipt.secret}</code></div>
      </div>}
      {receipt?.codes && <>
        <span>{t.save}</span>
        <div class="mfa-codes">{receipt.codes.map(key => <code key={key}>{key}</code>)}</div>
        <label class="mfa-head"><Checkbox checked={saved} onChange={e => setSaved(e.currentTarget.checked)} />{t.saved}</label>
      </>}
      {mode !== "receipt" && <>
        <div class="mfa-fields">
          {mode !== "enable" && <Field label={t.password}>
            <PasswordInput class="input mfa-password" value={password} autoComplete="current-password" onInput={e => setPassword(e.currentTarget.value)} />
          </Field>}
          {mode !== "begin" && <FactorCode setup={mode === "enable"} value={code} onInput={setCode} />}
        </div>
        {mode !== "begin" && <span class="i3">{t.sessions}</span>}
      </>}
      <div class="mfa-head">
        {mode !== "receipt" && <button type="button" class="btn primary mfa-submit" disabled={!valid || busy} onClick={submit}>{t[mode]}</button>}
        <button type="button" class="btn mfa-close" disabled={busy || (mode === "receipt" && !saved)} onClick={cancel}>{mode === "receipt" ? t.close : t.cancel}</button>
      </div>
    </div>}
    {notice && <span class={notice === "uncertain" ? "warn" : "i3"} role="status">{t[notice]}</span>}
    {act.message && <span class="mfa-error" role="alert">{act.message}</span>}
  </div>;
}
