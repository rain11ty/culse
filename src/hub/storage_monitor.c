#include "storage_internal.h"

#include <string.h>

#if CULSE_HAVE_SQLITE3
static sqlite3_stmt *prepare(culse_storage_t *db, const char *sql) {
    sqlite3_stmt *s = NULL;
    return db && db->conn && sqlite3_prepare_v2(db->conn, sql, -1, &s, NULL) == SQLITE_OK ? s : NULL;
}

static bool finish(sqlite3_stmt *s) {
    bool ok = sqlite3_step(s) == SQLITE_DONE;
    sqlite3_finalize(s);
    return ok;
}

bool culse_storage_interval(culse_storage_t *db, const char *node, int64_t start, int64_t stop, bool up) {
    if (!db || !node || !*node || strlen(node) >= sizeof(db->intervals[0].node)) return false;
    if (stop <= start) return true;
    size_t owned = 0;
    for (size_t i = db->interval_count; i-- > 0;) {
        pending_interval_t *r = &db->intervals[i];
        if (strcmp(r->node, node)) continue;
        if (r->start == start) {
            if (r->up != up) return false;
            if (stop > r->stop) r->stop = stop;
            return true;
        }
        ++owned;
    }
    /* Preserve earlier data on extended storage failures. A flapping
     * node cannot consume more than 32 pending transitions. */
    if (owned >= 32 || db->interval_count == sizeof(db->intervals)/sizeof(db->intervals[0])) {
        if (!db->interval_overflow) CULSE_LOGW("storage", "availability buffer full, coverage may be partial");
        db->interval_overflow = true;
        return false;
    }
    pending_interval_t *r = &db->intervals[db->interval_count++];
    culse_strlcpy(r->node, sizeof(r->node), node);
    r->start = start;
    r->stop = stop;
    r->up = up;
    return true;
}

bool storage_flush_intervals(culse_storage_t *db) {
    if (!db->interval_count) return true;
    sqlite3_stmt *s = prepare(db, "INSERT INTO availability VALUES(?,?,?,?)"
        " ON CONFLICT(node,start) DO UPDATE SET stop=max(stop,excluded.stop) WHERE online=excluded.online");
    if (!s) return false;
    bool ok = true;
    for (size_t i = 0; i < db->interval_count && ok; ++i) {
        const pending_interval_t *r = &db->intervals[i];
        sqlite3_reset(s);
        ok = sqlite3_bind_text(s, 1, r->node, -1, SQLITE_STATIC) == SQLITE_OK &&
             sqlite3_bind_int64(s, 2, r->start) == SQLITE_OK &&
             sqlite3_bind_int64(s, 3, r->stop) == SQLITE_OK &&
             sqlite3_bind_int(s, 4, r->up) == SQLITE_OK && sqlite3_step(s) == SQLITE_DONE;
    }
    sqlite3_finalize(s);
    return ok;
}

static void add_interval(culse_uptime_bucket_t *b, size_t count, int64_t *cursor,
                         int64_t start, int64_t stop, bool up) {
    if (stop <= *cursor || stop <= start) return;
    for (size_t i = 0; i < count && b[i].start < stop; ++i) {
        int64_t left = b[i].start > start ? b[i].start : start;
        int64_t right = b[i].stop < stop ? b[i].stop : stop;
        if (left < *cursor) left = *cursor;
        if (right <= left) continue;
        if (up) b[i].up += right-left;
        else {
            b[i].down += right-left;
            if (start >= b[i].start && start >= *cursor) ++b[i].incidents;
            if (start < b[i].start) b[i].continued = true;
        }
    }
    *cursor = stop;
}

bool culse_storage_buckets(culse_storage_t *db, const char *node, culse_uptime_bucket_t *b, size_t count) {
    if (!count || !b) return false;
    sqlite3_stmt *s = prepare(db, "SELECT start,stop,online FROM availability "
                                 "WHERE node=? AND stop>? AND start<? ORDER BY start");
    if (!s) return false;
    sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
    sqlite3_bind_int64(s, 2, b[0].start);
    sqlite3_bind_int64(s, 3, b[count-1].stop);
    int rc;
    int64_t cursor = b[0].start;
    while ((rc = sqlite3_step(s)) == SQLITE_ROW) {
        add_interval(b, count, &cursor, sqlite3_column_int64(s, 0), sqlite3_column_int64(s, 1),
                     sqlite3_column_int(s, 2) != 0);
    }
    sqlite3_finalize(s);
    if (rc != SQLITE_DONE) return false;
    /* Only count the unsaved tail of an extension of a persisted row. */
    for (size_t i = 0; i < db->interval_count; ++i) {
        const pending_interval_t *r = &db->intervals[i];
        if (!strcmp(node, r->node)) add_interval(b, count, &cursor, r->start, r->stop, r->up);
    }
    return true;
}

bool culse_storage_reboot_count(culse_storage_t *db, const char *node, int64_t start, uint32_t count) {
    sqlite3_stmt *s = prepare(db, "UPDATE node_events SET observed=?3 WHERE id=("
        "SELECT id FROM node_events WHERE node=?1 AND start=?2 AND kind='presence'"
        " AND detail='reboot' AND status=3 ORDER BY id DESC LIMIT 1)");
    if (!s) return false;
    sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
    sqlite3_bind_int64(s, 2, start);
    sqlite3_bind_int64(s, 3, count);
    return finish(s);
}

bool culse_storage_incident_rule(culse_storage_t *db, const char *node, int64_t when, const char *kind,
                                 const char *detail, const char *reason, int status,
                                 const culse_event_rule_t *rule) {
    bool end = status == 1 || status == 2;
    const char *sql = end ?
        "UPDATE node_events SET stop=max(start,?4),status=?5 WHERE node=?1 AND kind=?2 AND detail=?3 AND status=0" :
        "INSERT INTO node_events(node,kind,detail,start,status,reason,threshold,hold_sec,consecutive,icmp,"
        "observed,threshold_override,hold_override) "
        "SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13 WHERE ?5=3 OR NOT EXISTS "
        "(SELECT 1 FROM node_events WHERE node=?1 AND kind=?2 AND detail=?3 AND status=0)";
    sqlite3_stmt *s = prepare(db, sql);
    if (!s) return false;
    sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
    sqlite3_bind_text(s, 2, kind, -1, SQLITE_STATIC);
    sqlite3_bind_text(s, 3, detail, -1, SQLITE_STATIC);
    sqlite3_bind_int64(s, 4, when);
    sqlite3_bind_int(s, 5, status);
    if (!end) sqlite3_bind_text(s, 6, reason, -1, SQLITE_STATIC);
    if (rule && !end) {
        sqlite3_bind_int64(s, 7, rule->threshold);
        sqlite3_bind_int64(s, 8, rule->hold_sec);
        sqlite3_bind_int(s, 9, rule->consecutive);
        sqlite3_bind_int(s, 10, rule->icmp);
        if (rule->observed > 0) sqlite3_bind_double(s, 11, rule->observed);
        sqlite3_bind_int(s, 12, rule->threshold_override);
        sqlite3_bind_int(s, 13, rule->hold_override);
    }
    return finish(s);
}

bool culse_storage_timeline(culse_storage_t *db, const char *node, const char *kind, int64_t since,
                            int64_t before, culse_node_event_t *events, size_t cap, size_t *count) {
    if (!events || !count || !cap || cap > 100) return false;
    sqlite3_stmt *s = prepare(db, "SELECT id,start,stop,kind,detail,reason,status,threshold,hold_sec,"
        "consecutive,icmp,observed,threshold_override,hold_override FROM node_events "
        "WHERE node=?1 AND (?2='' OR kind=?2) AND (start>=?3 OR stop>=?3 OR status=0)"
        " AND (?4=0 OR id<?4) ORDER BY id DESC LIMIT ?5");
    if (!s) return false;
    sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
    sqlite3_bind_text(s, 2, kind, -1, SQLITE_STATIC);
    sqlite3_bind_int64(s, 3, since);
    sqlite3_bind_int64(s, 4, before);
    sqlite3_bind_int(s, 5, (int)cap);
    int rc;
    *count = 0;
    while ((rc = sqlite3_step(s)) == SQLITE_ROW) {
        culse_node_event_t *e = &events[(*count)++];
        e->id = sqlite3_column_int64(s, 0);
        e->start = sqlite3_column_int64(s, 1);
        e->stop = sqlite3_column_int64(s, 2);
        culse_strlcpy(e->kind, sizeof(e->kind), (const char *)sqlite3_column_text(s, 3));
        culse_strlcpy(e->detail, sizeof(e->detail), (const char *)sqlite3_column_text(s, 4));
        culse_strlcpy(e->reason, sizeof(e->reason), (const char *)sqlite3_column_text(s, 5));
        e->status = sqlite3_column_int(s, 6);
        e->rule.threshold = (uint32_t)sqlite3_column_int64(s, 7);
        e->rule.hold_sec = (uint32_t)sqlite3_column_int64(s, 8);
        e->rule.consecutive = (uint8_t)sqlite3_column_int(s, 9);
        e->rule.icmp = sqlite3_column_int(s, 10) != 0;
        e->rule.observed = sqlite3_column_double(s, 11);
        e->rule.threshold_override = sqlite3_column_int(s, 12) != 0;
        e->rule.hold_override = sqlite3_column_int(s, 13) != 0;
    }
    sqlite3_finalize(s);
    return rc == SQLITE_DONE;
}

/* A process restart is an observation gap. Never manufacture a recovery. */
bool culse_storage_monitor_start(culse_storage_t *db) {
    return db && sqlite3_exec(db->conn,
        "UPDATE node_events SET status=2,stop=coalesce((SELECT max(stop) FROM availability"
        " WHERE node=node_events.node AND stop>=node_events.start),start) WHERE status=0",
        NULL, NULL, NULL) == SQLITE_OK;
}

/* Only closed rows count against retention. Cap reboots separately so
 * a noisy boot identifier cannot displace the entire alert timeline. */
static bool trim_events(culse_storage_t *db, bool reboots) {
    const int cap = reboots ? 512 : 1024;
    /* Select the complete set of obsolete ids before deleting from this table. */
    sqlite3_stmt *del = prepare(db, reboots ?
        "DELETE FROM node_events WHERE id IN (SELECT id FROM (SELECT id,"
        "row_number() OVER (PARTITION BY node ORDER BY id DESC) AS rn FROM node_events"
        " WHERE status=3 AND detail='reboot') WHERE rn>?1)" :
        "DELETE FROM node_events WHERE id IN (SELECT id FROM (SELECT id,"
        "row_number() OVER (PARTITION BY node ORDER BY id DESC) AS rn FROM node_events"
        " WHERE status<>0) WHERE rn>?1)");
    if (!del) return false;
    sqlite3_bind_int(del, 1, cap);
    return finish(del);
}

bool culse_storage_monitor_prune(culse_storage_t *db, int64_t now) {
    const struct { const char *sql; int days; } limits[] = {
        { "DELETE FROM availability WHERE stop<?", 30 },
        { "DELETE FROM node_events WHERE status!=0 AND max(start,stop)<?", 30 },
        { "DELETE FROM traffic_gaps WHERE ts<?", 40 }, /* match traffic_1h for monthly reports */
        { "DELETE FROM renewal_log WHERE expiry < date(?,'unixepoch')", 30 }
    };
    for (size_t i = 0; i < sizeof(limits)/sizeof(limits[0]); ++i) {
        sqlite3_stmt *s = prepare(db, limits[i].sql);
        if (!s) return false;
        sqlite3_bind_int64(s, 1, now-limits[i].days*86400);
        if (!finish(s)) return false;
    }
    return trim_events(db, true) && trim_events(db, false);
}

bool culse_storage_mark_gap(culse_storage_t *db, const char *node, int64_t hour) {
    sqlite3_stmt *s = prepare(db, "INSERT OR IGNORE INTO traffic_gaps VALUES(?,?)");
    if (!s) return false;
    sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
    sqlite3_bind_int64(s, 2, hour);
    return finish(s);
}

bool culse_storage_renewal(culse_storage_t *db, const char *node, const char *expiry, unsigned days,
                           int channel, int *status, bool write) {
    sqlite3_stmt *s = prepare(db, write ? "INSERT OR REPLACE INTO renewal_log VALUES(?,?,?,?,?)" :
        "SELECT status FROM renewal_log WHERE node=? AND expiry=? AND days=? AND channel=?");
    if (!s) return false;
    sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
    sqlite3_bind_text(s, 2, expiry, -1, SQLITE_STATIC);
    sqlite3_bind_int(s, 3, (int)days);
    sqlite3_bind_int(s, 4, channel);
    if (write) {
        sqlite3_bind_int(s, 5, *status);
        return finish(s);
    }
    int rc = sqlite3_step(s);
    *status = rc == SQLITE_ROW ? sqlite3_column_int(s, 0) : 0;
    sqlite3_finalize(s);
    return rc == SQLITE_ROW || rc == SQLITE_DONE;
}

/* Short windows use the original minute counts. For long windows, historical
 * hours are joined to a non-overlapping tail of fresh minutes. Preserve exact
 * counts and RTT sums. Only pre-v8 hours require reversing truncated permille. */
bool culse_storage_latency(culse_storage_t *db, const char *node, uint16_t id, int64_t start,
                           int64_t end, int64_t step, culse_latency_t *buckets, size_t count) {
    if (!db || !buckets || !count || count > 366 || step < 60 || step > 86400 ||
        start < 0 || end <= start || end-start > (int64_t)count*step) return false;
    int64_t pivot = start;
    if (step % 3600 == 0 && start % 3600 == 0) {
        /* Only consume hours behind the committed rollup cursor. Its last
         * mutable hour and the current hour still come from minute rows. */
        int64_t stable = db->rollup_from;
        if (stable > end) stable = end;
        if (stable > start) pivot = stable/3600*3600;
        if (end-start > 7*86400 && pivot < end-6*86400)
            pivot = (end-6*86400)/3600*3600; /* also covers pre-migration hours */
    }
    for (int hour = 0; hour < 2; ++hour) {
        if ((hour && pivot <= start) || (!hour && pivot >= end)) continue;
        /* The PK already returns rows for one series in time order. Fold
         * directly into the fixed grid instead of sorting into a temp tree. */
        const char *sql = hour ?
            "SELECT ts,samples,coalesce(answered,samples-(samples*loss_permille+999)/1000),"
            "coalesce(rtt_sum,rtt_avg*(samples-(samples*loss_permille+999)/1000)) FROM ping_1h "
            "WHERE node_id=?1 AND target_id=?2 AND ts>=?3 AND ts<?4" :
            "SELECT ts,sent,answered,rtt_sum FROM ping_1m "
            "WHERE node_id=?1 AND target_id=?2 AND ts>=?3 AND ts<?4";
        sqlite3_stmt *s = prepare(db, sql);
        if (!s) return false;
        sqlite3_bind_text(s, 1, node, -1, SQLITE_STATIC);
        sqlite3_bind_int(s, 2, id);
        sqlite3_bind_int64(s, 3, hour ? start : pivot);
        sqlite3_bind_int64(s, 4, hour ? pivot : end);
        int rc;
        while ((rc = sqlite3_step(s)) == SQLITE_ROW) {
            size_t i = (size_t)((sqlite3_column_int64(s, 0)-start)/step);
            if (i >= count) break;
            buckets[i].sent += (uint64_t)sqlite3_column_int64(s, 1);
            buckets[i].answered += (uint64_t)sqlite3_column_int64(s, 2);
            buckets[i].sum_us += sqlite3_column_double(s, 3);
        }
        sqlite3_finalize(s);
        if (rc != SQLITE_DONE) return false;
    }
    return true;
}

bool culse_storage_fx(culse_storage_t *db, culse_fx_t *fx, bool write) {
    sqlite3_stmt *s = prepare(db, write ? "INSERT OR REPLACE INTO fx_snapshot VALUES(1,?,?,?,?,?,?,?)" :
        "SELECT checked,date,usd,gbp,cad,cny,jpy FROM fx_snapshot WHERE id=1");
    if (!s) return false;
    double *units[] = {&fx->usd, &fx->gbp, &fx->cad, &fx->cny, &fx->jpy};
    if (write) {
        sqlite3_bind_int64(s, 1, fx->checked);
        sqlite3_bind_text(s, 2, fx->date, -1, SQLITE_STATIC);
        for (int i = 0; i < 5; ++i) sqlite3_bind_double(s, i+3, *units[i]);
        return finish(s);
    }
    int rc = sqlite3_step(s);
    if (rc == SQLITE_ROW) {
        fx->checked = sqlite3_column_int64(s, 0);
        culse_strlcpy(fx->date, sizeof(fx->date), (const char *)sqlite3_column_text(s, 1));
        for (int i = 0; i < 5; ++i) *units[i] = sqlite3_column_double(s, i+2);
    }
    sqlite3_finalize(s);
    return rc == SQLITE_ROW;
}

#else
bool culse_storage_latency(culse_storage_t *db, const char *node, uint16_t id, int64_t start,
                           int64_t end, int64_t step, culse_latency_t *buckets, size_t count) {
    (void)db; (void)node; (void)id; (void)start; (void)end; (void)step; (void)buckets; (void)count;
    return false;
}
bool culse_storage_interval(culse_storage_t *db, const char *node, int64_t start, int64_t stop, bool up) {
    (void)db; (void)node; (void)start; (void)stop; (void)up;
    return false;
}
bool culse_storage_buckets(culse_storage_t *db, const char *node, culse_uptime_bucket_t *b, size_t count) {
    (void)db; (void)node; (void)b; (void)count;
    return false;
}
bool culse_storage_reboot_count(culse_storage_t *db, const char *node, int64_t start, uint32_t count) {
    (void)db; (void)node; (void)start; (void)count;
    return false;
}
bool culse_storage_incident_rule(culse_storage_t *db, const char *node, int64_t when, const char *kind,
                                 const char *detail, const char *reason, int status,
                                 const culse_event_rule_t *rule) {
    (void)db; (void)node; (void)when; (void)kind; (void)detail; (void)reason; (void)status; (void)rule;
    return false;
}
bool culse_storage_timeline(culse_storage_t *db, const char *node, const char *kind, int64_t since,
                            int64_t before, culse_node_event_t *events, size_t cap, size_t *count) {
    (void)db; (void)node; (void)kind; (void)since; (void)before; (void)events; (void)cap; (void)count;
    return false;
}
bool culse_storage_monitor_start(culse_storage_t *db) {
    (void)db;
    return false;
}
bool culse_storage_monitor_prune(culse_storage_t *db, int64_t now) {
    (void)db; (void)now;
    return false;
}
bool culse_storage_mark_gap(culse_storage_t *db, const char *node, int64_t hour) {
    (void)db; (void)node; (void)hour;
    return false;
}
bool culse_storage_renewal(culse_storage_t *db, const char *node, const char *expiry, unsigned days,
                           int channel, int *status, bool write) {
    (void)db; (void)node; (void)expiry; (void)days; (void)channel; (void)status; (void)write;
    return false;
}
bool culse_storage_fx(culse_storage_t *db, culse_fx_t *fx, bool write) {
    (void)db; (void)fx; (void)write;
    return false;
}
#endif
