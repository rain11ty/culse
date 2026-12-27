#include "hub_internal.h"

#include "culse/crypto.h"

#include <stdio.h>
#include <string.h>

/* The loop owns both the database and the per-node state. The detached worker
 * publishes a receipt only. No destination, secret, or message enters history. */
static bool enabled(const culse_alert_cfg_t *cfg, int ch) {
    return ch == CULSE_EVENT_TG ? cfg->tg_bot_token[0] && cfg->tg_chat_id[0] : cfg->webhook_url[0] != 0;
}

static void exclude_channel(culse_alert_cfg_t *cfg, int ch) {
    if (ch == CULSE_EVENT_TG) {
        culse_wipe(cfg->tg_bot_token, sizeof(cfg->tg_bot_token));
        culse_wipe(cfg->tg_chat_id, sizeof(cfg->tg_chat_id));
    } else {
        culse_wipe(cfg->webhook_url, sizeof(cfg->webhook_url));
        culse_wipe(cfg->webhook_secret, sizeof(cfg->webhook_secret));
    }
}

static void destination(const culse_alert_cfg_t *cfg, int ch, uint8_t tag[CULSE_HASH_BYTES]) {
    const char *address = ch == CULSE_EVENT_TG ? cfg->tg_chat_id : cfg->webhook_url;
    culse_token_hash((const uint8_t *)address, strlen(address), tag);
}

static int64_t record(culse_hub_t *hub, const char *kind, const char *node, const char *detail,
                      int ch, int state, int64_t duration) {
    if (!hub->storage) return 0;
    culse_event_t e = { .ts = culse_now_utc_sec(), .channel = ch, .state = state, .duration = duration };
    culse_strlcpy(e.kind, sizeof(e.kind), kind);
    culse_strlcpy(e.node, sizeof(e.node), node);
    culse_strlcpy(e.detail, sizeof(e.detail), detail);
    int64_t id = culse_storage_event_add(hub->storage, &e);
    if (!id) CULSE_LOGW("events", "cannot record event %s", kind);
    return id;
}

static void finish(culse_hub_t *hub, int64_t id, int state, int code) {
    if (id && !culse_storage_event_finish(hub->storage, id, state, code))
        CULSE_LOGW("events", "cannot record notification outcome");
}

void hub_record_test(culse_hub_t *hub, const culse_alert_test_status_t *test) {
    for (int ch = 0; ch < 2; ch++) {
        int code = test->http_code[ch];
        if (code < 0) continue;
        int64_t id = record(hub, "test", "", "", ch, CULSE_EVENT_QUEUED, 0);
        finish(hub, id, code >= 200 && code < 300 ? CULSE_EVENT_SENT : CULSE_EVENT_FAILED, code);
    }
}

static void save_outage(culse_hub_t *hub, culse_node_live_t *lv, int ch) {
    culse_outage_t *o = &lv->outages[ch];
    const uint8_t *tag = o->acknowledged ? o->target : NULL;
    o->dirty = hub->storage && !culse_storage_outage_set(hub->storage, lv->node_id, ch, o->since, tag);
    if (o->dirty) hub->outage_work = true;
}

static void restore_outage(const char *id, int ch, int64_t since, const uint8_t *tag, void *ud) {
    culse_node_live_t *lv = culse_hub_find_live(ud, id, false);
    if (!lv) return;
    culse_outage_t *o = &lv->outages[ch];
    o->since = since;
    o->acknowledged = true;
    memcpy(o->target, tag, sizeof(o->target));
}

bool hub_load_events(culse_hub_t *hub) {
    return !hub->storage || (culse_storage_events_start(hub->storage, culse_now_utc_sec()) &&
           culse_storage_outages_each(hub->storage, restore_outage, hub));
}

/* A short outage can be over before a delayed offline delivery is confirmed.
 * Retain the first valid metric's timestamp and send only to confirmed channels. */
void hub_note_recovery(culse_hub_t *hub, culse_node_live_t *lv, int64_t now) {
    for (int ch = 0; ch < 2; ch++) {
        culse_outage_t *o = &lv->outages[ch];
        if (o->since && !o->recovered) {
            o->recovered = now;
            hub->outage_work = true;
        }
    }
}

/* Live nodes may move, be deleted or have their rules replaced while a
 * delivery is pending. Do not retain a pointer into the live array. */
static void confirm_alarm(culse_hub_t *hub, culse_node_live_t *lv, uint64_t alarm, int channel, bool accepted) {
    if (!lv || !alarm) return;
    /* One maintenance summary may be the accepted alarm for several incidents. */
    for (size_t i = 0; i < 8 + hub->recovery_count; ++i) {
        culse_alarm_route_t *route;
        if (i < 5) route = &lv->resources[i].route;
        else if (i < 8) route = &lv->quality[i-5].route;
        else route = &hub->recoveries[i-8].route;
        if (route->waiting != alarm) continue;
        if (channel < 0) route->waiting = 0;
        else route->accepted[channel] = accepted;
    }
}

void hub_forget_alarms(culse_hub_t *hub, const char *node) {
    for (size_t i = hub->recovery_count; i-- > 0;) {
        if (!strcmp(hub->recoveries[i].node, node))
            hub->recoveries[i] = hub->recoveries[--hub->recovery_count];
    }
    for (size_t i = 0; i < hub->event_count; ++i) {
        alert_delivery_t *job = &hub->events[i];
        if (!strcmp(job->node_id, node)) job->node_id[0] = 0;
    }
}

void hub_clear_alarm_routes(culse_hub_t *hub, culse_node_live_t *lv) {
    hub_forget_alarms(hub, lv->node_id);
    for (int ch = 0; ch < 2; ++ch) {
        if (!lv->outages[ch].since && !lv->outages[ch].dirty) continue;
        memset(&lv->outages[ch], 0, sizeof(lv->outages[ch]));
        save_outage(hub, lv, ch);
    }
    for (size_t i = 0; i < 5; ++i) lv->resources[i].route = (culse_alarm_route_t){0};
    for (size_t i = 0; i < 3; ++i) {
        lv->quality[i].route = (culse_alarm_route_t){0};
        lv->quality[i].due_ms = 0;
    }
}

static void settle(culse_hub_t *hub) {
    for (size_t i = hub->event_count; i-- > 0;) {
        alert_delivery_t *job = &hub->events[i];
        /* Read the aggregate first so a concurrent completion cannot retire a
         * job before its last per-channel result has been collected. */
        bool done = culse_receipt_status(job->receipt) != CULSE_DELIVERY_WAITING;
        culse_node_live_t *lv = job->node_id[0] ?
            culse_hub_find_live(hub, job->node_id, false) : NULL;
        for (int ch = 0; ch < 2; ch++) {
            if (job->settled[ch]) continue;
            int code = 0;
            culse_delivery_t result = culse_receipt_result(job->receipt, ch, &code);
            if (result == CULSE_DELIVERY_WAITING) continue;
            job->settled[ch] = true;
            int state = result == CULSE_DELIVERY_OK ? CULSE_EVENT_SENT :
                        result == CULSE_DELIVERY_REJECTED ? CULSE_EVENT_REJECTED :
                        job->report ? CULSE_EVENT_RETRYING : CULSE_EVENT_FAILED;
            finish(hub, job->ids[ch], state, code);
            if (job->alarm) {
                confirm_alarm(hub, lv, job->alarm, ch, result == CULSE_DELIVERY_OK);
                continue;
            }
            if (!lv || !lv->outages[ch].waiting) continue;
            culse_outage_t *o = &lv->outages[ch];
            if (result == CULSE_DELIVERY_OK) {
                o->waiting = false;
                o->acknowledged = true;
                save_outage(hub, lv, ch);
                if (o->recovered) hub->outage_work = true;
            } else {
                memset(o, 0, sizeof(*o));
            }
        }
        if (!done) continue;
        confirm_alarm(hub, lv, job->alarm, -1, false);
        culse_receipt_release(job->receipt);
        *job = hub->events[--hub->event_count];
    }
}

static bool observe(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *kind, const char *node,
                    const char *detail, int64_t duration, culse_receipt_t *receipt, bool report) {
    if (hub->event_count == CULSE_ALERT_QUEUE_CAP) settle(hub);
    /* Each waiting receipt owns a slot in the same bounded queue. */
    if (hub->event_count == CULSE_ALERT_QUEUE_CAP) {
        CULSE_LOGW("events", "no free receipt slot");
        return false;
    }
    alert_delivery_t *job = &hub->events[hub->event_count++];
    *job = (alert_delivery_t){ .receipt = receipt, .report = report };
    if (!strcmp(kind, "node_offline")) culse_strlcpy(job->node_id, sizeof(job->node_id), node);
    for (int ch = 0; ch < 2; ch++) {
        if (enabled(cfg, ch))
            job->ids[ch] = record(hub, kind, node, detail, ch, CULSE_EVENT_QUEUED, duration);
    }
    return true;
}

bool hub_record_report(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *kind,
                       const char *node, culse_receipt_t *receipt) {
    if (!observe(hub, cfg, kind, !strcmp(kind, "traffic_daily_limit") ? node : "", "", 0, receipt, true)) {
        return false;
    }
    /* The report delivery list owns this extra reference while the event is pending. */
    culse_receipt_retain(receipt);
    return true;
}

static bool dispatch(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *kind, const char *node,
                     const char *detail, const char *message, int64_t duration) {
    if (!culse_alert_cfg_has_channel(cfg)) {
        (void)record(hub, kind, node, detail, CULSE_EVENT_NONE, CULSE_EVENT_UNCONFIGURED, duration);
        return true;
    }
    /* Reserve observer capacity before dispatch: never wait for a discarded receipt. */
    if (hub->event_count == CULSE_ALERT_QUEUE_CAP) settle(hub);
    if (hub->event_count == CULSE_ALERT_QUEUE_CAP) return false;
    culse_receipt_t *receipt = culse_alert_track(cfg, kind, node, message);
    if (!receipt) return false;
    if (!observe(hub, cfg, kind, node, detail, duration, receipt, false)) {
        /* The worker still owns its reference and will release it after delivery. */
        culse_receipt_release(receipt);
        return false;
    }
    return true;
}

bool hub_notify(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *kind,
                const char *node, const char *detail, const char *message) {
    return dispatch(hub, cfg, kind, node, detail, message, 0);
}

static culse_alarm_route_t bind_alarm(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const char *node) {
    alert_delivery_t *job = &hub->events[hub->event_count - 1];
    job->alarm = ++hub->next_alarm;
    culse_strlcpy(job->node_id, sizeof(job->node_id), node);
    culse_alarm_route_t route = { .waiting = job->alarm };
    for (int ch = 0; ch < 2; ++ch)
        if (enabled(cfg, ch)) destination(cfg, ch, route.target[ch]);
    return route;
}

void hub_record_unsent_network(culse_hub_t *hub, const char *node, const char *detail, int64_t duration) {
    (void)record(hub, "network_high", node, detail, CULSE_EVENT_NONE, CULSE_EVENT_FAILED,
                 duration > 0 ? duration : 0);
}

/* Share one worker receipt, with one bounded observer and timeline entry per node. */
bool hub_notify_group(culse_hub_t *hub, culse_node_live_t **nodes, size_t count, unsigned k,
                      const char *detail, const char *message) {
    if (!count || k >= 3 || count > CULSE_ALERT_QUEUE_CAP) return false;
    if (count + hub->event_count > CULSE_ALERT_QUEUE_CAP) settle(hub);
    if (count + hub->event_count > CULSE_ALERT_QUEUE_CAP) return false;
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    bool channel = culse_alert_cfg_has_channel(&cfg);
    culse_receipt_t *receipt = channel ? culse_alert_track(&cfg, "network_high",
        count == 1 ? nodes[0]->node_id : "", message) : NULL;
    if (channel && !receipt) { culse_wipe(&cfg, sizeof(cfg)); return false; }
    for (size_t i = 0; i < count; ++i) {
        const char *id = nodes[i]->node_id;
        struct culse_quality_watch *w = &nodes[i]->quality[k];
        if (receipt) {
            if (i) culse_receipt_retain(receipt);
            (void)observe(hub, &cfg, "network_high", id, detail, 0, receipt, false);
            w->route = bind_alarm(hub, &cfg, id);
        } else if (!w->unconfigured) {
            (void)record(hub, "network_high", id, detail, CULSE_EVENT_NONE, CULSE_EVENT_UNCONFIGURED, 0);
        }
        w->notified = channel;
        w->unconfigured = !channel;
        w->due_ms = 0;
    }
    culse_wipe(&cfg, sizeof(cfg));
    return true;
}

bool hub_notify_summary(culse_hub_t *hub, culse_node_live_t *lv, bool offline, const char *text, int64_t now) {
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    bool ok = dispatch(hub, &cfg, "maintenance_end", lv->node_id, "", text, 0);
    if (ok && culse_alert_cfg_has_channel(&cfg)) {
        if (offline) {
            alert_delivery_t *job = &hub->events[hub->event_count - 1];
            culse_strlcpy(job->node_id, sizeof(job->node_id), lv->node_id);
            for (int ch = 0; ch < 2; ++ch) {
                if (!enabled(&cfg, ch)) continue;
                culse_outage_t *o = &lv->outages[ch];
                *o = (culse_outage_t){ .since = lv->last_seen_utc > 0 ? lv->last_seen_utc : now, .waiting = true };
                destination(&cfg, ch, o->target);
            }
        } else {
            culse_alarm_route_t route = bind_alarm(hub, &cfg, lv->node_id);
            for (size_t i = 0; i < 5; ++i) if (lv->resources[i].incident) {
                lv->resources[i].route = route;
                lv->resources[i].alerted = true;
            }
            for (size_t i = 0; i < 3; ++i) if (lv->quality[i].since) {
                lv->quality[i].route = route;
                lv->quality[i].notified = true;
            }
        }
    }
    culse_wipe(&cfg, sizeof(cfg));
    return ok;
}

static bool deliver_recovery(culse_hub_t *hub, const culse_alert_cfg_t *cfg, const alarm_recovery_t *r) {
    const culse_alarm_route_t *route = &r->route;
    if (route->waiting) return false;
    culse_alert_cfg_t current = *cfg;
    for (int ch = 0; ch < 2; ++ch) {
        if (!enabled(cfg, ch)) continue;
        uint8_t tag[CULSE_HASH_BYTES];
        destination(cfg, ch, tag);
        if (!route->accepted[ch] || !culse_consttime_eq32(route->target[ch], tag))
            exclude_channel(&current, ch);
    }
    bool ok = !culse_alert_cfg_has_channel(&current) ||
              dispatch(hub, &current, r->network ? "network_recovered" : "resource_recovered",
                       r->node, r->detail, r->message, r->duration);
    culse_wipe(&current, sizeof(current));
    return ok;
}

bool hub_notify_alarm(culse_hub_t *hub, culse_alarm_route_t *route, bool recovery,
                      const culse_alert_cfg_t *cfg, const char *kind, const char *node,
                      const char *detail, const char *message, int64_t duration) {
    if (!recovery) {
        if (!culse_alert_cfg_has_channel(cfg)) return false;
        if (!dispatch(hub, cfg, kind, node, detail, message, 0)) return false;
        *route = bind_alarm(hub, cfg, node);
        return true;
    }
    if (route->waiting) settle(hub);
    alarm_recovery_t r = { .route = *route, .network = !strcmp(kind, "network_recovered"),
                           .duration = duration > 0 ? duration : 0 };
    culse_strlcpy(r.node, sizeof(r.node), node);
    culse_strlcpy(r.detail, sizeof(r.detail), detail);
    culse_strlcpy(r.message, sizeof(r.message), message);
    *route = (culse_alarm_route_t){0};
    if (!deliver_recovery(hub, cfg, &r)) {
        if (hub->recovery_count < CULSE_ALERT_QUEUE_CAP)
            hub->recoveries[hub->recovery_count++] = r;
        else {
            (void)record(hub, kind, node, detail, CULSE_EVENT_NONE, CULSE_EVENT_FAILED, r.duration);
            CULSE_LOGW("events", "deferred recovery queue full");
        }
    }
    return true;
}

static void retry_recoveries(culse_hub_t *hub) {
    if (!hub->recovery_count) return;
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    for (size_t i = hub->recovery_count; i-- > 0;) {
        alarm_recovery_t *r = &hub->recoveries[i];
        const culse_node_cfg_t *node = hub_find_node_cfg(hub, r->node);
        if (node && !hub_quiet(node) && !deliver_recovery(hub, &cfg, r)) continue;
        *r = hub->recoveries[--hub->recovery_count];
    }
    culse_wipe(&cfg, sizeof(cfg));
}

/* Channel 2 reserves the timeline entry. Each real channel gets one bounded
 * worker job (including its existing retries), even across hub restarts. */
bool hub_notify_renewal(culse_hub_t *hub, const culse_node_cfg_t *n, unsigned days, const char *message) {
    culse_node_live_t *lv = culse_hub_find_live(hub, n->id, true);
    if (!lv) return false;
    char key[32];
    (void)snprintf(key, sizeof(key), "%s/%u", n->expires_at, days);
    if (!strcmp(lv->expiry_alerted_date, key)) return false;
    int recorded = 0;
    if (hub->storage && !culse_storage_renewal(hub->storage, n->id, n->expires_at,
                                               days, 2, &recorded, false)) return false;
    bool first = !recorded;
    if (hub->storage && first) {
        recorded = 1;
        if (!culse_storage_renewal(hub->storage, n->id, n->expires_at, days, 2, &recorded, true))
            return false;
        char reason[16];
        (void)snprintf(reason, sizeof(reason), "%u", days);
        (void)culse_storage_incident(hub->storage, n->id, culse_now_utc_sec(), "renewal",
                                     n->expires_at, reason, 3);
    }
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    bool pending = false;
    if (!culse_alert_cfg_has_channel(&cfg) && first)
        (void)record(hub, "node_expiry", n->id, "", CULSE_EVENT_NONE, CULSE_EVENT_UNCONFIGURED, 0);
    for (int ch = 0; ch < 2; ++ch) {
        if (!enabled(&cfg, ch)) continue;
        int state = 0;
        if (hub->storage) {
            if (!culse_storage_renewal(hub->storage, n->id, n->expires_at, days, ch, &state, false)) {
                pending = true;
                continue;
            }
            if (state) continue;
            state = 1;
            if (!culse_storage_renewal(hub->storage, n->id, n->expires_at, days, ch, &state, true)) {
                pending = true;
                continue;
            }
        }
        culse_alert_cfg_t single = cfg;
        exclude_channel(&single, 1-ch);
        if (!dispatch(hub, &single, "node_expiry", n->id, "", message, 0)) {
            pending = true;
            state = 0;
            if (hub->storage)
                (void)culse_storage_renewal(hub->storage, n->id, n->expires_at, days, ch, &state, true);
        }
        culse_wipe(&single, sizeof(single));
    }
    culse_wipe(&cfg, sizeof(cfg));
    if (!pending) culse_strlcpy(lv->expiry_alerted_date, sizeof(lv->expiry_alerted_date), key);
    return first && !pending;
}

bool hub_notify_offline(culse_hub_t *hub, culse_node_live_t *lv, uint64_t now_ms, int64_t now) {
    const culse_node_cfg_t *nc = hub_find_node_cfg(hub, lv->node_id);
    if (hub_quiet(nc)) return true;
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    bool already_open = false;
    for (int ch = 0; ch < 2; ch++) {
        culse_outage_t *o = &lv->outages[ch];
        if (o->recovered) { culse_wipe(&cfg, sizeof(cfg)); return false; }
        if (o->acknowledged || o->waiting) {
            exclude_channel(&cfg, ch);
            already_open = true;
        }
    }
    if (already_open && !culse_alert_cfg_has_channel(&cfg)) {
        culse_wipe(&cfg, sizeof(cfg));
        return true;
    }

    int64_t seconds = now_ms >= lv->offline_since_ms ? (int64_t)((now_ms - lv->offline_since_ms) / 1000U) : 0;
    int64_t since = lv->grace_extra_ms && lv->last_seen_utc > 0 && lv->last_seen_utc < now ?
                    lv->last_seen_utc : now - seconds;
    char msg[256];
    int64_t elapsed = now - since;
    (void)snprintf(msg, sizeof(msg), "[culse] 节点离线 · %s (%s) · 已离线 %lld 分 %lld 秒",
                   nc ? nc->name : lv->node_id, lv->node_id,
                   (long long)(elapsed / 60), (long long)(elapsed % 60));
    bool accepted = dispatch(hub, &cfg, "node_offline", lv->node_id, "", msg, now - since);
    if (accepted) {
        for (int ch = 0; ch < 2; ch++) {
            if (!enabled(&cfg, ch)) continue;
            culse_outage_t *o = &lv->outages[ch];
            *o = (culse_outage_t){ .since = since, .waiting = true };
            destination(&cfg, ch, o->target);
        }
    }
    culse_wipe(&cfg, sizeof(cfg));
    return accepted;
}

static bool send_recovery(culse_hub_t *hub, culse_node_live_t *lv, int ch) {
    if (hub_quiet(hub_find_node_cfg(hub, lv->node_id))) return true;
    const culse_outage_t *o = &lv->outages[ch];
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    exclude_channel(&cfg, 1 - ch);
    uint8_t tag[CULSE_HASH_BYTES];
    destination(&cfg, ch, tag);
    bool done = !enabled(&cfg, ch) || !culse_consttime_eq32(tag, o->target);
    if (!done) {
        const culse_node_cfg_t *nc = hub_find_node_cfg(hub, lv->node_id);
        int64_t seconds = o->recovered > o->since ? o->recovered - o->since : 0;
        char msg[256];
        (void)snprintf(msg, sizeof(msg), "[culse] 节点恢复上线 · %s (%s) · 离线 %lld 分 %lld 秒",
                       nc ? nc->name : lv->node_id, lv->node_id,
                       (long long)(seconds / 60), (long long)(seconds % 60));
        done = dispatch(hub, &cfg, "node_recovered", lv->node_id, "", msg, seconds);
    }
    culse_wipe(&cfg, sizeof(cfg));
    return done;
}

void hub_poll_events(culse_hub_t *hub) {
    settle(hub);
    retry_recoveries(hub);
    if (!hub->outage_work) return;
    hub->outage_work = false;
    for (size_t i = 0; i < hub->live_count; i++) {
        culse_node_live_t *lv = &hub->live[i];
        for (int ch = 0; ch < 2; ch++) {
            culse_outage_t *o = &lv->outages[ch];
            if (o->dirty) save_outage(hub, lv, ch);
            if (!o->acknowledged || !o->recovered) continue;
            if (!send_recovery(hub, lv, ch)) { hub->outage_work = true; continue; }
            memset(o, 0, sizeof(*o));
            save_outage(hub, lv, ch);
        }
    }
}

void hub_release_events(culse_hub_t *hub) {
    settle(hub);
    while (hub->event_count) culse_receipt_release(hub->events[--hub->event_count].receipt);
}
