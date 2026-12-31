/* Observation time is independent of socket presence, the agent's system
 * uptime, the offline notification grace and delivery acknowledgements. */
#include "hub_internal.h"
#include <time.h>

#include <stdlib.h>
#include <string.h>

/* Only arm a candidate. A handshake alone must never publish uptime.
 * The restart grace runs from Hub startup, not the last sample: downtime
 * of the observer cannot prove a node outage. */
void hub_resume_observation(culse_node_live_t *lv, const culse_node_seen_t *row, int64_t now, uint64_t ms) {
    if (row->online_since <= 0 || row->online_since > row->last_seen ||
        row->last_seen > now || !row->online_boot[0]) return;
    lv->observation.online_since = row->online_since;
    lv->observation.resume_until_ms = ms + 30000U;
    lv->observation.wall = now;
    lv->observation.mono = ms;
    culse_strlcpy(lv->observation.boot, sizeof(lv->observation.boot), row->online_boot);
}

static void checkpoint(culse_hub_t *hub, culse_node_live_t *lv, int64_t stop) {
    if (!lv->observation.start || stop <= lv->observation.start || stop <= lv->observation.saved) return;
    if (!hub->storage || culse_storage_interval(hub->storage, lv->node_id, lv->observation.start,
                                               stop, !lv->observation.down))
        lv->observation.saved = stop;
}

void hub_observe_reconnect(culse_hub_t *hub, culse_node_live_t *lv, int64_t now, uint64_t ms) {
    /* Finish evaluating the disconnected interval before changing socket presence. */
    hub_observe(hub, lv, now, ms, NULL, false, false);
    if (lv && !lv->observation.down && lv->observation.disconnected)
        lv->observation.reconnected = now;
}

/* boot != NULL only for a validated metric after this connection's HELLO. */
void hub_observe(culse_hub_t *hub, culse_node_live_t *lv, int64_t now, uint64_t ms,
                 const char *boot, bool disconnect, bool flush) {
    if (!lv || now <= 0) return;
    int64_t last = lv->observation.sample;
    if (lv->observation.wall) {
        int64_t elapsed = now - lv->observation.wall;
        int64_t ticks = ms < lv->observation.mono ? -1 : (int64_t)((ms-lv->observation.mono)/1000);
        if (elapsed < 0 || ticks < 0 || llabs(elapsed-ticks) > 5) {
            if (lv->observation.down)
                (void)culse_storage_incident(hub->storage, lv->node_id, lv->observation.wall,
                                             "presence", "offline", "", 2);
            memset(&lv->observation, 0, sizeof(lv->observation));
            last = 0;
        }
    }
    lv->observation.wall = now;
    lv->observation.mono = ms;
    if (lv->observation.resume_until_ms && ms >= lv->observation.resume_until_ms) {
        lv->observation.resume_until_ms = 0;
        lv->observation.online_since = 0;
        lv->last_seen_dirty = true;
    }
    if (disconnect && last && !lv->observation.down) {
        /* A socket without metrics may reset the outage grace clock, never
         * the last witnessed end of an online interval. */
        if (!lv->observation.witnessed_end) lv->observation.witnessed_end = now;
        lv->observation.disconnected = now;
        lv->observation.reconnected = 0;
    }
    int64_t edge = last + 10;
    if (lv->observation.witnessed_end && lv->observation.witnessed_end < edge)
        edge = lv->observation.witnessed_end;
    /* Group rapid changes of an unstable boot identity. Do not open a
     * database row (or split the current segment) for every bad sample. */
    bool changed = boot && *boot && lv->observation.boot[0] && strcmp(boot, lv->observation.boot);
    bool expired = !lv->reboot_count || ms < lv->last_reboot_ms || ms-lv->last_reboot_ms >= 60000ULL;
    if (lv->reboot_count > 1 && (expired || (flush && !disconnect))) {
        if (culse_storage_reboot_count(hub->storage, lv->node_id, lv->reboot_start, lv->reboot_count))
            lv->reboot_count = 0;
        else {
            /* Retain the count, but never spin on a busy store. */
            lv->last_reboot_ms = ms;
            expired = false;
        }
    }
    bool reboot = changed && expired;
    if (changed && !reboot && lv->reboot_count < UINT32_MAX) ++lv->reboot_count;
    if (last && !lv->observation.down && lv->observation.disconnected &&
        now-lv->observation.disconnected >= 30 && !culse_node_is_online(lv)) {
        checkpoint(hub, lv, edge);
        /* Heartbeats with no metrics precede the disconnect: leave that time unknown. */
        lv->observation.start = lv->observation.disconnected;
        lv->observation.saved = 0;
        lv->observation.down = true;
        (void)culse_storage_incident(hub->storage, lv->node_id, lv->observation.start,
                                     "presence", "offline", "lost", 0);
    }
    if (boot) {
        /* Only a short, witnessed reconnect with the same boot may bridge
         * a gap beyond the metric freshness limit. Heartbeats alone may not. */
        bool short_gap = !reboot && (now-last < 10 ||
            (now-last < 30 && lv->observation.disconnected && lv->observation.disconnected <= last+10 &&
             (!lv->observation.reconnected || now-lv->observation.reconnected < 10) &&
             boot[0] && !strcmp(boot, lv->observation.boot)));
        if (!last || lv->observation.down || !short_gap || !lv->observation.start) {
            if (lv->observation.down) {
                checkpoint(hub, lv, now);
                (void)culse_storage_incident(hub->storage, lv->node_id, now, "presence", "offline", "", 1);
            } else if (last) checkpoint(hub, lv, edge < now ? edge : now);
            if (reboot) {
                lv->last_reboot_ms = ms;
                lv->reboot_start = now;
                lv->reboot_count = 1;
                (void)culse_storage_incident(hub->storage, lv->node_id, now,
                                             "presence", "reboot", "boot_changed", 3);
            }
            /* Never backfill the availability graph across a Hub outage. */
            if (!lv->observation.resume_until_ms || !boot[0] || changed)
                lv->observation.online_since = now;
            lv->observation.resume_until_ms = 0;
            lv->last_seen_dirty = true;
            lv->observation.start = now;
            lv->observation.saved = now;
            lv->observation.down = false;
        }
        lv->observation.sample = now;
        lv->observation.witnessed_end = 0;
        lv->observation.disconnected = 0;
        lv->observation.reconnected = 0;
        culse_strlcpy(lv->observation.boot, sizeof(lv->observation.boot), boot);
        edge = now;
    } else if (lv->observation.start && !lv->observation.down && now-last >= 30 &&
               (!lv->observation.disconnected || lv->observation.reconnected)) {
        /* Heartbeats without metrics are unknown, never evidence of downtime. */
        checkpoint(hub, lv, edge);
        lv->observation.start = 0;
        /* Keep the last valid identity so a later socket loss still starts its own clock. */
        return;
    }
    if (lv->observation.start && (flush || disconnect || now-lv->observation.saved >= 60))
        checkpoint(hub, lv, lv->observation.down || now < edge ? now : edge);
}

int64_t hub_window_start(int64_t now, size_t count, int offset) {
    if (count == 24) return now-86400;
    int64_t zone = (int64_t)offset * 3600;
    return ((now+zone)/86400 - (int64_t)count+1)*86400-zone;
}

char *hub_uptime_json(culse_hub_t *hub, const char *id, const char *range, int64_t now) {
    size_t n = !strcmp(range, "up24h") ? 24 : !strcmp(range, "up7d") ? 7 : 30;
    int offset = hub->cfg.rules.report_utc_offset;
    int64_t start = hub_window_start(now, n, offset), step = n == 24 ? 3600 : 86400;
    culse_uptime_bucket_t b[30] = {0};
    for (size_t i = 0; i < n; ++i) {
        b[i].start = start+(int64_t)i*step;
        b[i].stop = i+1 == n ? now : b[i].start+step;
    }
    culse_node_live_t *lv = culse_hub_find_live(hub, id, false);
    if (hub->storage && !culse_storage_buckets(hub->storage, id, b, n)) return NULL;
    /* Only add the uncheckpointed tail. A visitor never causes a database write. */
    if (lv && lv->observation.start) {
        bool down = lv->observation.down;
        int64_t stop = now;
        if (!down && stop > lv->observation.sample+10) stop = lv->observation.sample+10;
        if (!down && lv->observation.witnessed_end && lv->observation.witnessed_end < stop)
            stop = lv->observation.witnessed_end;
        int64_t from = lv->observation.start;
        if (hub->storage && lv->observation.saved > from) from = lv->observation.saved;
        for (size_t i = 0; i < n; ++i) {
            int64_t left = b[i].start > from ? b[i].start : from;
            int64_t right = b[i].stop < stop ? b[i].stop : stop;
            if (right <= left) continue;
            if (!down) b[i].up += right-left;
            else {
                b[i].down += right-left;
                if (from == lv->observation.start && from >= b[i].start) ++b[i].incidents;
                if (lv->observation.start < b[i].start) b[i].continued = true;
            }
        }
    }
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    if (!doc) return NULL;
    yyjson_mut_val *root = yyjson_mut_obj(doc), *rows = yyjson_mut_arr(doc);
    yyjson_mut_doc_set_root(doc, root);
    yyjson_mut_obj_add_int(doc, root, "now", now);
    yyjson_mut_obj_add_int(doc, root, "utc_offset", offset);
    yyjson_mut_obj_add_val(doc, root, "buckets", rows);
    for (size_t i = 0; i < n; ++i) {
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_obj_add_int(doc, o, "start", b[i].start);
        yyjson_mut_obj_add_int(doc, o, "stop", b[i].stop);
        yyjson_mut_obj_add_int(doc, o, "up", b[i].up);
        yyjson_mut_obj_add_int(doc, o, "down", b[i].down);
        yyjson_mut_obj_add_uint(doc, o, "incidents", b[i].incidents);
        yyjson_mut_obj_add_bool(doc, o, "continued", b[i].continued);
        yyjson_mut_arr_append(rows, o);
    }
    char *s = yyjson_mut_write(doc, 0, NULL);
    yyjson_mut_doc_free(doc);
    return s;
}

static uint64_t add_bytes(uint64_t a, uint64_t b) {
    return b > UINT64_MAX-a ? UINT64_MAX : a+b;
}

/* Today's counters are raw traffic in Beijing time, independent of billing and
 * UTC cycle resets. Load once per day, then include unflushed samples exactly once. */
void hub_today(culse_hub_t *hub, culse_node_live_t *lv, int64_t now, const culse_delta_t *delta,
               bool missing) {
    int64_t start = hub_window_start(now, 1, 8);
    if (lv->today_start != start) {
        lv->today_start = start;
        lv->today = (culse_period_bytes_t){0};
        lv->today_gap = false;
        lv->today_pending = (culse_delta_t){0};
        lv->today_retry = now;
    }
    if (lv->today_retry && now >= lv->today_retry) {
        culse_period_bytes_t base = {0};
        if (!hub->storage || culse_storage_period_bytes(hub->storage, lv->node_id, start,
                                                        start+86400, &base)) {
            base.rx = add_bytes(base.rx, lv->today_pending.rx);
            base.tx = add_bytes(base.tx, lv->today_pending.tx);
            if (!base.hours && lv->today.hours) base.hours = 1;
            lv->today = base;
            lv->today_gap = lv->today_gap || base.partial;
            lv->today_retry = 0;
            lv->today_pending = (culse_delta_t){0};
        } else {
            lv->today_retry = now+30;
        }
    }
    if (missing) {
        lv->today_gap = true;
        int64_t hour = now/3600*3600;
        if (lv->gap_hour != hour && culse_storage_mark_gap(hub->storage, lv->node_id, hour))
            lv->gap_hour = hour;
    }
    if (!delta) return;
    lv->today.rx = add_bytes(lv->today.rx, delta->rx);
    lv->today.tx = add_bytes(lv->today.tx, delta->tx);
    if (lv->today_retry) {
        lv->today_pending.rx = add_bytes(lv->today_pending.rx, delta->rx);
        lv->today_pending.tx = add_bytes(lv->today_pending.tx, delta->tx);
    }
    if (!lv->today.hours) lv->today.hours = 1;
}

/* Forecast only when the current billing cycle has 3..7 consecutive, fully
 * observed UTC days. Never turn missing hours into zero traffic, extrapolate
 * a partial day or infer future max(rx,tx) from a sum of daily maxima. */
typedef struct {
    double sum, low, high;
} pace_t;

static void include_day(pace_t *rate, unsigned days, double bytes) {
    if (!days || rate->low > bytes) rate->low = bytes;
    if (rate->high < bytes) rate->high = bytes;
    rate->sum += bytes;
}

int64_t hub_forecast(culse_hub_t *hub, const culse_node_cfg_t *node, culse_node_live_t *lv, int64_t now) {
    lv->forecast_days = 0;
    if (!hub->storage || !node->traffic_quota_gb || !lv->ledger.cycle_key ||
        lv->metrics.net_invalid || lv->net_baseline_pending) return 0;
    const double quota = (double)hub_quota_bytes(node);
    double billed = (double)culse_ledger_billed_bytes(&lv->ledger, node->billing_mode);
    if (billed >= quota) return 0;
    struct tm calendar;
    time_t clock = (time_t)now;
    if (!gmtime_r(&clock, &calendar)) return 0;
    const int day = node->reset_day >= 1 && node->reset_day <= 28 ? node->reset_day : 1;
    if (calendar.tm_mday < day) --calendar.tm_mon;
    calendar.tm_mday = day;
    calendar.tm_sec = calendar.tm_min = calendar.tm_hour = 0;
    int64_t cycle = timegm(&calendar);
    if (cycle < 0 || (calendar.tm_year+1900)*100 + calendar.tm_mon+1 != lv->ledger.cycle_key) return 0;
    ++calendar.tm_mon;
    int64_t reset = timegm(&calendar);
    const int64_t end = now / 86400 * 86400;
    if (cycle < node->forecast_since) cycle = node->forecast_since;
    if (end < cycle + 3*86400 || reset <= now) return 0;
    /* The Beijing "today" flag can reset while the billing day is still
     * incomplete. Check this UTC day as well as the prior full days. */
    culse_period_bytes_t current;
    if (lv->today_gap || !culse_storage_period_bytes(hub->storage, node->id, end, end+86400, &current)
        || current.partial) return 0;
    culse_uptime_bucket_t days[7] = {0};
    for (int i=0; i<7; ++i) {
        days[i].start = end - (7-i)*86400;
        days[i].stop = days[i].start + 86400;
    }
    if (!culse_storage_buckets(hub->storage, node->id, days, 7)) return 0;
    unsigned count = 0;
    pace_t pace[2] = {0};
    bool maximum = node->billing_mode == CULSE_BILL_MAX;
    for (int i=6; i>=0; --i) {
        if (days[i].start < cycle || days[i].up != 86400) break;
        culse_period_bytes_t row;
        if (!culse_storage_period_bytes(hub->storage, node->id, days[i].start, days[i].stop, &row)) return 0;
        if (row.hours != 24 || row.partial || row.rx == UINT64_MAX || row.tx == UINT64_MAX) break;
        double rx = (double)row.rx, tx = (double)row.tx;
        double amount = node->billing_mode == CULSE_BILL_BOTH ? rx+tx :
                        node->billing_mode == CULSE_BILL_OUTBOUND ? tx : rx;
        include_day(&pace[0], count, amount);
        if (maximum) include_day(&pace[1], count, tx);
        ++count;
    }
    if (count < 3) return 0;
    double remaining = (double)(reset-now);
    for (int k=0; k<(maximum ? 2 : 1); ++k) {
        if (pace[k].high > 2.0 * pace[k].low) return 0;
        if (pace[k].sum <= 0) continue;
        double used = maximum ? (double)(k ? lv->ledger.tx_bytes : lv->ledger.rx_bytes) : billed;
        double eta = (quota-used) / pace[k].sum * count * 86400.0;
        if (eta > 0 && eta < remaining) remaining = eta;
    }
    if (remaining >= (double)(reset-now)) return 0;
    lv->forecast_days = count;
    return (now+(int64_t)remaining) / 86400 * 86400;
}

/* Spread bounded reads across seconds, outside the per-client projection
 * and the hot path of incoming Agent samples. Let midnight flush first. */
void hub_forecast_tick(culse_hub_t *hub, int64_t now) {
    if (!hub->storage || now%86400 < 120) return;
    for (size_t i=0; i<hub->cfg.node_count; ++i) {
        const culse_node_cfg_t *n = &hub->cfg.nodes[i];
        if (!n->traffic_quota_gb || n->access_state == CULSE_ACCESS_ARCHIVED) continue;
        culse_node_live_t *lv = culse_hub_live_for_cfg_idx(hub, i);
        if (!culse_node_is_online(lv) || !lv->has_metrics || !lv->last_metric_ms || lv->forecast_after > now) continue;
        lv->forecast_day = hub_forecast(hub, n, lv, now);
        lv->forecast_after = (now/3600 + 1)*3600;
        break;
    }
}
