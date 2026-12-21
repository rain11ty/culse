# culse

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml/badge.svg)](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DejavuMoe/culse?display_name=tag)](https://github.com/DejavuMoe/culse/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An ultra-lightweight server monitoring probe written in **C11** for lean Linux VPS fleets. Built from one repository into two standalone static `musl` binaries (`amd64` / `arm64`) with zero runtime dependencies.

| Binary | Approx. Size (static musl) | Role |
| --- | --- | --- |
| `culse-hub` | ~2.7 MiB | `epoll` HTTP/WS server, embedded gzipped Preact UI (~64 KiB), SQLite WAL (config + 366-day tiered metrics), optional `libmaxminddb` mmap GeoIP, outbound `mbedTLS` alerts & `.mmdb` fetch |
| `culse-agent` | ~811 KiB | Minimal Linux collector (`/proc`, cgroup v2/v1, ZRAM, `NETLINK_SOCK_DIAG`, background TCPing) with outbound `mbedTLS` binary WebSocket reporting; zero SQLite or JSON parser |

## Design Highlights

- **Zero control plane**: `culse-agent` never listens on any port and cannot run remote commands, open shells, manage files, or self-update. Beyond handshake `ACK`, the only Hub → Agent payload is read-only `PING_CONFIG` (up to 8 TCPing targets). `make check-symbols` enforces zero `system`/`popen`/`exec*`/`fork`/`vfork`/`posix_spawn` symbols in `culse-agent`.
- **Direct Linux telemetry**: Collects CPU (cgroup v2/v1 quota-aware), RAM, disk SWAP, **ZRAM** (`/sys/block/zram*/mm_stat` original/compressed/mem + ratio, separated from disk SWAP), Disk, Load, live RX/TX, TCP/UDP socket counts (`NETLINK_SOCK_DIAG` with `/proc/net` fallback), uptime, OS/arch/virt, and background TCPing RTT/loss.
- **Clean storage & config split**:
  - `culse.ini` — 4 install-time keys (`listen_addr`, `listen_port`, `sqlite_path`, `secrets_file`), read once at startup and never written by the Hub.
  - `secrets.ini` (`0600`) — admin username, Argon2id password hash, Telegram bot token, and webhook secret; never stored in SQLite.
  - `culse.db` (`0600`, SQLite WAL) — site settings, nodes (BLAKE2b token hashes), TCPing targets, 366-day 3-tier history (`1m/7d`, `10m/30d`, `1h/366d`), reboot-resilient 3-mode billing traffic ledger (`both` / `outbound` / `max`) + lifetime totals, and streaming `VACUUM INTO` hot backups.
- **Guest and admin data** Both HTTP and `/ws/live` use the Hub's allowlist. Guests can see public nodes, regions, public notes, hardware, telemetry including process counts and disk I/O where available, and `1h`–`1y` charts. Public billing fields include positive prices and currency, expiry, billing cycle, reset day, quota, counting mode, billed usage, and **separate upload and download totals for this cycle and for the node's lifetime**. Hidden nodes, node IPs, kernel and Agent versions, private notes, channel settings and event history stay private. The Hub never returns saved secret values.
- **Self-hosted UI & offline GeoIP**: Embedded Preact + TypeScript UI in English and Simplified Chinese (follows the browser, switchable from the page head) with `light` / `dark` / `auto` themes, collapsible dotted Canvas globe, live sparklines, TCPing strips, lazy-loaded Canvas charts, and URL-routed admin (`/login`, `/admin/*`). Regions come exclusively from a local `<data_dir>/geoip.mmdb` — zero external runtime APIs.
- **Alerts & billing automation**: Outbound Telegram Bot and Webhook (`X-Culse-Secret`) alerts for offline grace period, cycle traffic %, and expiry reminders (`expiry_warn_days`), plus automatic expiry rollover for online renewing nodes.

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

Sign in at `/login`, add a node under **Nodes**, and copy the install command and one-time token separately.

### 2. Install Agent

```sh
sudo sh packaging/install.sh --role agent --binary dist/culse-agent \
  --hub wss://probe.example.com/ws/agent --token-prompt
```

For unattended installs use `--token-file` with a mode-0600 file or `--token-stdin`. Keep tokens out of command arguments. New Agent configuration lives in `/etc/culse-agent/`. Omitting `--binary` selects upstream v0.2.0 and checks its pinned SHA-256. Other releases need an independent `--sha256`. Upstream binaries do not include the local extensions.

For SSH administration, set `VITE_PUBLIC_HUB=probe.example.com` at build time or enter a remote host and optional port on the install screen. A local tunnel address cannot be used by a remote Agent. Allow the installer under `/assets/` on the public host. The default **Local build** option expects a trusted binary for the target architecture at `./culse-agent`. **Upstream** downloads the release pinned in the verified installer.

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

All other settings (site title, theme, globe default, nodes, sorting, billing, traffic corrections, TCPing targets, alerts) are managed in the web admin and persisted atomically to SQLite (`synchronous=FULL` on config writes).

- Deleting a node removes its token hash, traffic ledger, and metric/ping history in one transaction.
- `GET /api/admin/backup` streams a consistent `VACUUM INTO` snapshot (config, node token hashes, and history; no admin password or alert secrets).

### Local extensions to v0.2.0

Back up the database, configuration and secrets before upgrading. This Hub upgrades SQLite to schema 7. Roll back the binary and its matching pre-upgrade database together. The monitoring and history features below require only a Hub update on an existing schema 6 installation.

Check these settings before upgrading.

- Keep secrets in a regular file readable by the service account, preferably mode `0600`. Group or other permissions prevent startup.
- Preserve the explicit port with `Host $http_host` as in the [Nginx example](packaging/reverse-proxy/nginx.conf.example). The Hub trusts forwarded schemes only from loopback. Prefer a single verified external scheme in `X-Forwarded-Proto`. For a trusted proxy chain the Hub uses the first comma-separated value. The edge proxy must discard client-supplied values. Preserve non-default ports in the Host header or the origin check will reject the request. A direct SSH tunnel uses the local HTTP origin and port.
- Legacy HTTP or private Webhooks cannot deliver. Replace the URL with a public HTTPS destination and re-enter the secret, or clear the old destination. Unrelated settings remain editable.
- If the Agent provides no boot identity, gauge history continues with zero traffic deltas. Changing the monthly reset day preserves the current balance until the next boundary under the new schedule.

- **Live data** The board flags a delay after 6 seconds without an advancing valid snapshot and retries the connection after 15 seconds. A hidden tab disconnects after 5 minutes and reloads state and recent history on return. A connected node with no metric yet is waiting. Metrics at least 10 seconds old are marked stale and excluded from live rates. Neither condition alone triggers an offline alert. Cards, the table and node details identify the last known disk usage for offline and stale nodes. A dash indicates no measurement.
- **Finding nodes** Combine search and region selection with offline, cycle usage warning or expiry filters. The expiry filter includes overdue dates and the next 14 days by browser date. Sort by unrounded quota usage or expiry, with missing limits or dates last. The detail view subtracts billed usage from the quota and divides the remainder by fractional days until the next monthly reset at 00:00 UTC. Below 24 hours only the remainder and reset time are shown. A zero quota has no budget. This estimate is separate from daily traffic alerts.
- **Recovery and history** After the offline grace period, the Hub tracks each channel separately. Only an HTTP 2xx response to an offline notice qualifies that destination for a recovery notice, sent after a valid metric follows the Agent hello. Confirmed outages survive a restart. In **Alerts**, admins can review up to 500 recent channel results from the last 30 days, including failures and HTTP codes. Sent means the channel accepted the request. A pending result interrupted by a restart is marked unknown. The history stores no tokens, addresses or message bodies and starts at upgrade.
- **SSH-only administration** For a private admin interface set `VITE_ADMIN_LOOPBACK_ONLY=1` when building the UI. Sign-in and admin views then appear only at `localhost`, `127.0.0.1` or `[::1]`. Bind the Hub to loopback, allowlist only public routes in the reverse proxy and use local SSH forwarding to reach the Hub. The UI switch alone cannot protect the API.

- **Alerts** supports CPU, memory and disk percentages and inbound/outbound Mbps. Each threshold defaults to 0 (off). The alert and recovery each require continuous samples for the configured duration, initially 300 seconds.
- **Daily traffic alert** checks each node’s combined upload and download once a minute. A total strictly above the limit triggers a daily notification per node and channel. Set 1–1,000,000 GiB or 0 to disable. The day starts at midnight in the report time zone, independent of rate alerts, billing cycles and report schedules.
- Optional daily, Monday and first-of-month traffic reports cover the previous local calendar period. The default send time is 09:00 UTC+8. The Hub can catch up later the same day. Reports include all nodes, including hidden ones, and go to the existing Telegram and webhook channels. Use trusted recipients. Hourly interface deltas start at upgrade, are retained for 40 days and are independent of billing resets.
- Daily traffic alerts and reports record pending work before dispatch and track HTTP 2xx receipts per channel. Transient errors retry. A crash between remote receipt and local acknowledgement can cause duplicates. Re-enter secrets when changing destinations. Saving an empty destination clears its secret. Webhooks and GeoIP downloads require public HTTPS.
- Node details show live process counts and disk read/write rates where available. The Agent uses visible PIDs and whole leaf disks, which may include host devices in containers. Preserve the `X-Culse-Metrics: io-v1` WebSocket upgrade response header through proxies. Without it the Agent uses the original metrics layout.

### TCPing Latency Targets

Agents run isolated background TCPing probes (up to **8** targets, public addresses only, interval **5–3600s**). Only TCPing accepts the [standard NAT64 prefix](https://www.rfc-editor.org/rfc/rfc6052.html#section-3.1) `64:ff9b::/96` when its embedded IPv4 address passes the same public-address checks.

1. Sign in and open **Settings → TCPing Targets** (`/admin/settings`).
2. Enter **Name**, **Host**, **Port**, and **Interval**, then click **Add**.
3. The Hub pushes the updated target list to all connected agents automatically via `PING_CONFIG` — no agent restart required.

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

## Releases & CI/CD

- **CI** ([.github/workflows/ci.yml](.github/workflows/ci.yml)): runs Web build, POSIX shell checks, Debian GCC + ASan/UBSan + `check-symbols`, and native `amd64` & `arm64` Alpine 3.25 static musl builds with live HTTP/SPA smoke tests on every push and PR.
- **Releases** ([.github/workflows/release.yml](.github/workflows/release.yml)): pushing a `v*` tag runs the full gate, builds static `amd64` and `arm64` binaries, generates `SHA256SUMS`, and publishes the GitHub Release automatically.

## License

MIT — see [LICENSE](LICENSE) and [third_party/README.md](third_party/README.md).
