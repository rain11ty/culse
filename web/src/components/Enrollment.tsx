import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ApiError, api, verificationCancelled } from "../api";
import { enrollmentCommand, remaining, tick, timeLabel, type Grant } from "../enrollment";
import { installHost } from "../form";
import { holdLeave } from "../guard";
import { admin } from "../i18n/admin";
import { common } from "../i18n/common";
import { joinText } from "../i18n/enrollment";
import { follow } from "../router";
import { copyText, Sec, useLeaveGuard } from "./admin-ui";
import { Icon } from "./Icon";
import { Checkbox } from "./ui";

declare const __AGENT_ARCHES__: string[];
declare const __INSTALL_SHA256__: string;
export const hasBundle = __AGENT_ARCHES__.length > 0;

export type EnrollmentStep = { kind: "join"; id: string; label: string; grant: Grant | null };

type Notice = "invalid" | "expired" | "revoked" | "online";
const configured = import.meta.env.VITE_PUBLIC_HUB || (location.protocol === "https:" ? location.host : "");
const fixedHost = installHost(configured);

export function Enrollment({ step, online, onGrant, onDone }: {
  step: EnrollmentStep;
  online: boolean;
  onGrant: (grant: Grant | null) => void;
  onDone?: () => void;
}) {
  const { grant, id, label } = step;
  const t = joinText(), a = admin().install;
  const [endpoint, setEndpoint] = useState(fixedHost);
  const [prior, setPrior] = useState("");
  const [notice, setNotice] = useState<Notice | "">("");
  const [seconds, setSeconds] = useState(() => remaining(grant, tick()));
  const [shown, setShown] = useState<"" | "command" | "code">("");
  const [copied, setCopied] = useState(false);
  const [separate, setSeparate] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  const [error, setError] = useState<"error" | "fail" | "codeFail" | "privateOnly" | "check" | "" | ApiError>("");
  const [busy, setBusy] = useState(false);
  const next = useRef(0);
  const operation = useRef<AbortController | null>(null);
  // The page's verification dialog can outlive this panel and its grant.
  const invalidate = () => {
    ++next.current;
    operation.current?.abort();
    operation.current = null;
  };
  useLayoutEffect(() => invalidate, [id]);
  const active = !!grant && seconds > 0 && !online;
  const guard = useLeaveGuard(active && (!copied || (separate && !codeCopied)));
  const host = installHost(endpoint);
  const command = active ? enrollmentCommand(host, __INSTALL_SHA256__, grant.code, separate) : "";

  const change = (value: Grant | null, note: Notice | "" = "") => {
    invalidate();
    setBusy(false);
    setError("");
    setShown("");
    setCopied(false); setCodeCopied(false);
    setPrior("");
    setNotice(note);
    setSeconds(remaining(value, tick()));
    onGrant(value);
  };

  // An administrator who closed the original page may still cancel the exact
  // outstanding grant. Its code is never retrievable from the Hub.
  useEffect(() => {
    if (online || grant || notice || busy) return;
    const c = new AbortController();
    const timeout = setTimeout(() => c.abort(), 6000);
    const generation = next.current;
    void api.enrollment(id, c.signal).then(r => {
      if (!c.signal.aborted && next.current === generation && r.expires_in > 0) setPrior(r.ref);
    }).catch(() => { /* Issuing a new code still invalidates the old one. */ });
    return () => { clearTimeout(timeout); c.abort(); };
  }, [id, online, grant, notice, busy]);

  useLayoutEffect(() => {
    if (online && (grant || busy)) change(null, "online");
  }, [online, grant, busy]);

  // Only the opaque reference travels on status checks. Ignore late replies
  // from previous grants and stop polling while the page is in the background.
  useEffect(() => {
    if (online || !grant) return;
    let live = true;
    let pending: AbortController | undefined;
    const update = () => {
      const left = remaining(grant, tick());
      if (!left) change(null, "expired");
      else setSeconds(old => Math.min(left, old));
      return left;
    };
    const check = async () => {
      if (!update() || busy || document.hidden || pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => controller.abort(), 6000);
      const generation = next.current;
      try {
        const res = await api.enrollment(id, controller.signal);
        if (!live || generation !== next.current) return;
        if (!res.expires_in || res.ref !== grant.ref) change(null, "invalid");
        else setError(prev => prev === "check" ? "" : prev);
      } catch {
        if (live && generation === next.current) setError("check");
      } finally {
        pending = undefined;
        clearTimeout(timeout);
      }
    };
    if (!update()) return;
    const clock = setInterval(update, 1000);
    const timer = setInterval(check, 8000);
    const hide = () => { if (document.hidden) setShown(""); else void check(); };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", hide);
    return () => {
      live = false;
      clearInterval(clock);
      clearInterval(timer);
      pending?.abort();
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [grant, busy, online, id]);

  const submit = async (revokeRef = "") => {
    if (busy || online || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const generation = ++next.current;
    setBusy(true);
    setError("");
    setShown("");
    try {
      if (revokeRef) {
        await api.revokeEnrollment(id, revokeRef, controller.signal);
        if (generation === next.current) change(null, "revoked");
      } else {
        const { grant: issued } = await api.issueEnrollment(id, controller.signal);
        if (!issued) throw new Error("invalid grant");
        if (generation === next.current) change(issued);
      }
    } catch (err) {
      if (generation !== next.current) return;
      if (verificationCancelled(err)) setBusy(false);
      else if (err instanceof ApiError && err.code === "node_online") change(null, "online");
      else if (err instanceof ApiError && err.code === "enrollment_changed") change(null, "invalid");
      else {
        setError(err instanceof ApiError && err.code === "secure_channel_required" ? "privateOnly" :
          err instanceof ApiError && Object.hasOwn(common().errors, err.code) ? err : "error");
        setBusy(false);
      }
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  };
  const copy = async (codeOnly = false) => {
    if (!command || !active || busy) return;
    if (!remaining(grant, tick())) return change(null, "expired");
    const generation = next.current;
    const ok = await copyText(codeOnly ? grant.code : command);
    if (generation !== next.current) return;
    setError(ok ? "" : codeOnly ? "codeFail" : "fail");
    if (codeOnly) setCodeCopied(ok);
    else setCopied(ok);
    setShown("");
    guard.stay();
  };

  return (
    <>
      <div class="ph"><h1>{a.title(label)}</h1></div>
      <div class="pane sheet join-sheet">
        <Sec title={t.target} list>
          <div class="join-line"><strong>Linux · {__AGENT_ARCHES__.join(" / ")}</strong>
            <span class="mono">systemd / OpenRC</span></div>
          <p class="once">{t.supported}</p>
        </Sec>
        {!online && <Sec title={a.endpoint} list>
          {fixedHost ? <div class="join-line mono">https://{fixedHost}</div> : <>
            <label class="field">
              <input name="join-host" aria-label={a.endpoint} aria-invalid={!!endpoint.trim() && !host} class="input mono" autoCapitalize="none" spellcheck={false} autoComplete="off"
                placeholder="probe.example.com" value={endpoint} disabled={busy}
                onInput={e => {
                  if (grant) ++next.current;
                  setEndpoint(e.currentTarget.value);
                  setShown("");
                  setCopied(false); setCodeCopied(false);
                  setError("");
                }} />
            </label>
            {endpoint.trim() && !host ? <p class="once err" role="alert">{a.invalid}</p> : <p class="once">{t.host}</p>}
          </>}
        </Sec>}
        <Sec title={t.heading} list>
          {active ? <>
            <div class="join-line">
              <span>{t.ready} <b class="mono" role="timer">{timeLabel(seconds)}</b></span>
              <button class="btn ghost sm join-revoke" disabled={busy} onClick={() => submit(grant.ref)}>{t.revoke}</button>
            </div>
            <p class="once join-message" aria-live="polite">
              <span aria-hidden={copied}>{separate ? t.promptHelp : t.help}</span>
              <span aria-hidden={!copied}>{separate ? t.promptWait : t.waiting}</span>
            </p>
            <label class="join-prompt">
              <Checkbox checked={separate} disabled={busy} onChange={e => {
                setSeparate(e.currentTarget.checked);
                setCopied(false); setCodeCopied(false); setShown(""); setError("");
              }} />
              {t.separate}
            </label>
            <div class="join-actions">
              <button class={`btn primary swap join-copy${copied ? " is-done" : ""}`} disabled={!command || busy} onClick={() => void copy()}>
                <span class="swap-a" aria-hidden={copied}><Icon name="copy" size={14} />{t.copy}</span>
                <span class="swap-b" aria-hidden={!copied}><Icon name="check" size={14} />{t.copied}</span>
              </button>
              {separate && <button class={`btn swap join-copy-code${codeCopied ? " is-done" : ""}`}
                disabled={!command || busy} onClick={() => void copy(true)}>
                <span class="swap-a" aria-hidden={codeCopied}>{t.copyCode}</span>
                <span class="swap-b" aria-hidden={!codeCopied}>{t.codeCopied}</span>
              </button>}
              <button class="btn ghost join-show" aria-expanded={shown === "command"} disabled={!command || busy}
                onClick={() => setShown(v => v === "command" ? "" : "command")}>{shown === "command" ? t.hide : t.show}</button>
              {separate && error === "codeFail" && <button class="btn ghost join-reveal-code" aria-expanded={shown === "code"} disabled={busy}
                onClick={() => setShown(v => v === "code" ? "" : "code")}>{shown === "code" ? t.hideCode : t.showCode}</button>}
            </div>
            {shown === "command" && command && <pre class="codebox" tabIndex={0}>{command}</pre>}
            {shown === "code" && separate && error === "codeFail" && <pre class="codebox" tabIndex={0}>{grant.code}</pre>}
          </> : <>
            {(online || notice) && <div class="join-line" role="status"><strong>{online ? t.online : notice && t[notice]}</strong></div>}
            {!online && <>
              <div class="join-entry">
                <button class="btn primary join-issue" disabled={busy || !!grant} onClick={() => submit()}>{t.issue}</button>
                {prior && <button class="btn ghost join-prior" disabled={busy} onClick={() => submit(prior)}>{t.cancelPrior}</button>}
              </div>
              <p class="once">{t.next}</p>
            </>}
          </>}
          {error && <p class="once err" role="alert">{error instanceof ApiError ? common().errors[error.code] : t[error]}</p>}
        </Sec>
        <div class="sheet-f">
          <span class="note" role="status">{guard.held ? t.leave : ""}</span>
          {guard.held && <button class="btn discard" onClick={guard.discard}>{admin().discard}</button>}
          {onDone
            ? <button class="btn primary" onClick={() => { if (!holdLeave(onDone)) onDone(); }}>{a.done}</button>
            : <a class="btn primary" href="/admin/nodes" onClick={follow}>{a.done}</a>}
        </div>
      </div>
    </>
  );
}
