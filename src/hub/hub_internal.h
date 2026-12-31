#ifndef CULSE_HUB_INTERNAL_H
#define CULSE_HUB_INTERNAL_H

/*
 * Shared by the hub's own source files, not part of its API: server.c (connections, the event loop,
 * agent and live sessions, housekeeping), http_routes.c (the route table, request helpers and the
 * public routes) and http_admin.c (the back-office routes). Everything runs on the loop thread.
 */

#include "culse/hub.h"
#include "culse/http.h"

#include "yyjson.h"

#define CULSE_MMDB_FILE_NAME  "geoip.mmdb"
#define CULSE_HTTP_MAX_BODY   32768U
#define CULSE_CONN_RX_INIT    8192U
#define CULSE_CONN_RX_CAP     (CULSE_MAX_FRAME_BYTES + 2048U)
#define CULSE_CONN_TX_CAP     (CULSE_MAX_LIVE_FRAME_BYTES + 4096U)
#define CULSE_STREAM_CHUNK    (64U * 1024U)
#define CULSE_TOTAL_TX_CAP    (32U * 1024U * 1024U)
#define CULSE_TX_RESERVE      (8U * 1024U * 1024U)
#define CULSE_LIVE_RX_CAP     512U
#define CONN_TX_DEADLINE_MS   15000ULL
#define CONN_BACKUP_WAIT_MS   120000ULL
#define CONN_WS_BATCH         32U
#define CULSE_HOURLY_RESERVE  (24U * CULSE_MAX_NODES)

/*
 * Connection budget: CULSE_MAX_CONNS (hub.h) slots in all, shared by browsers, scripts and agents.
 *
 * CONN_AGENT_RESERVE   Slots kept for agents. Once only this many are free, a new connection may
 *                      only be a /ws/agent upgrade with a valid token (anything else: 503 busy),
 *                      and it has CONN_RESERVE_HEAD_MS to send it. Agents keep reporting while
 *                      browsers or a flood hold the rest.
 * CONN_HEAD_DEADLINE_MS  Total time from accept to a complete request (head and body). A client
 *                      that trickles bytes no longer keeps a slot by staying just short of idle.
 * CONN_IDLE_MS         Silence allowed while a response drains, streams or a close is sent.
 * CONN_AGENT_IDLE_MS   Silence allowed from an agent (it reports every 2 s, pings every 25 s).
 * CONN_PER_PEER_MAX    Connections from one socket address that are not agents. Not applied to
 *                      loopback: behind a local proxy every visitor arrives from 127.0.0.1.
 * CULSE_MAX_ANON_WS    Live sockets of visitors who are not signed in, in all...
 * CONN_LIVE_PER_CLIENT ...and per visitor address (X-Forwarded-For aware, so it works behind a proxy).
 */
#define CONN_AGENT_RESERVE     64U
#define CONN_HEAD_DEADLINE_MS  10000ULL
#define CONN_RESERVE_HEAD_MS   3000ULL
#define CONN_IDLE_MS           15000ULL
#define CONN_AGENT_IDLE_MS     90000ULL
#define CONN_PER_PEER_MAX      32U
#define CULSE_MAX_ANON_WS      48U
#define CONN_LIVE_PER_CLIENT   8U
/* A monthly traffic quota above 1 PiB is a typo, and it keeps quota_gb << 30 far from wrapping */
#define TRAFFIC_QUOTA_GB_MAX  1048576ULL
/* Longest wait between retries of a history flush that keeps failing */
#define FLUSH_BACKOFF_MAX_MS  60000ULL

typedef enum {
    CONN_ST_UNUSED = 0,
    CONN_ST_HTTP_READING,   /* EPOLLIN; accepts HTTP request head + body */
    CONN_ST_HTTP_DRAINING,  /* EPOLLOUT only; ignores input, closes when tx drains */
    CONN_ST_HTTP_STREAMING, /* EPOLLOUT only; streams stream_fd chunks until EOF, then closes */
    CONN_ST_WS_AGENT,       /* EPOLLIN (+EPOLLOUT if tx); single-frame binary/control */
    CONN_ST_WS_LIVE,        /* EPOLLIN (+EPOLLOUT if tx); server-push JSON snapshots */
    CONN_ST_WS_CLOSING,     /* EPOLLOUT only; drains CLOSE frame then closes */
    CONN_ST_HTTP_WAITING    /* no events; its answer is being made off the loop (a backup) */
} hub_conn_state_t;

typedef enum {
    MMDB_ST_IDLE = 0,
    MMDB_ST_DOWNLOADING,
    MMDB_ST_DONE,
    MMDB_ST_ERROR
} hub_mmdb_state_t;

typedef struct {
    int              fd;
    hub_conn_state_t state;
    uint32_t         epoll_mask;
    bool             is_admin;
    bool             live_delta;  /* negotiated for this connection only */
    bool             live_synced; /* the previous broadcast was queued */
    bool             hello_received;
    bool             net_v1;
    bool             warned_missing_boot;
    bool             ws_pending;
    char             admin_sid[CULSE_SID_HEX_LEN + 1U];
    uint64_t         tx_since_ms;
    uint64_t         frame_window_ms;
    unsigned         frame_count;
    char             peer_ip[64];
    char             node_id[32];
    uint64_t         last_activity_ms;
    uint64_t         accepted_ms;
    bool             reserved;    /* took one of the CONN_AGENT_RESERVE slots: agents only */
    bool             deferred;    /* complete request waiting for the next tick's Argon2 slot */
    char             client_ip[64]; /* visitor address of an anonymous live socket */

    uint8_t         *rx;
    size_t           rx_cap;
    size_t           rx_len;
    uint8_t         *tx;
    size_t           tx_cap;
    size_t           tx_len;
    size_t           tx_off;

    int              stream_fd;   /* >= 0 while in CONN_ST_HTTP_STREAMING */
    uint64_t         stream_rem;
} hub_conn_t;

/* Per-(node_id, minute) in-memory metric accumulator to eliminate 30x SQLite write amplification */
typedef struct {
    char     node_id[32];
    int64_t  ts_min;
    uint32_t samples;
    uint32_t net_missing;
    uint64_t cpu_sum;
    uint64_t mem_sum;
    uint64_t zram_sum;
    uint64_t swap_sum;
    uint64_t load1_sum;
    uint64_t rx_sum;
    uint64_t tx_sum;
    uint64_t rx_delta, tx_delta;
    uint64_t tcp_sum;
    uint64_t udp_sum;
    culse_perf_t perf;
} metric_acc_t;

/*
 * A history answer kept for a while: it is the same for every visitor allowed to see the node, and a
 * long range costs the database far more than a repeat costs memory.
 */
#define CULSE_HIST_CACHE_SLOTS 16U
typedef struct {
    char     node_id[32];
    char     range[8];
    bool     private_probes;
    uint64_t expires_ms;  /* monotonic; 0 = empty slot */
    int64_t  probe_minute; /* rolling probe windows also expire at a UTC minute boundary */
    char    *json;
    char     revision[17], previous[17];
    char    *patch; /* one bounded transition, only for matching opt-in clients */
} hist_cache_t;

typedef struct {
    char             key[56];
    int64_t          target;
    uint64_t         retry_at_ms;
    culse_receipt_t *receipt;
} report_delivery_t;

/* One cooldown per node limit or calendar report, independently for each channel. */
typedef struct {
    char key[56];
    uint64_t until_ms;
} report_cooldown_t;

typedef struct {
    culse_receipt_t *receipt;
    int64_t ids[2];
    bool settled[2];
    char node_id[32]; /* offline or alarm whose receipt updates a live node */
    uint64_t alarm;
    bool report;
} alert_delivery_t;

/* Detached from the active watch so a late receipt never owns the next incident. */
typedef struct {
    culse_alarm_route_t route;
    int64_t duration;
    char node[32], detail[24], message[320];
    bool network;
} alarm_recovery_t;

typedef struct {
    char client[64];
    uint64_t start_ms;
    unsigned failures;
} enroll_limit_t;

struct culse_hub {
    culse_config_t   cfg;                /* [hub] keys from culse.ini + everything loaded from SQLite */
    culse_auth_t     auth;
    /* Browser recognition for alerts only. Never used as proof of identity. */
    struct { char marker[33]; uint64_t until_ms; } browsers[CULSE_MAX_SESSIONS];
    uint64_t login_failure_after, notice_after;
    int64_t failure_row;
    uint32_t failure_count;
    enroll_limit_t    enroll_limits[32]; /* Independent of administrator login throttling. */
    culse_storage_t *storage;
    culse_geoip_t   *geoip;
    uint64_t         cached_sqlite_bytes;
    culse_fx_t       fx;
    culse_fetch_t   *fx_job;

    size_t           live_count;
    culse_node_live_t live[CULSE_MAX_NODES];
    int16_t          cfg_live_idx[CULSE_MAX_NODES];

    metric_acc_t           flush_acc[CULSE_FLUSH_METRICS_CAP];
    size_t                 flush_acc_cnt;
    culse_metric_row_t     flush_rows[CULSE_FLUSH_METRICS_CAP + CULSE_HOURLY_RESERVE];
    size_t                 hourly_count;
    uint64_t               skipped_metrics;
    uint64_t               skipped_pings;
    culse_ping_row_t       flush_pings[CULSE_FLUSH_PINGS_CAP];
    size_t                 flush_ping_cnt;
    culse_traffic_ledger_t flush_ledgers[CULSE_MAX_NODES];
    size_t                 flush_ledger_idx[CULSE_MAX_NODES];
    culse_node_seen_t      flush_seen[CULSE_MAX_NODES];
    size_t                 flush_seen_idx[CULSE_MAX_NODES];

    int              listen_fd;
    uint64_t         accept_retry_ms;
    size_t           tx_allocated;
    uint16_t         bound_port;
    int              epfd;
    hub_conn_t       conns[CULSE_MAX_CONNS];
    uint32_t         conn_gen[CULSE_MAX_CONNS]; /* bumped each time a slot takes a new connection */
    uint32_t         wire_seq;
    /* Admin snapshots are versioned independently of metric/heartbeat updates. */
    uint64_t         nodes_revision, settings_revision;
    uint32_t         probe_epoch; /* compare only series from the same probe configuration */
    uint32_t         backup_seq;
    culse_backup_job_t *backup_job;     /* the backup being made, one at a time */
    uint64_t         backup_conn_key;   /* the connection waiting for it (hub_conn_key) */

    uint64_t         last_broadcast_ms;
    uint64_t         last_flush_ms;
    uint32_t         flush_failures;    /* history flushes that failed in a row */
    uint64_t         flush_retry_at_ms; /* no automatic flush before this while they fail */
    int64_t          last_rollup_utc;
    uint64_t         last_renew_ms;
    uint64_t         last_ops_ms;
    uint64_t         last_sweep_ms;
    report_delivery_t deliveries[CULSE_ALERT_QUEUE_CAP];
    size_t            delivery_count;
    report_cooldown_t cooldowns[2U * (CULSE_MAX_NODES + 3U)];
    size_t            cooldown_count;
    alert_delivery_t  events[CULSE_ALERT_QUEUE_CAP];
    size_t            event_count;
    uint64_t          next_alarm;
    alarm_recovery_t  recoveries[CULSE_ALERT_QUEUE_CAP];
    size_t            recovery_count;
    bool              outage_work;

    uint64_t         loop_tick;      /* event-loop iterations */
    uint64_t         kdf_used_tick;  /* the tick that last ran an Argon2 verification */
    size_t           defer_cursor;   /* where the next scan for deferred requests starts */

    hub_mmdb_state_t     mmdb_state;
    culse_fetch_t       *mmdb_fetch;   /* active worker while MMDB_ST_DOWNLOADING */
    culse_fetch_status_t mmdb_last_st; /* terminal status snapshot once DONE/ERROR */

    culse_alert_test_t       *alert_test;      /* the test message being sent, until its outcome is taken */
    culse_alert_test_status_t alert_test_last; /* outcome of the last test; idle until one ran */
    hist_cache_t     hist_cache[CULSE_HIST_CACHE_SLOTS];
    yyjson_doc      *live_base[2]; /* previous broadcast per visibility level */
};

/* Length of a generated node id */
#define NODE_ID_GEN_LEN 6U

/* What a route handler gets besides the hub and the connection */
typedef struct {
    const culse_http_req_t *req;
    const char             *body;
    size_t                  body_len;
    bool                    is_admin; /* false until the route table reaches the routes that ask */
} hub_http_ctx_t;

/* notifications.c */
bool hub_coalesce_metric_sample(culse_hub_t *hub, const char *node_id, int64_t now_utc,
                                const culse_msg_metrics_t *m, uint64_t rx_delta, uint64_t tx_delta);
uint64_t hub_quota_bytes(const culse_node_cfg_t *node);
uint8_t hub_quota_due(const culse_node_cfg_t *node, uint8_t warn, uint8_t alerted, uint64_t billed);
const char *hub_billing_label(culse_billing_mode_t mode);
void hub_check_resources(culse_hub_t *hub, culse_node_live_t *lv, const culse_node_cfg_t *nc,
                         uint64_t now_ms);
void hub_check_reports(culse_hub_t *hub, int64_t now_utc);
void hub_poll_deliveries(culse_hub_t *hub);
void hub_drop_deliveries(culse_hub_t *hub, const char *node_id);

static inline bool hub_quiet(const culse_node_cfg_t *node) {
    return node && (node->mute_until || node->access_state == CULSE_ACCESS_PAUSED ||
                    node->access_state == CULSE_ACCESS_ARCHIVED);
}
bool hub_maintenance(culse_hub_t *hub, culse_node_cfg_t *node, int64_t until, int64_t now);
int64_t hub_forecast(culse_hub_t *hub, const culse_node_cfg_t *node, culse_node_live_t *lv, int64_t now);
void hub_forecast_tick(culse_hub_t *hub, int64_t now);
void hub_operations_tick(culse_hub_t *hub, int64_t now, uint64_t ms);
void hub_access_event(culse_hub_t *hub, const char *id, const char *action);
bool hub_archive_node(culse_hub_t *hub, culse_node_cfg_t *node, bool archive);
bool hub_pause_agent(culse_hub_t *hub, culse_node_cfg_t *node);
void hub_first_report(culse_hub_t *hub, culse_node_cfg_t *node);
void hub_clear_alarm_routes(culse_hub_t *hub, culse_node_live_t *lv);
bool hub_notify_summary(culse_hub_t *hub, culse_node_live_t *lv, bool offline, const char *text, int64_t now);
void hub_flush_quality(culse_hub_t *hub, uint64_t ms);
void hub_record_unsent_network(culse_hub_t *hub, const char *node, const char *detail, int64_t duration);
bool hub_notify_group(culse_hub_t *hub, culse_node_live_t **nodes, size_t count, unsigned k,
                      const char *detail, const char *message);
void hub_check_quality(culse_hub_t *hub, culse_node_live_t *lv, const culse_ping_cfg_t *p,
                       const culse_ping_sample_t *sample, int64_t now, uint64_t ms);
void hub_refresh_quality(culse_hub_t *hub, bool thresholds_changed);
size_t hub_renewal_tick(culse_hub_t *hub, int64_t now_utc);
bool hub_notify_renewal(culse_hub_t *hub, const culse_node_cfg_t *n, unsigned days, const char *message);
bool hub_parse_fx(const char *xml, const char *today, culse_fx_t *snapshot);
void hub_update_fx(culse_hub_t *hub, int64_t now, bool schedule);
/* observations.c */
void hub_resume_observation(culse_node_live_t *lv, const culse_node_seen_t *row, int64_t now, uint64_t ms);
void hub_observe_reconnect(culse_hub_t *hub, culse_node_live_t *lv, int64_t now, uint64_t ms);
void hub_observe(culse_hub_t *hub, culse_node_live_t *lv, int64_t now, uint64_t ms,
                 const char *boot, bool disconnect, bool checkpoint);
void hub_today(culse_hub_t *hub, culse_node_live_t *lv, int64_t now, const culse_delta_t *delta,
               bool missing);
int64_t hub_latency_start(int64_t end, int step, size_t count);
int64_t hub_window_start(int64_t now, size_t count, int offset);
char *hub_uptime_json(culse_hub_t *hub, const char *id, const char *range, int64_t now);
/* server.c */
void hub_send_http(culse_hub_t *hub, hub_conn_t *c,
                   int status, const char *status_text,
                   const char *content_type,
                   const char *extra_headers,
                   const uint8_t *body, size_t body_len);
void hub_send_json(culse_hub_t *hub, hub_conn_t *c, int status, const char *st_text,
                   const char *extra_headers, const char *json);
uint64_t hub_conn_key(const culse_hub_t *hub, const hub_conn_t *c);
hub_conn_t *hub_conn_from_key(culse_hub_t *hub, uint64_t key);
void hub_conn_transition(culse_hub_t *hub, hub_conn_t *c, hub_conn_state_t next);
void hub_conn_close_ex(culse_hub_t *hub, hub_conn_t *c, bool notify_disconnect);
void hub_conn_close(culse_hub_t *hub, hub_conn_t *c);
bool hub_conn_queue_tx(culse_hub_t *hub, hub_conn_t *c, const uint8_t *data, size_t len);
void hub_refresh_sqlite_bytes(culse_hub_t *hub);
bool hub_node_id_valid(const char *id);
culse_node_cfg_t *hub_find_node_cfg(culse_hub_t *hub, const char *node_id);
bool hub_gen_node_id(culse_hub_t *hub, char out[NODE_ID_GEN_LEN + 1U]);
bool hub_store_node(culse_hub_t *hub, const culse_node_cfg_t *nd, const uint8_t *token_hash);
bool hub_store_settings(culse_hub_t *hub);
bool hub_store_pings(culse_hub_t *hub, const culse_config_t *next);
char *hub_live_delta(yyjson_doc *prev, yyjson_doc *current);
char *hub_history_delta(const char *prev, const char *current);
const char *hub_history_payload(const hist_cache_t *e, const char *since);
const hist_cache_t *hub_hist_cache_get(culse_hub_t *hub, const char *node_id, const char *range, bool private_probes, uint64_t now_ms);
hist_cache_t *hub_hist_cache_put(culse_hub_t *hub, const char *node_id, const char *range,
                                 bool private_probes, char *json, uint64_t now_ms, int64_t now_utc);
void hub_forget_node(culse_hub_t *hub, const char *node_id);
void hub_forget_unknown_ping_samples(culse_hub_t *hub);
void hub_push_ping_config_all(culse_hub_t *hub);
void hub_push_ping_config_node(culse_hub_t *hub, const char *node_id);
const culse_ping_cfg_t *hub_assigned_ping(culse_hub_t *hub, const char *id, uint16_t target_id);
culse_alert_cfg_t hub_saved_channels(const culse_hub_t *hub);
culse_alert_cfg_t hub_build_alert_cfg(const culse_hub_t *hub);
void hub_poll_mmdb_download(culse_hub_t *hub);
bool hub_peer_is_loopback(const char *ip);
void hub_ws_upgrade_agent(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req);
void hub_ws_upgrade_live(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req);

/* http_routes.c */
void hub_http_dispatch(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req,
                       const char *body, size_t body_len);
void hub_req_client_ip(const hub_conn_t *c, const culse_http_req_t *req, char *out, size_t cap);
void hub_req_agent_ip(const hub_conn_t *c, const culse_http_req_t *req, char *out, size_t cap);
bool hub_req_is_admin(culse_hub_t *hub, const culse_http_req_t *req);
bool hub_require_recent(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req);
void hub_security_flush(culse_hub_t *hub, uint64_t ms);
void hub_security_record(culse_hub_t *hub, const culse_http_req_t *req, const char *kind);
void hub_security_login(culse_hub_t *hub, const culse_http_req_t *req, const char *sid,
                        bool recovery, char *extra, size_t cap, bool https);
void hub_admin_security(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
bool hub_require_private_channel(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req);
yyjson_doc *hub_read_json(const char *body, size_t body_len);
bool hub_revision_matches(culse_hub_t *hub, hub_conn_t *c, yyjson_val *root, uint64_t revision);
bool hub_icmp_compatible(culse_hub_t *hub, const culse_config_t *cfg, const culse_node_cfg_t *node);
bool hub_kdf_defer(culse_hub_t *hub, hub_conn_t *c);
void hub_kdf_note(culse_hub_t *hub, uint64_t runs_before);

/* http_admin.c: the routes under /api/admin/, and the jobs they start */
bool hub_node_policy(const culse_config_t *cfg, culse_node_cfg_t *n, yyjson_val *root);
void hub_admin_node_batch(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
char *hub_guest_preview(culse_hub_t *hub, const culse_node_cfg_t *draft);
void hub_admin_node_preview(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_node_save(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_node_traffic(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
bool hub_rotate_node_token(culse_hub_t *hub, culse_node_cfg_t *nc, char token[128]);
void hub_admin_operations(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_enrollment(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_node_token(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_node_delete(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_settings(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_geoip_download(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_pings(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_alert_history(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);

/* events.c: only the hub loop mutates history and active outages */
bool hub_notify(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *kind,
                const char *node, const char *detail, const char *message);
bool hub_notify_alarm(culse_hub_t *hub, culse_alarm_route_t *route, bool recovery,
                      const culse_alert_cfg_t *cfg, const char *kind, const char *node,
                      const char *detail, const char *message, int64_t duration);
void hub_forget_alarms(culse_hub_t *hub, const char *node);
bool hub_record_report(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *kind,
                       const char *node, culse_receipt_t *receipt);
void hub_record_test(culse_hub_t *hub, const culse_alert_test_status_t *test);
bool hub_notify_offline(culse_hub_t *hub, culse_node_live_t *lv, uint64_t now_ms, int64_t now);
void hub_note_recovery(culse_hub_t *hub, culse_node_live_t *lv, int64_t now);
void hub_poll_events(culse_hub_t *hub);
void hub_release_events(culse_hub_t *hub);
bool hub_load_events(culse_hub_t *hub);

void hub_admin_alert_test(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_admin_backup(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);
void hub_poll_backup(culse_hub_t *hub);
void hub_poll_alert_test(culse_hub_t *hub);

#endif /* CULSE_HUB_INTERNAL_H */
