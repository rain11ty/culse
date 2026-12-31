export type ThemeId = "light" | "dark";
export type SiteTheme = "auto" | ThemeId;
export type BillingMode = "both" | "outbound" | "inbound" | "max";
export type BillCycle = "month" | "quarter" | "halfyear" | "year" | "2year" | "3year" | "once";
export const CURRENCY_CODES = ["USD", "CNY", "EUR", "GBP", "JPY", "CAD"] as const;
export type Currency = (typeof CURRENCY_CODES)[number];
export type HistoryRange = "1h" | "24h" | "7d" | "30d" | "1y";

export type Carrier = 0 | 1 | 2 | 3;
export type ProbeScope = "all" | "only" | "exclude";
export type DurationRange = "24h" | "7d" | "30d";
export type LatencyRange = HistoryRange | "10m" | "30m" | "6h" | "12h" | "2d" | "4d";
export type FxRates = Record<Currency, number> & { date: string; cached: boolean };
export type OverrideKey = "cpu_warn_pct" | "ram_warn_pct" | "disk_warn_pct" | "rx_warn_mbps" | "tx_warn_mbps" | "resource_hold_sec";
export type Overrides = Partial<Record<OverrideKey, number>>;

export interface AvailabilityBucket {
  start: number;
  stop: number;
  up: number;
  down: number;
  incidents: number;
  continued: boolean;
}
export interface AvailabilityHistory {
  now: number;
  utc_offset: number;
  buckets: AvailabilityBucket[];
}
export interface CarrierKey {
  carrier: 1 | 2 | 3;
  target_id?: number;
  protocol?: "tcp" | "icmp";
}
export interface QualityHistory {
  start: number;
  end: number;
  epoch: number;
  series: Array<CarrierKey & {
    complete: boolean;
    sent?: number;
    answered?: number;
    p50?: number;
    p95?: number;
    variation?: number;
    last_loss?: number;
  }>;
}
export interface LatencyHistory {
  end?: number; // actual exclusive cutoff for an incomplete final bin
  start: number;
  step: number;
  count: number;
  epoch?: number;
  series: Array<CarrierKey & {
    points: [index: number, sent: number, answered: number, mean: number | null][];
  }>;
}
export interface NodeEvent {
  id: number;
  start: number;
  stop: number;
  status: 0 | 1 | 2 | 3;
  kind: "presence" | "network" | "resource" | "renewal" | "access";
  detail: string;
  threshold?: number;
  hold_sec?: number;
  observed?: number;
  threshold_override?: boolean;
  hold_override?: boolean;
  consecutive?: number;
  protocol?: "tcp" | "icmp";
  reason: string;
}
export interface EventPage { events: NodeEvent[]; more: boolean }

export interface SiteState {
  /** Admin-only tokens for conditional updates, never changed by telemetry. */
  nodes_revision?: number;
  settings_revision?: number;
  title: string;
  theme: SiteTheme;
  globe_open: boolean;
  fx?: FxRates;
  sqlite_bytes?: number;
  offline_grace_sec?: number;
  traffic_warn_pct?: number;
  expiry_warn_days?: number;
  network_enabled?: boolean;
  network_mask?: number;
  network_count?: number;
  network_ms?: number;
  renewal_days?: number[];
  renewal_hour?: number;
  telegram_chat_id?: string;
  telegram_token_set?: boolean;
  webhook_url?: string;
  webhook_secret_set?: boolean;
  webhook_disabled?: boolean;

  /* Admin-only */
  admin_username?: string;
  daily_warn_gib?: number;
  cpu_warn_pct?: number;
  ram_warn_pct?: number;
  disk_warn_pct?: number;
  rx_warn_mbps?: number;
  tx_warn_mbps?: number;
  resource_hold_sec?: number;
  report_daily?: boolean;
  report_weekly?: boolean;
  report_monthly?: boolean;
  report_hour?: number;
  report_utc_offset?: number;
  /** directory the hub keeps its database in; the MMDB lives here as geoip.mmdb */
  data_dir?: string;
  /** whether a region database is loaded: regions come from it and from nowhere else */
  mmdb_active?: boolean;
  /** the link the database was last downloaded from */
  mmdb_url?: string;
  mmdb_dl?: MmdbDownload;
  /** the outcome of the last test notification; it stays until the next test or a hub restart */
  alert_test?: AlertTest;
}

export interface AlertEvent {
  id: number;
  ts: number;
  node: string;
  kind: string;
  detail: string;
  channel: "telegram" | "webhook" | "none";
  state: "queued" | "sent" | "failed" | "rejected" | "interrupted" | "unconfigured" | "retrying";
  code: number;
  duration: number;
}

export interface AlertTest {
  state: "idle" | "running" | "ok" | "error";
  /** telegram_http_<status>, webhook_http_<status>, telegram_failed or webhook_failed */
  error?: string;
}

/** What a test notification may carry: a field left out or empty uses the saved value. */
export interface AlertChannels {
  telegram_bot_token?: string;
  telegram_chat_id?: string;
  webhook_url?: string;
  webhook_secret?: string;
}

export interface MmdbDownload {
  state: "idle" | "running" | "done" | "error";
  received: number;
  /** 0 when the server did not announce a length */
  total: number;
  error: string;
}

export interface PingTarget {
  id: number;
  name: string;
  host?: string;
  port?: number;
  interval_sec?: number;
  enabled?: boolean;
  protocol?: "tcp" | "icmp";
  carrier?: Carrier;
  scope?: ProbeScope;
  ids?: string[];
}

export interface NodePingSample {
  /** UTC minute number of the latest actual probe, absent on legacy hubs. */
  minute?: number;
  sample_ts?: number;
  target_id: number;
  rtt_ms: number;
  error?: "permission" | "unavailable" | "dns";
  ok: boolean;
  /** Recent samples (minute summaries after restart) (oldest -> newest; -1 for timeout/loss); present on HTTP /api/state. */
  hist?: number[];
}

export interface NodeState {
  id: string;
  name: string;
  /** display order: higher first, names break ties */
  priority: number;
  /** resolved by the hub from the node's address; empty until it has been */
  region: string;
  region_name: string;
  lat?: number;
  lon?: number;
  online: boolean;
  online_sec?: number;
  offline_sec?: number;
  group?: string;
  tags?: string[];
  today_rx_bytes?: number;
  today_tx_bytes?: number;
  today_incomplete?: boolean;
  net_invalid?: boolean;
  /** Age of the last valid metrics packet. null means no sample on this connection yet. */
  metric_age_sec?: number | null;
  /** unix seconds of the last report; only while offline, and only when the hub knows it */
  last_seen?: number;
  public_remark: string;
  cycle_mode: BillingMode;
  cycle_quota_gb: number;
  quota_decimal?: boolean;
  full_alert?: boolean;
  reset_day: number;
  cycle_used_bytes: number;
  forecast_day?: number; // Start of the projected UTC day, only before the next reset
  forecast_days?: number;
  /** this cycle's download and upload; cycle_used_bytes is made from them by cycle_mode */
  cycle_rx_bytes: number;
  cycle_tx_bytes: number;
  /** lifetime totals: they keep counting across cycle resets */
  total_rx_bytes: number;
  total_tx_bytes: number;
  /** omitted when the node is free / unpriced */
  price?: number;
  currency?: Currency;
  bill_cycle: BillCycle;
  /** YYYY-MM-DD, empty when the node never expires */
  expires_at: string;

  os_family?: string;
  os_full?: string;
  arch?: string;
  virt?: string;
  cores?: number;
  cpu_quota_milli?: number;
  kernel?: string;

  cpu?: number;
  steal_permille?: number;
  ram_pct?: number;
  ram_used_mb?: number;
  ram_total_mb?: number;
  swap_pct?: number;
  swap_used_mb?: number;
  swap_total_mb?: number;
  zram_pct?: number;
  zram_orig_mb?: number;
  zram_compr_mb?: number;
  zram_orig_bytes?: number;
  zram_compr_bytes?: number;
  zram_total_mb?: number;
  disk_pct?: number;
  disk_used_gb?: number;
  disk_total_gb?: number;
  disk_free_mib?: number;
  /** Optional live values. Rates are bytes per second. */
  disk_read_bps?: number;
  disk_write_bps?: number;
  processes?: number;
  rx_bps?: number;
  tx_bps?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  tcp?: number;
  udp?: number;
  uptime?: number;
  pings: NodePingSample[];

  /* Admin-only fields (omitted by server in Guest JSON) */
  hidden?: boolean;
  public_labels?: boolean;
  net_v1?: boolean;
  interfaces?: string[];
  effective_interfaces?: string[];
  available_interfaces?: string[];
  applied_interfaces?: string[];
  overrides?: Overrides;
  probe_ids?: number[];
  ip4?: string;
  ip6?: string;
  private_remark?: string;
  /** e.g. "0.1.0"; empty until the agent has said hello */
  mute_until?: number;
  access_state?: 0 | 1 | 2 | 3;
  agent_version?: string;
  /** push expires_at forward by one payment cycle when it passes while the node is still reporting */
  auto_renew?: boolean;
}

export interface HubState {
  /** Admin-only; omitted by server in Guest JSON. */
  version?: string;
  agent_release?: string;
  is_admin: boolean;
  server_ts: number;
  site: SiteState;
  ping_targets: PingTarget[];
  nodes: NodeState[];
}

export interface HistoryMetricPoint {
  ts: number;
  conns?: [tcp: number, udp: number];
  disk?: [readBps: number, writeBps: number];
  iops?: [reads: number, writes: number];
  steal?: number;
  load?: [number, number, number];
  psi?: [number | null, number | null, number | null];
  retrans?: number;
  cpu: number;
  mem: number;
  zram: number;
  swap: number;
  rx: number | null;
  tx: number | null;
  cpu_min?: number;
  cpu_max?: number;
  mem_min?: number;
  mem_max?: number;
  rx_max?: number;
  tx_max?: number;
}

export interface HistoryPingPoint {
  ts: number;
  target_id: number;
  /** omitted, with rtt_min and rtt_max, when no probe in the bucket answered (loss 100) */
  rtt_ms?: number;
  loss: number;
  rtt_min?: number;
  rtt_max?: number;
}

export interface NodeHistoryResponse {
  node_id: string;
  range: HistoryRange;
  /** the hub's clock (unix seconds) when it cut the window */
  now: number;
  step?: number;
  fine: boolean;
  metrics: HistoryMetricPoint[];
  pings: HistoryPingPoint[];
}
