import { useState } from "preact/hooks";
import { ApiError } from "../api";
import { ActionButton, PasswordInput, useAction } from "./ui";
import { common } from "../i18n/common";

/** The sign-in screen. It is a route of its own; failures are reported under the fields, never in a popup. */
export function LoginView({ onSignIn }: { onSignIn: (username: string, password: string, code?: string) => Promise<void> }) {
  const [user, setUser] = useState("");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState<string>();
  const act = useAction();
  const t = common().login;

  const submit = (e: Event) => {
    e.preventDefault();
    if (act.phase === "busy") return;
    if (!user.trim() || !pw) { act.fail(() => common().login.missing); return; }
    void act.run(async () => {
      try {
        await onSignIn(user.trim(), pw, code?.trim());
      } catch (err) {
        if (err instanceof ApiError && err.code === "factor_required") {
          act.reset();
          setCode("");
          requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".login [name=code]")?.focus());
          return;
        }
        if (err instanceof ApiError && (err.status === 401 || err.code === "invalid_credentials")) {
          throw new Error(code == null ? "invalid_credentials" : "invalid_factor");
        }
        throw err;
      }
    });
  };

  return (
    <form class="login pane" noValidate onSubmit={submit}>
      <h1>{t.title}</h1>
      <label class="field">
        <span class="lb">{t.username}</span>
        <input
          class="input"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellcheck={false}
          autoFocus
          value={user}
          onInput={(e) => { setUser(e.currentTarget.value); setCode(undefined); if (act.phase === "failed") act.reset(); }}
        />
      </label>
      <label class="field">
        <span class="lb">{t.password}</span>
        <PasswordInput
          class="input"
          name="password"
          autoComplete="current-password"
          value={pw}
          onInput={(e) => { setPw(e.currentTarget.value); setCode(undefined); if (act.phase === "failed") act.reset(); }}
        />
      </label>
      {code != null && <label class="field">
        <span class="lb">{t.factor}</span>
        <input class="input mono" name="code" type="password" autoComplete="one-time-code"
          spellcheck={false} maxLength={32} value={code}
          onInput={e => { setCode(e.currentTarget.value); if (act.phase === "failed") act.reset(); }} />
      </label>}
      <p class="login-e" role="alert">{act.phase === "failed" ? act.message : ""}</p>
      <ActionButton action={act} type="submit" class="btn primary lg" done={t.done}>{t.title}</ActionButton>
    </form>
  );
}
