# culse

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml/badge.svg)](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DejavuMoe/culse?display_name=tag)](https://github.com/DejavuMoe/culse/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An ultra-lightweight server monitoring probe written in **C11** for lean Linux VPS fleets. Built from one repository into two standalone static `musl` binaries (`amd64` / `arm64`) with zero runtime dependencies.

| Binary | Approx. Size (static musl) | Role |
| --- | --- | --- |
| `culse-hub` | ~3.3–3.8 MiB (varies by embedded Agent builds) | `epoll` HTTP/WS server, embedded Preact UI, SQLite WAL, tiered history, optional local GeoIP, alerts, exchange rates and database downloads |
| `culse-agent` | ~0.75 MiB | Linux metrics, background TCP and ICMP probes and outbound binary WebSocket reporting. No SQLite or JSON parser |

## Design Highlights

- **Read-only agent** The agent has no listening port, remote command runner, file manager or automatic updater. Apart from a handshake `ACK`, the only Hub-to-Agent message is `PING_CONFIG` with probe targets and interface selection. `make check-symbols` checks for process creation, file mutation and inbound socket symbols.
- **Direct Linux telemetry**: Collects CPU (cgroup v2/v1 quota-aware), RAM, disk SWAP, **ZRAM** (`/sys/block/zram*/mm_stat` original/compressed/mem + ratio, separated from disk SWAP), Disk, Load, live RX/TX, TCP/UDP socket counts (`NETLINK_SOCK_DIAG` with `/proc/net` fallback), uptime, OS/arch/virt, and background TCP and ICMP RTT/loss.
- **Clean storage & config split**:
  - `culse.ini` — 4 install-time keys (`listen_addr`, `listen_port`, `sqlite_path`, `secrets_file`), read once at startup and never written by the Hub.
  - `secrets.ini` (`0600`) — admin username, Argon2id password hash, Telegram bot token, and webhook secret; never stored in SQLite.
  - `culse.db` (`0600`, SQLite WAL) stores settings, nodes, token hashes, probes, tiered metrics (1 minute for 7 days, 10 minutes for 30 days and 1 hour for 366 days), directional traffic ledgers, availability and alert events. `VACUUM INTO` provides online backups.
- **Guest and admin data** Both HTTP and `/ws/live` use the Hub's allowlist. Guests can see public nodes, regions, public notes, hardware, telemetry including process counts and disk I/O where available, and `1h`–`1y` charts. Public billing fields include positive prices and currency, expiry, billing cycle, reset day, quota, counting mode, billed usage, and **separate upload and download totals for this cycle and for the node's lifetime**. Hidden nodes, node IPs, kernel and Agent versions, private notes, channel settings and event history stay private. The Hub never returns saved secret values.
- **Self-hosted UI & offline GeoIP**: Embedded Preact + TypeScript UI in English and Simplified Chinese (follows the browser, switchable from the page head) with `light` / `dark` / `auto` themes, collapsible dotted Canvas globe, live sparklines, carrier latency strips, lazy-loaded SVG performance charts, and URL-routed admin (`/login`, `/admin/*`). Regions come exclusively from a local `<data_dir>/geoip.mmdb` — zero external runtime APIs.
- **Notifications and renewals** Telegram and webhooks can receive offline, resource, network, quota and renewal notices and traffic reports. Automatic date rollover advances a recurring expiry without making any payment.

## Quick Installation

Run the [installer](packaging/install.sh) from a reviewed source tree. It detects systemd and OpenRC and uses separate unprivileged Hub and Agent accounts. The examples use local binaries with the extensions below. Build them first.

### 1. Install Hub

```sh
sudo sh packaging/install.sh --role hub --binary dist/culse-hub
```

By default `culse-hub` binds to `127.0.0.1:28080` (override with `--listen <addr:port>`). Put Nginx or Caddy in front for TLS/WSS — see [packaging/reverse-proxy/](packaging/reverse-proxy/). Behind a loopback proxy, the Hub takes the client address from the last `X-Forwarded-For` hop (the proxy must overwrite it, as the examples do) for login rate limiting and sets `Secure` on session cookies when `X-Forwarded-Proto: https` is present.

On first start, the Hub creates the admin account (`admin` or `$CULSE_ADMIN_USER`) with `$CULSE_ADMIN_PASSWORD` or a generated password printed once to the log:

```sh
# Debian / Ubuntu (systemd)
journalctl -u culse-hub | grep 'initial admin login'

# Alpine (OpenRC)
grep 'initial admin login' /var/log/culse-hub.log
```

Sign in at `/login` and add a node under **Nodes**. Hubs with bundled extended Agents offer one-step installation by default. Manual setup remains available.

### 2. Install Agent

**One-step installation**

1. Choose **One-step install** on a new node and save. An offline node also offers this option in its editor. Check the name, public Hub address and supported architectures before copying. The Hub refuses to issue a command for an online node.
2. Run the copied line in a trusted SSH session on the target Linux host. It requires root or sudo, curl, sha256sum, trusted CAs and systemd or OpenRC. The command checks the pinned installer and the installer checks the Agent for the detected architecture before redeeming over HTTPS. The installed Agent runs unprivileged and reports over WSS.
   - Select **Enter code separately** for a recorded terminal. Run the code-free command, then paste the grant at the `Registration code` prompt. This needs an interactive terminal with echo disabled.
   - The one-line option includes a live grant. Anyone who gets it first can claim the node. Keep it out of tickets, shared clipboards and terminal recordings.
3. A code is valid for **one redemption for this node within 10 minutes of issue**. Revocation, replacement, an original Agent reconnect, token rotation, a change to admin credentials, node deletion or a Hub restart invalidates pending codes. Closing the page does not revoke a code. Reopen the offline node to cancel it. The original code cannot be read back.
4. Treat the command like a temporary password. Clipboard sync, shell history and terminal recordings may retain it. Revoke an exposed unused code immediately. If someone may have redeemed it, rotate the node token and verify the connection. A failed or interrupted exchange may still consume a code. Generate a new command instead of retrying. After successful redemption even a local rollback cannot restore the old token.

**Manual installation**

If your architecture is missing, choose **Manual install**. Copy the command and the long-lived bearer separately. The bearer is displayed once. To use a local binary, run the following.

```sh
sudo sh packaging/install.sh --role agent --binary dist/culse-agent \
  --hub wss://probe.example.com/ws/agent --token-prompt
```

For unattended installs use `--token-file` with a mode-0600 file or `--token-stdin`. Keep tokens out of command arguments. New Agent configuration lives in `/etc/culse-agent/`. Omitting `--binary` selects upstream v0.2.0 and checks its pinned SHA-256. Other releases need an independent `--sha256`. Upstream binaries do not include the local extensions.

### Bundling and proxy setup

- `make static-alpine` embeds the target architecture's native Agent. To offer both architectures, verify matching builds of `culse-agent-linux-amd64` and `culse-agent-linux-arm64` against trusted CI artifacts or signed releases. Put just those two files in `./verified-agents`. Format checks and content hashes do not establish provenance.
- For a direct Linux build set `CULSE_AGENT_DIR=/path/to/verified-agents` when running `pnpm --dir web build`, then run `make all`. An ordinary web build without that directory displays manual setup only. For a dual-architecture BuildKit build use the command below. Set `VITE_PUBLIC_HUB` to the trusted public host with an optional port, omitting the scheme and path. A local SSH tunnel is only for administration.

```sh
docker build -f packaging/Dockerfile.alpine-build \
  --build-context agent-pair=./verified-agents \
  --build-arg AGENT_BUNDLE=agent-pair \
  --build-arg VITE_PUBLIC_HUB=probe.example.com \
  --build-arg VITE_ADMIN_LOOPBACK_ONLY=1 \
  --output type=local,dest=dist .
```

- Keep the public allowlist. Add only `POST /api/agent/enroll` and verify that the hashed `.txt` and `.bin` downloads under `/assets/` and the `/ws/agent` upgrade work. For an SSH-only admin deployment take just the exact-match location from the [Nginx example](packaging/reverse-proxy/nginx.conf.example). Its generic `location /` would expose login and admin routes.
- Redemption requires HTTPS terminated by a loopback proxy that overwrites `X-Forwarded-Proto` and `X-Forwarded-For` and preserves `Authorization`. Do not redirect or cache the exchange or log credentials or response bodies. Apply this to the CDN too and use strict origin TLS. Each TLS termination point must be trusted. Omit cookies, Origin, the query string and body. Twelve failures per source block further attempts for the rest of a 60-second window.
- The issuing Hub process keeps only an in-memory digest and cancellation reference for each grant. Redeem on that same instance. The installer reads the code on stdin or from a terminal with echo disabled. Only the target receives the new bearer in this flow, stored under `/etc/culse-agent/agent.token` (`root:culse-agent`, `0640`).

- The paired CI check consumes the two native artifacts from the same workflow run. It checks architectures and SHA-256 digests for the installer and both Agents, then exercises the install UI in both languages. The dashboard does not prefetch the binaries.
- Test one disposable node first. Check the correct binary, redemption, first WSS report and node revocation. Keep admin routes behind SSH. Hiding a sign-in link does not restrict API access.

### Upgrading installed Agents

- Check **Nodes → Agent versions** for architecture, reported version and network probe capabilities. A difference can be a newer build or a custom version. The Hub does not connect to nodes or execute commands.
- Upgrade the Hub first. For an active service managed by this installer, run the generated `--upgrade-agent` command manually **on the target machine**. It requires the same Hub, checks the installer and binary digests, and replaces only the executable. No registration code or long-lived token is passed. It keeps credentials, service definitions and configuration, and attempts to restore the old program on restart failure. Verify a fresh report before continuing with another machine.
- Each `culse-hub-linux-{amd64,arm64}-paired` CI artifact contains a Hub for the selected architecture with both native Agents from the same run. Check the commit, `manifest.json` and `SHA256SUMS`. CI sets `VITE_ADMIN_LOOPBACK_ONLY=1` and leaves the public hostname unset. Keep the proxy allowlist and enter a trusted public Hub address before copying a command over an SSH tunnel. CI does not install the artifacts.

### Administrator two-factor authentication

1. Keep your SSH tunnel. Sign in on loopback and open **Settings → Administrator → Two-factor authentication → Set up authenticator**. A trusted local HTTPS proxy is also supported. Node credential issuance, rotation and sign-in changes require one of these channels. Setup requires a Hub built with Mbed TLS.
2. Confirm your password. Scan the locally generated QR or enter the key within five minutes. Keep the six recovery codes offline, acknowledge that you saved them, and confirm with a six-digit code. Two-factor changes close other sessions and revoke pending Agent grants. A username change keeps only this session. A password change ends every session.
3. Enter the password first, then an authenticator or unused recovery code. The Hub accepts the current 30-second step and its adjacent steps, rejects spent steps and rate-limits failures. Keep both clocks synchronized.
4. Replacing codes or disabling two-factor authentication requires your password and a second factor. A replacement invalidates all old codes. Save the new codes immediately. If the response is lost, check the status before replacing them again. If the authenticator is lost, use one recovery code to sign in and another to disable and set up a replacement. Act before only one code remains.

Protect `secrets.ini` with mode `0600` and a private directory. It contains recovery digests and a recoverable, unencrypted authenticator seed. It is separate from browser database downloads. Encrypt its private backup and keep it out of Git. Older versions cannot read protected credentials. Restore matching binaries, configuration, database and credentials on rollback. Older snapshots may reintroduce retired tokens and spent recovery codes. Review and rotate them after a restore.

### Sessions and security history

- Under administrator settings, inspect active sessions, revoke one or sign out all others. Sensitive actions require a secure channel and verification within five minutes. Once that window expires, re-enter the password and, when enrolled, a current authenticator code or unused recovery code. Ordinary activity does not extend this window. After interruptions, check the current state before trying again.
- Covered actions include downloading backups, issuing or rotating credentials, suspending or archiving a node, expanding public visibility and changing notification destinations. The guest preview does not publish changes.
- Security history shows at most 128 entries from the last 30 days. Failed checks are grouped by minute. Device labels and the 30-day login cookie are hints only. Clearing cookies or restarting the Hub can trigger recognition again. Optional notifications to existing channels are off by default and cover unrecognized sign-ins, recovery code use, credential changes and disabling two-factor authentication.

## Configuration & Operations

### Bootstrap `culse.ini`

`/etc/culse/culse.ini` holds only four install-time keys:

```ini
[hub]
listen_addr = 127.0.0.1
listen_port = 28080
sqlite_path = /var/lib/culse/culse.db
secrets_file = /etc/culse/private/secrets.ini
```

All other settings (site title, theme, globe default, nodes, sorting, billing, traffic corrections, probe targets, alerts) are managed in the web admin and persisted atomically to SQLite (`synchronous=FULL` on config writes).

- Deleting a node removes its token hash, traffic ledger, and metric/ping history in one transaction.
- `GET /api/admin/backup` streams a consistent `VACUUM INTO` snapshot (config, node token hashes, and history; no admin password or alert secrets).

### Local extensions to v0.2.0

Back up the database, configuration and separate secrets file before upgrading. This Hub upgrades SQLite to schema 12. Roll back the binary and the matching old database together. Existing thresholds, report switches and legacy single or disabled reminders are retained. Update the Hub first. Upgrade agents for ICMP and manual interface selection. Older agents still send metrics and run TCP probes. Forward the agent’s `X-Culse-Network: net-v1` WebSocket request header. The Hub confirms support through its extended probe configuration.

Run `python3 scripts/check_backup.py EXPORTED.db` on a standalone export. It checks schemas 9 through 12, SQLite integrity, any declared foreign keys and the node and probe relationships maintained by the Hub. It reports table counts, orphan counts and a SHA-256 digest without printing private fields. Alert history can outlive a deleted node. Use a static copy without WAL, SHM or journal sidecars. Never delete sidecars from a running database. Rehearse a restore in isolation and keep the matching configuration and secrets separately. Rotate any credentials that could become valid again after rollback.

Check these settings before upgrading.

- Keep secrets in a regular file readable by the service account, preferably mode `0600`. Group or other permissions prevent startup.
- Preserve the explicit port with `Host $http_host` as in the [Nginx example](packaging/reverse-proxy/nginx.conf.example). The Hub trusts forwarded schemes only from loopback. Prefer a single verified external scheme in `X-Forwarded-Proto`. For a trusted proxy chain the Hub uses the first comma-separated value. The edge proxy must discard client-supplied values. Preserve non-default ports in the Host header or the origin check will reject the request. A direct SSH tunnel uses the local HTTP origin and port.
- Legacy HTTP or private Webhooks cannot deliver. Replace the URL with a public HTTPS destination and re-enter the secret, or clear the old destination. Unrelated settings remain editable.
- If the Agent provides no boot identity, gauge history continues with zero traffic deltas. Changing the monthly reset day preserves the current balance until the next boundary under the new schedule.

- **Live data** The board flags a delay after 6 seconds without an advancing valid snapshot and retries the connection after 15 seconds. A hidden tab disconnects after 5 minutes and reloads state and recent history on return. A connected node with no metric yet is waiting. Metrics at least 10 seconds old are marked stale and excluded from live rates. Neither condition alone triggers an offline alert. Cards, the table and node details identify the last known disk usage for offline and stale nodes. A dash indicates no measurement.
- **Transport and caching** The web client opts in with `/ws/live?delta=1`. Reconnects, skipped broadcasts, role changes and schema changes require a full snapshot. History requests may pass the last `X-Culse-Revision` in `since`. Authorization precedes every cache lookup. Each cached window stores at most one 16 KiB patch. Older clients keep receiving complete responses.
- **Finding nodes** Combine search, region, group and status. Cost and traffic summaries follow the matching set. New groups and tags are private by default. They can be made public together per node. Batch edits preview the selected nodes and their label changes. Keep secrets out of public labels, names and remarks. Remaining days, expiry filters, monthly costs, renewal reminders and automatic extensions follow UTC+8. Traffic cycles still reset in UTC.
- **Costs** Total value counts each listed contract once, including one-time purchases. Monthly spend normalizes active recurring contracts. Node prices stay in the original currency. The summary uses CNY. When a visible node has a foreign price, the Hub requests [ECB reference rates](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml) at most once per Beijing calendar day without transmitting any node details, credentials or prices. Only a complete, validated table with a nondecreasing date is accepted. Failed updates keep the last good rates. Missing quotes show a dash for affected totals. Set `CULSE_DISABLE_FX=1` on the Hub to suppress these requests.
- **Traffic** Today's figures count raw upload and download deltas from midnight UTC+8. Cycle billing supports both directions, upload only, download only or the larger direction. Changing the mode recomputes usage from current cycle totals. The detail view shows remaining quota and the next reset at 00:00 UTC on the configured day.
- **Interfaces** Automatic by default. Once an updated agent advertises interfaces, select up to eight and confirm aggregation. Virtual or stacked interfaces must be selected alone. A source change starts a new baseline and leaves prior totals intact. Missing selections cause gaps in traffic rates and a partial-data indicator. The agent never silently substitutes an interface.
- **Recovery and history** After the offline grace period, the Hub tracks each channel separately. Only an HTTP 2xx response to an offline notice qualifies that destination for a recovery notice, sent after a valid metric follows the Agent hello. Confirmed outages survive a restart. In **Alerts**, admins can review up to 500 recent channel results from the last 30 days, including failures and HTTP codes. Sent means the channel accepted the request. A pending result interrupted by a restart is marked unknown. The history stores no tokens, addresses or message bodies and starts at upgrade.
- **SSH-only administration** For a private admin interface set `VITE_ADMIN_LOOPBACK_ONLY=1` when building the UI. Sign-in and admin views then appear only at `localhost`, `127.0.0.1` or `[::1]`. Bind the Hub to loopback, allowlist only public routes in the reverse proxy and use local SSH forwarding to reach the Hub. The UI switch alone cannot protect the API.

- **Nodes** Click CPU, RAM, quota utilization or online streak in the list to cycle through descending, ascending and default order. Missing measurements and unmetered plans stay behind valid values. Returning from a detail page restores filters and position. Administrators can hide addresses in the node list. Archiving revokes access, disconnects and hides the node, preserves history and excludes it from costs, notifications and reports. Restoring leaves it suspended and hidden. Issue new credentials to reconnect.
- **Plans and renewals** Quotas support decimal GB/TB and binary GiB/TiB, preserving existing byte limits. An optional full-quota alert sends only the highest tier if both thresholds are crossed at once. The administrator's 30-day renewal list uses UTC+8, listed prices and billing cycles, excluding archived nodes and one-time purchases. Missing values are flagged. No payments are initiated.
- **Performance history** Visitors can view aggregate CPU usage, peak and steal, memory, disk throughput and pressure (PSI) for visible nodes. Switch the fourth plot to load, connections, disk IOPS, network throughput or TCP retransmission ratio. Select a legend to isolate a line, expand a plot or pin the shared time. Times use UTC+8.
- **Sampling** Upgrade the Hub first and preserve its `X-Culse-Perf: perf-v1` WebSocket response header through proxies. Then upgrade agents. PSI measures Linux `some total` deltas over observed time for each resource independently. CPU usage includes steal. IOPS counts completed operations on leaf devices. TCP retransmission ratio uses host-wide RetransSegs and OutSegs deltas. Unsupported or reset counters and zero denominators leave gaps. The metrics history includes only aggregates, never device names or raw counters. No backfill.
- **Capacity** Compatible Agents expose CPU steal, effective CPU quota below the reported core count and free disk MiB to administrators. Free blocks include reserved capacity, so applications may have less usable space. Forward the `X-Culse-CPU: steal-v1` WebSocket negotiation header. Older peers retain the original format.
- **Resource alerts** Fresh databases use 80% CPU, RAM and disk thresholds sustained for 300 seconds, with both speed limits off. Override individual metrics and duration per node. Blank fields inherit global values. A zero threshold disables that metric. Both alert and recovery require sustained samples. Disconnects or extended gaps break the timer.
- **Node events** Administrators can expand an event to see its reading, threshold, duration and rule source as they were at the time. Resource and network recoveries go only to unchanged destinations that acknowledged the alert. On restart, the Hub marks open observations as interrupted.
- **Network quality and renewals** Network alerts start disabled. The suggested rule uses three consecutive failures or three consecutive results above 250 ms per node and carrier. Two normal results confirm recovery. A zero latency threshold checks failures only. New agents distinguish DNS lookup failures, missing permissions and unavailable probes. These conditions and offline nodes are excluded from loss calculations. New databases schedule renewal reminders at 09:00 UTC+8, 7, 3 and 1 days before expiry. Optionally include the expiry date and one additional 1–365 day offset. One-time contracts and undated nodes are skipped.
- **Access and preview** Expand **Guest preview** to project the draft through the Hub's public field selection without saving. Negotiated capabilities and credential lifecycle actions are admin-only. The timeline omits secrets. Confirm **Disable Agent** to disconnect and invalidate its bearer and grants, retaining usage and history. A new credential is required. The remote service remains installed.
- **Maintenance** Mute a node for 30 minutes, two hours or until a local time up to seven days ahead. Monitoring continues. Offline, resource and network notifications including recoveries pause. Only still-open incidents are summarized at the end. Quota, renewal and report schedules continue. Shared-target alarms on the same carrier are grouped within 30 seconds in batches of up to 16 nodes. Incident and recovery tracking remains per node.
- **Sampling and quota** Select the three-carrier latency heading for attempt, answer, failure and coverage counts. Loss divides failures by actual attempts. Coverage counts time buckets with observations. Billing resets at UTC midnight. The detail page estimates depletion only before reset using 3–7 consecutive complete, stable UTC days from the same cycle, billing rules and interface selection. Estimates refresh hourly and do not trigger notifications. They cannot anticipate provider corrections or future spikes.
- **Availability and events** The first valid sample starts a run. Disconnection is confirmed after 30 seconds. Brief reconnects may merge. After a Hub restart, a previously active node resumes its displayed streak if its first valid metric arrives within 30 seconds with the same system boot ID. A handshake alone cannot resume a streak. The first upgrade from v10 requires a recent online interval, a boot ID and a last report less than 30 seconds old. Short network outages during Hub downtime cannot be detected. Gaps in measurement, including Hub downtime, remain unknown for historical availability. Availability over 24 hours, 7 or 30 days uses observed time only and flags coverage below 90%. Guests see aggregate buckets. Administrators can inspect presence, network, resource and renewal events over the last 30 days, five at a time. Notification delivery history remains separate. Availability is committed in the history batch with bounded buffering and retry backoff. Repeated boot identity changes are grouped per node for 60 seconds. Cleanup retains up to 1,024 closed events per node including at most 512 reboots. Open incidents are exempt.
- **Daily traffic alert** checks each node’s combined upload and download once a minute. A total strictly above the limit triggers a daily notification per node and channel. The initial limit for new databases is 50 GiB. Set 1–1,000,000 GiB or 0 to disable. The day starts at midnight in the report time zone, independent of rate alerts, billing cycles and report schedules.
- Optional daily, Monday and first-of-month traffic reports cover the previous local calendar period. The default send time is 09:00 UTC+8. The Hub can catch up later the same day. Reports flag known interface gaps and include all non-archived nodes, including hidden ones, and go to the existing Telegram and webhook channels. Use trusted recipients. Hourly interface deltas start at upgrade, are retained for 40 days and are independent of billing resets.
- Daily traffic alerts and reports record pending work before dispatch and track HTTP 2xx receipts per channel. Transient errors retry. A crash between remote receipt and local acknowledgement can cause duplicates. Re-enter secrets when changing destinations. Saving an empty destination clears its secret. Webhooks and GeoIP downloads require public HTTPS.
- Node details show live process counts and disk read/write rates where available. The Agent uses visible PIDs and whole leaf disks, which may include host devices in containers. Preserve the `X-Culse-Metrics: io-v1` WebSocket upgrade response header through proxies. Without it the Agent uses the original metrics layout.

### Network probes

1. In **Settings → Network probes**, choose a public host. TCPing needs a port. ICMP Ping uses Linux datagram ping sockets with no shell and no privilege changes. A permission denial is visible to administrators.
2. Choose all nodes, an explicit set or exclusions. Intervals range from 5 to 3,600 seconds and default to 30 seconds. Save up to 32 targets and enable at most eight per node. Assign at most one target per node to each of China Telecom, China Unicom and China Mobile for the public charts. Target aliases can appear publicly. Hosts, ports, memberships and interface names stay private.
3. Saving pushes updated settings automatically. Renaming a target or adjusting its interval retains history. Changing its protocol, address or port starts a new series. Check the imported carrier assignments and set unmatched ones manually.
4. On the node detail page the shared carrier chart defaults to 24 hours. Its 11 windows from 10 minutes to a year are independent of the performance and availability controls. Latency uses a weighted mean of successful samples. Short red marks identify failures, gaps indicate missing observations. Isolate a carrier or inspect a point by hovering, tapping, dragging or using the arrow keys. Use the expand button beside the period selector to open the carrier or cross-node chart in a larger dialog. Closing it retains the period and selected series. Pinned readings stay on the selected interval until released. The 7-day, 30-day and annual windows align to hours, four-hour blocks and calendar days in UTC+8. The last bin includes only elapsed whole minutes. Previews show the latest 24 probes. On Hub restart they are seeded from minute summaries, marking any minute that contained loss.

**Common target examples:**

| Category | Name | Host | TCP Port | Interval |
| --- | --- | --- | --- | --- |
| Global Anycast | `Cloudflare` | `1.1.1.1` | `443` | `45s` |
| Global Anycast | `Google` | `8.8.8.8` | `443` | `45s` |
| Global Anycast | `Quad9` | `9.9.9.9` | `443` | `45s` |
| China Three-Carrier (Zstatic CDN, Zhejiang) | `浙江电信` (CT) | `zj-ct-v4.ip.zstaticcdn.com` | `80` | `46s` |
| China Three-Carrier (Zstatic CDN, Zhejiang) | `浙江联通` (CU) | `zj-cu-v4.ip.zstaticcdn.com` | `80` | `49s` |
| China Three-Carrier (Zstatic CDN, Zhejiang) | `浙江移动` (CM) | `zj-cm-v4.ip.zstaticcdn.com` | `80` | `50s` |

> Slightly staggering intervals (e.g. `46s` / `49s` / `50s`) avoids simultaneous probe bursts. Removing a target also clears its stored latency history; new targets never reuse an ID removed in the same save.

5. Open the sample panel for on-demand P50 and P95, mean absolute differences between consecutive successful probes and the last loss time for windows up to 24 hours. Percentiles use nearest ranks over successful probes. The table includes the reply count and flags P95 when fewer than 20 replies make it equal to the maximum. Gaps, failures and interval changes interrupt comparisons. Detailed samples expire after about a day. Missing detail is never reconstructed from minute averages.
6. Overlay two or three nodes using the same target and protocol for the intersection of their time windows. CSV includes numeric window bounds, carrier number, sent, answered, lost and mean milliseconds. Select the lower-right title to change metrics. Follow alerts and node events to the corresponding time on the charts.

If maintenance ends with stale data or a disconnect still in its grace period, the Hub waits for fresh evidence before summarizing active incidents. Recovery and new incidents remain distinct while an earlier delivery acknowledgement is outstanding.

### Local GeoIP (`.mmdb`)

Node regions are resolved strictly from `<data_dir>/geoip.mmdb` (`/var/lib/culse/geoip.mmdb` by default). Without an `.mmdb`, nodes simply omit the region tag and no external GeoIP API is ever called.

- **Web Admin (recommended)**: Open **Settings → Region** (`/admin/settings`), paste a direct `.mmdb` URL into **Download from direct URL**, and click **Download**. The Hub verifies and hot-reloads it in the background.
- **Manual**: Copy any MaxMind-compatible Country/City `.mmdb` file to `/var/lib/culse/geoip.mmdb`.

You can use the weekly-updated [GeoLite.mmdb](https://git.via.moe/dejavu/GeoLite.mmdb) database directly:

```text
https://git.via.moe/dejavu/GeoLite.mmdb/releases/download/latest/GeoLite2-Country.mmdb
```

## Build from Source

```sh
# 1. Typecheck and build embedded Preact frontend -> src/hub/embed_assets.c
pnpm --dir web install --frozen-lockfile
pnpm --dir web typecheck
pnpm --dir web build

# 2. Build, enforce zero-exec agent symbol gate, and run C11 + ASan/UBSan test suites (Linux)
make all check-symbols test
make test-asan

# 3. Build fully static stripped musl binaries (Hub + embedded UI + Agent) via Alpine 3.25 Docker
make static-alpine
```

Optionally run `make storage-baseline` for a synthetic day with three and ten nodes. This measures writes, queries and space in temporary databases. Production history pruning processes up to 512 rows per pass. SQLite can reuse the WAL, so a peak is not a daily growth rate.

## Releases & CI/CD

- [CI](.github/workflows/ci.yml) checks the web UI, installer and rollback, C tests under GCC and Clang, ASan/UBSan and Agent symbols. The TLS job checks detached backups and restores a real dashboard export into a separate database.
- Native Alpine 3.25 builds run on `amd64` and `arm64`. After the required checks and enrollment tests pass, `paired-hub` starts each static Hub on loopback, checks its advertised Agent release, compares the installer and both Agent downloads with their inputs, and samples public WebSocket traffic. Each artifact includes `manifest.json` with the SHA-256 digests and `SHA256SUMS`. CI does not deploy the binaries.
- **Releases** ([.github/workflows/release.yml](.github/workflows/release.yml)): pushing a `v*` tag runs the full gate, builds static `amd64` and `arm64` binaries, generates `SHA256SUMS`, and publishes the GitHub Release automatically.

## License

MIT — see [LICENSE](LICENSE) and [third_party/README.md](third_party/README.md).
