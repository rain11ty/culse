import { installHost, shellQuote } from "./form";

export type GrantResult = { code?: string; ref?: string; expires_in?: number };
type Clock = { wall: number; mono: number };
export type Grant = { code: string; ref: string; start: Clock; ttl: number };

const validCode = (code: string) => /^culse_join_[a-f0-9]{64}$/.test(code);
export const tick = (): Clock => ({ wall: Date.now(), mono: performance.now() });

export function grantOf(result: GrantResult, start: Clock): Grant | null {
  const { code, ref, expires_in: ttl } = result;
  if (!code || !validCode(code) || !ref || !/^[a-f0-9]{16}$/.test(ref) ||
      !ttl || !Number.isInteger(ttl) || ttl < 1 || ttl > 600) return null;
  return { code, ref, start, ttl };
}

// Start before sending the request. A suspended tab or a wall clock correction
// must never extend a code. The Hub remains authoritative at redemption.
export function remaining(grant: Grant | null, now: Clock): number {
  if (!grant) return 0;
  const elapsed = Math.max(0, now.wall - grant.start.wall, now.mono - grant.start.mono);
  return Math.max(0, grant.ttl - Math.floor(elapsed / 1000));
}

export function timeLabel(seconds: number): string {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
}

// Only the short-lived code crosses stdin. In particular it is never part
// of the privileged shell's argument vector, download URL or request logs.
export function enrollmentCommand(endpoint: string, sha: string, code: string, prompt = false): string {
  if (!validCode(code)) return "";
  return installCommand(endpoint, sha, prompt ? "--enroll-prompt" : "--enroll-stdin", prompt ? "" : code);
}

export function upgradeCommand(endpoint: string, sha: string): string {
  return installCommand(endpoint, sha, "--upgrade-agent", "");
}

function installCommand(endpoint: string, sha: string, mode: "--enroll-prompt" | "--enroll-stdin" | "--upgrade-agent", code: string) {
  const host = installHost(endpoint);
  if (!host || !/^[a-f0-9]{64}$/.test(sha)) return "";
  const script = [
    'set -eu; umask 077; f=$(mktemp); trap \'rm -f "$f"\' EXIT;',
    's=$(curl -q --proto =https --tlsv1.2 --compressed -fsS --connect-timeout 10 --max-time 45',
    '--max-filesize 131072 -o "$f" -w "%{http_code}" "https://' + host + '/assets/install-' + sha + '.txt" </dev/null);',
    '[ "$s" = 200 ] || { echo "Installer download refused" >&2; exit 1; };',
    'printf "%s  %s\\n" ' + sha + ' "$f" | sha256sum -c -;',
    'sh "$f" --role agent --hub "wss://' + host + '/ws/agent" --init auto ' + mode
  ].join(" ");
  return '(set +x; set -eu; if [ "$(id -u)" = 0 ]; then set --; else sudo -v; set -- sudo -n; fi; ' +
    (!code ? '' : 'printf "%s\\n" ' + shellQuote(code) + ' | ') + '"$@" sh -c ' + shellQuote(script) + ')';
}
