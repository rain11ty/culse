# culse

[English](README.md) | **简体中文**

[![CI](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml/badge.svg)](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DejavuMoe/culse?display_name=tag)](https://github.com/DejavuMoe/culse/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

使用纯 **C11** 编写的超轻量 Linux VPS 服务器探针。单一仓库构建出两个零外部运行时依赖的静态 `musl` 二进制文件（支持 `amd64` / `arm64`）。

| 二进制 | 静态体积（musl） | 职责 |
| --- | --- | --- |
| `culse-hub` | ~2.7 MiB | `epoll` HTTP/WS 服务端、内嵌 gzip 压缩 Preact 前端（~64 KiB）、SQLite WAL（配置 + 366 天分级时序）、可选 `libmaxminddb` mmap 地区库、出站 `mbedTLS` 告警与 `.mmdb` 下载 |
| `culse-agent` | ~811 KiB | 极简 Linux 内核采集器（`/proc`、cgroup v2/v1、ZRAM、`NETLINK_SOCK_DIAG`、后台异步 TCPing），经 `mbedTLS` 二进制 WebSocket 单向上报；不链接 SQLite 或 JSON 解析器 |

## 核心特性

- **严格零控制面**：`culse-agent` 不监听任何端口，不包含 WebShell、文件管理、远程命令执行或自动更新；除握手 `ACK` 外，Hub → Agent 唯一允许下发的载荷仅为只读 `PING_CONFIG`（最多 8 个 TCPing 目标）。`make check-symbols` 强制门禁禁止 `system`/`popen`/`exec*`/`fork`/`vfork`/`posix_spawn` 符号进入 `culse-agent`。
- **直接内核采集**：采集 CPU（识别 cgroup v2/v1 配额）、RAM、磁盘 SWAP、**ZRAM**（读取 `/sys/block/zram*/mm_stat` 原始/压缩体积与压缩比，与磁盘 SWAP 拆分）、磁盘、负载、实时上下行、TCP/UDP 连接数（`NETLINK_SOCK_DIAG` 优先，回退 `/proc/net`）、运行时间、系统/架构/虚拟化及独立后台线程的 TCPing 延迟与丢包。
- **清晰的存储与配置分离**：
  - `culse.ini` — 仅含 4 个安装期启动项（`listen_addr`、`listen_port`、`sqlite_path`、`secrets_file`），启动时只读一次，绝不回写。
  - `secrets.ini`（`0600`）— 管理员用户名、Argon2id 密码哈希、Telegram Bot Token 与 Webhook Secret，永不入库。
  - `culse.db`（`0600`，SQLite WAL）— 站点设置、节点（含 Token 的 BLAKE2b 哈希）、TCPing 目标、366 天三层历史（`1m/7d`、`10m/30d`、`1h/366d`）、跨重启三模式计费流量账本（`both` / `outbound` / `max`）与累计总流量，支持流式 `VACUUM INTO` 热备份。
- **访客与管理员可见范围**由 Hub 在 HTTP 和 `/ws/live` 两端统一控制。访客可见公开节点的地区、公开备注、硬件规格、实时指标（含可用的进程数和磁盘读写速率）及 `1h`–`1y` 图表。公开账单字段包括正数价格及币种、到期日、付费周期、流量重置日、额度、计费方式、计费用量，以及**本周期和累计的上行、下行分项流量**。隐藏节点、节点 IP、内核和 Agent 版本、私有备注、通知渠道设置及告警历史仅管理员可见。已保存的密钥不回传。
- **零外部运行时依赖的界面与地区识别**：内置 Preact + TypeScript 界面，提供简体中文与英文（默认跟随浏览器，可在页头切换），支持浅色 / 深色 / 跟随系统、可收起 Canvas 点阵地球、实时迷你折线、TCPing 条带、按需加载的 Canvas 图表及全路由后台（`/login`、`/admin/*`）。节点地区仅来自本地 `<data_dir>/geoip.mmdb`，不请求外部 GeoIP API。
- **告警与账单续期**：支持 Telegram Bot 与 Webhook（`X-Culse-Secret`）出站告警，覆盖离线宽限、周期流量比例及到期提醒（`expiry_warn_days`）；在线续费节点到期后自动按周期顺延。

## 快速安装

从已核对的本地仓库运行 [安装脚本](packaging/install.sh)。安装器自动识别 systemd 和 OpenRC，并为 Hub 和 Agent 分别创建非特权账号。以下示例使用本地扩展版二进制文件，先按下方说明构建。

### 1. 安装 Hub

```sh
sudo sh packaging/install.sh --role hub --binary dist/culse-hub
```

`culse-hub` 默认仅监听 `127.0.0.1:28080`（可通过 `--listen <addr:port>` 修改），建议配合 Nginx 或 Caddy 反代终结 TLS/WSS（示例见 [packaging/reverse-proxy/](packaging/reverse-proxy/)）。在本地回环反代后部署时，Hub 取 `X-Forwarded-For` 的最后一跳（反代必须覆盖该头，示例已如此配置）做按客户端 IP 限流，并在检测到 `X-Forwarded-Proto: https` 时为会话 Cookie 附加 `Secure` 属性。

首次启动时会创建管理员账号（默认 `admin` 或 `$CULSE_ADMIN_USER`），使用 `$CULSE_ADMIN_PASSWORD` 或自动生成随机密码并仅在日志中打印一次：

```sh
# Debian / Ubuntu (systemd)
journalctl -u culse-hub | grep 'initial admin login'

# Alpine (OpenRC)
grep 'initial admin login' /var/log/culse-hub.log
```

通过 `/login` 登录，在「节点」页添加节点，分别复制安装命令和一次性令牌。

### 2. 安装 Agent

```sh
sudo sh packaging/install.sh --role agent --binary dist/culse-agent \
  --hub wss://probe.example.com/ws/agent --token-prompt
```

也可以使用权限为 0600 的 `--token-file`，或从标准输入读取 `--token-stdin`。避免把令牌写进命令行。Agent 的新配置保存在 `/etc/culse-agent/`。省略 `--binary` 时默认下载上游 v0.2.0，并使用脚本内固定的 SHA-256 核对，其他版本需提供可信的 `--sha256`。官方二进制不含本地扩展。

使用 SSH 隧道时，可在构建前端前设置 `VITE_PUBLIC_HUB=probe.example.com`，或在安装页填写 Agent 可访问的域名和可选端口。不要填管理机的回环地址。反代需允许下载 `/assets/` 中的安装脚本。默认选择「本地扩展版」，先把已核验、架构匹配的程序放在目标机的 `./culse-agent`。选择「上游版」时，安装脚本会下载其固定版本并核对摘要。

## 配置与运维说明

### 安装期配置文件 `culse.ini`

`/etc/culse/culse.ini` 仅保留四个启动前必需字段：

```ini
[hub]
listen_addr = 127.0.0.1
listen_port = 28080
sqlite_path = /var/lib/culse/culse.db
secrets_file = /etc/culse/private/secrets.ini
```

其余配置（站点标题、配色、地球默认状态、节点与排序、账单、流量校正、TCPing 目标、告警渠道与阈值等）均在后台管理并同步事务写入 SQLite（配置写入启用 `synchronous=FULL`）。

- 在后台删除节点会通过单事务一并清理其 Token 哈希、流量账本及所有指标/延迟历史。
- `GET /api/admin/backup` 流式导出 `VACUUM INTO` 一致性备份，包含配置、节点 Token 哈希与历史数据（不含管理员密码及告警密钥）。

### 本地扩展 · 实时监控、告警与流量报表

这是基于 v0.2.0 的本地改动。升级前请备份 SQLite 数据库、配置文件和独立的密钥文件。首次启动新版 Hub 会将数据库升级到版本 7。回退时需同时恢复旧程序和与之匹配的升级前数据库。已使用版本 6 数据库的部署只需更新 Hub 即可启用下列看板与告警历史功能。

升级前还需检查以下设置。

- 密钥文件应为服务账号可读的普通文件，建议权限 `0600`。带有组权限或其他用户权限的文件会阻止启动。
- 参照 [Nginx 示例](packaging/reverse-proxy/nginx.conf.example)，保留 `Host $http_host` 的显式端口。Hub 只信任来自回环地址的转发协议。推荐最后一层反代覆盖 `X-Forwarded-Proto`，传入经验证的外部协议。可信的多层代理也可传入逗号分隔的协议列表，Hub 取第一项。边缘代理必须先清除客户端提供的值。若使用非默认端口，请保留原始端口，Hub 会拒绝端口不匹配的请求。SSH 本地直连时使用浏览器地址栏对应的 HTTP 地址和端口。
- 旧版 HTTP 和内网地址 Webhook 不能继续投递。请更换为公网 HTTPS 并重新填写密钥，或清空旧目标。其他告警规则仍可单独保存。
- 若 Agent 未提供启动标识，CPU 等指标继续写入历史，流量增量暂按零记录。调整月重置日会保留当前用量，从新的下一个重置日开始重新计费。

- **数据时效** 连续 6 秒未收到时间推进的有效快照时提示延迟，15 秒后尝试重连。标签页隐藏满 5 分钟暂停实时连接，回到前台重新拉取状态和近期历史。已连接但尚未上报指标的节点显示「等待采样」。样本达到 10 秒时显示「数据过期」，旧速率不计入实时汇总。两种情况均不会单独触发离线告警。看板和详情将离线或过期节点的硬盘占用标为上次读数。没有有效样本时显示「—」。
- **筛选与额度** 离线、周期流量预警和临近到期可叠加地区和搜索条件。临期包含已过期及按浏览器本地日期计算的未来 14 天。按未取整的流量使用比例或到期日排序时，未设额度或日期的节点排在后面。节点详情用套餐额度扣除计费用量，再按距离下次每月 UTC 00:00 重置的实际剩余天数折算每日可用额度。最后不足一天只显示剩余量和重置时间。未设额度不显示预算。此估算独立于每日流量提醒。
- **恢复通知和告警历史** 离线超过宽限期后，Hub 分渠道记录投递结果。只有收到离线通知 HTTP 2xx 回执、目标未变的渠道，才会在 Agent 重新握手并上报有效指标后收到恢复通知。已确认的离线状态跨重启保留。管理员可在「告警」页查看最近 30 天内最多 500 条事件，按渠道显示结果和 HTTP 错误码。「已发送」表示渠道已接受请求，重启时仍未得到结果的记录标为「结果未知」。历史从升级后开始，不保存令牌、目标地址或正文。
- **仅通过 SSH 管理** 构建前端时设置 `VITE_ADMIN_LOOPBACK_ONLY=1`，只在 `localhost`、`127.0.0.1` 和 `[::1]` 显示登录入口与管理页面。Hub 监听回环地址，在反代中仅放行公开路由，通过 SSH 本地端口转发访问后台。前端开关本身不能保护管理接口。

- **资源告警** 在后台「告警」页设置。CPU、内存和磁盘占用率可设为 1–100%，上下行速率各可设为 1–1,000,000 Mbps。填 0 关闭对应项目，初始全部关闭。所有节点共用阈值，每个节点、每项指标分别计时。持续达到阈值后通知一次，持续低于阈值后通知恢复。两次判断使用同一时长，默认 300 秒。断线或超过 10 秒没有样本会中断计时，重启 Hub 会清空资源告警状态。
- **每日流量提醒** 按节点合计当日上传和下载，每分钟核对。超过阈值才提醒，每台每天按渠道去重。阈值为 1–1,000,000 GiB，填 0 关闭。按报表时区的午夜重置，独立于速率告警、账单周期和定时报表开关。
- **流量日报、周报、月报** 可分别启用，默认关闭。发送时间默认 UTC+8 的 09:00，可调整整点和固定时区。日报统计昨天，周一统计上周一至周日，每月 1 日统计上月。Hub 每分钟检查一次，错过整点可在当天补发。每 20 个节点分一页，包含所有节点（含隐藏节点）的名称、上下行流量、采到数据的小时数和全站合计。通知发给配置的 Telegram 和 Webhook 渠道，请选用可信接收方。
- **统计口径** 从升级后开始按小时保存网卡字节增量，保留 40 天。收到新样本时归入所在小时，跨重启、网卡变化或计数回退时重新建立基准。套餐重置与手工校正不会改动报表。无记录显示「无数据」，首次报表可能只覆盖部分时段。报表和日流量告警按渠道记录待发送进度，收到 HTTP 2xx 才确认，短暂失败会重试。若对方已接收但确认未写入，可能重复发送。更换通知目标时重新填写密钥，清空目标并保存会解除绑定。Webhook 和地理库下载只允许公网 HTTPS。
- **节点详情** 增加实时进程数与磁盘读写速率。按 Agent 可见的 /proc 数字目录统计进程，磁盘统计 /sys/block 下的底层整盘，跳过分区、堆叠设备、loop、ram 和 zram。容器中可见的设备可能属于宿主机。反代需要透传 WebSocket 101 响应头 `X-Culse-Metrics: io-v1`。旧端、缺少权限或无有效基准时，对应指标显示为「—」。

### 添加 TCPing 延迟监测点

Agent 通过独立后台线程执行 TCPing 探测（最多 **8** 个目标，仅限公网地址，间隔 **5 至 3600 秒**）。 支持标准 NAT64 前缀 `64:ff9b::/96`，嵌入的 IPv4 仍须通过公网地址校验。仅 TCPing 使用此规则。

1. 登录后台并进入 **设置 → TCPing 目标**（`/admin/settings`）。
2. 填写 **名称**、**主机**、**端口** 与 **间隔**，点击 **添加**。
3. 保存后 Hub 会自动通过 `PING_CONFIG` 下发至全部在线 Agent，无需重启 Agent。

**常用监测点参考：**

| 分类 | 名称 | 主机 | TCP 端口 | 建议间隔 |
| --- | --- | --- | --- | --- |
| 国际 Anycast | `Cloudflare` | `1.1.1.1` | `443` | `45 秒` |
| 国际 Anycast | `Google` | `8.8.8.8` | `443` | `45 秒` |
| 国际 Anycast | `Quad9` | `9.9.9.9` | `443` | `45 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江电信` | `zj-ct-v4.ip.zstaticcdn.com` | `80` | `46 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江联通` | `zj-cu-v4.ip.zstaticcdn.com` | `80` | `49 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江移动` | `zj-cm-v4.ip.zstaticcdn.com` | `80` | `50 秒` |

> 将各目标间隔略微错开（如 `46` / `49` / `50` 秒）可避免同时并发探测；其他省市节点可按需从 Zstatic CDN 节点目录选取。移除 TCPing 目标会同步清理对应延迟历史，且同次保存新增的目标不会复用刚移除的 ID。

### 本地地区库（`.mmdb`）

节点地区仅由 `<data_dir>/geoip.mmdb`（默认 `/var/lib/culse/geoip.mmdb`）解析。未放置地区库时节点仅不显示地区标签，不会发起任何外部 GeoIP 查询。

- **后台直链下载（推荐）**：进入 **设置 → 地区识别**（`/admin/settings`），在 **从直链下载** 中填入 `.mmdb` 直链并点击 **下载**，Hub 会在后台校验文件并热加载。
- **手动放置**：将任意兼容 MaxMind 格式的国家/城市 `.mmdb` 文件复制到 `/var/lib/culse/geoip.mmdb`。

可直接使用每周自动更新的 [GeoLite.mmdb](https://git.via.moe/dejavu/GeoLite.mmdb) 数据库直链：

```text
https://git.via.moe/dejavu/GeoLite.mmdb/releases/download/latest/GeoLite2-Country.mmdb
```

## 从源码构建

```sh
# 1. 类型检查并打包内嵌 Preact 前端 -> src/hub/embed_assets.c
pnpm --dir web install --frozen-lockfile
pnpm --dir web typecheck
pnpm --dir web build

# 2. 编译、执行零进程调用符号门禁，并运行 C11 全量单测与 ASan/UBSan（Linux）
make all check-symbols test
make test-asan

# 3. 通过 Alpine 3.25 Docker 构建全静态 musl 二进制（含内嵌前端、SQLite、mbedTLS、libmaxminddb）
make static-alpine
```

## CI/CD 与自动发布

- **CI**（[.github/workflows/ci.yml](.github/workflows/ci.yml)）：每次推送或 PR 自动运行前端构建、POSIX 脚本检查、Debian GCC + ASan/UBSan + `check-symbols`，以及原生 `amd64` / `arm64` Alpine 3.25 静态构建与实时 HTTP/SPA 冒烟测试。
- **自动发布**（[.github/workflows/release.yml](.github/workflows/release.yml)）：推送 `v*` 标签或手动触发后，自动通过完整测试门禁、构建 `amd64` / `arm64` 静态二进制、生成并校验 `SHA256SUMS`，并自动创建/更新 GitHub Release。

## 开源许可

MIT — 详见 [LICENSE](LICENSE) 与 [third_party/README.md](third_party/README.md)。
