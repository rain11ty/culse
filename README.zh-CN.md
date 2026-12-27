# culse

[English](README.md) | **简体中文**

[![CI](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml/badge.svg)](https://github.com/DejavuMoe/culse/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DejavuMoe/culse?display_name=tag)](https://github.com/DejavuMoe/culse/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

使用纯 **C11** 编写的超轻量 Linux VPS 服务器探针。单一仓库构建出两个零外部运行时依赖的静态 `musl` 二进制文件（支持 `amd64` / `arm64`）。

| 二进制 | 静态体积（musl） | 职责 |
| --- | --- | --- |
| `culse-hub` | 约 2.9 MiB | `epoll` HTTP/WS 服务端、内嵌 Preact 前端、SQLite WAL、分级历史、可选本地 GeoIP、告警、汇率和地理库下载 |
| `culse-agent` | 约 0.75 MiB | 采集 Linux 指标，后台执行 TCPing 和 ICMP Ping，经二进制 WebSocket 上报。无需 SQLite 或 JSON 解析器 |

## 核心特性

- **只读 Agent** 不监听端口，无远程命令、文件管理或自动更新。除握手 `ACK` 外，Hub 仅发送 `PING_CONFIG`，其中包含探测目标和统计网卡名。`make check-symbols` 检查 Agent 没有启动外部进程、写文件或监听端口的能力。
- **直接内核采集**：采集 CPU（识别 cgroup v2/v1 配额）、RAM、磁盘 SWAP、**ZRAM**（读取 `/sys/block/zram*/mm_stat` 原始/压缩体积与压缩比，与磁盘 SWAP 拆分）、磁盘、负载、实时上下行、TCP/UDP 连接数（`NETLINK_SOCK_DIAG` 优先，回退 `/proc/net`）、运行时间、系统/架构/虚拟化及独立后台线程的 TCPing 与 ICMP 延迟和失败率。
- **清晰的存储与配置分离**：
  - `culse.ini` — 仅含 4 个安装期启动项（`listen_addr`、`listen_port`、`sqlite_path`、`secrets_file`），启动时只读一次，绝不回写。
  - `secrets.ini`（`0600`）— 管理员用户名、Argon2id 密码哈希、Telegram Bot Token 与 Webhook Secret，永不入库。
  - `culse.db`（`0600`，SQLite WAL）保存站点和节点配置、令牌哈希、探测目标、指标历史（1 分钟保留 7 天，10 分钟保留 30 天，1 小时保留 366 天）、上下行账本、在线记录与告警事件。支持 `VACUUM INTO` 在线备份。
- **访客与管理员可见范围**由 Hub 在 HTTP 和 `/ws/live` 两端统一控制。访客可见公开节点的地区、公开备注、硬件规格、实时指标（含可用的进程数和磁盘读写速率）及 `1h`–`1y` 图表。公开账单字段包括正数价格及币种、到期日、付费周期、流量重置日、额度、计费方式、计费用量，以及**本周期和累计的上行、下行分项流量**。隐藏节点、节点 IP、内核和 Agent 版本、私有备注、通知渠道设置及告警历史仅管理员可见。已保存的密钥不回传。
- **零外部运行时依赖的界面与地区识别**：内置 Preact + TypeScript 界面，提供简体中文与英文（默认跟随浏览器，可在页头切换），支持浅色 / 深色 / 跟随系统、可收起 Canvas 点阵地球、实时迷你折线、三网延迟条带、按需加载的 Canvas 图表及全路由后台（`/login`、`/admin/*`）。节点地区仅来自本地 `<data_dir>/geoip.mmdb`，不请求外部 GeoIP API。
- **通知与续期** 可将离线、资源、线路、流量、续费提醒和流量报表发到 Telegram 或 Webhook。启用自动续期的节点会顺延账单日期。此操作不会扣款。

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

其余配置（站点标题、配色、地球默认状态、节点与排序、账单、流量校正、网络探测目标、告警渠道与阈值等）均在后台管理并同步事务写入 SQLite（配置写入启用 `synchronous=FULL`）。

- 在后台删除节点会通过单事务一并清理其 Token 哈希、流量账本及所有指标/延迟历史。
- `GET /api/admin/backup` 流式导出 `VACUUM INTO` 一致性备份，包含配置、节点 Token 哈希与历史数据（不含管理员密码及告警密钥）。

### 本地扩展 · 实时监控、告警与流量报表

这是基于 v0.2.0 的本地扩展。首次启动新版 Hub 会升级到 SQLite 版本 8。升级前保存数据库、配置和独立密钥文件，回退时恢复旧程序及与其匹配的旧库。保留已存的阈值、报表开关和旧版单次或关闭的到期提醒。先升级 Hub，再升级需要 ICMP 或指定网卡的 Agent。旧 Agent 仍可上报普通指标并执行 TCPing。反代需保留 Agent 的 WebSocket 握手请求头 `X-Culse-Network: net-v1`。Hub 通过扩展探测配置确认新能力。

升级前还需检查以下设置。

- 密钥文件应为服务账号可读的普通文件，建议权限 `0600`。带有组权限或其他用户权限的文件会阻止启动。
- 参照 [Nginx 示例](packaging/reverse-proxy/nginx.conf.example)，保留 `Host $http_host` 的显式端口。Hub 只信任来自回环地址的转发协议。推荐最后一层反代覆盖 `X-Forwarded-Proto`，传入经验证的外部协议。可信的多层代理也可传入逗号分隔的协议列表，Hub 取第一项。边缘代理必须先清除客户端提供的值。若使用非默认端口，请保留原始端口，Hub 会拒绝端口不匹配的请求。SSH 本地直连时使用浏览器地址栏对应的 HTTP 地址和端口。
- 旧版 HTTP 和内网地址 Webhook 不能继续投递。请更换为公网 HTTPS 并重新填写密钥，或清空旧目标。其他告警规则仍可单独保存。
- 若 Agent 未提供启动标识，CPU 等指标继续写入历史，流量增量暂按零记录。调整月重置日会保留当前用量，从新的下一个重置日开始重新计费。

- **数据时效** 连续 6 秒未收到时间推进的有效快照时提示延迟，15 秒后尝试重连。标签页隐藏满 5 分钟暂停实时连接，回到前台重新拉取状态和近期历史。已连接但尚未上报指标的节点显示「等待采样」。样本达到 10 秒时显示「数据过期」，旧速率不计入实时汇总。两种情况均不会单独触发离线告警。看板和详情将离线或过期节点的硬盘占用标为上次读数。没有有效样本时显示「—」。
- **传输与缓存** 新版网页在 `/ws/live?delta=1` 首次同步后按变化更新。重连、连接积压跳帧、权限或字段变化时重新同步完整状态。历史请求可带上次响应的 `X-Culse-Revision` 作为 `since`，授权检查始终先于缓存。每个窗口最多保留一份 16 KiB 的差异，旧客户端继续使用完整响应。
- **看板** 可组合搜索、地区、分组和异常条件，费用和双向流量跟随匹配结果。新增分组和标签默认仅管理员可见，节点级开关可一起公开。批量管理可预览所选节点的分组和标签变化。公开备注、价格及可公开的标签请勿填写私密信息。到期剩余天数、筛选、月均支出、续费提醒和自动顺延按北京时间计算。套餐流量重置仍按 UTC。
- **总价值和月均支出** 总价值将每个已标价节点的原周期价格加一次，包含一次性购买。月均仅折算未过期的周期付费项。节点保留原币，汇总为人民币。若有可见的外币标价，Hub 每个北京时间自然日最多请求一次[欧洲央行参考汇率](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml)，请求不含节点、价格或凭据。仅接收完整、有效且日期不倒退的报价，失败沿用缓存，无有效汇率时相关合计显示「—」。不希望请求时可给 Hub 设置 `CULSE_DISABLE_FX=1`。
- **今日和本期流量** 今日从北京时间零点累加原始收发增量。套餐可选双向、仅上传、仅下载或较大一侧，改动按当前周期的原始计数重新计算，累计流量不变。详情保留剩余量和下次重置时刻，每月按设定日期的 UTC 零点重置。
- **统计网卡** 默认为自动。新版 Agent 上报可选项后可手选最多 8 张，选择多张需确认合计。虚拟或存在叠加关系的接口不能与其他网卡叠加。来源切换后重建计数基准，不回算旧数据。指定接口缺失时网络速率留空、对应时段标为缺测，不自动换卡。
- **恢复通知和告警历史** 离线超过宽限期后，Hub 分渠道记录投递结果。只有收到离线通知 HTTP 2xx 回执、目标未变的渠道，才会在 Agent 重新握手并上报有效指标后收到恢复通知。已确认的离线状态跨重启保留。管理员可在「告警」页查看最近 30 天内最多 500 条事件，按渠道显示结果和 HTTP 错误码。「已发送」表示渠道已接受请求，重启时仍未得到结果的记录标为「结果未知」。历史从升级后开始，不保存令牌、目标地址或正文。
- **仅通过 SSH 管理** 构建前端时设置 `VITE_ADMIN_LOOPBACK_ONLY=1`，只在 `localhost`、`127.0.0.1` 和 `[::1]` 显示登录入口与管理页面。Hub 监听回环地址，在反代中仅放行公开路由，通过 SSH 本地端口转发访问后台。前端开关本身不能保护管理接口。

- **资源告警** 新库预设 CPU、内存、磁盘各 80%，持续 300 秒。上下行速率默认关闭。节点可分别覆盖这五项与持续时间，留空继承，阈值填 0 关闭。超限和恢复分别持续达到设定时间才通知，断线或长时间缺测会中断计时。
- **节点事件** 管理员可在单台节点的时间线展开事件，查看触发时的读数、有效阈值、持续时间及规则来源。更改设置后，历史值保持不变。资源和线路恢复通知仅发送给确认接收原告警且地址未变的渠道。Hub 重启时将未结束的观测标为中断。
- **线路和续费** 网络质量告警默认关闭。开启后按节点、线路分别计算，默认连续 3 次失败或连续 3 次高于 250 ms 报警，连续 2 次正常恢复。阈值为 0 时只判断失败。新版 Agent 会将域名解析失败、权限不足和未执行分别标记。它们和节点离线均不计入丢包。新库默认提前 7、3、1 天在北京时间 09:00 提醒，可选到期当天和一个额外的 1–365 天提前量。一次性和未填到期日的节点跳过。
- **在线与事件** 首次有效上报开始计时。断开达到 30 秒后确认中断，短暂重连可合并。无有效指标的心跳和 Hub 停机缺口按未知处理。24 小时、7 天和 30 天的在线率仅以已观测时间为分母，覆盖不足 90% 时提示。访客可看分段汇总。管理员可从节点打开最近 30 天的上下线、网络、资源、续费事件，按每页 5 条查看。事件和渠道投递历史分开。在线区间随历史批量提交，失败后保留待写区间并退避重试。每台机器 60 秒内的重复启动标识变化合并计数，清理时每台保留最近 1,024 条已结束事件，其中重启最多 512 条，进行中的事件不受此上限影响。
- **每日流量提醒** 按节点合计当日上传和下载，每分钟核对。超过阈值才提醒，每台每天按渠道去重。新库默认 50 GiB，可设 1–1,000,000 GiB，填 0 关闭。按报表时区的午夜重置，独立于速率告警、账单周期和定时报表开关。
- **流量日报、周报、月报** 可分别启用，默认关闭。发送时间默认 UTC+8 的 09:00，可调整整点和固定时区。日报统计昨天，周一统计上周一至周日，每月 1 日统计上月。Hub 每分钟检查一次，错过整点可在当天补发。每 20 个节点分一页，包含所有节点（含隐藏节点）的名称、上下行流量、采到数据的小时数和全站合计。通知发给配置的 Telegram 和 Webhook 渠道，请选用可信接收方。
- **统计口径** 从升级后开始按小时保存网卡字节增量，保留 40 天。收到新样本时归入所在小时，跨重启、网卡变化或计数回退时重新建立基准。套餐重置与手工校正不会改动报表。确认存在网卡缺口时注明「部分缺测」，无记录显示「无数据」，首次报表可能只覆盖部分时段。报表和日流量告警按渠道记录待发送进度，收到 HTTP 2xx 才确认，短暂失败会重试。若对方已接收但确认未写入，可能重复发送。更换通知目标时重新填写密钥，清空目标并保存会解除绑定。Webhook 和地理库下载只允许公网 HTTPS。
- **节点详情** 增加实时进程数与磁盘读写速率。按 Agent 可见的 /proc 数字目录统计进程，磁盘统计 /sys/block 下的底层整盘，跳过分区、堆叠设备、loop、ram 和 zram。容器中可见的设备可能属于宿主机。反代需要透传 WebSocket 101 响应头 `X-Culse-Metrics: io-v1`。旧端、缺少权限或无有效基准时，对应指标显示为「—」。

### 添加网络探测目标

1. 在「设置 → 网络探测」中添加 TCPing 或 ICMP Ping。TCP 需要端口，ICMP 无需端口。仅允许公网目标。Linux ICMP 通过非特权数据报套接字工作，不调用 shell 或修改系统权限。内核不允许时在后台标明原因。
2. 选择全部、指定节点或排除选中，设置 5–3600 秒间隔，新增默认 30 秒。目标库最多 32 个，每节点最多同时启用 8 个。每台机器的电信、联通、移动各可指定一个目标，其他目标保留在管理端。目标名可能公开，主机、端口、执行名单与接口名称仅限管理端。
3. 保存后自动下发。改名或调整间隔保留历史，更换地址、端口或协议开始新曲线。旧目标按名称识别三网，无法确定的可在后台手动指定。
4. 详情的三网曲线默认 24 小时，可独立切换 10 分钟至 1 年的 11 个范围。平均延迟按成功样本加权，红色短线标记失败，未观测区间留空。可点按单条线路、悬停、拖动或用左右键读数。点击或用键盘固定的读数会保留当前时段，直到返回实时。7 天、30 天和 1 年曲线依次对齐整点、4 小时和北京时间自然日，末格仅计已完成的分钟。缩略图按最近 24 次实际探测更新。Hub 重启时先用分钟汇总补图，该分钟内有失败便保留丢包标记。

**常用监测点参考：**

| 分类 | 名称 | 主机 | TCP 端口 | 建议间隔 |
| --- | --- | --- | --- | --- |
| 国际 Anycast | `Cloudflare` | `1.1.1.1` | `443` | `45 秒` |
| 国际 Anycast | `Google` | `8.8.8.8` | `443` | `45 秒` |
| 国际 Anycast | `Quad9` | `9.9.9.9` | `443` | `45 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江电信` | `zj-ct-v4.ip.zstaticcdn.com` | `80` | `46 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江联通` | `zj-cu-v4.ip.zstaticcdn.com` | `80` | `49 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江移动` | `zj-cm-v4.ip.zstaticcdn.com` | `80` | `50 秒` |

> 可错开各目标间隔以减少同时探测。删除目标会清理其历史数据。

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
