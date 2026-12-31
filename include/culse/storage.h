#ifndef CULSE_STORAGE_H
#define CULSE_STORAGE_H

#include "culse/common.h"
#include "culse/config.h"
#include "culse/wire.h"

/* Samples report bytes/s. This guard is well above current physical links. */
#define CULSE_RATE_CEILING (1ULL << 44)
static inline uint64_t culse_limit_rate(uint64_t n) {
    return n > CULSE_RATE_CEILING ? CULSE_RATE_CEILING : n;
}

typedef struct culse_storage culse_storage_t;

/* The public projection is built from these bounded time buckets. Exact events
 * are a separate, authenticated query, independent of delivery receipts. */
typedef struct {
    int64_t start, stop, up, down;
    uint32_t incidents;
    bool continued;
} culse_uptime_bucket_t;

/* Snapshot the triggering rule, independent of later edits. No addresses or credentials. */
typedef struct {
    uint32_t threshold; /* %, Mbps or ms, according to kind and detail */
    uint32_t hold_sec;
    double observed; /* %, Mbps, ms, or the count of grouped boot changes. */
    bool threshold_override, hold_override;
    uint8_t consecutive;
    bool icmp;
} culse_event_rule_t;

typedef struct {
    int64_t id, start, stop;
    char kind[16], detail[48], reason[32];
    culse_event_rule_t rule;
    int status; /* 0 active, 1 recovered, 2 ended without observation, 3 point event */
} culse_node_event_t;

typedef struct {
    int64_t checked;
    char date[11];
    double usd, gbp, cad, cny, jpy; /* units per EUR */
} culse_fx_t;

/* Coalesce each open interval, visible immediately in buckets. The next
 * successful batch commits it atomically with the corresponding samples. */
bool culse_storage_interval(culse_storage_t *db, const char *node, int64_t start, int64_t stop, bool up);
bool culse_storage_buckets(culse_storage_t *db, const char *node, culse_uptime_bucket_t *buckets, size_t count);
bool culse_storage_reboot_count(culse_storage_t *db, const char *node, int64_t start, uint32_t count);
bool culse_storage_incident_rule(culse_storage_t *db, const char *node, int64_t when, const char *kind,
                                 const char *detail, const char *reason, int status,
                                 const culse_event_rule_t *rule);
static inline bool culse_storage_incident(culse_storage_t *db, const char *node, int64_t when,
                                          const char *kind, const char *detail, const char *reason, int status) {
    return culse_storage_incident_rule(db, node, when, kind, detail, reason, status, NULL);
}
bool culse_storage_timeline(culse_storage_t *db, const char *node, const char *kind, int64_t since,
                            int64_t before, culse_node_event_t *events, size_t cap, size_t *count);
bool culse_storage_monitor_start(culse_storage_t *db);
bool culse_storage_monitor_prune(culse_storage_t *db, int64_t now);
bool culse_storage_mark_gap(culse_storage_t *db, const char *node, int64_t hour);
bool culse_storage_renewal(culse_storage_t *db, const char *node, const char *expiry, unsigned days,
                           int channel, int *status, bool write);
bool culse_storage_fx(culse_storage_t *db, culse_fx_t *fx, bool write);

/* Additive statistics survive repeated minute flushes and coarser rollups.
 * Keep this v12 field list immutable: it also defines the migration. */
#define CULSE_PERF_FIELDS(X) \
    X(steal_sum) X(steal_n) X(load_one) X(load_five) X(load_fifteen) X(load_n) \
    X(read_sum) X(write_sum) X(disk_n) X(read_ops) X(write_ops) X(ops_ms) \
    X(cpu_us) X(cpu_ms) X(mem_us) X(mem_ms) X(io_us) X(io_ms) X(sent) X(resent)

typedef struct {
#define PERF_FIELD(field) uint64_t field;
    CULSE_PERF_FIELDS(PERF_FIELD)
#undef PERF_FIELD
} culse_perf_t;

typedef struct {
    char     node_id[32];
    int64_t  ts;
    uint16_t cpu_permille;
    uint8_t  mem_pct;
    uint8_t  zram_pct;
    uint8_t  swap_pct;
    uint16_t load1_x100;
    uint32_t tcp_conns;
    uint32_t udp_conns;
    uint64_t rx_bps;
    uint64_t tx_bps;
    uint32_t samples;    /* agent samples the means above cover; 0 counts as 1 */
    uint32_t net_missing; /* exclude unavailable interfaces from rates and hourly coverage */
    uint64_t rx_delta, tx_delta; /* actual interface increments, not averaged rates */
    culse_perf_t perf;
    bool     traffic_only; /* reserve row when minute history is full */
} culse_metric_row_t;

typedef struct {
    char     node_id[32];
    uint16_t target_id;
    int64_t  ts;
    uint32_t rtt_us;
    uint8_t  ok;
    uint16_t interval; /* only assigned carrier samples retain short-lived detail */
} culse_ping_row_t;

typedef struct {
    uint32_t sent, answered, pairs, p50_us, p95_us;
    uint64_t change_us; /* sum of absolute differences between successive valid replies */
    int64_t last_loss;
    bool complete;
} culse_quality_t;

bool culse_storage_quality(culse_storage_t *db, const char *node, uint16_t id,
                           int64_t start, int64_t end, const culse_ping_row_t *pending,
                           size_t count, culse_quality_t *out);

typedef struct {
    int64_t  ts;
    uint16_t cpu_avg, cpu_min, cpu_max;
    uint8_t  mem_avg, mem_min, mem_max;
    uint8_t  zram_avg, swap_avg;
    uint64_t rx_avg, rx_max;
    uint64_t tx_avg, tx_max;
    bool net_missing;
    bool has_connections;
    uint32_t tcp_avg, udp_avg;
    culse_perf_t perf;
} culse_hist_point_t;

typedef struct {
    int64_t  ts;
    uint16_t target_id;
    uint32_t rtt_avg_us;
    uint32_t rtt_min_us;
    uint32_t rtt_max_us;
    uint16_t loss_permille;
} culse_ping_point_t;

typedef struct {
    uint64_t sent, answered;
    double sum_us;
} culse_latency_t;

bool culse_storage_latency(culse_storage_t *db, const char *node, uint16_t id, int64_t start,
                           int64_t end, int64_t step, culse_latency_t *buckets, size_t count);

typedef struct {
    char     node_id[32];
    int64_t  cycle_key;
    uint64_t rx_bytes;
    uint64_t tx_bytes;
    uint64_t last_raw_rx;
    uint64_t last_raw_tx;
    char     boot_id[48];
    uint64_t iface_hash;
    uint8_t  alerted_pct;
    uint64_t total_rx;   /* lifetime counters: same deltas as the cycle pair, never reset by a rollover */
    uint64_t total_tx;
} culse_traffic_ledger_t;

/* The schema this build writes, kept in the file as PRAGMA user_version */
#define CULSE_STORAGE_SCHEMA_VERSION 12

/* Notification history holds only structured, non-secret metadata. */
#define CULSE_EVENT_LIMIT 500U
#define CULSE_EVENT_RETENTION (30LL * 86400LL)
typedef enum {
    CULSE_EVENT_QUEUED, CULSE_EVENT_SENT, CULSE_EVENT_FAILED, CULSE_EVENT_REJECTED,
    CULSE_EVENT_INTERRUPTED, CULSE_EVENT_UNCONFIGURED, CULSE_EVENT_RETRYING
} culse_event_state_t;
enum { CULSE_EVENT_TG, CULSE_EVENT_WH, CULSE_EVENT_NONE };
typedef struct {
    int64_t id, ts, duration;
    char node[32], kind[32], detail[16];
    int channel, state, http_code;
} culse_event_t;

typedef bool (*culse_event_fn)(const culse_event_t *event, void *ud);
bool culse_storage_events_start(culse_storage_t *db, int64_t now);
bool culse_storage_events_prune(culse_storage_t *db, int64_t now);
int64_t culse_storage_event_add(culse_storage_t *db, const culse_event_t *event);
bool culse_storage_event_finish(culse_storage_t *db, int64_t id, int state, int code);
bool culse_storage_events_each(culse_storage_t *db, int64_t now, culse_event_fn fn, void *ud);

/* An acknowledged outage may outlive its history entry. Never store its address or credentials. */
typedef void (*culse_outage_fn)(const char *node, int channel, int64_t since,
                                const uint8_t *target, void *ud);
bool culse_storage_outages_each(culse_storage_t *db, culse_outage_fn fn, void *ud);
bool culse_storage_outage_set(culse_storage_t *db, const char *node, int channel,
                              int64_t since, const uint8_t *target);


typedef struct {
    uint64_t rx, tx;
    uint32_t hours;
    bool partial; /* At least one known break in network accounting in [start, end). */
} culse_period_bytes_t;

/* UTC hour boundaries, start inclusive and end exclusive. */
bool culse_storage_period_bytes(culse_storage_t *db, const char *node_id, int64_t start,
                                int64_t end, culse_period_bytes_t *out);
/* One persistent cursor per report type; a missing key reads as zero. */
bool culse_storage_report_cursor(culse_storage_t *db, const char *key, int64_t *cursor, bool write);

/*
 * A database file the hub creates gets mode 0600: it holds private remarks and webhook URLs. An
 * older schema is upgraded in place; a newer one (written by a later release) is refused with
 * CULSE_ERR_PROTO and left untouched.
 */
culse_err_t culse_storage_open(const char *db_path, culse_storage_t **out_db);
void culse_storage_close(culse_storage_t *db);

/*
 * Configuration tables: `settings` (site, GeoIP link, alert thresholds), `ping_targets` and `nodes`.
 * Every save below is one synchronous transaction of its own, never part of the metrics batch, so
 * an admin change is on disk before the request is answered.
 */

/*
 * Overlays the stored settings, targets and nodes on cfg; install-time fields are left alone. A
 * database that has never been configured leaves cfg as it was: defaults, no targets, no nodes.
 */
culse_err_t culse_storage_config_load(culse_storage_t *db, culse_config_t *cfg);
culse_err_t culse_storage_settings_save(culse_storage_t *db, const culse_config_t *cfg);
/* Replaces the whole target list, keeping the order of cfg->pings; the history of a target that is gone is removed. */
culse_err_t culse_storage_pings_save(culse_storage_t *db, const culse_config_t *cfg);
/*
 * Insert or update by id; an updated node keeps its place in the creation order. token_hash is the
 * BLAKE2b hash (CULSE_HASH_BYTES) of the node's bearer token, stored in the same row and the same
 * transaction; NULL leaves the stored hash as it is.
 */
culse_err_t culse_storage_node_save(culse_storage_t *db, const culse_node_cfg_t *node,
                                    const uint8_t *token_hash);
/* Save a changed reset day and re-label the active cycle atomically. NULL db means memory only. */
culse_err_t culse_storage_reschedule_node(culse_storage_t *db, const culse_node_cfg_t *node,
                                          uint8_t old_day, int64_t now_utc, culse_traffic_ledger_t *ledger);
/* Calls fn for every node that has a token hash, in creation order. */
typedef void (*culse_node_token_fn)(const char *node_id, const uint8_t *token_hash, void *ud);
culse_err_t culse_storage_nodes_save(culse_storage_t *db, const culse_node_cfg_t *nodes, size_t count);
culse_err_t culse_storage_node_tokens_each(culse_storage_t *db, culse_node_token_fn fn, void *ud);
/* Removes the node, its token hash, its traffic ledger and all of its metric and TCPing history. */
culse_err_t culse_storage_node_delete(culse_storage_t *db, const char *node_id);

/*
 * Batch commit buffered metrics, ping samples, and traffic ledgers in ONE WAL transaction. Rows are
 * stored per minute and merged into what that minute already holds: metric means weighted by their
 * sample counts, ping probes counted (sent, answered, RTT sum/low/high), so no write replaces another.
 */
culse_err_t culse_storage_flush_batch(culse_storage_t *db,
                                      const culse_metric_row_t *metrics, size_t metric_cnt,
                                      const culse_ping_row_t *pings, size_t ping_cnt,
                                      const culse_traffic_ledger_t *ledgers, size_t ledger_cnt);

/*
 * One bounded step of the rollup (1m -> 10m and 1h, ping 1m -> 1h) and of the 7d / 30d / 366d
 * retention. Each step covers at most a few hours, resuming where the previous one stopped; that
 * point is kept in the database, so a restart does not start over. *out_more is set when a backlog
 * remains and the caller should step again soon (not necessarily at once).
 */
culse_err_t culse_storage_rollup_step(culse_storage_t *db, int64_t now_utc, bool *out_more);
/* Steps until nothing is left (tests and tools; the hub steps from its loop) */
culse_err_t culse_storage_rollup_and_prune(culse_storage_t *db, int64_t now_utc);
/* When the last complete rollup finished (unix seconds, kept across restarts); 0 if never */
int64_t culse_storage_last_rollup_utc(const culse_storage_t *db);

/* Load existing traffic ledger row for a node (returns false if none) */
/* An absent row is a valid zero baseline. A failed read must never replace one. */
culse_err_t culse_storage_read_ledger(culse_storage_t *db, const char *node_id,
                                      culse_traffic_ledger_t *out, bool *found);
static inline bool culse_storage_load_ledger(culse_storage_t *db, const char *node_id,
                                             culse_traffic_ledger_t *out) {
    bool found = false;
    return culse_storage_read_ledger(db, node_id, out, &found) == CULSE_OK && found;
}

/* Update in-memory ledger safely across cycle resets, reboots, and interface changes */
typedef struct { uint64_t rx, tx; } culse_delta_t;
culse_delta_t culse_ledger_apply_sample(culse_traffic_ledger_t *ledger,
                               int64_t now_utc, uint8_t reset_day,
                               const char *boot_id, uint64_t iface_hash,
                               uint64_t raw_rx, uint64_t raw_tx);

/* Admin correction: overwrite this cycle's counters; raw baselines are kept so counting continues */
void culse_ledger_set_usage(culse_traffic_ledger_t *ledger, const char *node_id,
                            int64_t now_utc, uint8_t reset_day,
                            uint64_t rx_bytes, uint64_t tx_bytes);

/* Admin correction: overwrite the lifetime counters; the cycle counters and baselines are untouched */
void culse_ledger_set_total(culse_traffic_ledger_t *ledger, const char *node_id,
                            uint64_t total_rx, uint64_t total_tx);

uint64_t culse_ledger_billed_bytes(const culse_traffic_ledger_t *ledger, culse_billing_mode_t mode);

/* Query time-series metrics for range ("1h","24h","7d","30d","1y") */
int64_t culse_storage_metric_step(const char *range, size_t cap);
culse_err_t culse_storage_query_metrics(culse_storage_t *db, const char *node_id,
                                        const char *range, int64_t now_utc,
                                        culse_hist_point_t *out_pts, size_t cap, size_t *out_cnt);

/* Query TCPing history */
culse_err_t culse_storage_query_ping(culse_storage_t *db, const char *node_id,
                                     const char *range, int64_t now_utc,
                                     culse_ping_point_t *out_pts, size_t cap, size_t *out_cnt);

/* Load up to `limit` most-recent 1-minute ping_1m rows for (node_id, target_id), oldest -> newest */
typedef void (*culse_ping_hist_fn)(const char *node_id, uint16_t target_id,
                                   int64_t ts_min, uint32_t rtt_us, uint8_t ok, bool lost, void *ud);
culse_err_t culse_storage_load_recent_pings(culse_storage_t *db, const char *node_id,
                                            uint16_t target_id, size_t limit,
                                            culse_ping_hist_fn fn, void *ud);

/* Consistent hot backup via SQLite VACUUM INTO */
culse_err_t culse_storage_backup(culse_storage_t *db, const char *dest_path);

/* Database file size in bytes (main + WAL) */
uint64_t culse_storage_disk_bytes(const culse_storage_t *db);

/*
 * When each node last reported (unix seconds), kept in its row so a restart knows which nodes were
 * seen before. culse_storage_node_save never touches it, and deleting the node removes it.
 */
typedef struct {
    char    node_id[32];
    int64_t last_seen;
    int64_t online_since;
    char online_boot[48];
} culse_node_seen_t;
/* Writes the times in one transaction; a node that no longer exists is skipped. */
culse_err_t culse_storage_last_seen_save(culse_storage_t *db, const culse_node_seen_t *rows, size_t n);
/* Calls fn for every node that has reported at least once, in creation order. */
typedef void (*culse_last_seen_fn)(const culse_node_seen_t *row, void *ud);
culse_err_t culse_storage_last_seen_each(culse_storage_t *db, culse_last_seen_fn fn, void *ud);

/*
 * A backup (VACUUM INTO dest_path) made in a worker thread on a connection of its own, so the caller
 * is not held up. Poll until it is done; the copy at culse_storage_backup_path stays until the job is
 * released (open it first to keep reading it). Releasing an unfinished job stops it; nothing waits.
 * An in-memory database is copied at once, on the caller's connection.
 */
typedef struct culse_backup_job culse_backup_job_t;
culse_err_t culse_storage_backup_start(culse_storage_t *db, const char *dest_path, culse_backup_job_t **out_job);
/* True once finished, with its outcome in *out_result */
bool culse_storage_backup_poll(culse_backup_job_t *job, culse_err_t *out_result);
const char *culse_storage_backup_path(const culse_backup_job_t *job);
/* Stop copying or checking the file, retaining the caller's reference for polling. */
void culse_storage_backup_cancel(culse_backup_job_t *job);
void culse_storage_backup_release(culse_backup_job_t *job);
/* Shutdown only: cancel, wait for the worker and release the job and its copy. */
void culse_storage_backup_shutdown(culse_backup_job_t *job);
/* Test seam: the worker waits this long before it starts copying (0 = no wait) */
void culse_storage_set_backup_delay_ms(uint32_t ms);

#endif /* CULSE_STORAGE_H */
