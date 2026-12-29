import { useRef, useState } from "preact/hooks";
import { stamp } from "./history-hooks";
import { upgradeCommand } from "../enrollment";
import { installHost } from "../form";
import { admin } from "../i18n/admin";
import { releaseText } from "../i18n/operations";
import type { NodeState } from "../types";
import { CopyButton, Fold } from "./admin-ui";

declare const __AGENT_ARCHES__: string[];
declare const __INSTALL_SHA256__: string;

function UpdateCommand() {
  const t = releaseText();
  const initial = import.meta.env.VITE_PUBLIC_HUB || (location.protocol === "https:" ? location.host : "");
  const [host, setHost] = useState(initial);
  const [show, setShow] = useState(false);
  const target = useRef<HTMLPreElement>(null);
  const command = upgradeCommand(installHost(host), __INSTALL_SHA256__);
  const invalid = !!host.trim() && !command;
  if (!__AGENT_ARCHES__.length) return <p class="sec-help">{t.missing}</p>;
  return <div class="mfa-body">
    <span>{t.manual} · {t.supported} {__AGENT_ARCHES__.join(" / ")}</span>
    <p class="sec-help">{t.note}</p>
    <div class="ops-row">
      <input class="input mono update-host" type="text" spellcheck={false} autoComplete="off"
        aria-label={t.host} aria-invalid={invalid} placeholder={t.host} value={host} onInput={e => { setHost(e.currentTarget.value); setShow(false); }} />
      {command && <button class="btn update-show" type="button" aria-expanded={show} onClick={() => setShow(!show)}>{t.show}</button>}
    </div>
    {invalid && <p class="note err" role="alert">{admin().install.invalid}</p>}
    {command && show && <div>
      <p class="sec-help">{t.match}</p>
      <pre ref={target} class="codebox" tabIndex={0}>{command}</pre>
      <CopyButton target={target} text={command} />
    </div>}
  </div>;
}

export function AgentVersions({ nodes, release }: { nodes: NodeState[]; release?: string }) {
  const [open, setOpen] = useState(false);
  if (!release || !nodes.length) return null;
  const needsReview = (n: NodeState) => n.agent_version !== release || !n.net_v1;
  const t = releaseText(), count = nodes.filter(needsReview).length;
  return <div class="agent-versions">
    <Fold title={`${t.title} · ${count ? t.review+" "+count : release}`} onToggle={setOpen}>
      {open && <>
        <span>{t.target} · {release}</span>
        <p class="sec-help">{t.hint}</p>
        {[...nodes].sort((a,b) => Number(needsReview(b))-Number(needsReview(a))).map(n =>
          <div class="session-row" key={n.id}>
            <span>{n.name}{!n.online && !!n.last_seen && <span class="i3">{t.last} {stamp(n.last_seen)} UTC+8</span>}</span>
            <span class="i3">{n.arch || "—"}</span>
            <span>{n.agent_version || t.unseen}{n.agent_version === release ? " · "+t.current : ""}
              {!!n.agent_version && !n.net_v1 && <span class="i3">{t.limited}</span>}</span>
          </div>)}
        <UpdateCommand />
      </>}
    </Fold>
  </div>;
}
