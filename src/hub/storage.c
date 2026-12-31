#include "culse/storage.h"
#include "culse/version.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#if CULSE_HAVE_SQLITE3
#include <pthread.h>
#include <sqlite3.h>
#include <stdatomic.h>
#endif

#include "storage_internal.h"

static int64_t compute_cycle_key(int64_t now_utc, uint8_t reset_day) {
    if (reset_day < 1U || reset_day > 28U) reset_day = 1U;
    time_t t = (time_t)now_utc;
    struct tm g;
    if (gmtime_r(&t, &g) == NULL) return 0;
    int64_t year = (int64_t)g.tm_year + 1900;
    int mon  = g.tm_mon + 1;
    if (g.tm_mday < (int)reset_day) {
        if (--mon < 1) { mon = 12; year--; }
    }
    return (int64_t)year * 100LL + (int64_t)mon;
}

static uint64_t counter_add(uint64_t a, uint64_t b) {
    return UINT64_MAX - a < b ? UINT64_MAX : a + b;
}

culse_delta_t culse_ledger_apply_sample(culse_traffic_ledger_t *ledger,
                               int64_t now_utc, uint8_t reset_day,
                               const char *boot_id, uint64_t iface_hash,
                               uint64_t raw_rx, uint64_t raw_tx) {
    if (ledger == NULL) return (culse_delta_t){0};
    int64_t ckey = compute_cycle_key(now_utc, reset_day);
    const char *bid = (boot_id != NULL) ? boot_id : "";

    bool same_boot = (ledger->boot_id[0] != '\0' && strcmp(ledger->boot_id, bid) == 0);
    bool same_if   = (ledger->iface_hash == iface_hash);

    /* Bytes moved since the previous sample; unknown (zero) across a reboot or an interface change */
    uint64_t d_rx = 0ULL, d_tx = 0ULL;
    if (same_boot && same_if) {
        if (raw_rx >= ledger->last_raw_rx) d_rx = raw_rx - ledger->last_raw_rx;
        if (raw_tx >= ledger->last_raw_tx) d_tx = raw_tx - ledger->last_raw_tx;
    }

    /* The lifetime pair never resets, so the sample that crosses a cycle boundary still counts here */
    if ((ledger->total_rx != UINT64_MAX && UINT64_MAX - ledger->total_rx < d_rx) ||
        (ledger->total_tx != UINT64_MAX && UINT64_MAX - ledger->total_tx < d_tx)) {
        CULSE_LOGW("storage", "lifetime counter saturated for node=%s", ledger->node_id);
    }
    ledger->total_rx = counter_add(ledger->total_rx, d_rx);
    ledger->total_tx = counter_add(ledger->total_tx, d_tx);

    /* Only advance automatically; a clock adjustment must not reset a billed cycle twice. */
    if (ckey > ledger->cycle_key) {
        /* New billing cycle: start from zero and re-anchor on this sample */
        ledger->cycle_key = ckey;
        ledger->rx_bytes = 0ULL;
        ledger->tx_bytes = 0ULL;
        ledger->alerted_pct = 0U;
    } else {
        ledger->rx_bytes = counter_add(ledger->rx_bytes, d_rx);
        ledger->tx_bytes = counter_add(ledger->tx_bytes, d_tx);
    }

    ledger->last_raw_rx = raw_rx;
    ledger->last_raw_tx = raw_tx;
    ledger->iface_hash = iface_hash;
    size_t n = strnlen(bid, sizeof(ledger->boot_id) - 1U);
    memcpy(ledger->boot_id, bid, n);
    ledger->boot_id[n] = '\0';
    return (culse_delta_t){ d_rx, d_tx };
}

void culse_ledger_set_usage(culse_traffic_ledger_t *ledger, const char *node_id,
                            int64_t now_utc, uint8_t reset_day,
                            uint64_t rx_bytes, uint64_t tx_bytes) {
    if (ledger == NULL) return;
    if (node_id != NULL && ledger->node_id[0] == '\0') {
        size_t n = strnlen(node_id, sizeof(ledger->node_id) - 1U);
        memcpy(ledger->node_id, node_id, n);
        ledger->node_id[n] = '\0';
    }
    int64_t ckey = compute_cycle_key(now_utc, reset_day);
    if (ledger->cycle_key != ckey) {
        /* No sample seen in this cycle yet: drop stale baselines so the next one only re-anchors */
        ledger->alerted_pct = 0U;
        ledger->cycle_key = ckey;
        ledger->boot_id[0] = '\0';
    }
    ledger->rx_bytes = rx_bytes;
    ledger->tx_bytes = tx_bytes;
}

void culse_ledger_set_total(culse_traffic_ledger_t *ledger, const char *node_id,
                            uint64_t total_rx, uint64_t total_tx) {
    if (ledger == NULL) return;
    if (node_id != NULL && ledger->node_id[0] == '\0') {
        size_t n = strnlen(node_id, sizeof(ledger->node_id) - 1U);
        memcpy(ledger->node_id, node_id, n);
        ledger->node_id[n] = '\0';
    }
    ledger->total_rx = total_rx;
    ledger->total_tx = total_tx;
}

uint64_t culse_ledger_billed_bytes(const culse_traffic_ledger_t *ledger, culse_billing_mode_t mode) {
    if (ledger == NULL) return 0ULL;
    switch (mode) {
        case CULSE_BILL_INBOUND:  return ledger->rx_bytes;
        case CULSE_BILL_OUTBOUND: return ledger->tx_bytes;
        case CULSE_BILL_MAX:      return ledger->rx_bytes > ledger->tx_bytes ? ledger->rx_bytes : ledger->tx_bytes;
        case CULSE_BILL_BOTH:
        default:                  return counter_add(ledger->rx_bytes, ledger->tx_bytes);
    }
}

static int64_t range_span_sec(const char *range) {
    if (strcmp(range, "1h") == 0)  return 3600LL;
    if (strcmp(range, "24h") == 0) return 86400LL;
    if (strcmp(range, "7d") == 0)  return 7LL * 86400LL;
    if (strcmp(range, "30d") == 0) return 30LL * 86400LL;
    if (strcmp(range, "1y") == 0)  return 366LL * 86400LL;
    return 86400LL;
}

int64_t culse_storage_metric_step(const char *range, size_t cap) {
    if (!range || !cap) return 0;
    int64_t span = range_span_sec(range);
    int64_t source = !strcmp(range, "1y") ? 3600 : span <= 86400 ? 60 : 600;
    int64_t slots = (int64_t)(cap < 360U ? cap : 360U);
    /* Whole source buckets only. Never split a ten-minute mean between two windows. */
    return ((span+slots*source-1)/(slots*source))*source;
}

#if CULSE_HAVE_SQLITE3

/* Applied on every open: WAL mode is kept in the file, the rest belongs to the connection */
static const char *k_open_pragmas =
    "PRAGMA journal_mode=WAL;"
    "PRAGMA journal_size_limit=4194304;"
    "PRAGMA synchronous=NORMAL;"
    "PRAGMA busy_timeout=5000;"
    "PRAGMA temp_store=MEMORY;";

/* Schema version 1: the tables as culse 0.1.9 created them */
static const char *k_schema_v1_sql =
    "CREATE TABLE IF NOT EXISTS metrics_1m ("
    "  node_id TEXT NOT NULL,"
    "  ts INTEGER NOT NULL,"
    "  cpu INTEGER NOT NULL,"
    "  mem_pct INTEGER NOT NULL,"
    "  zram_pct INTEGER NOT NULL,"
    "  swap_pct INTEGER NOT NULL,"
    "  rx_bps INTEGER NOT NULL,"
    "  tx_bps INTEGER NOT NULL,"
    "  load1 INTEGER NOT NULL,"
    "  tcp INTEGER NOT NULL,"
    "  udp INTEGER NOT NULL,"
    "  PRIMARY KEY(node_id, ts)"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS metrics_10m ("
    "  node_id TEXT NOT NULL,"
    "  ts INTEGER NOT NULL,"
    "  cpu_avg INTEGER NOT NULL, cpu_min INTEGER NOT NULL, cpu_max INTEGER NOT NULL,"
    "  mem_avg INTEGER NOT NULL, mem_min INTEGER NOT NULL, mem_max INTEGER NOT NULL,"
    "  zram_avg INTEGER NOT NULL, swap_avg INTEGER NOT NULL,"
    "  rx_avg INTEGER NOT NULL, rx_max INTEGER NOT NULL,"
    "  tx_avg INTEGER NOT NULL, tx_max INTEGER NOT NULL,"
    "  samples INTEGER NOT NULL,"
    "  PRIMARY KEY(node_id, ts)"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS metrics_1h ("
    "  node_id TEXT NOT NULL,"
    "  ts INTEGER NOT NULL,"
    "  cpu_avg INTEGER NOT NULL, cpu_min INTEGER NOT NULL, cpu_max INTEGER NOT NULL,"
    "  mem_avg INTEGER NOT NULL, mem_min INTEGER NOT NULL, mem_max INTEGER NOT NULL,"
    "  zram_avg INTEGER NOT NULL, swap_avg INTEGER NOT NULL,"
    "  rx_avg INTEGER NOT NULL, rx_max INTEGER NOT NULL,"
    "  tx_avg INTEGER NOT NULL, tx_max INTEGER NOT NULL,"
    "  samples INTEGER NOT NULL,"
    "  PRIMARY KEY(node_id, ts)"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS ping_1m ("
    "  node_id TEXT NOT NULL,"
    "  target_id INTEGER NOT NULL,"
    "  ts INTEGER NOT NULL,"
    "  rtt_us INTEGER NOT NULL,"
    "  ok INTEGER NOT NULL,"
    "  PRIMARY KEY(node_id, target_id, ts)"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS ping_1h ("
    "  node_id TEXT NOT NULL,"
    "  target_id INTEGER NOT NULL,"
    "  ts INTEGER NOT NULL,"
    "  rtt_avg INTEGER NOT NULL, rtt_min INTEGER NOT NULL, rtt_max INTEGER NOT NULL,"
    "  loss_permille INTEGER NOT NULL,"
    "  samples INTEGER NOT NULL,"
    "  PRIMARY KEY(node_id, target_id, ts)"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS traffic_ledger ("
    "  node_id TEXT PRIMARY KEY,"
    "  cycle_key INTEGER NOT NULL,"
    "  rx_bytes INTEGER NOT NULL,"
    "  tx_bytes INTEGER NOT NULL,"
    "  last_raw_rx INTEGER NOT NULL,"
    "  last_raw_tx INTEGER NOT NULL,"
    "  boot_id TEXT NOT NULL,"
    "  iface_hash INTEGER NOT NULL,"
    "  alerted_pct INTEGER NOT NULL DEFAULT 0,"
    "  total_rx INTEGER NOT NULL DEFAULT 0,"
    "  total_tx INTEGER NOT NULL DEFAULT 0"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS settings ("
    "  key TEXT PRIMARY KEY,"
    "  value TEXT NOT NULL"
    ") WITHOUT ROWID;"
    "CREATE TABLE IF NOT EXISTS ping_targets ("
    "  id INTEGER PRIMARY KEY,"
    "  pos INTEGER NOT NULL,"
    "  name TEXT NOT NULL,"
    "  host TEXT NOT NULL,"
    "  port INTEGER NOT NULL,"
    "  interval_sec INTEGER NOT NULL DEFAULT 30,"
    "  enabled INTEGER NOT NULL DEFAULT 1"
    ");"
    "CREATE TABLE IF NOT EXISTS nodes ("
    "  id TEXT PRIMARY KEY,"
    "  name TEXT NOT NULL,"
    "  priority INTEGER NOT NULL DEFAULT 0,"
    "  hidden INTEGER NOT NULL DEFAULT 0,"
    "  region TEXT NOT NULL DEFAULT '',"
    "  lat REAL,"
    "  lon REAL,"
    "  billing_mode TEXT NOT NULL DEFAULT 'both',"
    "  traffic_quota_gb INTEGER NOT NULL DEFAULT 0,"
    "  reset_day INTEGER NOT NULL DEFAULT 1,"
    "  price REAL NOT NULL DEFAULT 0,"
    "  currency TEXT NOT NULL DEFAULT 'USD',"
    "  bill_cycle TEXT NOT NULL DEFAULT 'month',"
    "  expires_at TEXT NOT NULL DEFAULT '',"
    "  auto_renew INTEGER NOT NULL DEFAULT 1,"
    "  public_remark TEXT NOT NULL DEFAULT '',"
    "  private_remark TEXT NOT NULL DEFAULT '',"
    "  token_hash BLOB"
    ");";

static bool exec_logged(sqlite3 *conn, const char *sql, const char *what) {
    char *errmsg = NULL;
    if (sqlite3_exec(conn, sql, NULL, NULL, &errmsg) == SQLITE_OK) return true;
    CULSE_LOGE("storage", "%s failed: %s", what, errmsg ? errmsg : sqlite3_errmsg(conn));
    sqlite3_free(errmsg);
    return false;
}

static bool query_compiles(sqlite3 *conn, const char *sql) {
    sqlite3_stmt *st = NULL;
    bool ok = sqlite3_prepare_v2(conn, sql, -1, &st, NULL) == SQLITE_OK;
    sqlite3_finalize(st);
    return ok;
}

static bool setting_get_i64(sqlite3 *conn, const char *key, int64_t *out) {
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn, "SELECT value FROM settings WHERE key=?;", -1, &st, NULL) != SQLITE_OK)
        return false;
    int rc = sqlite3_bind_text(st, 1, key, -1, SQLITE_STATIC);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    int64_t value = 0;
    if (rc == SQLITE_ROW) {
        value = sqlite3_column_int64(st, 0);
        rc = sqlite3_step(st);
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return false;
    *out = value;
    return true;
}

static bool migrate_base_tables(sqlite3 *conn) {
    return exec_logged(conn, k_schema_v1_sql, "creating the tables");
}

/*
 * Version 2. Databases created before the lifetime counters existed get the two columns added in
 * place. The totals start from what the current cycle has already counted, which is the only
 * history on hand. Steps 2 and 3 still look before they add: a file from before schema versions may
 * already have the column.
 */
static bool migrate_ledger_totals(sqlite3 *conn) {
    if (query_compiles(conn, "SELECT total_rx,total_tx FROM traffic_ledger LIMIT 0;")) return true;
    return exec_logged(conn,
        "ALTER TABLE traffic_ledger ADD COLUMN total_rx INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE traffic_ledger ADD COLUMN total_tx INTEGER NOT NULL DEFAULT 0;"
        "UPDATE traffic_ledger SET total_rx = rx_bytes, total_tx = tx_bytes;",
        "adding the lifetime traffic totals");
}

/* Version 3. A nodes table created before a node carried its token hash gets the column added in place. */
static bool migrate_node_token_hash(sqlite3 *conn) {
    if (query_compiles(conn, "SELECT token_hash FROM nodes LIMIT 0;")) return true;
    return exec_logged(conn, "ALTER TABLE nodes ADD COLUMN token_hash BLOB;", "adding the node token hash");
}

/*
 * Version 4. A minute row sums up every write into its minute instead of keeping the last one:
 * metrics_1m records how many agent samples its means cover; ping_1m counts the probes sent and
 * answered, with the sum, low and high of the answered RTTs (rtt_us and ok remain the minute's
 * latest probe). Existing rows count as one sample, or one probe, each.
 */
static bool migrate_minute_aggregates(sqlite3 *conn) {
    return exec_logged(conn,
        "ALTER TABLE metrics_1m ADD COLUMN samples INTEGER NOT NULL DEFAULT 1;"
        "ALTER TABLE ping_1m ADD COLUMN sent INTEGER NOT NULL DEFAULT 1;"
        "ALTER TABLE ping_1m ADD COLUMN answered INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE ping_1m ADD COLUMN rtt_sum INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE ping_1m ADD COLUMN rtt_lo INTEGER;"
        "ALTER TABLE ping_1m ADD COLUMN rtt_hi INTEGER;"
        "UPDATE ping_1m SET answered=1,rtt_sum=rtt_us,rtt_lo=rtt_us,rtt_hi=rtt_us WHERE ok<>0;",
        "adding the per-minute aggregates");
}

/* Version 5. When each node last reported, so a restart knows which nodes have been seen before. */
static bool migrate_node_last_seen(sqlite3 *conn) {
    return exec_logged(conn, "ALTER TABLE nodes ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;",
                       "adding the node last-seen time");
}

/* Version 6. Additive deltas survive billing resets and are independent of rate sampling. */
static bool migrate_hourly_bytes(sqlite3 *conn) {
    return exec_logged(conn,
        "CREATE TABLE traffic_1h (node_id TEXT NOT NULL, ts INTEGER NOT NULL,"
        " rx INTEGER NOT NULL, tx INTEGER NOT NULL, PRIMARY KEY(node_id,ts)) WITHOUT ROWID;",
        "adding hourly traffic counters");
}

static bool migrate_alert_history(sqlite3 *conn) {
    return exec_logged(conn,
        "CREATE TABLE alert_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,"
        " node TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, channel INTEGER NOT NULL,"
        " state INTEGER NOT NULL, http_code INTEGER NOT NULL DEFAULT 0, duration INTEGER NOT NULL);"
        "CREATE TABLE active_outages (node TEXT NOT NULL, channel INTEGER NOT NULL,"
        " since INTEGER NOT NULL, target BLOB NOT NULL, PRIMARY KEY(node,channel)) WITHOUT ROWID;",
        "creating notification history");
}

static bool migrate_monitoring(sqlite3 *conn) {
    return exec_logged(conn,
        /* A NULL weight denotes a row from an earlier version, when all samples counted. */
        "ALTER TABLE metrics_1m ADD COLUMN net_samples INTEGER;"
        "ALTER TABLE metrics_10m ADD COLUMN net_samples INTEGER;"
        "ALTER TABLE metrics_1h ADD COLUMN net_samples INTEGER;"
        "ALTER TABLE ping_1h ADD COLUMN answered INTEGER;"
        "ALTER TABLE ping_1h ADD COLUMN rtt_sum INTEGER;"
        "ALTER TABLE nodes ADD COLUMN group_name TEXT NOT NULL DEFAULT '';"
        "ALTER TABLE nodes ADD COLUMN tags TEXT NOT NULL DEFAULT '';"
        "ALTER TABLE nodes ADD COLUMN public_labels INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE nodes ADD COLUMN interfaces TEXT NOT NULL DEFAULT '';"
        "ALTER TABLE nodes ADD COLUMN cpu_limit INTEGER;"
        "ALTER TABLE nodes ADD COLUMN ram_limit INTEGER;"
        "ALTER TABLE nodes ADD COLUMN disk_limit INTEGER;"
        "ALTER TABLE nodes ADD COLUMN rx_limit INTEGER;"
        "ALTER TABLE nodes ADD COLUMN tx_limit INTEGER;"
        "ALTER TABLE nodes ADD COLUMN hold_limit INTEGER;"
        "ALTER TABLE ping_targets ADD COLUMN icmp INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE ping_targets ADD COLUMN only_list INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE ping_targets ADD COLUMN carrier INTEGER NOT NULL DEFAULT 0;"
        "UPDATE ping_targets SET carrier=1 WHERE id=(SELECT id FROM ping_targets"
        " WHERE name LIKE '%电信%' OR name LIKE '%Telecom%' ORDER BY enabled DESC,pos LIMIT 1);"
        "UPDATE ping_targets SET carrier=2 WHERE id=(SELECT id FROM ping_targets"
        " WHERE carrier=0 AND (name LIKE '%联通%' OR name LIKE '%Unicom%') ORDER BY enabled DESC,pos LIMIT 1);"
        "UPDATE ping_targets SET carrier=3 WHERE id=(SELECT id FROM ping_targets"
        " WHERE carrier=0 AND (name LIKE '%移动%' OR name LIKE '%Mobile%') ORDER BY enabled DESC,pos LIMIT 1);"
        /* Only an empty installation gets the suggested defaults. Never re-enable
         * a rule on an existing installation, including a disabled legacy reminder. */
        "WITH defaults(k,v) AS (VALUES('renewal_count','3'),('cpu_warn_pct','80'),"
        " ('ram_warn_pct','80'),('disk_warn_pct','80'),('daily_warn_gib','50'))"
        " INSERT INTO settings(key,value) SELECT k,v FROM defaults"
        " WHERE NOT EXISTS (SELECT 1 FROM settings) AND NOT EXISTS (SELECT 1 FROM nodes);"
        "CREATE TABLE ping_members(node TEXT NOT NULL,target INTEGER NOT NULL,"
        " PRIMARY KEY(node,target)) WITHOUT ROWID;"
        "CREATE TABLE availability(node TEXT NOT NULL,start INTEGER NOT NULL,stop INTEGER NOT NULL,"
        " online INTEGER NOT NULL,PRIMARY KEY(node,start)) WITHOUT ROWID;"
        "CREATE TABLE node_events(id INTEGER PRIMARY KEY AUTOINCREMENT,node TEXT NOT NULL,"
        " start INTEGER NOT NULL,stop INTEGER NOT NULL DEFAULT 0,kind TEXT NOT NULL,"
        " detail TEXT NOT NULL,reason TEXT NOT NULL,status INTEGER NOT NULL DEFAULT 0,"
        " threshold INTEGER,hold_sec INTEGER,consecutive INTEGER,icmp INTEGER,"
        " observed REAL,threshold_override INTEGER,hold_override INTEGER);"
        "CREATE INDEX node_event_index ON node_events(node,start);"
        "CREATE TABLE renewal_log(node TEXT NOT NULL,expiry TEXT NOT NULL,days INTEGER NOT NULL,"
        " channel INTEGER NOT NULL,status INTEGER NOT NULL,PRIMARY KEY(node,expiry,days,channel)) WITHOUT ROWID;"
        "CREATE TABLE fx_snapshot(id INTEGER PRIMARY KEY CHECK(id=1),checked INTEGER NOT NULL,"
        " date TEXT NOT NULL,usd REAL,gbp REAL,cad REAL,cny REAL,jpy REAL);"
        "CREATE TABLE traffic_gaps(node TEXT NOT NULL,ts INTEGER NOT NULL,PRIMARY KEY(node,ts)) WITHOUT ROWID;",
        "adding node policies, history and exchange rates");
}

static bool migrate_operations(sqlite3 *conn) {
    return exec_logged(conn,
        "ALTER TABLE nodes ADD COLUMN mute_until INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE nodes ADD COLUMN access_state INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE nodes ADD COLUMN forecast_since INTEGER NOT NULL DEFAULT 0;",
        "adding maintenance, Agent access and traffic boundaries");
}

static bool migrate_v10(sqlite3 *conn) {
    return exec_logged(conn,
        /* Pre-upgrade rollups have no connection observations. A measured zero
         * and a missing count therefore need distinct representations. */
        "ALTER TABLE metrics_10m ADD COLUMN tcp_sum INTEGER;"
        "ALTER TABLE metrics_10m ADD COLUMN udp_sum INTEGER;"
        "ALTER TABLE metrics_10m ADD COLUMN conn_samples INTEGER;"
        "ALTER TABLE metrics_1h ADD COLUMN tcp_sum INTEGER;"
        "ALTER TABLE metrics_1h ADD COLUMN udp_sum INTEGER;"
        "ALTER TABLE metrics_1h ADD COLUMN conn_samples INTEGER;"
        "ALTER TABLE ping_1m ADD COLUMN trace BLOB;"
        "CREATE INDEX trace_expiry ON ping_1m(ts) WHERE trace IS NOT NULL;"
        "ALTER TABLE nodes ADD COLUMN quota_decimal INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE nodes ADD COLUMN full_alert INTEGER NOT NULL DEFAULT 0;"
        "CREATE TABLE security_events(id INTEGER PRIMARY KEY,ts INTEGER NOT NULL,"
        "kind TEXT NOT NULL,device TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 1);"
        "CREATE TRIGGER security_retention AFTER INSERT ON security_events BEGIN "
        "DELETE FROM security_events WHERE id<=NEW.id-128 OR ts<NEW.ts-2592000; END;",
        "adding short-lived probe detail, billing units and bounded administrator history");
}

/* A v10 shutdown saved its last observed interval and traffic boot ID.
 * Only carry those across a short upgrade with a fresh, online tail. */
static bool migrate_v11(sqlite3 *conn) {
    return exec_logged(conn,
        "ALTER TABLE nodes ADD COLUMN online_since INTEGER NOT NULL DEFAULT 0;"
        "ALTER TABLE nodes ADD COLUMN online_boot TEXT NOT NULL DEFAULT '';"
        "UPDATE nodes SET online_since=coalesce((SELECT CASE WHEN online=1 AND stop>=nodes.last_seen-10"
        " THEN start END FROM availability WHERE node=nodes.id ORDER BY start DESC LIMIT 1),0),"
        " online_boot=coalesce((SELECT boot_id FROM traffic_ledger WHERE node_id=nodes.id),'')"
        " WHERE access_state=0 AND strftime('%s','now')-last_seen BETWEEN 0 AND 29;",
        "retaining verified online streaks across Hub restarts");
}

static bool migrate_perf(sqlite3 *conn) {
#define ADD_PERF(field) \
    "ALTER TABLE metrics_1m ADD COLUMN " #field " INT NOT NULL DEFAULT 0;" \
    "ALTER TABLE metrics_10m ADD COLUMN " #field " INT NOT NULL DEFAULT 0;" \
    "ALTER TABLE metrics_1h ADD COLUMN " #field " INT NOT NULL DEFAULT 0;"
    return exec_logged(conn, CULSE_PERF_FIELDS(ADD_PERF), "adding performance counters");
#undef ADD_PERF
}

/*
 * The schema version lives in PRAGMA user_version; 0 is a new file or one written before versions
 * existed. Opening a database runs every step above its version in order, each in a transaction of
 * its own together with the new version number, so a step that fails leaves the previous version
 * behind intact. A database at a higher version than this build knows was written by a newer culse
 * and is refused, never downgraded.
 *
 * To change the schema: append one step at the end of k_migrations (it becomes version N+1), raise
 * CULSE_STORAGE_SCHEMA_VERSION in storage.h to match, and never edit a step that has been released.
 */
typedef struct {
    const char *what;
    bool (*apply)(sqlite3 *conn);
} migration_t;

static const migration_t k_migrations[] = {
    { "tables",                  migrate_base_tables },
    { "lifetime traffic totals", migrate_ledger_totals },
    { "node token hash",         migrate_node_token_hash },
    { "per-minute aggregates",   migrate_minute_aggregates },
    { "node last-seen time",     migrate_node_last_seen },
    { "hourly traffic",          migrate_hourly_bytes },
    { "notification history",    migrate_alert_history },
    { "monitoring policies",     migrate_monitoring },
    { "node operations",         migrate_operations },
    { "security and monitoring", migrate_v10 },
    { "online streaks",          migrate_v11 },
    { "performance counters",    migrate_perf },
};

_Static_assert(sizeof(k_migrations) / sizeof(k_migrations[0]) == CULSE_STORAGE_SCHEMA_VERSION,
               "k_migrations and CULSE_STORAGE_SCHEMA_VERSION disagree");

static int schema_version(sqlite3 *conn) {
    sqlite3_stmt *st = NULL;
    int v = -1;
    if (sqlite3_prepare_v2(conn, "PRAGMA user_version;", -1, &st, NULL) == SQLITE_OK &&
        sqlite3_step(st) == SQLITE_ROW) {
        v = sqlite3_column_int(st, 0);
    }
    sqlite3_finalize(st);
    return v;
}

static bool schema_too_new(int v, const char *path) {
    if (v <= (int)CULSE_STORAGE_SCHEMA_VERSION) return false;
    CULSE_LOGE("storage", "%s has schema version %d but this culse only knows up to %d: it was written "
               "by a newer release; refusing to open it", path, v, (int)CULSE_STORAGE_SCHEMA_VERSION);
    return true;
}

static culse_err_t migrate_schema(sqlite3 *conn, const char *path) {
    const int target = (int)CULSE_STORAGE_SCHEMA_VERSION;
    int from = schema_version(conn);
    for (int v = from; v != target;) {
        if (v < 0) {
            CULSE_LOGE("storage", "%s: cannot read the schema version: %s", path, sqlite3_errmsg(conn));
            return CULSE_ERR_IO;
        }
        if (schema_too_new(v, path)) return CULSE_ERR_PROTO;
        if (!exec_logged(conn, "BEGIN IMMEDIATE;", "locking the database for a schema upgrade")) return CULSE_ERR_IO;
        int now_v = schema_version(conn); /* another process may have upgraded it meanwhile */
        if (now_v != v) {
            (void)sqlite3_exec(conn, "ROLLBACK;", NULL, NULL, NULL);
            v = now_v;
            continue;
        }
        char bump[40];
        (void)snprintf(bump, sizeof(bump), "PRAGMA user_version=%d;", v + 1);
        if (!k_migrations[v].apply(conn) || !exec_logged(conn, bump, "recording the schema version") ||
            !exec_logged(conn, "COMMIT;", "committing a schema upgrade")) {
            (void)sqlite3_exec(conn, "ROLLBACK;", NULL, NULL, NULL);
            CULSE_LOGE("storage", "%s: schema step %d (%s) failed", path, v + 1, k_migrations[v].what);
            return CULSE_ERR_IO;
        }
        v++;
    }
    if (from > 0 && from < target) CULSE_LOGI("storage", "%s: schema upgraded from version %d to %d", path, from, target);
    return CULSE_OK;
}

/* The mean of what the minute holds and the new row, weighted by their samples and rounded */
#define MERGE_MEAN(c) \
    #c "=(" #c "*samples+excluded." #c "*excluded.samples+(samples+excluded.samples)/2)/(samples+excluded.samples),"

#define NET_WEIGHT "COALESCE(net_samples,samples)"
#define MERGE_RATE(c) \
    #c "=COALESCE((" #c "*" NET_WEIGHT "+excluded." #c "*excluded.net_samples+" \
    "(" NET_WEIGHT "+excluded.net_samples)/2)/NULLIF(" NET_WEIGHT "+excluded.net_samples,0),0),"
#define NET_AVG(c) "COALESCE(CAST(TOTAL(" #c "*" NET_WEIGHT ")/SUM(" NET_WEIGHT ") AS INTEGER),0)"

#define PERF_COLUMN(f) "," #f
#define PERF_PARAM(f) ",?"
#define PERF_MERGE(f) #f "=" #f "+excluded." #f ","
#define PERF_TOTAL(f) ",TOTAL(" #f ")"

static bool prepare_batch_stmts(culse_storage_t *db) {
    /* A minute that already has a row (an earlier flush of the same minute) is merged, not replaced */
    static const char *const k_ins_metric =
        "INSERT INTO metrics_1m "
        "(node_id,ts,cpu,mem_pct,zram_pct,swap_pct,rx_bps,tx_bps,load1,tcp,udp,samples,net_samples" CULSE_PERF_FIELDS(PERF_COLUMN) ") "
        "VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13" CULSE_PERF_FIELDS(PERF_PARAM) ") "
        "ON CONFLICT(node_id,ts) DO UPDATE SET "
        MERGE_MEAN(cpu) MERGE_MEAN(mem_pct) MERGE_MEAN(zram_pct) MERGE_MEAN(swap_pct)
        MERGE_RATE(rx_bps) MERGE_RATE(tx_bps) MERGE_MEAN(load1) MERGE_MEAN(tcp) MERGE_MEAN(udp)
        CULSE_PERF_FIELDS(PERF_MERGE)
        "net_samples=" NET_WEIGHT "+excluded.net_samples,"
        "samples=samples+excluded.samples;";
    static const char *const k_add_bytes =
        "INSERT INTO traffic_1h(node_id,ts,rx,tx) VALUES(?,?,?,?) "
        "ON CONFLICT(node_id,ts) DO UPDATE SET "
        "rx=MIN(CAST(rx AS INTEGER),9223372036854775807-excluded.rx)+excluded.rx,"
        "tx=MIN(CAST(tx AS INTEGER),9223372036854775807-excluded.tx)+excluded.tx;";
    /* One probe: ?5 is 0 or 1, ?6 its RTT when answered (else 0), ?7 the same or NULL */
    static const char *const k_ins_ping =
        "INSERT INTO ping_1m (node_id,target_id,ts,rtt_us,ok,sent,answered,rtt_sum,rtt_lo,rtt_hi,trace) "
        "VALUES (?1,?2,?3,?4,?5,1,?5,?6,?7,?7,?8) "
        "ON CONFLICT(node_id,target_id,ts) DO UPDATE SET "
        "rtt_us=excluded.rtt_us,ok=excluded.ok,sent=sent+1,answered=answered+excluded.answered,"
        "trace=CASE WHEN sent<?9 THEN CAST(trace || excluded.trace AS BLOB) END,"
        "rtt_sum=rtt_sum+excluded.rtt_sum,"
        "rtt_lo=COALESCE(MIN(rtt_lo,excluded.rtt_lo),rtt_lo,excluded.rtt_lo),"
        "rtt_hi=COALESCE(MAX(rtt_hi,excluded.rtt_hi),rtt_hi,excluded.rtt_hi);";
    static const char *const k_ins_ledger =
        "INSERT OR REPLACE INTO traffic_ledger "
        "(node_id,cycle_key,rx_bytes,tx_bytes,last_raw_rx,last_raw_tx,boot_id,iface_hash,alerted_pct,"
        "total_rx,total_tx) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?);";
    return sqlite3_prepare_v2(db->conn, k_ins_metric, -1, &db->stmt_ins_metric, NULL) == SQLITE_OK &&
           sqlite3_prepare_v2(db->conn, k_add_bytes,  -1, &db->stmt_add_bytes,  NULL) == SQLITE_OK &&
           sqlite3_prepare_v2(db->conn, k_ins_ping,   -1, &db->stmt_ins_ping,   NULL) == SQLITE_OK &&
           sqlite3_prepare_v2(db->conn, k_ins_ledger, -1, &db->stmt_ins_ledger, NULL) == SQLITE_OK;
}

static const char *const k_db_side_suffix[] = { "", "-wal", "-shm", "-journal" };

/*
 * The file holds private remarks and webhook URLs. SQLite would create it with the umask's
 * default, so it is created here as 0600; -wal and -shm copy the mode of the main file. A
 * file that is already there loses its world access.
 */
static bool prepare_db_file(const char *path) {
    int cfd = open(path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (cfd >= 0) {
        return close(cfd) == 0;
    }
    if (errno != EEXIST) return false;
    for (size_t i = 0; i < sizeof(k_db_side_suffix) / sizeof(k_db_side_suffix[0]); i++) {
        char side[300];
        struct stat sb;
        (void)snprintf(side, sizeof(side), "%s%s", path, k_db_side_suffix[i]);
        int fd = open(side, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
        if (fd < 0) {
            if (i != 0U && errno == ENOENT) continue;
            return false;
        }
        bool ok = fstat(fd, &sb) == 0 && S_ISREG(sb.st_mode) &&
                  (!(sb.st_mode & 0007) || fchmod(fd, sb.st_mode & 0770) == 0);
        close(fd);
        if (!ok) return false;
    }
    return true;
}

typedef enum { DB_HEALTHY, DB_DAMAGED, DB_CHECK_FAILED } db_health_t;

/* I/O, busy, a missing result or a failed conversion must never trigger quarantine. */
static db_health_t db_health(sqlite3 *conn) {
    sqlite3_stmt *st = NULL;
    int rc = sqlite3_prepare_v2(conn, "PRAGMA quick_check(1);", -1, &st, NULL);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    db_health_t result = DB_CHECK_FAILED;
    if (rc == SQLITE_ROW) {
        const unsigned char *verdict = sqlite3_column_text(st, 0);
        if (verdict && *verdict) {
            bool ok = strcmp((const char *)verdict, "ok") == 0;
            rc = sqlite3_step(st);
            if (rc == SQLITE_DONE) result = ok ? DB_HEALTHY : DB_DAMAGED;
        }
    }
    if ((rc & 0xff) == SQLITE_CORRUPT || (rc & 0xff) == SQLITE_NOTADB) result = DB_DAMAGED;
    sqlite3_finalize(st);
    return result;
}

/* Link every file without overwriting an existing quarantine. Remove the original main
 * file last. On failure restore missing names, keeping the quarantine if restoration fails. */
static bool move_db_aside(const char *path, char *aside, size_t cap) {
    int an = snprintf(aside, cap, "%s.corrupt-%lld", path, (long long)time(NULL));
    if (an < 0 || (size_t)an >= cap) return false;
    enum { files = sizeof(k_db_side_suffix) / sizeof(k_db_side_suffix[0]) };
    char from[files][300], to[files][340];
    bool linked[files] = { false }, removed[files] = { false };
    for (size_t i = 0; i < files; i++) {
        (void)snprintf(from[i], sizeof(from[i]), "%s%s", path, k_db_side_suffix[i]);
        (void)snprintf(to[i], sizeof(to[i]), "%s%s", aside, k_db_side_suffix[i]);
        if (link(from[i], to[i]) == 0) linked[i] = true;
        else if (i == 0U || errno != ENOENT) goto rollback;
    }
    for (size_t i = files; i-- > 0;) {
        if (!linked[i]) continue;
        if (unlink(from[i]) != 0) goto rollback;
        removed[i] = true;
    }
    return true;

rollback: {
        int saved = errno;
        bool restored = true;
        for (size_t i = 0; i < files; i++) {
            if (removed[i] && link(to[i], from[i]) != 0) restored = false;
        }
        if (restored) {
            for (size_t i = 0; i < files; i++) {
                if (linked[i] && unlink(to[i]) != 0) CULSE_LOGW("storage", "retained %s", to[i]);
            }
        } else CULSE_LOGE("storage", "manual recovery required, retained complete file group at %s", aside);
        errno = saved;
        return false;
    }
}

static bool open_conn(culse_storage_t *db, const char *db_path) {
    if (sqlite3_open(db_path, &db->conn) == SQLITE_OK) return true;
    CULSE_LOGE("storage", "sqlite3_open(%s) failed: %s", db_path, db->conn ? sqlite3_errmsg(db->conn) : "oom");
    return false;
}

culse_err_t culse_storage_open(const char *db_path, culse_storage_t **out_db) {
    if (db_path == NULL || db_path[0] == '\0' || out_db == NULL) return CULSE_ERR_INVAL;
    *out_db = NULL;
    if (strlen(db_path) >= sizeof(((culse_storage_t *)NULL)->db_path)) return CULSE_ERR_INVAL;

    culse_storage_t *db = calloc(1U, sizeof(*db));
    if (db == NULL) return CULSE_ERR_NOMEM;
    memcpy(db->db_path, db_path, strlen(db_path) + 1U);

    bool on_disk = (db_path[0] != ':' && strncmp(db_path, "file:", 5U) != 0);
    if ((on_disk && !prepare_db_file(db_path)) || !open_conn(db, db_path)) {
        culse_storage_close(db);
        return CULSE_ERR_IO;
    }

    /*
     * A damaged file would fail every start and keep the hub down. It is moved aside, intact for
     * whoever wants to recover from it, and the hub starts over with an empty database.
     */
    db_health_t health = on_disk ? db_health(db->conn) : DB_HEALTHY;
    if (health == DB_CHECK_FAILED) {
        culse_storage_close(db);
        return CULSE_ERR_IO;
    }
    if (health == DB_DAMAGED) {
        char aside[300];
        if (sqlite3_close(db->conn) != SQLITE_OK) { culse_storage_close(db); return CULSE_ERR_IO; }
        db->conn = NULL;
        if (!move_db_aside(db_path, aside, sizeof(aside))) {
            CULSE_LOGE("storage", "%s is damaged and could not be moved aside: %s", db_path, strerror(errno));
            culse_storage_close(db);
            return CULSE_ERR_IO;
        }
        CULSE_LOGE("storage", "%s failed its integrity check: moved it to %s and starting with an empty "
                   "database; restore a backup to get the settings, nodes and history back", db_path, aside);
        if (!prepare_db_file(db_path) || !open_conn(db, db_path)) {
            culse_storage_close(db);
            return CULSE_ERR_IO;
        }
    }

    /* A newer release's file is not touched at all, not even switched to WAL */
    if (schema_too_new(schema_version(db->conn), db_path)) {
        culse_storage_close(db);
        return CULSE_ERR_PROTO;
    }
    if (!exec_logged(db->conn, k_open_pragmas, "configuring the connection")) {
        culse_storage_close(db);
        return CULSE_ERR_IO;
    }
    culse_err_t err = migrate_schema(db->conn, db_path);
    if (err == CULSE_OK && !exec_logged(db->conn,
        "CREATE INDEX IF NOT EXISTS node_event_order ON node_events(node,id);"
        "CREATE INDEX IF NOT EXISTS node_event_active ON node_events(node,kind,detail) WHERE status=0;",
        "indexing node events")) err = CULSE_ERR_IO;
    if (err == CULSE_OK && !prepare_batch_stmts(db)) err = CULSE_ERR_IO;
    if (err == CULSE_OK) {
        if (!setting_get_i64(db->conn, "rollup_from", &db->rollup_from) ||
            !setting_get_i64(db->conn, "rollup_at", &db->rollup_at)) err = CULSE_ERR_IO;
    }
    if (err != CULSE_OK) {
        culse_storage_close(db);
        return err;
    }

    /* Only startup/migration may wait seconds for another writer. The hub
     * runs all ordinary queries on the event loop and backs off failed batches. */
    (void)sqlite3_busy_timeout(db->conn, 50);
    *out_db = db;
    return CULSE_OK;
}

void culse_storage_close(culse_storage_t *db) {
    if (db == NULL) return;
    if (db->stmt_ins_metric != NULL) { sqlite3_finalize(db->stmt_ins_metric); db->stmt_ins_metric = NULL; }
    if (db->stmt_add_bytes  != NULL) { sqlite3_finalize(db->stmt_add_bytes);  db->stmt_add_bytes  = NULL; }
    if (db->stmt_ins_ping   != NULL) { sqlite3_finalize(db->stmt_ins_ping);   db->stmt_ins_ping   = NULL; }
    if (db->stmt_ins_ledger != NULL) { sqlite3_finalize(db->stmt_ins_ledger); db->stmt_ins_ledger = NULL; }
    if (db->conn != NULL) {
        (void)sqlite3_close(db->conn);
        db->conn = NULL;
    }
    free(db);
}

/* ---- Configuration tables ---- */

static bool col_text(sqlite3_stmt *st, int col, char *dst, size_t cap) {
    const unsigned char *t = sqlite3_column_text(st, col);
    if (!t && sqlite3_column_type(st, col) != SQLITE_NULL) return false;
    size_t n = (size_t)sqlite3_column_bytes(st, col);
    if (n >= cap || (n && (!t || memchr(t, 0, n)))) return false;
    if (n > 0U) memcpy(dst, t, n);
    dst[n] = '\0';
    return true;
}

/* Admin changes are rare and must survive a power cut, so their commit is synced; the batch stays NORMAL */
static bool cfg_txn_begin(sqlite3 *conn) {
    if (sqlite3_exec(conn, "PRAGMA synchronous=FULL;", NULL, NULL, NULL) != SQLITE_OK) return false;
    if (sqlite3_exec(conn, "BEGIN IMMEDIATE;", NULL, NULL, NULL) == SQLITE_OK) return true;
    (void)sqlite3_exec(conn, "PRAGMA synchronous=NORMAL;", NULL, NULL, NULL);
    return false;
}

static culse_err_t cfg_txn_end(sqlite3 *conn, bool ok) {
    if (ok && sqlite3_exec(conn, "COMMIT;", NULL, NULL, NULL) != SQLITE_OK) ok = false;
    if (!ok) {
        CULSE_LOGE("storage", "configuration write failed: %s", sqlite3_errmsg(conn));
        (void)sqlite3_exec(conn, "ROLLBACK;", NULL, NULL, NULL);
    }
    (void)sqlite3_exec(conn, "PRAGMA synchronous=NORMAL;", NULL, NULL, NULL);
    return ok ? CULSE_OK : CULSE_ERR_IO;
}

static bool setting_put(sqlite3_stmt *st, const char *key, const char *value) {
    sqlite3_reset(st);
    sqlite3_bind_text(st, 1, key, -1, SQLITE_STATIC);
    sqlite3_bind_text(st, 2, value, -1, SQLITE_TRANSIENT);
    return sqlite3_step(st) == SQLITE_DONE;
}

static bool setting_put_i64(sqlite3_stmt *st, const char *key, int64_t v) {
    char buf[24];
    (void)snprintf(buf, sizeof(buf), "%lld", (long long)v);
    return setting_put(st, key, buf);
}

static bool write_settings(sqlite3 *conn, const culse_config_t *cfg) {
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn, "INSERT OR REPLACE INTO settings (key,value) VALUES (?,?);",
                           -1, &st, NULL) != SQLITE_OK) {
        return false;
    }
    bool ok = setting_put(st, "site_title", cfg->site_title) &&
              setting_put(st, "theme", culse_theme_to_str(cfg->theme)) &&
              setting_put(st, "globe_default_open", cfg->globe_default_open ? "1" : "0") &&
              setting_put(st, "mmdb_url", cfg->mmdb_url) &&
              setting_put_i64(st, "offline_grace_sec", cfg->offline_grace_sec) &&
              setting_put_i64(st, "traffic_warn_pct", cfg->traffic_warn_pct) &&
              setting_put_i64(st, "expiry_warn_days", cfg->expiry_warn_days) &&
              setting_put_i64(st, "cpu_warn_pct", cfg->rules.cpu_warn_pct) &&
              setting_put_i64(st, "ram_warn_pct", cfg->rules.ram_warn_pct) &&
              setting_put_i64(st, "disk_warn_pct", cfg->rules.disk_warn_pct) &&
              setting_put_i64(st, "rx_warn_mbps", cfg->rules.rx_warn_mbps) &&
              setting_put_i64(st, "tx_warn_mbps", cfg->rules.tx_warn_mbps) &&
              setting_put_i64(st, "daily_warn_gib", cfg->rules.daily_warn_gib) &&
              setting_put_i64(st, "resource_hold_sec", cfg->rules.resource_hold_sec) &&
              setting_put_i64(st, "report_daily", cfg->rules.report_daily) &&
              setting_put_i64(st, "report_weekly", cfg->rules.report_weekly) &&
              setting_put_i64(st, "report_monthly", cfg->rules.report_monthly) &&
              setting_put_i64(st, "report_hour", cfg->rules.report_hour) &&
              setting_put_i64(st, "report_utc_offset", cfg->rules.report_utc_offset) &&
              setting_put_i64(st, "network_enabled", cfg->rules.network_enabled) &&
              setting_put_i64(st, "network_count", cfg->rules.network_count) &&
              setting_put_i64(st, "network_ms", cfg->rules.network_ms) &&
              setting_put_i64(st, "network_mask", cfg->rules.network_mask) &&
              setting_put_i64(st, "renewal_hour", cfg->rules.renewal_hour) &&
              setting_put_i64(st, "renewal_count", cfg->rules.renewal_custom ? (int)cfg->rules.renewal_count : -1) &&
              setting_put(st, "telegram_chat_id", cfg->telegram_chat_id) &&
              setting_put(st, "webhook_url", cfg->webhook_url);
    for (unsigned i = 0; ok && i < CULSE_RENEW_LIMIT; ++i) {
        char key[32];
        snprintf(key, sizeof(key), "renewal_day_%u", i);
        ok = setting_put_i64(st, key, cfg->rules.renewal_days[i]);
    }
    sqlite3_finalize(st);
    return ok;
}

/* True when the stored list has a target id that cfg no longer has */
static int pings_lose_a_target(sqlite3 *conn, const culse_config_t *cfg) {
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn, "SELECT id FROM ping_targets;", -1, &st, NULL) != SQLITE_OK) return -1;
    bool lost = false;
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        int id = sqlite3_column_int(st, 0);
        bool kept = false;
        for (size_t i = 0; i < cfg->ping_count && i < CULSE_MAX_TARGETS; i++) {
            if ((int)cfg->pings[i].id == id) { kept = true; break; }
        }
        if (!kept) lost = true;
    }
    sqlite3_finalize(st);
    return rc == SQLITE_DONE ? (int)lost : -1;
}

static bool write_members(sqlite3 *conn, const culse_node_cfg_t *n) {
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn, "DELETE FROM ping_members WHERE node=?", -1, &st, NULL) != SQLITE_OK)
        return false;
    sqlite3_bind_text(st, 1, n->id, -1, SQLITE_TRANSIENT);
    bool ok = sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    if (!ok || !n->exceptions[0]) return ok;
    if (sqlite3_prepare_v2(conn, "INSERT INTO ping_members VALUES(?,?)", -1, &st, NULL) != SQLITE_OK)
        return false;
    sqlite3_bind_text(st, 1, n->id, -1, SQLITE_TRANSIENT);
    for (size_t i = 0; ok && i < CULSE_MAX_TARGETS && n->exceptions[i]; ++i) {
        sqlite3_reset(st);
        sqlite3_bind_int(st, 2, n->exceptions[i]);
        ok = sqlite3_step(st) == SQLITE_DONE;
    }
    sqlite3_finalize(st);
    return ok;
}

static bool write_pings(sqlite3 *conn, const culse_config_t *cfg) {
    int lost = pings_lose_a_target(conn, cfg);
    if (lost < 0) return false;
    if (sqlite3_exec(conn, "DELETE FROM ping_targets;", NULL, NULL, NULL) != SQLITE_OK) return false;
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn,
            "INSERT OR REPLACE INTO ping_targets (id,pos,name,host,port,interval_sec,enabled,icmp,only_list,carrier) "
            "VALUES (?,?,?,?,?,?,?,?,?,?);", -1, &st, NULL) != SQLITE_OK) {
        return false;
    }
    bool ok = true;
    for (size_t i = 0; ok && i < cfg->ping_count && i < CULSE_MAX_TARGETS; i++) {
        const culse_ping_cfg_t *p = &cfg->pings[i];
        sqlite3_reset(st);
        sqlite3_bind_int(st, 1, (int)p->id);
        sqlite3_bind_int(st, 2, (int)i);
        sqlite3_bind_text(st, 3, p->name, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(st, 4, p->host, -1, SQLITE_TRANSIENT);
        sqlite3_bind_int(st, 5, (int)p->port);
        sqlite3_bind_int(st, 6, (int)p->interval_sec);
        sqlite3_bind_int(st, 7, p->enabled ? 1 : 0);
        sqlite3_bind_int(st, 8, p->icmp);
        sqlite3_bind_int(st, 9, p->only);
        sqlite3_bind_int(st, 10, p->carrier);
        ok = (sqlite3_step(st) == SQLITE_DONE);
    }
    sqlite3_finalize(st);
    for (size_t i = 0; ok && i < cfg->node_count; ++i)
        ok = write_members(conn, &cfg->nodes[i]);
    /*
     * A removed target takes its history with it: nothing shows it any more, and its id is free
     * for the next target, which must not inherit another host's latency.
     */
    if (ok && lost) {
        ok = sqlite3_exec(conn,
                 "DELETE FROM ping_1m WHERE target_id NOT IN (SELECT id FROM ping_targets);"
                 "DELETE FROM ping_1h WHERE target_id NOT IN (SELECT id FROM ping_targets);",
                 NULL, NULL, NULL) == SQLITE_OK;
    }
    return ok;
}

static bool write_node(sqlite3 *conn, const culse_node_cfg_t *nd, const uint8_t *token_hash) {
    /*
     * An upsert, not REPLACE: the rowid is the creation order the node list is read back in. The
     * token hash is written only when one is given, so editing a node never touches its token.
     */
    static const char *const sql =
        "INSERT INTO nodes (id,name,priority,hidden,region,lat,lon,billing_mode,traffic_quota_gb,reset_day,"
        "price,currency,bill_cycle,expires_at,auto_renew,public_remark,private_remark,token_hash,"
        "group_name,tags,public_labels,interfaces,cpu_limit,ram_limit,disk_limit,rx_limit,tx_limit,hold_limit,mute_until,access_state,forecast_since,quota_decimal,full_alert) "
        "VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,"
        "?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33) "
        "ON CONFLICT(id) DO UPDATE SET name=?2,priority=?3,hidden=?4,region=?5,lat=?6,lon=?7,"
        "billing_mode=?8,traffic_quota_gb=?9,reset_day=?10,price=?11,currency=?12,bill_cycle=?13,"
        "expires_at=?14,auto_renew=?15,public_remark=?16,private_remark=?17,"
        "group_name=?19,tags=?20,public_labels=?21,interfaces=?22,cpu_limit=?23,ram_limit=?24,"
        "disk_limit=?25,rx_limit=?26,tx_limit=?27,hold_limit=?28,"
        "mute_until=?29,access_state=?30,forecast_since=?31,quota_decimal=?32,full_alert=?33,"
        "token_hash=COALESCE(?18,token_hash);";
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn, sql, -1, &st, NULL) != SQLITE_OK) return false;
    sqlite3_bind_text(st, 1, nd->id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(st, 2, nd->name, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int(st, 3, (int)nd->priority);
    sqlite3_bind_int(st, 4, nd->hidden ? 1 : 0);
    sqlite3_bind_text(st, 5, nd->region, -1, SQLITE_TRANSIENT);
    if (nd->has_coords) {
        sqlite3_bind_double(st, 6, nd->lat);
        sqlite3_bind_double(st, 7, nd->lon);
    } else {
        sqlite3_bind_null(st, 6);
        sqlite3_bind_null(st, 7);
    }
    sqlite3_bind_text(st, 8, culse_billing_mode_to_str(nd->billing_mode), -1, SQLITE_STATIC);
    sqlite3_bind_int64(st, 9, (sqlite3_int64)nd->traffic_quota_gb);
    sqlite3_bind_int(st, 10, (int)nd->reset_day);
    sqlite3_bind_double(st, 11, nd->price);
    sqlite3_bind_text(st, 12, nd->currency[0] ? nd->currency : "USD", -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(st, 13, culse_bill_cycle_to_str(nd->bill_cycle), -1, SQLITE_STATIC);
    sqlite3_bind_text(st, 14, nd->expires_at, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int(st, 15, nd->auto_renew ? 1 : 0);
    sqlite3_bind_text(st, 16, nd->public_remark, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(st, 17, nd->private_remark, -1, SQLITE_TRANSIENT);
    if (token_hash != NULL) sqlite3_bind_blob(st, 18, token_hash, (int)CULSE_HASH_BYTES, SQLITE_TRANSIENT);
    else sqlite3_bind_null(st, 18);
    sqlite3_bind_text(st, 19, nd->group_name, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(st, 20, nd->tags, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int(st, 21, nd->public_labels);
    sqlite3_bind_text(st, 22, nd->interfaces, -1, SQLITE_TRANSIENT);
    for (int i = 0; i < (int)CULSE_OVERRIDE_COUNT; ++i)
        if (nd->override_mask & (1U << i)) sqlite3_bind_int64(st, 23+i, nd->overrides[i]);
    sqlite3_bind_int64(st, 29, nd->mute_until);
    sqlite3_bind_int(st, 30, nd->access_state);
    sqlite3_bind_int64(st, 31, nd->forecast_since);
    sqlite3_bind_int(st, 32, nd->quota_decimal);
    sqlite3_bind_int(st, 33, nd->full_alert);
    bool ok = (sqlite3_step(st) == SQLITE_DONE);
    sqlite3_finalize(st);
    return ok && write_members(conn, nd);
}

static void apply_setting(culse_config_t *cfg, const char *k, const char *v) {
    if (strcmp(k, "site_title") == 0) {
        if (v[0] != '\0') (void)snprintf(cfg->site_title, sizeof(cfg->site_title), "%s", v);
    } else if (strcmp(k, "theme") == 0) {
        cfg->theme = culse_theme_from_str(v);
    } else if (strcmp(k, "globe_default_open") == 0) {
        cfg->globe_default_open = (strcmp(v, "0") != 0);
    } else if (strcmp(k, "mmdb_url") == 0) {
        (void)snprintf(cfg->mmdb_url, sizeof(cfg->mmdb_url), "%s", v);
    } else if (strcmp(k, "offline_grace_sec") == 0) {
        cfg->offline_grace_sec = (uint32_t)strtoul(v, NULL, 10);
    } else if (strcmp(k, "traffic_warn_pct") == 0) {
        unsigned long pct = strtoul(v, NULL, 10);
        if (pct <= 100UL) cfg->traffic_warn_pct = (uint8_t)pct;
    } else if (strcmp(k, "expiry_warn_days") == 0) {
        unsigned long d = strtoul(v, NULL, 10);
        cfg->expiry_warn_days = (uint16_t)(d > 65535UL ? 65535UL : d);
    } else if (!strcmp(k, "renewal_count")) {
        int count = atoi(v);
        cfg->rules.renewal_custom = count >= 0 && count <= (int)CULSE_RENEW_LIMIT;
        if (cfg->rules.renewal_custom) cfg->rules.renewal_count = (uint8_t)count;
    } else if (!strncmp(k, "renewal_day_", 12) && v[0]) {
        unsigned idx = (unsigned)strtoul(k+12, NULL, 10);
        unsigned long day = strtoul(v, NULL, 10);
        if (idx < CULSE_RENEW_LIMIT && day <= 365) cfg->rules.renewal_days[idx] = (uint16_t)day;
    } else if (strcmp(k, "telegram_chat_id") == 0) {
        (void)snprintf(cfg->telegram_chat_id, sizeof(cfg->telegram_chat_id), "%s", v);
    } else if (strcmp(k, "webhook_url") == 0) {
        (void)snprintf(cfg->webhook_url, sizeof(cfg->webhook_url), "%s", v);
    } else {
        /* An absent or invalid rule leaves the startup default in place. */
        char *end = NULL;
        long long n = strtoll(v, &end, 10);
        if (end != v && *end == '\0') (void)culse_notify_rule_set(&cfg->rules, k, n);
    }
}

static culse_err_t read_config(culse_storage_t *db, culse_config_t *cfg) {
    if (db == NULL || db->conn == NULL || cfg == NULL) return CULSE_ERR_INVAL;
    sqlite3_stmt *st = NULL;
    int rc;

    if (sqlite3_prepare_v2(db->conn, "SELECT key,value FROM settings;", -1, &st, NULL) != SQLITE_OK) {
        return CULSE_ERR_IO;
    }
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        const unsigned char *k = sqlite3_column_text(st, 0);
        const unsigned char *v = sqlite3_column_text(st, 1);
        if (!k || !v || (size_t)sqlite3_column_bytes(st, 0) != strlen((const char *)k) ||
            (size_t)sqlite3_column_bytes(st, 1) != strlen((const char *)v)) goto invalid;
        apply_setting(cfg, (const char *)k, (const char *)v);
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;

    cfg->ping_count = 0U;
    if (sqlite3_prepare_v2(db->conn,
            "SELECT id,name,host,port,interval_sec,enabled,icmp,only_list,carrier FROM ping_targets ORDER BY pos,id;",
            -1, &st, NULL) != SQLITE_OK) {
        return CULSE_ERR_IO;
    }
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (cfg->ping_count >= CULSE_MAX_TARGETS) goto invalid;
        int id = sqlite3_column_int(st, 0);
        int port = sqlite3_column_int(st, 3);
        int iv = sqlite3_column_int(st, 4);
        if (id < 1 || id > 65535 || port < 0 || port > 65535) goto invalid;
        culse_ping_cfg_t *p = &cfg->pings[cfg->ping_count++];
        memset(p, 0, sizeof(*p));
        p->id = (uint16_t)id;
        if (!col_text(st, 1, p->name, sizeof(p->name))) goto invalid;
        if (!col_text(st, 2, p->host, sizeof(p->host))) goto invalid;
        p->port = (uint16_t)port;
        p->interval_sec = (uint16_t)((iv >= 5 && iv <= 3600) ? iv : 30);
        p->enabled = sqlite3_column_int(st, 5) != 0;
        p->icmp = sqlite3_column_int(st, 6) != 0;
        p->only = sqlite3_column_int(st, 7) != 0;
        int carrier = sqlite3_column_int(st, 8);
        if ((port == 0) != p->icmp || carrier < 0 || carrier > 3) goto invalid;
        p->carrier = (uint8_t)carrier;
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;

    cfg->node_count = 0U;
    if (sqlite3_prepare_v2(db->conn,
            "SELECT id,name,priority,hidden,region,lat,lon,billing_mode,traffic_quota_gb,reset_day,"
            "price,currency,bill_cycle,expires_at,auto_renew,public_remark,private_remark,"
            "group_name,tags,public_labels,interfaces,cpu_limit,ram_limit,disk_limit,rx_limit,tx_limit,hold_limit,mute_until,access_state,forecast_since,quota_decimal,full_alert "
            "FROM nodes ORDER BY rowid;", -1, &st, NULL) != SQLITE_OK) {
        return CULSE_ERR_IO;
    }
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (cfg->node_count >= CULSE_MAX_NODES) goto invalid;
        const unsigned char *id = sqlite3_column_text(st, 0);
        if (id == NULL || id[0] == '\0' || strlen((const char *)id) >= sizeof(cfg->nodes[0].id)) goto invalid;
        culse_node_cfg_t *n = &cfg->nodes[cfg->node_count++];
        culse_node_cfg_init(n, (const char *)id);
        if (!col_text(st, 1, n->name, sizeof(n->name))) goto invalid;
        n->priority = culse_priority_clamp(sqlite3_column_int64(st, 2));
        n->hidden = sqlite3_column_int(st, 3) != 0;
        if (!col_text(st, 4, n->region, sizeof(n->region))) goto invalid;
        if (sqlite3_column_type(st, 5) != SQLITE_NULL && sqlite3_column_type(st, 6) != SQLITE_NULL) {
            n->lat = sqlite3_column_double(st, 5);
            n->lon = sqlite3_column_double(st, 6);
            n->has_coords = n->lat >= -90 && n->lat <= 90 && n->lon >= -180 && n->lon <= 180;
        }
        n->billing_mode = culse_billing_mode_from_str((const char *)sqlite3_column_text(st, 7));
        sqlite3_int64 quota = sqlite3_column_int64(st, 8);
        n->traffic_quota_gb = quota > 0 ? (uint64_t)quota : 0ULL;
        int rd = sqlite3_column_int(st, 9);
        n->reset_day = (uint8_t)((rd >= 1 && rd <= 28) ? rd : 1);
        double price = sqlite3_column_double(st, 10);
        n->price = (price > 0.0 && price <= 1.0e9) ? price : 0.0;
        culse_currency_normalize(n->currency, (const char *)sqlite3_column_text(st, 11));
        n->bill_cycle = culse_bill_cycle_from_str((const char *)sqlite3_column_text(st, 12));
        if (!col_text(st, 13, n->expires_at, sizeof(n->expires_at))) goto invalid;
        n->auto_renew = sqlite3_column_int(st, 14) != 0;
        if (!col_text(st, 15, n->public_remark, sizeof(n->public_remark))) goto invalid;
        if (!col_text(st, 16, n->private_remark, sizeof(n->private_remark))) goto invalid;
        if (!col_text(st, 17, n->group_name, sizeof(n->group_name)) ||
            !col_text(st, 18, n->tags, sizeof(n->tags)) ||
            !col_text(st, 20, n->interfaces, sizeof(n->interfaces))) goto invalid;
        n->public_labels = sqlite3_column_int(st, 19) != 0;
        n->mute_until = sqlite3_column_int64(st, 27);
        int access_state = sqlite3_column_int(st, 28);
        if (access_state < CULSE_ACCESS_ACTIVE || access_state > CULSE_ACCESS_ARCHIVED) goto invalid;
        n->access_state = (culse_access_state_t)access_state;
        n->forecast_since = sqlite3_column_int64(st, 29);
        n->quota_decimal = sqlite3_column_int(st, 30) != 0;
        n->full_alert = sqlite3_column_int(st, 31) != 0;
        culse_notify_rules_t tmp = cfg->rules;
        for (int i = 0; i < (int)CULSE_OVERRIDE_COUNT; ++i) {
            if (sqlite3_column_type(st, 21+i) == SQLITE_NULL) continue;
            int64_t val = sqlite3_column_int64(st, 21+i);
            if (!culse_notify_rule_set(&tmp, culse_override_keys[i], val)) goto invalid;
            n->override_mask |= (uint8_t)(1U << i);
            n->overrides[i] = (uint32_t)val;
        }
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;
    if (sqlite3_prepare_v2(db->conn, "SELECT node,target FROM ping_members ORDER BY node,target;",
                           -1, &st, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        const char *id = (const char *)sqlite3_column_text(st, 0);
        int target = sqlite3_column_int(st, 1);
        if (!id) goto invalid;
        for (size_t i = 0; i < cfg->node_count; ++i) {
            if (strcmp(cfg->nodes[i].id, id)) continue;
            for (size_t j = 0; j < cfg->ping_count; ++j) {
                const culse_ping_cfg_t *p = &cfg->pings[j];
                if (p->id == target && !culse_ping_assignment(&cfg->nodes[i], p, p->only)) goto invalid;
            }
            break;
        }
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;
    return CULSE_OK;
invalid:
    sqlite3_finalize(st);
    return CULSE_ERR_PROTO;
}


culse_err_t culse_storage_config_load(culse_storage_t *db, culse_config_t *cfg) {
    if (!db || !db->conn || !cfg) return CULSE_ERR_INVAL;
    culse_config_t *next = malloc(sizeof(*next));
    if (!next) return CULSE_ERR_NOMEM;
    *next = *cfg;
    culse_err_t err = CULSE_ERR_IO;
    if (sqlite3_exec(db->conn, "BEGIN;", NULL, NULL, NULL) == SQLITE_OK) {
        err = read_config(db, next);
        if (err == CULSE_OK && sqlite3_exec(db->conn, "COMMIT;", NULL, NULL, NULL) == SQLITE_OK) {
            *cfg = *next;
        } else {
            (void)sqlite3_exec(db->conn, "ROLLBACK;", NULL, NULL, NULL);
            if (err == CULSE_OK) err = CULSE_ERR_IO;
        }
    }
    free(next);
    return err;
}

culse_err_t culse_storage_settings_save(culse_storage_t *db, const culse_config_t *cfg) {
    if (db == NULL || db->conn == NULL || cfg == NULL) return CULSE_ERR_INVAL;
    if (!cfg_txn_begin(db->conn)) return CULSE_ERR_IO;
    return cfg_txn_end(db->conn, write_settings(db->conn, cfg));
}

culse_err_t culse_storage_pings_save(culse_storage_t *db, const culse_config_t *cfg) {
    if (db == NULL || db->conn == NULL || cfg == NULL) return CULSE_ERR_INVAL;
    if (!cfg_txn_begin(db->conn)) return CULSE_ERR_IO;
    return cfg_txn_end(db->conn, write_pings(db->conn, cfg));
}

culse_err_t culse_storage_node_save(culse_storage_t *db, const culse_node_cfg_t *node,
                                    const uint8_t *token_hash) {
    if (db == NULL || db->conn == NULL || node == NULL || node->id[0] == '\0') return CULSE_ERR_INVAL;
    if (!cfg_txn_begin(db->conn)) return CULSE_ERR_IO;
    bool ok = write_node(db->conn, node, token_hash);
    if (ok && token_hash && node->access_state == CULSE_ACCESS_ARCHIVED) {
        sqlite3_stmt *st = NULL;
        ok = sqlite3_prepare_v2(db->conn,
            "UPDATE node_events SET stop=max(start,?2),status=2 WHERE node=?1 AND status=0",
            -1, &st, NULL) == SQLITE_OK &&
            sqlite3_bind_text(st, 1, node->id, -1, SQLITE_STATIC) == SQLITE_OK &&
            sqlite3_bind_int64(st, 2, culse_now_utc_sec()) == SQLITE_OK && sqlite3_step(st) == SQLITE_DONE;
        sqlite3_finalize(st);
    }
    return cfg_txn_end(db->conn, ok);
}

culse_err_t culse_storage_nodes_save(culse_storage_t *db, const culse_node_cfg_t *nodes, size_t count) {
    if (!db || !db->conn || !nodes || !count || count > CULSE_MAX_NODES) return CULSE_ERR_INVAL;
    if (!cfg_txn_begin(db->conn)) return CULSE_ERR_IO;
    bool ok = true;
    for (size_t i = 0; ok && i < count; ++i) ok = write_node(db->conn, &nodes[i], NULL);
    return cfg_txn_end(db->conn, ok);
}

culse_err_t culse_storage_node_tokens_each(culse_storage_t *db, culse_node_token_fn fn, void *ud) {
    if (db == NULL || db->conn == NULL || fn == NULL) return CULSE_ERR_INVAL;
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db->conn, "SELECT id,token_hash FROM nodes WHERE token_hash IS NOT NULL ORDER BY rowid;",
                           -1, &st, NULL) != SQLITE_OK) {
        return CULSE_ERR_IO;
    }
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        const unsigned char *id = sqlite3_column_text(st, 0);
        const void *blob = sqlite3_column_blob(st, 1);
        if (id != NULL && blob != NULL && sqlite3_column_bytes(st, 1) == (int)CULSE_HASH_BYTES) {
            fn((const char *)id, (const uint8_t *)blob, ud);
        } else {
            sqlite3_finalize(st);
            return CULSE_ERR_PROTO;
        }
    }
    sqlite3_finalize(st);
    return rc == SQLITE_DONE ? CULSE_OK : CULSE_ERR_IO;
}

culse_err_t culse_storage_node_delete(culse_storage_t *db, const char *node_id) {
    if (db == NULL || db->conn == NULL || node_id == NULL) return CULSE_ERR_INVAL;
    /* The row, its token hash, and everything recorded under the id, in one transaction */
    static const char *const sql[] = {
        "DELETE FROM nodes WHERE id=?;",
        "DELETE FROM ping_members WHERE node=?;",
        "DELETE FROM availability WHERE node=?;",
        "DELETE FROM node_events WHERE node=?;",
        "DELETE FROM renewal_log WHERE node=?;",
        "DELETE FROM traffic_gaps WHERE node=?;",
        "DELETE FROM active_outages WHERE node=?;",
        "DELETE FROM traffic_ledger WHERE node_id=?;",
        "DELETE FROM traffic_1h WHERE node_id=?;",
        "DELETE FROM settings WHERE key='daily_limit:' || ?;",
        ("DELETE FROM settings WHERE key IN ('daily_limit:'||?1||':tg','daily_limit:'||?1||':wh',"
         "'due:daily_limit:'||?1||':tg','due:daily_limit:'||?1||':wh');"),
        "DELETE FROM metrics_1m WHERE node_id=?;",
        "DELETE FROM metrics_10m WHERE node_id=?;",
        "DELETE FROM metrics_1h WHERE node_id=?;",
        "DELETE FROM ping_1m WHERE node_id=?;",
        "DELETE FROM ping_1h WHERE node_id=?;"
    };
    if (!cfg_txn_begin(db->conn)) return CULSE_ERR_IO;
    bool ok = true;
    for (size_t i = 0; ok && i < sizeof(sql) / sizeof(sql[0]); i++) {
        sqlite3_stmt *st = NULL;
        ok = sqlite3_prepare_v2(db->conn, sql[i], -1, &st, NULL) == SQLITE_OK;
        if (ok) {
            sqlite3_bind_text(st, 1, node_id, -1, SQLITE_TRANSIENT);
            ok = (sqlite3_step(st) == SQLITE_DONE);
        }
        sqlite3_finalize(st);
    }
    culse_err_t result = cfg_txn_end(db->conn, ok);
    if (result == CULSE_OK) {
        size_t keep = 0;
        for (size_t i = 0; i < db->interval_count; ++i)
            if (strcmp(db->intervals[i].node, node_id)) db->intervals[keep++] = db->intervals[i];
        db->interval_count = keep;
    }
    return result;
}

culse_err_t culse_storage_flush_batch(culse_storage_t *db,
                                      const culse_metric_row_t *metrics, size_t metric_cnt,
                                      const culse_ping_row_t *pings, size_t ping_cnt,
                                      const culse_traffic_ledger_t *ledgers, size_t ledger_cnt) {
    if (db == NULL || db->conn == NULL) return CULSE_ERR_INVAL;
    if ((metric_cnt && !metrics) || (ping_cnt && !pings) || (ledger_cnt && !ledgers)) return CULSE_ERR_INVAL;
    if (metric_cnt == 0U && ping_cnt == 0U && ledger_cnt == 0U && !db->interval_count) return CULSE_OK;

    if (sqlite3_exec(db->conn, "BEGIN IMMEDIATE;", NULL, NULL, NULL) != SQLITE_OK) {
        return CULSE_ERR_IO;
    }

    culse_err_t res = CULSE_OK;

    if (metric_cnt > 0U && metrics != NULL) {
        sqlite3_stmt *st = db->stmt_ins_metric;
        for (size_t i = 0; i < metric_cnt; i++) {
            const culse_metric_row_t *r = &metrics[i];
            int64_t ts_min = (r->ts / 60LL) * 60LL;
            if (!r->traffic_only) {
                sqlite3_reset(st);
                sqlite3_bind_text(st, 1, r->node_id, -1, SQLITE_TRANSIENT);
                sqlite3_bind_int64(st, 2, ts_min);
                sqlite3_bind_int(st, 3, (int)r->cpu_permille);
                sqlite3_bind_int(st, 4, (int)r->mem_pct);
                sqlite3_bind_int(st, 5, (int)r->zram_pct);
                sqlite3_bind_int(st, 6, (int)r->swap_pct);
                sqlite3_bind_int64(st, 7, (sqlite3_int64)culse_limit_rate(r->rx_bps));
                sqlite3_bind_int64(st, 8, (sqlite3_int64)culse_limit_rate(r->tx_bps));
                sqlite3_bind_int(st, 9, (int)r->load1_x100);
                sqlite3_bind_int64(st, 10, (sqlite3_int64)r->tcp_conns);
                sqlite3_bind_int64(st, 11, (sqlite3_int64)r->udp_conns);
                uint32_t samples = r->samples ? r->samples : 1U;
                if (r->net_missing > samples) { res = CULSE_ERR_INVAL; break; }
                sqlite3_bind_int64(st, 12, samples);
                sqlite3_bind_int64(st, 13, samples - r->net_missing);
                int param = 14;
#define BIND_PERF(f) sqlite3_bind_int64(st, param++, (sqlite3_int64)(r->perf.f > INT64_MAX ? INT64_MAX : r->perf.f));
                CULSE_PERF_FIELDS(BIND_PERF)
#undef BIND_PERF
                if (sqlite3_step(st) != SQLITE_DONE) { res = CULSE_ERR_IO; break; }
                if (samples == r->net_missing) continue; /* no traffic measurement in this minute */
            }

            /* Commit increments and raw ledger baselines together, including flush retries. */
            sqlite3_stmt *bytes = db->stmt_add_bytes;
            sqlite3_bind_text(bytes, 1, r->node_id, -1, SQLITE_TRANSIENT);
            sqlite3_bind_int64(bytes, 2, (ts_min / 3600LL) * 3600LL);
            sqlite3_bind_int64(bytes, 3, (sqlite3_int64)(r->rx_delta > INT64_MAX ? INT64_MAX : r->rx_delta));
            sqlite3_bind_int64(bytes, 4, (sqlite3_int64)(r->tx_delta > INT64_MAX ? INT64_MAX : r->tx_delta));
            int rc = sqlite3_step(bytes);
            sqlite3_reset(bytes);
            if (rc != SQLITE_DONE) { res = CULSE_ERR_IO; break; }
        }
        sqlite3_reset(st);
        if (res != CULSE_OK) goto done;
    }

    if (ping_cnt > 0U && pings != NULL) {
        sqlite3_stmt *st = db->stmt_ins_ping;
        for (size_t i = 0; i < ping_cnt; i++) {
            const culse_ping_row_t *p = &pings[i];
            int64_t ts_min = (p->ts / 60LL) * 60LL;
            sqlite3_reset(st);
            sqlite3_bind_text(st, 1, p->node_id, -1, SQLITE_TRANSIENT);
            sqlite3_bind_int(st, 2, (int)p->target_id);
            sqlite3_bind_int64(st, 3, ts_min);
            sqlite3_bind_int64(st, 4, (sqlite3_int64)p->rtt_us);
            sqlite3_bind_int(st, 5, p->ok ? 1 : 0);
            sqlite3_bind_int64(st, 6, p->ok ? (sqlite3_int64)p->rtt_us : 0);
            if (p->ok) sqlite3_bind_int64(st, 7, (sqlite3_int64)p->rtt_us);
            else sqlite3_bind_null(st, 7);
            if (p->interval >= 5 && p->interval <= 3600 && (!p->ok || p->rtt_us != UINT32_MAX)) {
                uint32_t rtt = p->ok ? p->rtt_us : UINT32_MAX;
                uint8_t trace[QUALITY_BYTES] = {
                    (uint8_t)(p->ts-ts_min), (uint8_t)(p->interval>>8), (uint8_t)p->interval,
                    (uint8_t)(rtt>>24), (uint8_t)(rtt>>16), (uint8_t)(rtt>>8), (uint8_t)rtt
                };
                sqlite3_bind_blob(st, 8, trace, sizeof(trace), SQLITE_TRANSIENT);
            } else sqlite3_bind_null(st, 8);
            sqlite3_bind_int(st, 9, QUALITY_PER_MIN);
            if (sqlite3_step(st) != SQLITE_DONE) { res = CULSE_ERR_IO; break; }
        }
        sqlite3_reset(st);
        if (res != CULSE_OK) goto done;
    }

    if (ledger_cnt > 0U && ledgers != NULL) {
        sqlite3_stmt *st = db->stmt_ins_ledger;
        for (size_t i = 0; i < ledger_cnt; i++) {
            const culse_traffic_ledger_t *l = &ledgers[i];
            sqlite3_reset(st);
            sqlite3_bind_text(st, 1, l->node_id, -1, SQLITE_TRANSIENT);
            sqlite3_bind_int64(st, 2, l->cycle_key);
            sqlite3_bind_int64(st, 3, (sqlite3_int64)l->rx_bytes);
            sqlite3_bind_int64(st, 4, (sqlite3_int64)l->tx_bytes);
            sqlite3_bind_int64(st, 5, (sqlite3_int64)l->last_raw_rx);
            sqlite3_bind_int64(st, 6, (sqlite3_int64)l->last_raw_tx);
            sqlite3_bind_text(st, 7, l->boot_id, -1, SQLITE_TRANSIENT);
            sqlite3_bind_int64(st, 8, (sqlite3_int64)l->iface_hash);
            sqlite3_bind_int(st, 9, (int)l->alerted_pct);
            sqlite3_bind_int64(st, 10, (sqlite3_int64)l->total_rx);
            sqlite3_bind_int64(st, 11, (sqlite3_int64)l->total_tx);
            if (sqlite3_step(st) != SQLITE_DONE) { res = CULSE_ERR_IO; break; }
        }
        sqlite3_reset(st);
    }

done:
    if (res == CULSE_OK && !storage_flush_intervals(db)) res = CULSE_ERR_IO;
    if (res == CULSE_OK) {
        if (sqlite3_exec(db->conn, "COMMIT;", NULL, NULL, NULL) != SQLITE_OK) {
            res = CULSE_ERR_IO;
            (void)sqlite3_exec(db->conn, "ROLLBACK;", NULL, NULL, NULL);
        }
    } else {
        (void)sqlite3_exec(db->conn, "ROLLBACK;", NULL, NULL, NULL);
    }
    if (res == CULSE_OK) {
        db->interval_count = 0;
        db->interval_overflow = false;
    }
    return res;
}

static bool step_series(sqlite3_stmt *st, int *remaining) {
    if (remaining) sqlite3_bind_int(st, sqlite3_bind_parameter_index(st, ":budget"), *remaining);
    int rc = sqlite3_step(st);
    if (rc == SQLITE_DONE && remaining) *remaining -= sqlite3_changes(sqlite3_db_handle(st));
    sqlite3_reset(st);
    return rc == SQLITE_DONE;
}

/*
 * Runs `sql` once for every series stored in `table`: each node, or each (node, target) pair when
 * by_target. The keys are walked with primary-key seeks rather than a DISTINCT scan, nothing is
 * collected in memory, and the statement itself is a range seek within one series. `sql` takes the
 * key as :node and :target, and :from and :to where it needs them.
 */
static bool per_series_exec(sqlite3 *conn, const char *table, bool by_target, const char *sql,
                            int64_t from, int64_t to, int *remaining) {
    char next_node_sql[128], next_target_sql[160];
    (void)snprintf(next_node_sql, sizeof(next_node_sql),
                   "SELECT node_id FROM %s WHERE node_id>?1 ORDER BY node_id LIMIT 1;", table);
    (void)snprintf(next_target_sql, sizeof(next_target_sql),
                   "SELECT target_id FROM %s WHERE node_id=?1 AND target_id>?2 ORDER BY target_id LIMIT 1;", table);
    sqlite3_stmt *next_node = NULL, *next_target = NULL, *work = NULL;
    bool ok = sqlite3_prepare_v2(conn, next_node_sql, -1, &next_node, NULL) == SQLITE_OK &&
              (!by_target || sqlite3_prepare_v2(conn, next_target_sql, -1, &next_target, NULL) == SQLITE_OK) &&
              sqlite3_prepare_v2(conn, sql, -1, &work, NULL) == SQLITE_OK;
    int p_node = 0, p_target = 0;
    if (ok) {
        p_node = sqlite3_bind_parameter_index(work, ":node");
        p_target = sqlite3_bind_parameter_index(work, ":target");
        int p = sqlite3_bind_parameter_index(work, ":from");
        if (p > 0) sqlite3_bind_int64(work, p, from);
        p = sqlite3_bind_parameter_index(work, ":to");
        if (p > 0) sqlite3_bind_int64(work, p, to);
        /* Node ids are never empty, so "" sorts before all of them */
        sqlite3_bind_text(next_node, 1, "", 0, SQLITE_STATIC);
    }

    sqlite3_value *node = NULL;
    while (ok && (!remaining || *remaining > 0)) {
        int rc = sqlite3_step(next_node);
        if (rc != SQLITE_ROW) {
            ok = (rc == SQLITE_DONE);
            break;
        }
        sqlite3_value_free(node);
        node = sqlite3_value_dup(sqlite3_column_value(next_node, 0));
        sqlite3_reset(next_node); /* no cursor stays open while `work` changes the table */
        if (node == NULL) {
            ok = false;
            break;
        }
        sqlite3_bind_value(next_node, 1, node);
        sqlite3_bind_value(work, p_node, node);
        if (!by_target) {
            ok = step_series(work, remaining);
            continue;
        }
        sqlite3_bind_value(next_target, 1, node);
        sqlite3_bind_int64(next_target, 2, INT64_MIN);
        while (ok && (!remaining || *remaining > 0)) {
            rc = sqlite3_step(next_target);
            if (rc != SQLITE_ROW) {
                ok = (rc == SQLITE_DONE);
                sqlite3_reset(next_target);
                break;
            }
            sqlite3_int64 target = sqlite3_column_int64(next_target, 0);
            sqlite3_reset(next_target);
            sqlite3_bind_int64(next_target, 2, target);
            sqlite3_bind_int64(work, p_target, target);
            ok = step_series(work, remaining);
        }
    }
    sqlite3_value_free(node);
    sqlite3_finalize(next_node);
    sqlite3_finalize(next_target);
    sqlite3_finalize(work);
    return ok;
}

/* Retention per table; a row older than this is deleted by the hourly prune */
static const struct {
    const char *table;
    bool        by_target;
    int64_t     keep_sec;
} k_retention[] = {
    { "traffic_1h",  false,  40LL * 86400LL },
    { "metrics_1m",  false,   7LL * 86400LL },
    { "metrics_10m", false,  30LL * 86400LL },
    { "metrics_1h",  false, 366LL * 86400LL },
    { "ping_1m",     true,    7LL * 86400LL },
    { "ping_1h",     true,  366LL * 86400LL },
};

/* Deleted primary keys act as a durable cursor. A restart can repeat an
 * index seek without rescanning expired data or dropping unrolled minutes. */
static bool prune_tables(culse_storage_t *db, int64_t ref_utc, int *remaining) {
    for (size_t i = 0; *remaining && i < sizeof(k_retention) / sizeof(k_retention[0]); ++i) {
        char sql[320];
        const char *table = k_retention[i].table;
        const char *key = k_retention[i].by_target ? "node_id=:node AND target_id=:target" : "node_id=:node";
        int len = snprintf(sql, sizeof(sql), "DELETE FROM %s WHERE %s AND ts IN "
                           "(SELECT ts FROM %s WHERE %s AND ts<:to ORDER BY ts LIMIT :budget)",
                           table, key, table, key);
        if (len < 0 || (size_t)len >= sizeof(sql) ||
            !per_series_exec(db->conn, table, k_retention[i].by_target, sql,
                             0, ref_utc - k_retention[i].keep_sec, remaining)) return false;
    }
    return storage_prune_activity(db, ref_utc, remaining);
}

#define CONN_MINUTES ",SUM(tcp*samples),SUM(udp*samples),SUM(samples)" CULSE_PERF_FIELDS(PERF_TOTAL) " "
#define CONN_ROLLUPS ",SUM(tcp_sum),SUM(udp_sum),SUM(conn_samples)" CULSE_PERF_FIELDS(PERF_TOTAL) " "

/* Minutes weighted by the agent samples they cover */
static const char *const k_rollup_10m =
    "INSERT OR REPLACE INTO metrics_10m "
    "  (node_id,ts,cpu_avg,cpu_min,cpu_max,mem_avg,mem_min,mem_max,zram_avg,swap_avg,rx_avg,rx_max,tx_avg,tx_max,samples,net_samples,tcp_sum,udp_sum,conn_samples" CULSE_PERF_FIELDS(PERF_COLUMN) ") "
    "SELECT node_id,(ts/600)*600,"
    "  SUM(cpu*samples)/SUM(samples),MIN(cpu),MAX(cpu),"
    "  SUM(mem_pct*samples)/SUM(samples),MIN(mem_pct),MAX(mem_pct),"
    "  SUM(zram_pct*samples)/SUM(samples),SUM(swap_pct*samples)/SUM(samples),"
    "  " NET_AVG(rx_bps) ",MAX(rx_bps)," NET_AVG(tx_bps) ",MAX(tx_bps),SUM(samples),SUM(" NET_WEIGHT ")" CONN_MINUTES
    "FROM metrics_1m WHERE node_id=:node AND ts>=:from AND ts<:to GROUP BY (ts/600)*600;";

/* Weighted average across 10m buckets using sample counts */
static const char *const k_rollup_1h =
    "INSERT OR REPLACE INTO metrics_1h "
    "  (node_id,ts,cpu_avg,cpu_min,cpu_max,mem_avg,mem_min,mem_max,zram_avg,swap_avg,rx_avg,rx_max,tx_avg,tx_max,samples,net_samples,tcp_sum,udp_sum,conn_samples" CULSE_PERF_FIELDS(PERF_COLUMN) ") "
    "SELECT node_id,(ts/3600)*3600,"
    "  CASE WHEN SUM(samples)>0 THEN CAST(SUM(cpu_avg*samples)/SUM(samples) AS INTEGER) ELSE 0 END,MIN(cpu_min),MAX(cpu_max),"
    "  CASE WHEN SUM(samples)>0 THEN CAST(SUM(mem_avg*samples)/SUM(samples) AS INTEGER) ELSE 0 END,MIN(mem_min),MAX(mem_max),"
    "  CASE WHEN SUM(samples)>0 THEN CAST(SUM(zram_avg*samples)/SUM(samples) AS INTEGER) ELSE 0 END,"
    "  CASE WHEN SUM(samples)>0 THEN CAST(SUM(swap_avg*samples)/SUM(samples) AS INTEGER) ELSE 0 END,"
    "  " NET_AVG(rx_avg) ",MAX(rx_max)," NET_AVG(tx_avg) ",MAX(tx_max),SUM(samples),SUM(" NET_WEIGHT ")" CONN_ROLLUPS
    "FROM metrics_10m WHERE node_id=:node AND ts>=:from AND ts<:to GROUP BY (ts/3600)*3600;";

/* Every probe of the hour counts: latency over the answered ones, loss over all of them */
static const char *const k_rollup_ping =
    "INSERT OR REPLACE INTO ping_1h "
    "  (node_id,target_id,ts,rtt_avg,rtt_min,rtt_max,loss_permille,samples,answered,rtt_sum) "
    "SELECT node_id,target_id,(ts/3600)*3600,"
    "  COALESCE(SUM(rtt_sum)/NULLIF(SUM(answered),0),0),COALESCE(MIN(rtt_lo),0),COALESCE(MAX(rtt_hi),0),"
    "  ((SUM(sent)-SUM(answered))*1000)/SUM(sent),SUM(sent),SUM(answered),SUM(rtt_sum) "
    "FROM ping_1m WHERE node_id=:node AND target_id=:target AND ts>=:from AND ts<:to GROUP BY (ts/3600)*3600;";

/*
 * One run of the rollup covers at most this many hours, so a backlog (the first run after an
 * upgrade, or after a long stop) is worked off in short steps instead of one long stall.
 */
#define ROLLUP_CHUNK_SEC (3LL * 3600LL)

static int64_t hour_floor(int64_t t) {
    int64_t r = t % 3600LL;
    return (r < 0LL) ? t - r - 3600LL : t - r;
}

culse_err_t culse_storage_rollup_step(culse_storage_t *db, int64_t now_utc, bool *out_more) {
    if (out_more != NULL) *out_more = false;
    if (db == NULL || db->conn == NULL) return CULSE_ERR_INVAL;

    /*
     * Hour-aligned window [from, to). It resumes where the last run left off (persisted, so a
     * restart does not start over), never reaches further back than the 10-minute tier still holds,
     * and a run that reaches the current hour leaves the previous hour to be done again: minutes
     * flushed late still land in it.
     */
    bool pruning = db->prune_at != 0;
    if (pruning) now_utc = db->prune_at;
    const int64_t cur_hour = hour_floor(now_utc);
    int64_t from = hour_floor(now_utc - 30LL * 86400LL);
    if (db->rollup_from > from) from = db->rollup_from;
    if (from > cur_hour - 3600LL) from = cur_hour - 3600LL; /* a resume point ahead of the clock */
    int64_t to = from + ROLLUP_CHUNK_SEC;
    bool more = (to <= cur_hour);
    if (!more) to = cur_hour + 3600LL;
    int64_t next_from = more ? to : cur_hour - 3600LL;

    if (sqlite3_exec(db->conn, "BEGIN IMMEDIATE;", NULL, NULL, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    sqlite3_stmt *put = NULL;
    /* Finish rolling up first. Bound cleanup per event-loop turn, including
     * raw sample expiry, and never roll up the same window on a cleanup tick. */
    int remaining = 512;
    bool ok = pruning || (
              per_series_exec(db->conn, "metrics_1m", false, k_rollup_10m, from, to, NULL) &&
              per_series_exec(db->conn, "metrics_10m", false, k_rollup_1h, from, to, NULL) &&
              per_series_exec(db->conn, "ping_1m", true, k_rollup_ping, from, to, NULL));
    if (ok && !more) {
        ok = prune_tables(db, now_utc, &remaining);
        if (!remaining) more = true;
    }
    ok = ok &&
              sqlite3_prepare_v2(db->conn, "INSERT OR REPLACE INTO settings (key,value) VALUES (?,?);",
                                 -1, &put, NULL) == SQLITE_OK &&
              setting_put_i64(put, "rollup_from", next_from) &&
              (more || setting_put_i64(put, "rollup_at", now_utc));
    sqlite3_finalize(put);
    if (!ok || sqlite3_exec(db->conn, "COMMIT;", NULL, NULL, NULL) != SQLITE_OK) {
        CULSE_LOGE("storage", "rollup of %lld..%lld failed: %s", (long long)from, (long long)to,
                   sqlite3_errmsg(db->conn));
        (void)sqlite3_exec(db->conn, "ROLLBACK;", NULL, NULL, NULL);
        return CULSE_ERR_IO;
    }
    db->rollup_from = next_from;
    db->prune_at = remaining == 0 ? now_utc : 0;
    if (!more) db->rollup_at = now_utc;
    if (out_more != NULL) *out_more = more;
    return CULSE_OK;
}

culse_err_t culse_storage_rollup_and_prune(culse_storage_t *db, int64_t now_utc) {
    bool more = true;
    culse_err_t err = CULSE_OK;
    while (err == CULSE_OK && more) err = culse_storage_rollup_step(db, now_utc, &more);
    return err;
}

int64_t culse_storage_last_rollup_utc(const culse_storage_t *db) {
    return (db != NULL) ? db->rollup_at : 0;
}

culse_err_t culse_storage_read_ledger(culse_storage_t *db, const char *node_id,
                                      culse_traffic_ledger_t *out, bool *found) {
    if (db == NULL || db->conn == NULL || node_id == NULL || out == NULL || found == NULL) return CULSE_ERR_INVAL;
    *found = false;
    memset(out, 0, sizeof(*out));
    size_t n = strnlen(node_id, sizeof(out->node_id) - 1U);
    memcpy(out->node_id, node_id, n);

    const char *sql =
        "SELECT cycle_key,rx_bytes,tx_bytes,last_raw_rx,last_raw_tx,boot_id,iface_hash,alerted_pct,"
        "total_rx,total_tx "
        "FROM traffic_ledger WHERE node_id = ?;";
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    int rc = sqlite3_bind_text(st, 1, node_id, -1, SQLITE_STATIC);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    if (rc == SQLITE_ROW) {
        *found = true;
        out->cycle_key   = sqlite3_column_int64(st, 0);
        out->rx_bytes    = (uint64_t)sqlite3_column_int64(st, 1);
        out->tx_bytes    = (uint64_t)sqlite3_column_int64(st, 2);
        out->last_raw_rx = (uint64_t)sqlite3_column_int64(st, 3);
        out->last_raw_tx = (uint64_t)sqlite3_column_int64(st, 4);
        if (!col_text(st, 5, out->boot_id, sizeof(out->boot_id))) {
            sqlite3_finalize(st);
            return CULSE_ERR_IO;
        }
        out->iface_hash  = (uint64_t)sqlite3_column_int64(st, 6);
        out->alerted_pct = (uint8_t)sqlite3_column_int(st, 7);
        out->total_rx    = (uint64_t)sqlite3_column_int64(st, 8);
        out->total_tx    = (uint64_t)sqlite3_column_int64(st, 9);
        rc = sqlite3_step(st);
    }
    int final_rc = sqlite3_finalize(st);
    return rc == SQLITE_DONE && final_rc == SQLITE_OK ? CULSE_OK : CULSE_ERR_IO;
}

culse_err_t culse_storage_query_metrics(culse_storage_t *db, const char *node_id,
                                        const char *range, int64_t now_utc,
                                        culse_hist_point_t *out_pts, size_t cap, size_t *out_cnt) {
    if (db == NULL || db->conn == NULL || node_id == NULL || range == NULL ||
        out_pts == NULL || out_cnt == NULL) {
        return CULSE_ERR_INVAL;
    }
    *out_cnt = 0U;

    int64_t span = range_span_sec(range);
    int64_t since = now_utc - span;
    size_t max_pts = (cap < 360U) ? cap : 360U;
    if (max_pts == 0U) return CULSE_OK;

    int64_t bucket = culse_storage_metric_step(range, max_pts);
    const char *sql = NULL;
    if (strcmp(range, "1h") == 0 || strcmp(range, "24h") == 0) {
        sql = "SELECT (ts/?)*? AS b,"
              " SUM(cpu*samples)/SUM(samples), MIN(cpu), MAX(cpu),"
              " SUM(mem_pct*samples)/SUM(samples), MIN(mem_pct), MAX(mem_pct),"
              " SUM(zram_pct*samples)/SUM(samples), SUM(swap_pct*samples)/SUM(samples),"
              " " NET_AVG(rx_bps) ",MAX(rx_bps)," NET_AVG(tx_bps) ",MAX(tx_bps),SUM(" NET_WEIGHT ")" CONN_MINUTES
              "FROM metrics_1m WHERE node_id=? AND ts>=? AND ts<=? GROUP BY b ORDER BY b DESC LIMIT ?;";
    } else if (strcmp(range, "1y") == 0) {
        sql = "SELECT (ts/?)*? AS b,"
              " CAST(TOTAL(cpu_avg*samples)/SUM(samples) AS INTEGER), MIN(cpu_min), MAX(cpu_max),"
              " CAST(TOTAL(mem_avg*samples)/SUM(samples) AS INTEGER), MIN(mem_min), MAX(mem_max),"
              " CAST(TOTAL(zram_avg*samples)/SUM(samples) AS INTEGER), CAST(TOTAL(swap_avg*samples)/SUM(samples) AS INTEGER),"
              " " NET_AVG(rx_avg) ",MAX(rx_max)," NET_AVG(tx_avg) ",MAX(tx_max),SUM(" NET_WEIGHT ")" CONN_ROLLUPS
              "FROM metrics_1h WHERE node_id=? AND ts>=? AND ts<=? GROUP BY b ORDER BY b DESC LIMIT ?;";
    } else {
        sql = "SELECT (ts/?)*? AS b,"
              " CAST(TOTAL(cpu_avg*samples)/SUM(samples) AS INTEGER), MIN(cpu_min), MAX(cpu_max),"
              " CAST(TOTAL(mem_avg*samples)/SUM(samples) AS INTEGER), MIN(mem_min), MAX(mem_max),"
              " CAST(TOTAL(zram_avg*samples)/SUM(samples) AS INTEGER), CAST(TOTAL(swap_avg*samples)/SUM(samples) AS INTEGER),"
              " " NET_AVG(rx_avg) ",MAX(rx_max)," NET_AVG(tx_avg) ",MAX(tx_max),SUM(" NET_WEIGHT ")" CONN_ROLLUPS
              "FROM metrics_10m WHERE node_id=? AND ts>=? AND ts<=? GROUP BY b ORDER BY b DESC LIMIT ?;";
    }

    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    sqlite3_bind_int64(st, 1, bucket);
    sqlite3_bind_int64(st, 2, bucket);
    sqlite3_bind_text(st, 3, node_id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(st, 4, since);
    sqlite3_bind_int64(st, 5, now_utc);
    sqlite3_bind_int64(st, 6, (sqlite3_int64)max_pts);

    size_t cnt = 0;
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (cnt >= max_pts) break;
        culse_hist_point_t *pt = &out_pts[cnt++];
        pt->ts       = sqlite3_column_int64(st, 0);
        pt->cpu_avg  = (uint16_t)sqlite3_column_int(st, 1);
        pt->cpu_min  = (uint16_t)sqlite3_column_int(st, 2);
        pt->cpu_max  = (uint16_t)sqlite3_column_int(st, 3);
        pt->mem_avg  = (uint8_t)sqlite3_column_int(st, 4);
        pt->mem_min  = (uint8_t)sqlite3_column_int(st, 5);
        pt->mem_max  = (uint8_t)sqlite3_column_int(st, 6);
        pt->zram_avg = (uint8_t)sqlite3_column_int(st, 7);
        pt->swap_avg = (uint8_t)sqlite3_column_int(st, 8);
        pt->rx_avg   = (uint64_t)sqlite3_column_int64(st, 9);
        pt->rx_max   = (uint64_t)sqlite3_column_int64(st, 10);
        pt->tx_avg   = (uint64_t)sqlite3_column_int64(st, 11);
        pt->tx_max   = (uint64_t)sqlite3_column_int64(st, 12);
        pt->net_missing = sqlite3_column_int64(st, 13) == 0;
        int64_t samples = sqlite3_column_int64(st, 16);
        pt->has_connections = samples > 0;
        pt->tcp_avg = samples > 0 ? (uint32_t)(sqlite3_column_int64(st,14) / samples) : 0;
        pt->udp_avg = samples > 0 ? (uint32_t)(sqlite3_column_int64(st,15) / samples) : 0;
        int col = 17;
#define READ_PERF(f) pt->perf.f = (uint64_t)sqlite3_column_int64(st, col++);
        CULSE_PERF_FIELDS(READ_PERF)
#undef READ_PERF
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;
    /* A wall-clock-aligned window can have one extra partial bin. Prefer
     * the newest bin, then expose the usual chronological order. */
    for (size_t i = 0; i < cnt/2; ++i) {
        culse_hist_point_t tmp = out_pts[i];
        out_pts[i] = out_pts[cnt-1-i];
        out_pts[cnt-1-i] = tmp;
    }
    *out_cnt = cnt;
    return CULSE_OK;
}

culse_err_t culse_storage_query_ping(culse_storage_t *db, const char *node_id,
                                     const char *range, int64_t now_utc,
                                     culse_ping_point_t *out_pts, size_t cap, size_t *out_cnt) {
    if (db == NULL || db->conn == NULL || node_id == NULL || range == NULL ||
        out_pts == NULL || out_cnt == NULL) {
        return CULSE_ERR_INVAL;
    }
    *out_cnt = 0U;

    int64_t span = range_span_sec(range);
    int64_t since = now_utc - span;
    int64_t bucket = span / 120LL;
    if (bucket < 60LL) bucket = 60LL;

    bool use_1m = (strcmp(range, "1h") == 0 || strcmp(range, "24h") == 0);
    /* Ignore retired targets outside the requested window. Prefer recent ids
     * when reading databases with more historical targets than our result cap. */
    const char *tid_sql = use_1m
        ? "SELECT target_id FROM ping_1m WHERE node_id=? AND ts BETWEEN ? AND ? "
          "GROUP BY target_id ORDER BY MAX(ts) DESC,target_id LIMIT ?;"
        : "SELECT target_id FROM ping_1h WHERE node_id=? AND ts BETWEEN ? AND ? "
          "GROUP BY target_id ORDER BY MAX(ts) DESC,target_id LIMIT ?;";

    uint16_t tids[32];
    size_t tid_cnt = 0;
    sqlite3_stmt *tst = NULL;
    if (sqlite3_prepare_v2(db->conn, tid_sql, -1, &tst, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    sqlite3_bind_text(tst, 1, node_id, -1, SQLITE_STATIC);
    sqlite3_bind_int64(tst, 2, since);
    sqlite3_bind_int64(tst, 3, now_utc);
    sqlite3_bind_int(tst, 4, (int)(sizeof(tids) / sizeof(tids[0])));
    int rc;
    while ((rc = sqlite3_step(tst)) == SQLITE_ROW) {
        if (tid_cnt >= sizeof(tids) / sizeof(tids[0])) break;
        tids[tid_cnt++] = (uint16_t)sqlite3_column_int(tst, 0);
    }
    sqlite3_finalize(tst);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;
    if (tid_cnt == 0U) return CULSE_OK;

    /* Per-target PK range seek on WITHOUT ROWID (node_id, target_id, ts): avoids scanning 7d of rows. */
    const char *sql = use_1m
        /* Minutes carry their probe counts: a bucket in which nothing answered reports rtt 0 and loss 1000 */
        ? "SELECT (ts/?)*? AS b,"
          " COALESCE(SUM(rtt_sum)/NULLIF(SUM(answered),0),0), COALESCE(MIN(rtt_lo),0), COALESCE(MAX(rtt_hi),0),"
          " ((SUM(sent)-SUM(answered))*1000)/SUM(sent) "
          "FROM ping_1m WHERE node_id=? AND target_id=? AND ts>=? AND ts<=? GROUP BY b ORDER BY b ASC LIMIT ?;"
        /*
         * Hours are weighed by their probes: latency by the probes that answered, loss by all of
         * them. An hour that lost every probe stores rtt 0, which must not pull the mean or the
         * low bound down to zero.
         */
        : "SELECT (ts/?)*? AS b,"
          " COALESCE(SUM(rtt_avg*samples*(1000-loss_permille))/NULLIF(SUM(samples*(1000-loss_permille)),0),0),"
          " COALESCE(MIN(CASE WHEN loss_permille<1000 THEN rtt_min END),0), MAX(rtt_max),"
          " COALESCE(SUM(loss_permille*samples)/NULLIF(SUM(samples),0),0) "
          "FROM ping_1h WHERE node_id=? AND target_id=? AND ts>=? AND ts<=? GROUP BY b ORDER BY b ASC LIMIT ?;";

    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return CULSE_ERR_IO;

    size_t cnt = 0;
    for (size_t i = 0; i < tid_cnt && cnt < cap; i++) {
        size_t rem_targets = tid_cnt - i;
        size_t fair = (cap - cnt + rem_targets - 1U) / rem_targets;
        if (fair == 0U) fair = 1U;
        sqlite3_bind_int64(st, 1, bucket);
        sqlite3_bind_int64(st, 2, bucket);
        sqlite3_bind_text(st, 3, node_id, -1, SQLITE_STATIC);
        sqlite3_bind_int(st, 4, (int)tids[i]);
        sqlite3_bind_int64(st, 5, since);
        sqlite3_bind_int64(st, 6, now_utc);
        sqlite3_bind_int64(st, 7, (sqlite3_int64)fair);
        while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
            if (cnt >= cap) break;
            culse_ping_point_t *pt = &out_pts[cnt++];
            pt->ts            = sqlite3_column_int64(st, 0);
            pt->target_id     = tids[i];
            pt->rtt_avg_us    = (uint32_t)sqlite3_column_int64(st, 1);
            pt->rtt_min_us    = (uint32_t)sqlite3_column_int64(st, 2);
            pt->rtt_max_us    = (uint32_t)sqlite3_column_int64(st, 3);
            pt->loss_permille = (uint16_t)sqlite3_column_int(st, 4);
        }
        if (rc != SQLITE_DONE) break;
        sqlite3_reset(st);
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return CULSE_ERR_IO;
    *out_cnt = cnt;
    return CULSE_OK;
}

culse_err_t culse_storage_load_recent_pings(culse_storage_t *db, const char *node_id,
                                            uint16_t target_id, size_t limit,
                                            culse_ping_hist_fn fn, void *ud) {
    if (db == NULL || db->conn == NULL || node_id == NULL || node_id[0] == '\0' || fn == NULL) {
        return CULSE_ERR_INVAL;
    }
    if (limit == 0U) return CULSE_OK;

    static const char *const sql =
        "SELECT ts, rtt_us, ok, lost FROM ("
        "  SELECT ts, rtt_us, ok, sent>answered AS lost FROM ping_1m "
        "  WHERE node_id=? AND target_id=? "
        "  ORDER BY ts DESC LIMIT ?"
        ") ORDER BY ts ASC;";

    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    sqlite3_bind_text(st, 1, node_id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int(st, 2, (int)target_id);
    sqlite3_bind_int64(st, 3, (sqlite3_int64)limit);

    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        int64_t ts_min = sqlite3_column_int64(st, 0);
        uint32_t rtt_us = (uint32_t)sqlite3_column_int64(st, 1);
        uint8_t ok = (sqlite3_column_int(st, 2) != 0) ? 1U : 0U;
        fn(node_id, target_id, ts_min, rtt_us, ok, sqlite3_column_int(st, 3) != 0, ud);
    }
    sqlite3_finalize(st);
    return rc == SQLITE_DONE ? CULSE_OK : CULSE_ERR_IO;
}

static culse_err_t backup_run(sqlite3 *conn, const char *dest, culse_backup_job_t *job);

culse_err_t culse_storage_backup(culse_storage_t *db, const char *dest_path) {
    if (db == NULL || db->conn == NULL || dest_path == NULL || dest_path[0] == '\0') {
        return CULSE_ERR_INVAL;
    }
    /* The copy carries everything the live file does, so it starts out just as private (VACUUM INTO accepts an empty file) */
    int bfd = open(dest_path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (bfd < 0) return CULSE_ERR_IO;
    culse_err_t status = close(bfd) == 0 ? backup_run(db->conn, dest_path, NULL) : CULSE_ERR_IO;
    if (status != CULSE_OK) (void)unlink(dest_path);
    return status;
}

uint64_t culse_storage_disk_bytes(const culse_storage_t *db) {
    if (db == NULL || db->db_path[0] == '\0') return 0ULL;
    uint64_t total = 0;
    struct stat st;
    if (stat(db->db_path, &st) == 0) total += (uint64_t)st.st_size;
    char wal[280];
    (void)snprintf(wal, sizeof(wal), "%s-wal", db->db_path);
    if (stat(wal, &st) == 0) total += (uint64_t)st.st_size;
    return total;
}

culse_err_t culse_storage_last_seen_save(culse_storage_t *db, const culse_node_seen_t *rows, size_t n) {
    if (db == NULL || db->conn == NULL || (rows == NULL && n > 0U)) return CULSE_ERR_INVAL;
    if (n == 0U) return CULSE_OK;
    if (sqlite3_exec(db->conn, "BEGIN IMMEDIATE;", NULL, NULL, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    sqlite3_stmt *st = NULL;
    bool ok = sqlite3_prepare_v2(db->conn, "UPDATE nodes SET last_seen=?2,online_since=?3,online_boot=?4 WHERE id=?1;", -1, &st, NULL) == SQLITE_OK;
    for (size_t i = 0; ok && i < n; i++) {
        sqlite3_reset(st);
        sqlite3_bind_text(st, 1, rows[i].node_id, -1, SQLITE_TRANSIENT);
        ok = sqlite3_bind_int64(st, 2, rows[i].last_seen) == SQLITE_OK &&
             sqlite3_bind_int64(st, 3, rows[i].online_since) == SQLITE_OK &&
             sqlite3_bind_text(st, 4, rows[i].online_boot, -1, SQLITE_TRANSIENT) == SQLITE_OK &&
             sqlite3_step(st) == SQLITE_DONE;
    }
    sqlite3_finalize(st);
    if (!ok || sqlite3_exec(db->conn, "COMMIT;", NULL, NULL, NULL) != SQLITE_OK) {
        CULSE_LOGE("storage", "saving last-seen times failed: %s", sqlite3_errmsg(db->conn));
        (void)sqlite3_exec(db->conn, "ROLLBACK;", NULL, NULL, NULL);
        return CULSE_ERR_IO;
    }
    return CULSE_OK;
}

culse_err_t culse_storage_last_seen_each(culse_storage_t *db, culse_last_seen_fn fn, void *ud) {
    if (db == NULL || db->conn == NULL || fn == NULL) return CULSE_ERR_INVAL;
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db->conn, "SELECT id,last_seen,online_since,online_boot FROM nodes WHERE last_seen>0 ORDER BY rowid;",
                           -1, &st, NULL) != SQLITE_OK) {
        return CULSE_ERR_IO;
    }
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        culse_node_seen_t row = {0};
        if (!col_text(st, 0, row.node_id, sizeof(row.node_id)) ||
            !col_text(st, 3, row.online_boot, sizeof(row.online_boot))) break;
        row.last_seen = sqlite3_column_int64(st, 1);
        row.online_since = sqlite3_column_int64(st, 2);
        fn(&row, ud);
    }
    sqlite3_finalize(st);
    return rc == SQLITE_DONE ? CULSE_OK : CULSE_ERR_IO;
}

/*
 * Backups in a worker thread. The worker opens a connection of its own, so the loop keeps serving
 * while VACUUM INTO copies the database; WAL lets it read a consistent snapshot while the hub writes.
 * The loop retains cancelled jobs until done. Only shutdown joins the worker.
 * An early release transfers cleanup to the worker without blocking the caller.
 */
struct culse_backup_job {
    pthread_mutex_t lock;
    pthread_t       worker;
    bool            threaded;
    bool            released;
    bool            done;
    atomic_bool     cancelled;
    culse_err_t     result;
    sqlite3        *conn;      /* active source or copy, protected against close by lock */
    char            db_path[256];
    char            dest[320];
};

static atomic_uint g_backup_delay_ms;

void culse_storage_set_backup_delay_ms(uint32_t ms) {
    atomic_store(&g_backup_delay_ms, ms);
}

static void backup_job_free(culse_backup_job_t *job) {
    (void)unlink(job->dest);
    pthread_mutex_destroy(&job->lock);
    free(job);
}

static int backup_cancelled(void *arg) {
    culse_backup_job_t *job = arg;
    return job && atomic_load(&job->cancelled);
}

/* An interrupt between statements has no effect on the next statement.
 * Keep the cancellation flag visible to both SQLite progress handlers. */
static bool backup_connection(culse_backup_job_t *job, sqlite3 *conn) {
    if (!job) return true; /* synchronous export on the caller's connection */
    if (conn) sqlite3_progress_handler(conn, 4096, backup_cancelled, job);
    pthread_mutex_lock(&job->lock);
    job->conn = conn;
    bool active = !backup_cancelled(job);
    pthread_mutex_unlock(&job->lock);
    return active;
}

/* Check the completed copy, never the writer. integrity_check does not cover
 * foreign keys, so require a separate empty result for those. */
static bool verify_backup(const char *dest, culse_backup_job_t *job) {
    if (backup_cancelled(job)) return false;
    sqlite3 *copy = NULL;
    sqlite3_stmt *st = NULL;
    bool ok = sqlite3_open_v2(dest, &copy, SQLITE_OPEN_READONLY, NULL) == SQLITE_OK &&
        backup_connection(job, copy) &&
        sqlite3_prepare_v2(copy, "PRAGMA user_version", -1, &st, NULL) == SQLITE_OK &&
        sqlite3_step(st) == SQLITE_ROW && sqlite3_column_int(st, 0) == CULSE_STORAGE_SCHEMA_VERSION;
    sqlite3_finalize(st);
    st = NULL;
    ok = ok && !backup_cancelled(job) && sqlite3_prepare_v2(copy, "PRAGMA integrity_check(1)", -1, &st, NULL) == SQLITE_OK &&
         sqlite3_step(st) == SQLITE_ROW && sqlite3_column_text(st, 0) &&
         !strcmp((const char *)sqlite3_column_text(st, 0), "ok") && sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    st = NULL;
    ok = ok && !backup_cancelled(job) && sqlite3_prepare_v2(copy, "PRAGMA foreign_key_check", -1, &st, NULL) == SQLITE_OK &&
         sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    (void)backup_connection(job, NULL);
    sqlite3_close(copy);
    return ok;
}

static culse_err_t backup_run(sqlite3 *conn, const char *dest, culse_backup_job_t *job) {
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(conn, "VACUUM INTO ?;", -1, &st, NULL) != SQLITE_OK) return CULSE_ERR_IO;
    int rc = sqlite3_bind_text(st, 1, dest, -1, SQLITE_TRANSIENT);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    sqlite3_finalize(st);
    return (rc == SQLITE_DONE && verify_backup(dest, job)) ? CULSE_OK : CULSE_ERR_IO;
}

static void *backup_worker(void *arg) {
    culse_backup_job_t *job = arg;
    uint32_t delay = atomic_load(&g_backup_delay_ms);
    if (delay > 0U) {
        struct timespec ts = { .tv_sec = (time_t)(delay / 1000U), .tv_nsec = (long)(delay % 1000U) * 1000000L };
        (void)nanosleep(&ts, NULL);
    }
    culse_err_t result = CULSE_ERR_IO;
    sqlite3 *conn = NULL;
    if (!backup_cancelled(job) && sqlite3_open_v2(job->db_path, &conn, SQLITE_OPEN_READWRITE, NULL) == SQLITE_OK) {
        (void)sqlite3_busy_timeout(conn, 5000);
        if (backup_connection(job, conn)) result = backup_run(conn, job->dest, job);
        (void)backup_connection(job, NULL);
    }
    if (result != CULSE_OK && !backup_cancelled(job)) {
        CULSE_LOGW("storage", "backup failed: %s", conn != NULL ? sqlite3_errmsg(conn) : "cannot open the database");
    }
    sqlite3_close(conn);
    pthread_mutex_lock(&job->lock);
    job->done = true;
    job->result = backup_cancelled(job) ? CULSE_ERR_IO : result;
    bool released = job->released;
    pthread_mutex_unlock(&job->lock);
    if (released) backup_job_free(job);
    return NULL;
}

culse_err_t culse_storage_backup_start(culse_storage_t *db, const char *dest_path, culse_backup_job_t **out_job) {
    if (out_job != NULL) *out_job = NULL;
    if (db == NULL || db->conn == NULL || dest_path == NULL || dest_path[0] == '\0' || out_job == NULL ||
        strlen(dest_path) >= sizeof(((culse_backup_job_t *)NULL)->dest)) {
        return CULSE_ERR_INVAL;
    }
    culse_backup_job_t *job = calloc(1U, sizeof(*job));
    if (job == NULL) return CULSE_ERR_NOMEM;
    atomic_init(&job->cancelled, false);
    if (pthread_mutex_init(&job->lock, NULL) != 0) {
        free(job);
        return CULSE_ERR_NOMEM;
    }
    memcpy(job->db_path, db->db_path, sizeof(job->db_path));
    memcpy(job->dest, dest_path, strlen(dest_path) + 1U);
    /* The copy carries everything the live file does, so it starts out just as private (VACUUM INTO accepts an empty file) */
    int bfd = open(dest_path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (bfd < 0 || close(bfd) != 0) {
        if (bfd >= 0) (void)unlink(dest_path);
        pthread_mutex_destroy(&job->lock);
        free(job);
        return CULSE_ERR_IO;
    }

    /* An in-memory or URI database cannot be opened a second time: it is copied right here */
    bool on_disk = (db->db_path[0] != ':' && strncmp(db->db_path, "file:", 5U) != 0);
    if (!on_disk || sqlite3_threadsafe() == 0) {
        job->result = backup_run(db->conn, dest_path, NULL);
        job->done = true;
        *out_job = job;
        return CULSE_OK;
    }

    pthread_attr_t attr;
    if (pthread_attr_init(&attr) == 0) {
        (void)pthread_attr_setstacksize(&attr, 512U * 1024U);
        job->threaded = pthread_create(&job->worker, &attr, backup_worker, job) == 0;
        (void)pthread_attr_destroy(&attr);
    }
    if (!job->threaded) {
        backup_job_free(job);
        return CULSE_ERR_IO;
    }
    *out_job = job;
    return CULSE_OK;
}

bool culse_storage_backup_poll(culse_backup_job_t *job, culse_err_t *out_result) {
    if (job == NULL) return false;
    pthread_mutex_lock(&job->lock);
    bool done = job->done;
    if (done && out_result != NULL) *out_result = job->result;
    pthread_mutex_unlock(&job->lock);
    return done;
}

const char *culse_storage_backup_path(const culse_backup_job_t *job) {
    return (job != NULL) ? job->dest : "";
}

void culse_storage_backup_cancel(culse_backup_job_t *job) {
    if (job == NULL) return;
    pthread_mutex_lock(&job->lock);
    if (!atomic_exchange(&job->cancelled, true) && job->conn) sqlite3_interrupt(job->conn);
    pthread_mutex_unlock(&job->lock);
}

void culse_storage_backup_release(culse_backup_job_t *job) {
    if (job == NULL) return;
    culse_storage_backup_cancel(job);
    if (job->threaded) (void)pthread_detach(job->worker);
    /* Publish release under the same lock as done, so a successful poll
     * always leaves the caller responsible for unlinking the file. */
    pthread_mutex_lock(&job->lock);
    job->released = true;
    bool done = job->done;
    pthread_mutex_unlock(&job->lock);
    if (done) backup_job_free(job);
}

void culse_storage_backup_shutdown(culse_backup_job_t *job) {
    if (job == NULL) return;
    culse_storage_backup_cancel(job);
    if (job->threaded) (void)pthread_join(job->worker, NULL);
    backup_job_free(job);
}

bool culse_storage_period_bytes(culse_storage_t *db, const char *node_id, int64_t start,
                                int64_t end, culse_period_bytes_t *out) {
    if (db == NULL || db->conn == NULL || node_id == NULL || out == NULL || start >= end) return false;
    sqlite3_stmt *st = NULL;
    /* A missing interface may leave no row in traffic_1h at all. Preserve
     * the gap even then, without treating a marker as an observed hour. */
    const char *sql = "SELECT rx,tx,0 FROM traffic_1h WHERE node_id=?1 AND ts>=?2 AND ts<?3"
                      " UNION ALL SELECT 0,0,1 WHERE EXISTS"
                      "(SELECT 1 FROM traffic_gaps WHERE node=?1 AND ts>=?2 AND ts<?3)";
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return false;
    culse_period_bytes_t sum = {0};
    int rc = sqlite3_bind_text(st, 1, node_id, -1, SQLITE_STATIC);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 2, start);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 3, end);
    if (rc == SQLITE_OK) {
        while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
            if (sqlite3_column_int(st, 2)) { sum.partial = true; continue; }
            int64_t rx = sqlite3_column_int64(st, 0), tx = sqlite3_column_int64(st, 1);
            if (rx < 0 || tx < 0 || sum.hours == UINT32_MAX) break;
            sum.rx = counter_add(sum.rx, (uint64_t)rx);
            sum.tx = counter_add(sum.tx, (uint64_t)tx);
            sum.hours++;
        }
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return false;
    *out = sum;
    return true;
}

bool culse_storage_report_cursor(culse_storage_t *db, const char *key, int64_t *cursor, bool write) {
    if (db == NULL || db->conn == NULL || key == NULL || cursor == NULL) return false;
    sqlite3_stmt *st = NULL;
    const char *sql = write ? "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?);"
                            : "SELECT value FROM settings WHERE key=?;";
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return false;
    int rc = sqlite3_bind_text(st, 1, key, -1, SQLITE_STATIC);
    if (rc == SQLITE_OK && write) rc = sqlite3_bind_int64(st, 2, *cursor);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    int64_t value = 0;
    if (!write && rc == SQLITE_ROW) {
        value = sqlite3_column_int64(st, 0);
        rc = sqlite3_step(st);
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) return false;
    if (!write) *cursor = value;
    return true;
}

bool culse_storage_events_prune(culse_storage_t *db, int64_t now) {
    if (!db || !db->conn) return false;
    sqlite3_stmt *st = NULL;
    const char *sql = "DELETE FROM alert_events WHERE ts < ? OR id <= "
                      "(SELECT id FROM alert_events ORDER BY id DESC LIMIT 1 OFFSET ?);";
    bool ok = sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) == SQLITE_OK &&
              sqlite3_bind_int64(st, 1, now - CULSE_EVENT_RETENTION) == SQLITE_OK &&
              sqlite3_bind_int(st, 2, (int)CULSE_EVENT_LIMIT) == SQLITE_OK &&
              sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    return ok;
}

bool culse_storage_events_start(culse_storage_t *db, int64_t now) {
    if (!culse_storage_events_prune(db, now)) return false;
    /* An unobserved response cannot be assumed to be a success or a failure. */
    sqlite3_stmt *st = NULL;
    bool ok = sqlite3_prepare_v2(db->conn, "UPDATE alert_events SET state=? WHERE state=?;",
                                 -1, &st, NULL) == SQLITE_OK &&
              sqlite3_bind_int(st, 1, CULSE_EVENT_INTERRUPTED) == SQLITE_OK &&
              sqlite3_bind_int(st, 2, CULSE_EVENT_QUEUED) == SQLITE_OK &&
              sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    return ok;
}

int64_t culse_storage_event_add(culse_storage_t *db, const culse_event_t *event) {
    if (!db || !db->conn || !event) return 0;
    sqlite3_stmt *st = NULL;
    const char *sql = "INSERT INTO alert_events(ts,node,kind,detail,channel,state,duration) "
                      "VALUES(?,?,?,?,?,?,?);";
    bool ok = sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) == SQLITE_OK &&
              sqlite3_bind_int64(st, 1, event->ts) == SQLITE_OK &&
              sqlite3_bind_text(st, 2, event->node, -1, SQLITE_STATIC) == SQLITE_OK &&
              sqlite3_bind_text(st, 3, event->kind, -1, SQLITE_STATIC) == SQLITE_OK &&
              sqlite3_bind_text(st, 4, event->detail, -1, SQLITE_STATIC) == SQLITE_OK &&
              sqlite3_bind_int(st, 5, event->channel) == SQLITE_OK &&
              sqlite3_bind_int(st, 6, event->state) == SQLITE_OK &&
              sqlite3_bind_int64(st, 7, event->duration) == SQLITE_OK &&
              sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    if (!ok) return 0;
    int64_t id = sqlite3_last_insert_rowid(db->conn);
    if (!culse_storage_events_prune(db, event->ts)) CULSE_LOGW("storage", "alert history pruning deferred");
    return id;
}

bool culse_storage_event_finish(culse_storage_t *db, int64_t id, int state, int code) {
    if (!db || !db->conn || id <= 0) return false;
    sqlite3_stmt *st = NULL;
    bool ok = sqlite3_prepare_v2(db->conn, "UPDATE alert_events SET state=?, http_code=? WHERE id=?;",
                                 -1, &st, NULL) == SQLITE_OK &&
              sqlite3_bind_int(st, 1, state) == SQLITE_OK &&
              sqlite3_bind_int(st, 2, code) == SQLITE_OK &&
              sqlite3_bind_int64(st, 3, id) == SQLITE_OK &&
              sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    return ok;
}

bool culse_storage_events_each(culse_storage_t *db, int64_t now, culse_event_fn fn, void *ud) {
    if (!db || !db->conn || !fn) return false;
    sqlite3_stmt *st = NULL;
    const char *sql = "SELECT id,ts,node,kind,detail,channel,state,http_code,duration FROM alert_events "
                      "WHERE ts>=? ORDER BY id DESC LIMIT ?;";
    bool ok = sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) == SQLITE_OK &&
              sqlite3_bind_int64(st, 1, now - CULSE_EVENT_RETENTION) == SQLITE_OK &&
              sqlite3_bind_int(st, 2, (int)CULSE_EVENT_LIMIT) == SQLITE_OK;
    int rc = SQLITE_ERROR;
    while (ok && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        culse_event_t e = { .id = sqlite3_column_int64(st, 0), .ts = sqlite3_column_int64(st, 1),
            .channel = sqlite3_column_int(st, 5), .state = sqlite3_column_int(st, 6),
            .http_code = sqlite3_column_int(st, 7), .duration = sqlite3_column_int64(st, 8) };
        const char *node = (const char *)sqlite3_column_text(st, 2);
        const char *kind = (const char *)sqlite3_column_text(st, 3);
        const char *detail = (const char *)sqlite3_column_text(st, 4);
        if (!node || !kind || !detail) { ok = false; break; }
        culse_strlcpy(e.node, sizeof(e.node), node);
        culse_strlcpy(e.kind, sizeof(e.kind), kind);
        culse_strlcpy(e.detail, sizeof(e.detail), detail);
        ok = fn(&e, ud);
    }
    sqlite3_finalize(st);
    return ok && rc == SQLITE_DONE;
}

bool culse_storage_outages_each(culse_storage_t *db, culse_outage_fn fn, void *ud) {
    if (!db || !db->conn || !fn) return false;
    sqlite3_stmt *st = NULL;
    const char *sql = "SELECT node,channel,since,target FROM active_outages;";
    if (sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) != SQLITE_OK) return false;
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        const char *node = (const char *)sqlite3_column_text(st, 0);
        int channel = sqlite3_column_int(st, 1);
        int64_t since = sqlite3_column_int64(st, 2);
        const void *tag = sqlite3_column_blob(st, 3);
        if (!node || channel < 0 || channel > 1 || since <= 0 || !tag ||
            sqlite3_column_bytes(st, 3) != CULSE_HASH_BYTES) break;
        fn(node, channel, since, tag, ud);
    }
    sqlite3_finalize(st);
    return rc == SQLITE_DONE;
}

bool culse_storage_outage_set(culse_storage_t *db, const char *node, int channel,
                              int64_t since, const uint8_t *target) {
    if (!db || !db->conn || !node || channel < 0 || channel > 1) return false;
    sqlite3_stmt *st = NULL;
    const char *sql = target ? "INSERT OR REPLACE INTO active_outages(node,channel,since,target) VALUES(?,?,?,?);"
                             : "DELETE FROM active_outages WHERE node=? AND channel=?;";
    bool ok = sqlite3_prepare_v2(db->conn, sql, -1, &st, NULL) == SQLITE_OK &&
              sqlite3_bind_text(st, 1, node, -1, SQLITE_STATIC) == SQLITE_OK &&
              sqlite3_bind_int(st, 2, channel) == SQLITE_OK &&
              (!target || (sqlite3_bind_int64(st, 3, since) == SQLITE_OK &&
                            sqlite3_bind_blob(st, 4, target, CULSE_HASH_BYTES, SQLITE_STATIC) == SQLITE_OK)) &&
              sqlite3_step(st) == SQLITE_DONE;
    sqlite3_finalize(st);
    return ok;
}

#else /* !CULSE_HAVE_SQLITE3 */

bool culse_storage_events_start(culse_storage_t *db, int64_t now) { (void)db; (void)now; return false; }
bool culse_storage_events_prune(culse_storage_t *db, int64_t now) { (void)db; (void)now; return false; }
int64_t culse_storage_event_add(culse_storage_t *db, const culse_event_t *e) { (void)db; (void)e; return 0; }
bool culse_storage_event_finish(culse_storage_t *db, int64_t id, int state, int code) {
    (void)db; (void)id; (void)state; (void)code; return false;
}
bool culse_storage_events_each(culse_storage_t *db, int64_t now, culse_event_fn fn, void *ud) {
    (void)db; (void)now; (void)fn; (void)ud; return false;
}
bool culse_storage_outages_each(culse_storage_t *db, culse_outage_fn fn, void *ud) {
    (void)db; (void)fn; (void)ud; return false;
}
bool culse_storage_outage_set(culse_storage_t *db, const char *node, int channel,
                              int64_t since, const uint8_t *target) {
    (void)db; (void)node; (void)channel; (void)since; (void)target; return false;
}


bool culse_storage_period_bytes(culse_storage_t *db, const char *id, int64_t start,
                                int64_t end, culse_period_bytes_t *out) {
    (void)db; (void)id; (void)start; (void)end; (void)out; return false;
}
bool culse_storage_report_cursor(culse_storage_t *db, const char *key, int64_t *cursor, bool write) {
    (void)db; (void)key; (void)cursor; (void)write; return false;
}

culse_err_t culse_storage_open(const char *db_path, culse_storage_t **out_db) {
    (void)db_path; (void)out_db; return CULSE_ERR_UNSUPPORTED;
}
void culse_storage_close(culse_storage_t *db) { free(db); }
culse_err_t culse_storage_config_load(culse_storage_t *db, culse_config_t *cfg) {
    (void)db; (void)cfg; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_settings_save(culse_storage_t *db, const culse_config_t *cfg) {
    (void)db; (void)cfg; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_pings_save(culse_storage_t *db, const culse_config_t *cfg) {
    (void)db; (void)cfg; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_node_save(culse_storage_t *db, const culse_node_cfg_t *node,
                                    const uint8_t *token_hash) {
    (void)db; (void)node; (void)token_hash; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_nodes_save(culse_storage_t *db, const culse_node_cfg_t *nodes, size_t count) {
    (void)db; (void)nodes; (void)count; return CULSE_ERR_IO;
}
culse_err_t culse_storage_node_tokens_each(culse_storage_t *db, culse_node_token_fn fn, void *ud) {
    (void)db; (void)fn; (void)ud; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_node_delete(culse_storage_t *db, const char *node_id) {
    (void)db; (void)node_id; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_flush_batch(culse_storage_t *db,
                                      const culse_metric_row_t *m, size_t mc,
                                      const culse_ping_row_t *p, size_t pc,
                                      const culse_traffic_ledger_t *l, size_t lc) {
    (void)db; (void)m; (void)mc; (void)p; (void)pc; (void)l; (void)lc;
    return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_rollup_step(culse_storage_t *db, int64_t now, bool *out_more) {
    (void)db; (void)now;
    if (out_more != NULL) *out_more = false;
    return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_rollup_and_prune(culse_storage_t *db, int64_t now) {
    (void)db; (void)now; return CULSE_ERR_UNSUPPORTED;
}
int64_t culse_storage_last_rollup_utc(const culse_storage_t *db) { (void)db; return 0; }
culse_err_t culse_storage_read_ledger(culse_storage_t *db, const char *nid,
                                      culse_traffic_ledger_t *out, bool *found) {
    (void)db; (void)nid; (void)out; (void)found;
    return CULSE_ERR_IO;
}
culse_err_t culse_storage_query_metrics(culse_storage_t *db, const char *nid, const char *r,
                                        int64_t now, culse_hist_point_t *o, size_t c, size_t *oc) {
    (void)db; (void)nid; (void)r; (void)now; (void)o; (void)c; (void)oc;
    return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_query_ping(culse_storage_t *db, const char *nid, const char *r,
                                     int64_t now, culse_ping_point_t *o, size_t c, size_t *oc) {
    (void)db; (void)nid; (void)r; (void)now; (void)o; (void)c; (void)oc;
    return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_load_recent_pings(culse_storage_t *db, const char *nid,
                                            uint16_t tid, size_t lim,
                                            culse_ping_hist_fn fn, void *ud) {
    (void)db; (void)nid; (void)tid; (void)lim; (void)fn; (void)ud;
    return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_backup(culse_storage_t *db, const char *dest) {
    (void)db; (void)dest; return CULSE_ERR_UNSUPPORTED;
}
uint64_t culse_storage_disk_bytes(const culse_storage_t *db) { (void)db; return 0ULL; }
culse_err_t culse_storage_last_seen_save(culse_storage_t *db, const culse_node_seen_t *rows, size_t n) {
    (void)db; (void)rows; (void)n; return CULSE_ERR_UNSUPPORTED;
}
culse_err_t culse_storage_last_seen_each(culse_storage_t *db, culse_last_seen_fn fn, void *ud) {
    (void)db; (void)fn; (void)ud; return CULSE_ERR_UNSUPPORTED;
}
void culse_storage_set_backup_delay_ms(uint32_t ms) { (void)ms; }
culse_err_t culse_storage_backup_start(culse_storage_t *db, const char *dest_path, culse_backup_job_t **out_job) {
    (void)db; (void)dest_path;
    if (out_job != NULL) *out_job = NULL;
    return CULSE_ERR_UNSUPPORTED;
}
bool culse_storage_backup_poll(culse_backup_job_t *job, culse_err_t *out_result) {
    (void)job; (void)out_result; return false;
}
const char *culse_storage_backup_path(const culse_backup_job_t *job) { (void)job; return ""; }
void culse_storage_backup_cancel(culse_backup_job_t *job) { (void)job; }
void culse_storage_backup_release(culse_backup_job_t *job) { (void)job; }
void culse_storage_backup_shutdown(culse_backup_job_t *job) { (void)job; }

#endif

culse_err_t culse_storage_reschedule_node(culse_storage_t *db, const culse_node_cfg_t *node,
                                          uint8_t old_day, int64_t now_utc, culse_traffic_ledger_t *ledger) {
    if (!node || !ledger || !node->id[0] || strcmp(node->id, ledger->node_id) != 0) return CULSE_ERR_INVAL;
    const int64_t before = compute_cycle_key(now_utc, old_day);
    const int64_t after = compute_cycle_key(now_utc, node->reset_day);
    if (!before || !after) return CULSE_ERR_INVAL;

    /* The unflushed counters and their hourly deltas still belong to the next batch.
     * Change only the cycle label, keeping stale or future (clock skew) ledgers untouched. */
    if (db) {
#if CULSE_HAVE_SQLITE3
        if (!db->conn || !cfg_txn_begin(db->conn)) return CULSE_ERR_IO;
        bool ok = write_node(db->conn, node, NULL);
        if (ok && before != after) {
            sqlite3_stmt *stmt = NULL;
            ok = sqlite3_prepare_v2(db->conn,
                "UPDATE traffic_ledger SET cycle_key=? WHERE node_id=? AND cycle_key=?;",
                -1, &stmt, NULL) == SQLITE_OK &&
                sqlite3_bind_int64(stmt, 1, after) == SQLITE_OK &&
                sqlite3_bind_text(stmt, 2, node->id, -1, SQLITE_STATIC) == SQLITE_OK &&
                sqlite3_bind_int64(stmt, 3, before) == SQLITE_OK &&
                sqlite3_step(stmt) == SQLITE_DONE;
            sqlite3_finalize(stmt);
        }
        if (cfg_txn_end(db->conn, ok) != CULSE_OK) return CULSE_ERR_IO;
#else
        return CULSE_ERR_UNSUPPORTED;
#endif
    }
    if (ledger->cycle_key == before) ledger->cycle_key = after;
    return CULSE_OK;
}
