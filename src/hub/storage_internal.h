#ifndef CULSE_STORAGE_INTERNAL_H
#define CULSE_STORAGE_INTERNAL_H
#include "culse/storage.h"
/* Offset within minute, interval in seconds, RTT in microseconds (big endian).
 * Missing replies use UINT32_MAX. Never keep a truncated minute as exact. */
#define QUALITY_BYTES 7
#define QUALITY_PER_MIN 16
#if CULSE_HAVE_SQLITE3
#include <sqlite3.h>
/* A window normally contributes just one upsert per node per flush. */
typedef struct {
    char node[32];
    int64_t start, stop;
    bool up;
} pending_interval_t;
bool storage_flush_intervals(culse_storage_t *db);
bool storage_prune_activity(culse_storage_t *db, int64_t now, int *remaining);
#endif

struct culse_storage {
    char db_path[256];
#if CULSE_HAVE_SQLITE3
    sqlite3      *conn;
    pending_interval_t intervals[CULSE_MAX_NODES * 8];
    size_t interval_count;
    bool interval_overflow;
    sqlite3_stmt *stmt_ins_metric;
    sqlite3_stmt *stmt_add_bytes;
    sqlite3_stmt *stmt_ins_ping;
    sqlite3_stmt *stmt_ins_ledger;
    int64_t       prune_at;     /* keep a stable boundary while draining an old backlog */
    int64_t       rollup_from;  /* where the next rollup run starts (settings: rollup_from) */
    int64_t       rollup_at;    /* when the last complete run finished (settings: rollup_at) */
#endif
};

#endif
