#include "hub_internal.h"

#include <stdio.h>
#include <string.h>
#include <time.h>

const char *hub_billing_label(culse_billing_mode_t mode) {
    switch (mode) {
    case CULSE_BILL_OUTBOUND: return "仅上传";
    case CULSE_BILL_INBOUND:  return "仅下载";
    case CULSE_BILL_MAX:      return "上下行取大值";
    default:                  return "上下行合计";
    }
}

/* Use the same rounded values as the board. Both edges need a continuous run
 * of fresh samples. A disconnect cancels a pending edge, not an open incident. */
void hub_check_resources(culse_hub_t *hub, culse_node_live_t *lv, const culse_node_cfg_t *nc,
                         uint64_t now_ms) {
    culse_notify_rules_t effective;
    culse_effective_rules(&hub->cfg.rules, nc, &effective);
    const culse_notify_rules_t *r = &effective;
    bool gap = now_ms - lv->last_metric_ms > 10000ULL;
    lv->last_metric_ms = now_ms;
    const culse_msg_metrics_t *m = &lv->metrics;
    const struct {
        const char *label, *name, *unit; /* stable history key and display name */
        uint32_t limit;
        double value;
        bool valid;
    } checks[] = {
        { "CPU", "CPU", "%", r->cpu_warn_pct, culse_pct_u64(m->cpu_permille, 1000), true },
        { "RAM", "内存", "%", r->ram_warn_pct, culse_pct_u64(m->mem_used_bytes, m->mem_total_bytes), m->mem_total_bytes > 0 },
        { "Disk", "磁盘", "%", r->disk_warn_pct, culse_pct_u64(m->disk_used_bytes, m->disk_total_bytes), m->disk_total_bytes > 0 },
        { "Download", "下载速率", " Mbps", r->rx_warn_mbps, (double)m->net_rx_bps / 125000.0, !m->net_invalid },
        { "Upload", "上传速率", " Mbps", r->tx_warn_mbps, (double)m->net_tx_bps / 125000.0, !m->net_invalid }
    };
    _Static_assert(sizeof(checks)/sizeof(checks[0]) == sizeof(lv->resources)/sizeof(lv->resources[0]),
                   "each resource needs one watch");
    for (size_t i = 0; i < sizeof(checks) / sizeof(checks[0]); ++i) {
        culse_resource_watch_t *w = &lv->resources[i];
        uint32_t limit = checks[i].limit;
        if (w->threshold != limit) {
            if (w->incident)
                (void)culse_storage_incident(hub->storage, nc->id, culse_now_utc_sec(),
                                             "resource", checks[i].label, "", 2);
            *w = (culse_resource_watch_t){ .threshold = limit };
        }
        if (gap || lv->resource_hold_sec != r->resource_hold_sec) w->pending = false;
        bool high = checks[i].value >= limit;
        /* A full queue must not restart the hold on an already confirmed incident. */
        if (checks[i].valid && (!high || !w->incident || w->alerted)) w->resume = false;
        bool resumed = w->resume;
        if (!limit || !checks[i].valid || (high == w->incident && high == w->alerted)) {
            w->pending = false;
            continue;
        }
        /* Apply the same hold to the local timeline when there is no channel.
         * A short dip must not close an incident or borrow the rising timer. */
        if (!resumed && (!w->pending || w->rising != high)) {
            w->pending = true;
            w->rising = high;
            w->since_ms = now_ms;
            continue;
        }
        if (!resumed && now_ms - w->since_ms < 1000ULL * r->resource_hold_sec) continue;
        if (w->incident != high) {
            /* The first five override keys follow checks[]; the last is the shared hold time. */
            _Static_assert(CULSE_OVERRIDE_COUNT == sizeof(checks)/sizeof(checks[0]) + 1, "override keys");
            const culse_event_rule_t snapshot = {
                .threshold = limit, .hold_sec = r->resource_hold_sec, .observed = checks[i].value,
                .threshold_override = (nc->override_mask & (1U << i)) != 0,
                .hold_override = (nc->override_mask & (1U << (CULSE_OVERRIDE_COUNT - 1))) != 0
            };
            if (!hub->storage || culse_storage_incident_rule(hub->storage, nc->id, culse_now_utc_sec(),
                    "resource", checks[i].label, "limit", high ? 0 : 1, &snapshot))
                w->incident = high;
        }
        if (hub_quiet(nc)) {
            w->resume = false;
            w->alerted = w->incident;
            w->pending = w->incident != high;
            w->unconfigured = false;
            continue;
        }
        /* A queued (or never queued) notification cannot determine whether
         * an incident happened. Retry the two transitions independently. */
        if (high == w->alerted) {
            w->pending = w->incident != high;
            w->unconfigured = false;
            continue;
        }
        culse_alert_cfg_t ac = hub_build_alert_cfg(hub);
        if (high && !culse_alert_cfg_has_channel(&ac)) {
            if (!w->unconfigured) {
                (void)hub_notify(hub, &ac, "resource_high", nc->id, checks[i].label, "");
                w->unconfigured = true;
            }
            culse_wipe(&ac, sizeof(ac));
            continue;
        }
        char msg[256];
        (void)snprintf(msg, sizeof(msg), "[culse] %s · %s%s · %.2f%s（阈值 %u%s，持续 %u 秒）",
                       nc->name, checks[i].name, high ? "超限" : "恢复正常",
                       checks[i].value, checks[i].unit, (unsigned)limit, checks[i].unit, (unsigned)r->resource_hold_sec);
        if (hub_notify_alarm(hub, &w->route, !high, &ac, high ? "resource_high" : "resource_recovered",
                             nc->id, checks[i].label, msg, 0)) {
            w->alerted = high;
            w->resume = false;
            w->unconfigured = false;
            w->pending = false;
        }
        culse_wipe(&ac, sizeof(ac));
    }
    lv->resource_hold_sec = r->resource_hold_sec;
}

static const char *const carriers[] = { "telecom", "unicom", "mobile" };
static const char *const carrier_names[] = { "电信", "联通", "移动" };

void hub_refresh_quality(culse_hub_t *hub, bool thresholds_changed) {
    const culse_notify_rules_t *r = &hub->cfg.rules;
    for (size_t i = 0; i < hub->live_count; ++i) {
        culse_node_live_t *lv = &hub->live[i];
        const culse_node_cfg_t *node = hub_find_node_cfg(hub, lv->node_id);
        for (unsigned k = 0; k < 3; ++k) {
            struct culse_quality_watch *w = &lv->quality[k];
            if (!w->id) continue;
            bool keep = false;
            if (r->network_enabled && (r->network_mask & (1U << k))) {
                for (size_t j = 0; j < hub->cfg.ping_count; ++j) {
                    const culse_ping_cfg_t *p = &hub->cfg.pings[j];
                    if (p->id == w->id && p->carrier == k+1 && p->enabled && culse_ping_assigned(node,p))
                        keep = true;
                }
            }
            if (!keep) {
                if (w->since)
                    (void)culse_storage_incident(hub->storage, lv->node_id, culse_now_utc_sec(),
                                                 "network", carriers[k], "", 2);
                memset(w, 0, sizeof(*w));
            } else if (thresholds_changed) {
                w->slow = w->lost = w->good = 0;
            }
        }
    }
}

/* Each node has at most one active target per carrier. Other nodes may use a different one. */
static bool shared_target(const culse_hub_t *hub, const culse_ping_cfg_t *p, const char *id) {
    for (size_t i = 0; i < hub->cfg.node_count; ++i) {
        const culse_node_cfg_t *other = &hub->cfg.nodes[i];
        if (strcmp(other->id, id) && !hub_quiet(other) && culse_ping_assigned(other, p)) return true;
    }
    return false;
}

/* Reserve the first slot for the node that triggered this flush. A different
 * target or an earlier batch of 16 must never displace a recovering node. */
static void flush_quality_group(culse_hub_t *hub, unsigned k, culse_node_live_t *first) {
    uint16_t id = first->quality[k].id;
    culse_node_live_t *nodes[16];
    size_t count = 0;
    char body[2048];
    size_t used = 0;
    for (size_t i = 0; i <= hub->live_count && count < 16; ++i) {
        /* Each node needs its own observer. Always try the first one so
         * hub_notify_group can reclaim completed receipts when full. */
        if (count && hub->event_count + count >= CULSE_ALERT_QUEUE_CAP) break;
        culse_node_live_t *lv = i ? &hub->live[i-1] : first;
        if (i && lv == first) continue;
        struct culse_quality_watch *w = &lv->quality[k];
        if (w->id != id || !w->due_ms) continue;
        const culse_node_cfg_t *n = hub_find_node_cfg(hub, lv->node_id);
        if (!n || hub_quiet(n) || !w->since || w->notified) { w->due_ms = 0; continue; }
        int len = w->high_latency ?
            snprintf(body+used, sizeof(body)-used, "\n%s · 连续 %u 次超过 %u ms", n->name, w->attempts, w->limit) :
            snprintf(body+used, sizeof(body)-used, "\n%s · 连续 %u 次探测失败", n->name, w->attempts);
        if (len < 0 || (size_t)len >= sizeof(body)-used) { body[used] = 0; break; }
        used += (size_t)len;
        nodes[count++] = lv;
    }
    if (!count) return;
    char msg[2304];
    (void)snprintf(msg, sizeof(msg), "[culse] %s · %zu 台节点网络异常%s%s",
                   carrier_names[k], count, count > 1 ? " · 同一探测目标，请同时检查目标与线路" : "", body);
    (void)hub_notify_group(hub, nodes, count, k, carriers[k], msg);
}

void hub_flush_quality(culse_hub_t *hub, uint64_t ms) {
    for (unsigned k = 0; k < 3; ++k) {
        for (size_t i = 0; i < hub->live_count; ++i) {
            struct culse_quality_watch *w = &hub->live[i].quality[k];
            if (!w->due_ms || w->due_ms > ms) continue;
            flush_quality_group(hub, k, &hub->live[i]);
            break;
        }
    }
}

void hub_check_quality(culse_hub_t *hub, culse_node_live_t *lv, const culse_ping_cfg_t *p,
                       const culse_ping_sample_t *sample, int64_t now, uint64_t ms) {
    const culse_notify_rules_t *r = &hub->cfg.rules;
    if (!p->carrier || p->carrier > 3 || !r->network_enabled) return;
    unsigned k = p->carrier-1U;
    if (!(r->network_mask & (1U << k))) return;
    struct culse_quality_watch *w = &lv->quality[k];
    if (w->id != p->id) *w = (struct culse_quality_watch){.id = p->id};
    if (!culse_node_is_online(lv) || !lv->last_metric_ms || ms-lv->last_metric_ms >= 10000 ||
        (!sample->ok && sample->rtt_us >= CULSE_PING_UNAVAILABLE)) {
        w->slow = w->lost = w->good = 0;
        return;
    }
    if (w->last && now-w->last < p->interval_sec/2) return; /* duplicate */
    const culse_node_cfg_t *node = hub_find_node_cfg(hub, lv->node_id);
    if (!node) return;
    /* A single worker schedules from completion. Allow one assigned round of
     * timeouts plus the result collection tick, without counting missing probes. */
    if (w->last && now-w->last > (int64_t)p->interval_sec + 5) {
        unsigned active = 0;
        for (size_t i = 0; i < hub->cfg.ping_count; ++i) {
            const culse_ping_cfg_t *q = &hub->cfg.pings[i];
            if (q->enabled && culse_ping_assigned(node, q)) ++active;
        }
        int64_t grace = (active*CULSE_PROBE_TIMEOUT_MS+999U)/1000U + 2;
        if (now-w->last > (int64_t)p->interval_sec + grace) w->slow = w->lost = w->good = 0;
    }
    w->last = now;
    bool slow = sample->ok && r->network_ms && sample->rtt_us > (uint32_t)r->network_ms * 1000U;
    bool good = sample->ok && !slow;
    if (good || !w->since || w->notified) w->resume = false;
    bool resumed = w->resume;
    w->lost = !sample->ok ? (uint8_t)(w->lost < 10 ? w->lost+1 : 10) : 0;
    w->slow = slow ? (uint8_t)(w->slow < 10 ? w->slow+1 : 10) : 0;
    w->good = good ? (uint8_t)(w->good < 2 ? w->good+1 : 2) : 0;
    if (w->since && w->good < 2 && w->notified) return;
    if (!w->since && w->good >= 2) return;
    bool recovery = w->since && w->good >= 2;
    if (!recovery && !resumed && w->lost < r->network_count && w->slow < r->network_count) return;
    if (!w->since) {
        w->since = now;
        const culse_event_rule_t snapshot = {
            .threshold = r->network_ms, .consecutive = r->network_count, .icmp = p->icmp,
            .observed = slow ? (double)sample->rtt_us / 1000.0 : 0
        };
        (void)culse_storage_incident_rule(hub->storage, lv->node_id, now, "network", carriers[k],
                                          slow ? "latency" : "timeout", 0, &snapshot);
    }
    if (recovery && w->due_ms && !hub_quiet(node)) {
        /* A short incident must not vanish during the grouping window. */
        flush_quality_group(hub, k, lv);
        if (w->due_ms) {
            /* Delivery congestion must not keep an observed incident open or
             * attach its delayed alarm to a subsequent failure. */
            hub_record_unsent_network(hub, node->id, carriers[k], now - w->since);
            w->due_ms = 0;
        }
    }
    if (recovery) {
        (void)culse_storage_incident(hub->storage, lv->node_id, now, "network", carriers[k], "", 1);
        if (!w->notified) { w->since = 0; w->unconfigured = false; return; }
    }
    if (hub_quiet(node)) {
        w->resume = false;
        w->due_ms = 0;
        w->notified = false;
        w->unconfigured = false;
        if (recovery) w->since = 0;
        return;
    }
    if (w->due_ms) return;
    char reason[128], msg[320];
    if (recovery) (void)snprintf(reason, sizeof(reason), "已恢复，异常持续 %lld 秒", (long long)(now-w->since));
    else if (resumed) (void)snprintf(reason, sizeof(reason), "恢复监测后线路仍异常");
    else if (slow) (void)snprintf(reason, sizeof(reason), "连续 %u 次延迟超过 %u ms",
                                  (unsigned)r->network_count, (unsigned)r->network_ms);
    else (void)snprintf(reason, sizeof(reason), "连续 %u 次探测失败", (unsigned)r->network_count);
    (void)snprintf(msg, sizeof(msg), "[culse] %s · %s · %s", node->name, carrier_names[k], reason);
    culse_alert_cfg_t ac = hub_build_alert_cfg(hub);
    /* An unconfigured channel produces one history entry, never an orphan
     * recovery sent to a destination configured during the outage. */
    if (!culse_alert_cfg_has_channel(&ac) && !recovery) {
        if (!w->unconfigured)
            (void)hub_notify(hub, &ac, "network_high", node->id, carriers[k], "");
        w->unconfigured = true;
        culse_wipe(&ac, sizeof(ac));
        return;
    }
    if (!recovery && !resumed && shared_target(hub, p, node->id)) {
        w->due_ms = ms + 30000;
        w->attempts = r->network_count;
        w->limit = r->network_ms;
        w->high_latency = slow;
        culse_wipe(&ac, sizeof(ac));
        return;
    }
    bool ok = hub_notify_alarm(hub, &w->route, recovery, &ac, recovery ? "network_recovered" : "network_high",
                               node->id, carriers[k], msg, recovery ? now-w->since : 0);
    culse_wipe(&ac, sizeof(ac));
    if (!ok) return;
    w->resume = false;
    w->notified = !recovery;
    w->unconfigured = false;
    if (recovery) w->since = 0;
}

/* Integer UTC offsets align local midnights with the hourly traffic buckets.
 * A cursor advances on the receiving service's HTTP acknowledgement. */
#define REPORT_PAGE_SIZE 20U
#define REPORT_COMPLETE  999LL
#define DAY_SEC          86400LL

static void traffic_amount(char *s, size_t size, double bytes) {
    static const char *const units[] = { "B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB" };
    unsigned u = 0;
    while (bytes >= 1024.0 && u < 6U) { bytes /= 1024.0; u++; }
    (void)snprintf(s, size, "%.2f %s", bytes, units[u]);
}

static bool format_day(char *out, int64_t local) {
    struct tm tm;
    time_t t = (time_t)local;
    return gmtime_r(&t, &tm) && strftime(out, 11, "%Y-%m-%d", &tm) == 10U;
}

/* The loop owns the database. The worker owns a second reference to each receipt.
 * Persist intent before enqueue; a nonzero intent survives crashes and queue refusal.
 * A negative intent is a permanent rejection for that period, not a successful send. */
typedef struct {
    char key[56];
    int64_t done, due;
} progress_t;

static bool intent(culse_hub_t *hub, const char *key, int64_t *value, bool write) {
    char name[64];
    int n = snprintf(name, sizeof(name), "due:%s", key);
    return n > 0 && (size_t)n < sizeof(name) &&
           culse_storage_report_cursor(hub->storage, name, value, write);
}

static void drop_delivery(culse_hub_t *hub, size_t i) {
    culse_receipt_release(hub->deliveries[i].receipt);
    hub->deliveries[i] = hub->deliveries[--hub->delivery_count];
}

void hub_drop_deliveries(culse_hub_t *hub, const char *node_id) {
    char prefix[48] = "";
    if (node_id) (void)snprintf(prefix, sizeof(prefix), "daily_limit:%s:", node_id);
    for (size_t i = hub->delivery_count; i-- > 0;) {
        if (!strncmp(hub->deliveries[i].key, prefix, strlen(prefix))) drop_delivery(hub, i);
    }
    for (size_t i = hub->cooldown_count; i-- > 0;) {
        if (!strncmp(hub->cooldowns[i].key, prefix, strlen(prefix)))
            hub->cooldowns[i] = hub->cooldowns[--hub->cooldown_count];
    }
}

void hub_poll_deliveries(culse_hub_t *hub) {
    if (!hub->storage || !hub->delivery_count) return;
    uint64_t now = culse_now_mono_ms();
    for (size_t i = hub->delivery_count; i-- > 0;) {
        report_delivery_t *d = &hub->deliveries[i];
        if (now < d->retry_at_ms) continue;
        culse_delivery_t status = culse_receipt_status(d->receipt);
        if (status == CULSE_DELIVERY_WAITING) continue;
        if (status == CULSE_DELIVERY_RETRY) {
            /* No job is in flight. Keep just the deadline and the durable intent. */
            if (hub->cooldown_count < sizeof(hub->cooldowns) / sizeof(hub->cooldowns[0])) {
                report_cooldown_t *c = &hub->cooldowns[hub->cooldown_count++];
                culse_strlcpy(c->key, sizeof(c->key), d->key);
                c->until_ms = now + 300000U;
            }
            drop_delivery(hub, i);
            continue;
        }
        int64_t due = status == CULSE_DELIVERY_REJECTED ? -d->target : 0;
        if ((status == CULSE_DELIVERY_OK &&
             !culse_storage_report_cursor(hub->storage, d->key, &d->target, true)) ||
            !intent(hub, d->key, &due, true)) {
            if (!d->retry_at_ms) CULSE_LOGW("alerts", "will retry saving %s progress", d->key);
            d->retry_at_ms = now + 1000U;
            continue;
        }
        drop_delivery(hub, i);
    }
}

static bool progress(culse_hub_t *hub, const char *legacy_key, const char *channel, progress_t *p) {
    int n = snprintf(p->key, sizeof(p->key), "%s:%s", legacy_key, channel);
    if (n <= 0 || (size_t)n >= sizeof(p->key)) return false;
    for (size_t i = 0; i < hub->delivery_count; i++) {
        if (!strcmp(hub->deliveries[i].key, p->key)) return false;
    }
    for (size_t i = 0; i < hub->cooldown_count; ++i)
        if (!strcmp(hub->cooldowns[i].key, p->key)) return false;
    if (!culse_storage_report_cursor(hub->storage, p->key, &p->done, false)) return false;
    /* Respect completions recorded by the pre-receipt build when upgrading. */
    if (!p->done && !culse_storage_report_cursor(hub->storage, legacy_key, &p->done, false)) return false;
    return intent(hub, p->key, &p->due, false);
}

static bool queue_report(culse_hub_t *hub, const culse_alert_cfg_t *ac, const progress_t *p,
                         int64_t target, const char *event, const char *node, const char *message) {
    if (target <= 0 || p->done >= target || p->due <= -target) return true;
    if (p->due != target && !intent(hub, p->key, &target, true)) return false;
    /* A report needs both a delivery slot and an event-history slot. Refuse it before
     * dispatch when history is full so the durable intent can be retried without
     * sending an unrecorded notification. */
    if (hub->delivery_count == CULSE_ALERT_QUEUE_CAP || hub->event_count == CULSE_ALERT_QUEUE_CAP) return false;
    culse_receipt_t *ticket = culse_alert_track(ac, event, node, message);
    if (!ticket) return false;
    if (!hub_record_report(hub, ac, event, node, ticket)) {
        culse_receipt_release(ticket);
        return false;
    }
    report_delivery_t *d = &hub->deliveries[hub->delivery_count++];
    *d = (report_delivery_t){ .receipt = ticket, .target = target };
    culse_strlcpy(d->key, sizeof(d->key), p->key);
    return true;
}

static void check_daily_limit(culse_hub_t *hub, const culse_alert_cfg_t *ac,
                              const char *channel, int64_t today) {
    const culse_notify_rules_t *r = &hub->cfg.rules;
    const uint64_t limit = (uint64_t)r->daily_warn_gib << 30;
    for (size_t i = 0; i < hub->cfg.node_count; ++i) {
        const culse_node_cfg_t *node = &hub->cfg.nodes[i];
        if (node->access_state == CULSE_ACCESS_ARCHIVED) continue;
        char key[48];
        (void)snprintf(key, sizeof(key), "daily_limit:%s", node->id);
        progress_t p;
        if (!progress(hub, key, channel, &p)) continue;
        if (p.done >= today || p.due <= -today || p.due > today) continue;
        int64_t day = p.due > p.done ? p.due : today;
        culse_period_bytes_t row;
        bool over_limit = false;
        for (;;) {
            int64_t start = day - 3600LL * r->report_utc_offset;
            if (!culse_storage_period_bytes(hub->storage, node->id, start, start + DAY_SEC, &row)) break;
            /* Strictly greater, without overflowing the sum of the two counters. */
            over_limit = row.rx > limit || row.tx > limit - row.rx;
            if (over_limit) break;
            if (day == today) break;
            /* A previous intent can outlive the data or a threshold change. */
            p.due = 0;
            if (!intent(hub, p.key, &p.due, true)) break;
            day = today;
        }
        if (!over_limit) continue;
        char date[11];
        if (!format_day(date, day)) continue;
        char down[32], up[32], total[32], message[320];
        traffic_amount(down, sizeof(down), (double)row.rx);
        traffic_amount(up, sizeof(up), (double)row.tx);
        traffic_amount(total, sizeof(total), (double)row.rx + (double)row.tx);
        int n = snprintf(message, sizeof(message),
            "[culse] %s · 当日流量超过 %u GiB\n%s UTC%+d · 合计 %s · ↓ %s · ↑ %s",
            node->name, (unsigned)r->daily_warn_gib, date, (int)r->report_utc_offset, total, down, up);
        if (n < 0 || (size_t)n >= sizeof(message)) continue;
        (void)queue_report(hub, ac, &p, day, "traffic_daily_limit", node->id, message);
    }
}

static void send_report(culse_hub_t *hub, const culse_alert_cfg_t *ac, const char *channel,
                        const char *key, const char *name, int64_t today, int days, bool scheduled) {
    progress_t p;
    if (!progress(hub, key, channel, &p)) return;
    int64_t cursor = p.done;
    int64_t period = 0;
    if (p.due > cursor) period = p.due / 1000LL;
    else if (cursor > 0 && cursor % 1000LL != REPORT_COMPLETE && p.due >= 0) period = cursor / 1000LL;
    if (period > 0 && period <= today / DAY_SEC) today = period * DAY_SEC;
    else if (!scheduled) return;
    int64_t base = (today / DAY_SEC) * 1000LL;
    if (cursor >= base + REPORT_COMPLETE || p.due <= -base) return;
    if (!days) {
        time_t yesterday = (time_t)(today - DAY_SEC);
        struct tm month;
        if (!gmtime_r(&yesterday, &month)) return;
        days = month.tm_mday;
    }
    size_t page = cursor > base ? (size_t)(cursor - base) : 0U;
    size_t active[CULSE_MAX_NODES], count = 0;
    for (size_t i = 0; i < hub->cfg.node_count; ++i)
        if (hub->cfg.nodes[i].access_state != CULSE_ACCESS_ARCHIVED) active[count++] = i;
    size_t pages = (count + REPORT_PAGE_SIZE - 1U) / REPORT_PAGE_SIZE;
    if (page >= pages) {
        /* The remaining nodes may have been removed after an earlier page was sent. */
        int64_t complete = base + REPORT_COMPLETE, clear = 0;
        if (culse_storage_report_cursor(hub->storage, p.key, &complete, true))
            (void)intent(hub, p.key, &clear, true);
        return;
    }
    int offset = hub->cfg.rules.report_utc_offset;
    int64_t end = today - offset * 3600LL;
    int64_t start = end - days * DAY_SEC;
    char first[11], last[11];
    if (!format_day(first, today - days * DAY_SEC) || !format_day(last, today - DAY_SEC)) return;

    /* At 00:00 the last minute of yesterday can still be in the write buffer. */
    if (hub->flush_failures || ((hub->flush_acc_cnt || hub->hourly_count) && culse_hub_flush_now(hub) != CULSE_OK)) return;
    culse_period_bytes_t rows[CULSE_MAX_NODES];
    double rx = 0, tx = 0;
    for (size_t i = 0; i < count; i++) {
        if (!culse_storage_period_bytes(hub->storage, hub->cfg.nodes[active[i]].id, start, end, &rows[i])) return;
        rx += (double)rows[i].rx;
        tx += (double)rows[i].tx;
    }

    /* At most one page per channel and period in flight, so acknowledgements stay ordered. */
    char msg[CULSE_ALERT_MESSAGE_CAP], down[32], up[32], total[32];
    traffic_amount(down, sizeof(down), rx);
    traffic_amount(up, sizeof(up), tx);
    traffic_amount(total, sizeof(total), rx + tx);
    int n = snprintf(msg, sizeof(msg),
        "[culse] 流量%s %s%s%s UTC%+d (%zu/%zu)\n合计 %s · ↓ %s · ↑ %s",
        name, first, days == 1 ? "" : " 至 ", days == 1 ? "" : last,
        offset, page + 1U, pages, total, down, up);
    if (n < 0 || (size_t)n >= sizeof(msg)) return;
    size_t used = (size_t)n;
    size_t next = (page + 1U) * REPORT_PAGE_SIZE;
    for (size_t i = page * REPORT_PAGE_SIZE; i < next && i < count; ++i) {
        const char *node = hub->cfg.nodes[active[i]].name;
        if (rows[i].hours == 0U) {
            n = snprintf(msg + used, sizeof(msg) - used, "\n%s · 无数据", node);
        } else {
            traffic_amount(down, sizeof(down), (double)rows[i].rx);
            traffic_amount(up, sizeof(up), (double)rows[i].tx);
            n = snprintf(msg + used, sizeof(msg) - used, "\n%s · ↓ %s · ↑ %s · %u/%d h%s",
                         node, down, up, (unsigned)rows[i].hours, days * 24,
                         rows[i].partial ? " · 部分缺测" : "");
        }
        if (n < 0 || (size_t)n >= sizeof(msg) - used) return;
        used += (size_t)n;
    }
    cursor = base + (page + 1U == pages ? REPORT_COMPLETE : (int64_t)(page + 1U));
    (void)queue_report(hub, ac, &p, cursor, key, "hub", msg);
}

void hub_check_reports(culse_hub_t *hub, int64_t now_utc) {
    const culse_notify_rules_t *r = &hub->cfg.rules;
    if (!hub->storage) return;
    hub_poll_deliveries(hub);
    uint64_t now_ms = culse_now_mono_ms();
    for (size_t i = hub->cooldown_count; i-- > 0;)
        if (now_ms >= hub->cooldowns[i].until_ms)
            hub->cooldowns[i] = hub->cooldowns[--hub->cooldown_count];
    if (!(r->daily_warn_gib || r->report_daily || r->report_weekly || r->report_monthly) ||
        !hub->cfg.node_count) return;
    int64_t local = now_utc + 3600LL * r->report_utc_offset;
    int64_t today = (local / DAY_SEC) * DAY_SEC;
    time_t t = (time_t)local;
    struct tm tm;
    if (!gmtime_r(&t, &tm)) return;
    culse_alert_cfg_t both = hub_build_alert_cfg(hub);
    bool scheduled = tm.tm_hour >= r->report_hour;
    for (int i = 0; i < 2; i++) {
        culse_alert_cfg_t ac = both;
        const char *channel = i ? "wh" : "tg";
        if (i) culse_wipe(ac.tg_bot_token, sizeof(ac.tg_bot_token));
        else {
            culse_wipe(ac.webhook_url, sizeof(ac.webhook_url));
            culse_wipe(ac.webhook_secret, sizeof(ac.webhook_secret));
        }
        if (culse_alert_cfg_has_channel(&ac)) {
            if (r->daily_warn_gib && !hub->flush_failures &&
                ((!hub->flush_acc_cnt && !hub->hourly_count) || culse_hub_flush_now(hub) == CULSE_OK)) {
                if (local - today < 120) check_daily_limit(hub, &ac, channel, today - DAY_SEC);
                check_daily_limit(hub, &ac, channel, today);
            }
            if (r->report_daily)
                send_report(hub, &ac, channel, "traffic_daily", "日报", today, 1, scheduled);
            if (r->report_weekly)
                send_report(hub, &ac, channel, "traffic_weekly", "周报", today, 7, scheduled && tm.tm_wday == 1);
            if (r->report_monthly)
                send_report(hub, &ac, channel, "traffic_monthly", "月报", today, 0, scheduled && tm.tm_mday == 1);
        }
        culse_wipe(&ac, sizeof(ac));
    }
    culse_wipe(&both, sizeof(both));
}
