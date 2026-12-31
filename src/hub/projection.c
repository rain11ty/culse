#include "hub_internal.h"
#include "culse/version.h"

#include "yyjson.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

/*
 * Adds a copy of a text value. Text the hub accepts today is valid UTF-8, but a database written by
 * an older version may hold a value cut in the middle of a character, and the writer refuses a
 * document with one: such a value goes out cleaned instead of failing the whole answer.
 */
static void add_text(yyjson_mut_doc *doc, yyjson_mut_val *obj, const char *key, const char *s) {
    if (s == NULL) s = "";
    size_t n = strlen(s);
    if (culse_utf8_valid(s, n)) {
        yyjson_mut_obj_add_strncpy(doc, obj, key, s, n);
        return;
    }
    char *clean = malloc(n + 1U);
    if (clean == NULL) {
        yyjson_mut_obj_add_str(doc, obj, key, "");
        return;
    }
    culse_strlcpy_clean(clean, n + 1U, s);
    yyjson_mut_obj_add_strcpy(doc, obj, key, clean);
    free(clean);
}

static void add_list(yyjson_mut_doc *doc, yyjson_mut_val *obj, const char *key, const char *csv) {
    yyjson_mut_val *items = yyjson_mut_arr(doc);
    while (*csv) {
        size_t n = strcspn(csv, ",");
        if (n) yyjson_mut_arr_append(items, yyjson_mut_strncpy(doc, csv, n));
        csv += n;
        if (*csv) ++csv;
    }
    yyjson_mut_obj_add_val(doc, obj, key, items);
}

/* Only the three published carrier slots may link a target to a public node. */
static bool visible_node(const culse_node_cfg_t *n) {
    return !n->hidden && n->access_state != CULSE_ACCESS_ARCHIVED;
}

static bool visible_probe(const culse_ping_cfg_t *p, bool admin) {
    return p && (admin || (p->enabled && p->carrier >= 1 && p->carrier <= 3));
}

/* Aliases may share the default hostname. Suppress it even if the
 * administrator changed only the casing of the DNS name. */
static const char *public_alias(const culse_ping_cfg_t *p) {
    if (!p->name[0]) return "Probe";
    size_t len = strlen(p->host);
    /* Older configurations copied a missing alias into a shorter name field. */
    if (len >= sizeof(p->name) && !strncasecmp(p->name, p->host, sizeof(p->name)-1))
        return "Probe";
    if (len) {
        for (const char *s = p->name; *s; ++s)
            if (!strncasecmp(s, p->host, len)) return "Probe";
    }
    return p->name;
}

static void add_network_admin(yyjson_mut_doc *doc, yyjson_mut_val *o, const culse_config_t *cfg,
                              const culse_node_cfg_t *n, const culse_node_live_t *lv) {
    yyjson_mut_obj_add_int(doc, o, "mute_until", n->mute_until);
    yyjson_mut_obj_add_int(doc, o, "access_state", n->access_state);
    yyjson_mut_obj_add_bool(doc, o, "public_labels", n->public_labels);
    add_list(doc, o, "interfaces", n->interfaces);
    yyjson_mut_obj_add_bool(doc, o, "net_v1", lv && lv->net_v1);
    if (lv && lv->metrics.net_v1) {
        const char *a = lv->metrics.available;
        add_list(doc, o, "available_interfaces", !strcmp(a, "-") ? "" : a);
        add_list(doc, o, "effective_interfaces", lv->metrics.effective);
        add_list(doc, o, "applied_interfaces", lv->metrics.selected);
    }
    yyjson_mut_val *overrides = yyjson_mut_obj(doc);
    for (size_t i = 0; i < CULSE_OVERRIDE_COUNT; ++i)
        if (n->override_mask & (1U << i))
            yyjson_mut_obj_add_uint(doc, overrides, culse_override_keys[i], n->overrides[i]);
    yyjson_mut_obj_add_val(doc, o, "overrides", overrides);
    yyjson_mut_val *ids = yyjson_mut_arr(doc);
    for (size_t i = 0; i < cfg->ping_count; ++i)
        if (culse_ping_assigned(n, &cfg->pings[i]))
            yyjson_mut_arr_append(ids, yyjson_mut_uint(doc, cfg->pings[i].id));
    yyjson_mut_obj_add_val(doc, o, "probe_ids", ids);
}

static void add_rates(yyjson_mut_doc *doc, yyjson_mut_val *site, const culse_fx_t *fx) {
    if (!fx->date[0] || !(fx->cny > 0 && fx->usd > 0 && fx->gbp > 0 && fx->cad > 0 && fx->jpy > 0)) return;
    yyjson_mut_val *o = yyjson_mut_obj(doc);
    add_text(doc, o, "date", fx->date);
    yyjson_mut_obj_add_bool(doc, o, "cached", fx->checked < 0);
    yyjson_mut_obj_add_real(doc, o, "CNY", 1.0);
    yyjson_mut_obj_add_real(doc, o, "EUR", fx->cny);
    yyjson_mut_obj_add_real(doc, o, "USD", fx->cny/fx->usd);
    yyjson_mut_obj_add_real(doc, o, "GBP", fx->cny/fx->gbp);
    yyjson_mut_obj_add_real(doc, o, "CAD", fx->cny/fx->cad);
    yyjson_mut_obj_add_real(doc, o, "JPY", fx->cny/fx->jpy);
    yyjson_mut_obj_add_val(doc, site, "fx", o);
}

typedef struct {
    const char *key;
    int step;
    size_t count;
} latency_window_t;

static const latency_window_t *latency_window(const char *range) {
    static const latency_window_t windows[] = {
        {"p10m", 60, 10}, {"p30m", 60, 30}, {"p1h", 60, 60}, {"p6h", 180, 120},
        {"p12h", 300, 144}, {"p24h", 600, 144}, {"p2d", 1200, 144},
        {"p4d", 2400, 144}, {"p7d", 3600, 168}, {"p30d", 14400, 180}, {"p1y", 86400, 365}
    };
    for (size_t i = 0; i < sizeof(windows)/sizeof(windows[0]); ++i)
        if (!strcmp(range, windows[i].key) ||
            (*range == 'q' && windows[i].step <= 600 && !strcmp(range+1, windows[i].key+1))) return &windows[i];
    return NULL;
}

/* Short series are rolling minute windows. The hour tier cannot be split:
 * align long series to natural UTC+8 hours, four-hour blocks and calendar
 * days. The exclusive end may fall inside the last, incomplete bucket. */
int64_t hub_latency_start(int64_t end, int step, size_t count) {
    if (step >= 3600) end = ((end+28800+step-1)/step)*step-28800;
    return end-(int64_t)count*step;
}

/* The detail view requests this aggregate only while its statistics panel
 * is open. Raw samples and endpoint addresses never cross the HTTP boundary. */
static bool add_quality(yyjson_mut_doc *d, yyjson_mut_val *line, culse_hub_t *hub,
                        const char *id, uint16_t target, int64_t start, int64_t end) {
    culse_quality_t q = {0};
    if (hub->storage && !culse_storage_quality(hub->storage, id, target, start, end,
            hub->flush_pings, hub->flush_ping_cnt, &q)) return false;
    yyjson_mut_obj_add_bool(d, line, "complete", q.complete);
    if (!q.complete) return true;
    yyjson_mut_obj_add_uint(d, line, "sent", q.sent);
    yyjson_mut_obj_add_uint(d, line, "answered", q.answered);
    if (q.answered) {
        yyjson_mut_obj_add_real(d, line, "p50", q.p50_us / 1000.0);
        yyjson_mut_obj_add_real(d, line, "p95", q.p95_us / 1000.0);
    }
    if (q.pairs) yyjson_mut_obj_add_real(d, line, "variation", q.change_us / (double)q.pairs / 1000.0);
    if (q.last_loss) yyjson_mut_obj_add_int(d, line, "last_loss", q.last_loss);
    return true;
}

/* Compact sparse series. Each point is [bucket index, sent, answered, mean ms].
 * Never encode the destination, execution scope, or raw error details. */
static char *latency_json(culse_hub_t *hub, const char *id, const latency_window_t *w, int64_t now, bool stats) {
    const culse_node_cfg_t *n = hub_find_node_cfg(hub, id);
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    if (!d) return NULL;
    yyjson_mut_val *o = yyjson_mut_obj(d), *series = yyjson_mut_arr(d);
    yyjson_mut_doc_set_root(d, o);
    int64_t end = now/60*60;
    int64_t start = hub_latency_start(end, w->step, w->count);
    yyjson_mut_obj_add_int(d, o, "end", end);
    yyjson_mut_obj_add_int(d, o, "start", start);
    yyjson_mut_obj_add_int(d, o, "step", w->step);
    yyjson_mut_obj_add_uint(d, o, "count", w->count);
    yyjson_mut_obj_add_val(d, o, "series", series);
    yyjson_mut_obj_add_uint(d, o, "epoch", hub->probe_epoch);
    for (size_t j = 0; j < hub->cfg.ping_count; ++j) {
        const culse_ping_cfg_t *p = &hub->cfg.pings[j];
        if (!p->carrier || !p->enabled || !culse_ping_assigned(n, p)) continue;
        yyjson_mut_val *line = yyjson_mut_obj(d);
        yyjson_mut_obj_add_uint(d, line, "carrier", p->carrier);
        yyjson_mut_obj_add_uint(d, line, "target_id", p->id);
        yyjson_mut_obj_add_str(d, line, "protocol", p->icmp ? "icmp" : "tcp");
        yyjson_mut_arr_append(series, line);
        if (stats) {
            if (!add_quality(d, line, hub, id, p->id, start, end)) {
                yyjson_mut_doc_free(d);
                return NULL;
            }
            continue;
        }
        culse_latency_t b[366] = {0};
        if (hub->storage && !culse_storage_latency(hub->storage, id, p->id, start, end, w->step, b, w->count)) {
            yyjson_mut_doc_free(d);
            return NULL;
        }
        for (size_t k = 0; k < hub->flush_ping_cnt; ++k) {
            const culse_ping_row_t *r = &hub->flush_pings[k];
            if (r->target_id != p->id || r->ts < start || r->ts >= end || strcmp(id, r->node_id)) continue;
            culse_latency_t *v = &b[(r->ts-start)/w->step];
            ++v->sent;
            if (r->ok) { ++v->answered; v->sum_us += r->rtt_us; }
        }
        yyjson_mut_val *points = yyjson_mut_arr(d);
        yyjson_mut_obj_add_val(d, line, "points", points);
        for (size_t i = 0; i < w->count; ++i) {
            if (!b[i].sent) continue;
            yyjson_mut_val *row = yyjson_mut_arr(d);
            yyjson_mut_arr_append(row, yyjson_mut_uint(d, i));
            yyjson_mut_arr_append(row, yyjson_mut_uint(d, b[i].sent));
            yyjson_mut_arr_append(row, yyjson_mut_uint(d, b[i].answered));
            yyjson_mut_arr_append(row, b[i].answered ?
                yyjson_mut_real(d, b[i].sum_us/(double)b[i].answered/1000.0) : yyjson_mut_null(d));
            yyjson_mut_arr_append(points, row);
        }
    }
    char *body = yyjson_mut_write(d, 0, NULL);
    yyjson_mut_doc_free(d);
    return body;
}

/* Every visitor gets the same windows; what a guest may not see is decided per node, not per range. */
static bool range_known(const char *range) {
    static const char *const known[] = { "1h", "24h", "7d", "30d", "1y", "up24h", "up7d", "up30d" };
    if (range == NULL) return false;
    if (latency_window(range)) return true;
    if (*range == 'm') {
        ++range;
        if (!strncmp(range, "up", 2)) return false;
    }
    for (size_t i = 0; i < sizeof(known) / sizeof(known[0]); i++) {
        if (strcmp(range, known[i]) == 0) return true;
    }
    return false;
}

static char *project_state(culse_hub_t *hub, bool is_admin, bool include_ping_hist,
                           const culse_node_cfg_t *draft) {
    if (hub == NULL) return NULL;
    culse_config_t *cfg = culse_hub_config(hub);
    culse_geoip_t *geo  = culse_hub_geoip(hub);

    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    if (doc == NULL) return NULL;

    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);

    if (is_admin) {
        add_text(doc, root, "version", CULSE_VERSION);
        add_text(doc, root, "agent_release", CULSE_AGENT_RELEASE);
    }
    yyjson_mut_obj_add_bool(doc, root, "is_admin", is_admin);
    int64_t now = culse_now_utc_sec();
    yyjson_mut_obj_add_int(doc, root, "server_ts", now);

    yyjson_mut_val *site = yyjson_mut_obj(doc);
    add_text(doc, site, "title", cfg->site_title);
    add_text(doc, site, "theme", culse_theme_to_str(cfg->theme));
    yyjson_mut_obj_add_bool(doc, site, "globe_open", cfg->globe_default_open);
    /* Public: the board colours a traffic bar from this, and a visitor must see the same colours the admin does. */
    yyjson_mut_obj_add_uint(doc, site, "traffic_warn_pct", cfg->traffic_warn_pct);
    add_rates(doc, site, &hub->fx);
    if (is_admin) {
        char mmdb_path[sizeof(cfg->sqlite_path) + 16U];
        culse_hub_mmdb_path(hub, mmdb_path, sizeof(mmdb_path));
        add_text(doc, site, "mmdb_path", mmdb_path);
        yyjson_mut_obj_add_bool(doc, site, "mmdb_active", culse_geoip_is_mmdb_active(geo));
        add_text(doc, site, "mmdb_url", cfg->mmdb_url);
        char data_dir[sizeof(cfg->sqlite_path)];
        culse_hub_data_dir(hub, data_dir, sizeof(data_dir));
        add_text(doc, site, "data_dir", data_dir);
        culse_fetch_status_t dl;
        culse_hub_mmdb_dl_status(hub, &dl);
        yyjson_mut_val *dlo = yyjson_mut_obj(doc);
        add_text(doc, dlo, "state", culse_fetch_state_str(dl.state));
        yyjson_mut_obj_add_uint(doc, dlo, "received", dl.received);
        yyjson_mut_obj_add_uint(doc, dlo, "total", dl.total);
        add_text(doc, dlo, "error", dl.state == CULSE_FETCH_ERROR ? dl.error : "");
        yyjson_mut_obj_add_val(doc, site, "mmdb_dl", dlo);
        add_text(doc, site, "admin_username", culse_hub_auth(hub)->admin_user);
        yyjson_mut_obj_add_uint(doc, site, "nodes_revision", hub->nodes_revision);
        yyjson_mut_obj_add_uint(doc, site, "settings_revision", hub->settings_revision);
        yyjson_mut_obj_add_uint(doc, site, "sqlite_bytes", culse_hub_sqlite_bytes(hub));
        yyjson_mut_obj_add_uint(doc, site, "offline_grace_sec", cfg->offline_grace_sec);
        yyjson_mut_obj_add_uint(doc, site, "expiry_warn_days", cfg->expiry_warn_days);
        yyjson_mut_obj_add_bool(doc, site, "network_enabled", cfg->rules.network_enabled);
        yyjson_mut_obj_add_uint(doc, site, "network_ms", cfg->rules.network_ms);
        yyjson_mut_obj_add_uint(doc, site, "network_count", cfg->rules.network_count);
        yyjson_mut_obj_add_uint(doc, site, "network_mask", cfg->rules.network_mask);
        yyjson_mut_obj_add_uint(doc, site, "renewal_hour", cfg->rules.renewal_hour);
        yyjson_mut_val *days = yyjson_mut_arr(doc);
        if (cfg->rules.renewal_custom) {
            for (size_t i = 0; i < cfg->rules.renewal_count; ++i)
                yyjson_mut_arr_append(days, yyjson_mut_uint(doc, cfg->rules.renewal_days[i]));
        } else if (cfg->expiry_warn_days) {
            yyjson_mut_arr_append(days, yyjson_mut_uint(doc, cfg->expiry_warn_days));
        }
        yyjson_mut_obj_add_val(doc, site, "renewal_days", days);
        yyjson_mut_obj_add_uint(doc, site, "cpu_warn_pct", cfg->rules.cpu_warn_pct);
        yyjson_mut_obj_add_uint(doc, site, "ram_warn_pct", cfg->rules.ram_warn_pct);
        yyjson_mut_obj_add_uint(doc, site, "disk_warn_pct", cfg->rules.disk_warn_pct);
        yyjson_mut_obj_add_uint(doc, site, "rx_warn_mbps", cfg->rules.rx_warn_mbps);
        yyjson_mut_obj_add_uint(doc, site, "tx_warn_mbps", cfg->rules.tx_warn_mbps);
        yyjson_mut_obj_add_uint(doc, site, "daily_warn_gib", cfg->rules.daily_warn_gib);
        yyjson_mut_obj_add_uint(doc, site, "resource_hold_sec", cfg->rules.resource_hold_sec);
        yyjson_mut_obj_add_bool(doc, site, "report_daily", cfg->rules.report_daily);
        yyjson_mut_obj_add_bool(doc, site, "report_weekly", cfg->rules.report_weekly);
        yyjson_mut_obj_add_bool(doc, site, "report_monthly", cfg->rules.report_monthly);
        yyjson_mut_obj_add_uint(doc, site, "report_hour", cfg->rules.report_hour);
        yyjson_mut_obj_add_int(doc, site, "report_utc_offset", cfg->rules.report_utc_offset);
        add_text(doc, site, "telegram_chat_id", cfg->telegram_chat_id);
        yyjson_mut_obj_add_bool(doc, site, "telegram_token_set", culse_hub_auth(hub)->telegram_bot_token[0] != '\0');
        add_text(doc, site, "webhook_url", cfg->webhook_url);
        if (cfg->webhook_url[0] && !culse_webhook_allowed(cfg->webhook_url))
            yyjson_mut_obj_add_bool(doc, site, "webhook_disabled", true);
        yyjson_mut_obj_add_bool(doc, site, "webhook_secret_set", culse_hub_auth(hub)->webhook_secret[0] != '\0');
        culse_alert_test_status_t ats;
        culse_hub_alert_test_status(hub, &ats);
        yyjson_mut_val *ato = yyjson_mut_obj(doc);
        add_text(doc, ato, "state", culse_alert_test_state_str(ats.state));
        add_text(doc, ato, "error", ats.state == CULSE_ALERT_TEST_ERROR ? ats.error : "");
        yyjson_mut_obj_add_val(doc, site, "alert_test", ato);
    }
    yyjson_mut_obj_add_val(doc, root, "site", site);

    /* Guest target labels never fall back to an address or include a member list. */
    yyjson_mut_val *ptargs = yyjson_mut_arr(doc);
    for (size_t i = 0; i < cfg->ping_count; i++) {
        const culse_ping_cfg_t *p = &cfg->pings[i];
        if (!visible_probe(p, is_admin)) continue;
        if (!is_admin) {
            bool visible = draft && visible_node(draft) && culse_ping_assigned(draft, p);
            for (size_t j = 0; !draft && j < cfg->node_count; ++j)
                if (visible_node(&cfg->nodes[j]) && culse_ping_assigned(&cfg->nodes[j], p)) visible = true;
            if (!visible) continue;
        }
        yyjson_mut_val *po = yyjson_mut_obj(doc);
        yyjson_mut_obj_add_uint(doc, po, "id", p->id);
        add_text(doc, po, "name", is_admin ? p->name : public_alias(p));
        if (is_admin) {
            add_text(doc, po, "host", p->host);
            yyjson_mut_obj_add_uint(doc, po, "port", p->port);
            yyjson_mut_obj_add_uint(doc, po, "interval_sec", p->interval_sec);
            yyjson_mut_obj_add_bool(doc, po, "enabled", p->enabled);
        }
        yyjson_mut_obj_add_uint(doc, po, "carrier", p->carrier);
        add_text(doc, po, "protocol", p->icmp ? "icmp" : "tcp");
        if (is_admin) {
            yyjson_mut_val *ids = yyjson_mut_arr(doc);
            bool except = false;
            for (size_t j = 0; j < cfg->node_count; ++j) {
                if (culse_ping_assigned(&cfg->nodes[j], p) != p->only) continue;
                except = true;
                yyjson_mut_arr_append(ids, yyjson_mut_str(doc, cfg->nodes[j].id));
            }
            add_text(doc, po, "scope", p->only ? "only" : except ? "exclude" : "all");
            yyjson_mut_obj_add_val(doc, po, "ids", ids);
        }
        yyjson_mut_arr_append(ptargs, po);
    }
    yyjson_mut_obj_add_val(doc, root, "ping_targets", ptargs);

    /* Nodes allowlist projection */
    yyjson_mut_val *narr = yyjson_mut_arr(doc);
    for (size_t i = 0; i < (draft ? 1U : cfg->node_count); i++) {
        const culse_node_cfg_t *nc = draft ? draft : &cfg->nodes[i];
        /* Strict server-side filtering: guests never receive hidden nodes */
        if (!is_admin && !visible_node(nc)) continue;

        culse_node_live_t *lv = draft ? culse_hub_find_live(hub, draft->id, false) :
                                culse_hub_live_for_cfg_idx(hub, i);
        /* The region was resolved by the hub when the agent connected and is stored with the node */
        culse_geo_result_t gres;
        culse_geoip_describe(nc->region, &gres);
        if (nc->has_coords) {
            gres.lat = nc->lat;
            gres.lon = nc->lon;
            gres.has_coords = true;
        }

        yyjson_mut_val *no = yyjson_mut_obj(doc);
        add_text(doc, no, "id", nc->id);
        add_text(doc, no, "name", nc->name);
        /* Display order only: the board sorts by priority descending, then name */
        yyjson_mut_obj_add_int(doc, no, "priority", nc->priority);
        add_text(doc, no, "region", gres.region);
        add_text(doc, no, "region_name", gres.name);
        if (gres.has_coords) {
            yyjson_mut_obj_add_real(doc, no, "lat", gres.lat);
            yyjson_mut_obj_add_real(doc, no, "lon", gres.lon);
        }
        bool online = culse_node_is_online(lv);
        yyjson_mut_obj_add_bool(doc, no, "online", online);
        uint64_t tick = online ? culse_now_mono_ms() : 0;
        bool sampled = online && lv->has_metrics && lv->last_metric_ms && tick >= lv->last_metric_ms;
        if (online) {
            if (sampled)
                yyjson_mut_obj_add_uint(doc, no, "metric_age_sec", (tick - lv->last_metric_ms) / 1000ULL);
            else
                yyjson_mut_obj_add_null(doc, no, "metric_age_sec");
        }
        /* When an offline node last reported, if the hub has ever heard from it */
        if (!online && lv != NULL && lv->last_seen_utc > 0) {
            yyjson_mut_obj_add_int(doc, no, "last_seen", lv->last_seen_utc);
        }
        add_text(doc, no, "public_remark", nc->public_remark);
        if (is_admin || nc->public_labels) {
            add_text(doc, no, "group", nc->group_name);
            add_list(doc, no, "tags", nc->tags);
        }
        if (lv && lv->observation.start && now >= lv->observation.start) {
            if (lv->observation.down) {
                yyjson_mut_obj_add_uint(doc, no, "offline_sec", (uint64_t)(now-lv->observation.start));
            } else if (online && lv->last_metric_ms && now-lv->observation.sample < 10) {
                int64_t since = lv->observation.online_since;
                if (since <= 0 || since > lv->observation.start) since = lv->observation.start;
                yyjson_mut_obj_add_uint(doc, no, "online_sec", (uint64_t)(now-since));
            }
        }
        if (lv && lv->today_start == hub_window_start(now, 1, 8)) {
            if (lv->today.hours) {
                yyjson_mut_obj_add_uint(doc, no, "today_rx_bytes", lv->today.rx);
                yyjson_mut_obj_add_uint(doc, no, "today_tx_bytes", lv->today.tx);
            }
            if (lv->today_gap || lv->today_retry) yyjson_mut_obj_add_bool(doc, no, "today_incomplete", true);
        }
        if (lv && lv->metrics.net_invalid) yyjson_mut_obj_add_bool(doc, no, "net_invalid", true);

        /* Billing is public, as on any probe: price, cycle, expiry and cycle usage */
        if (nc->price > 0.0) {
            yyjson_mut_obj_add_real(doc, no, "price", nc->price);
            add_text(doc, no, "currency", nc->currency[0] ? nc->currency : "USD");
        }
        add_text(doc, no, "bill_cycle", culse_bill_cycle_to_str(nc->bill_cycle));
        add_text(doc, no, "expires_at", nc->expires_at);
        add_text(doc, no, "cycle_mode", culse_billing_mode_to_str(nc->billing_mode));
        /* Keep the previous field in GiB even when a merchant sells decimal GB. */
        if (nc->quota_decimal) {
            yyjson_mut_obj_add_real(doc, no, "cycle_quota_gb", (double)hub_quota_bytes(nc) / 1073741824.0);
            yyjson_mut_obj_add_bool(doc, no, "quota_decimal", true);
        } else yyjson_mut_obj_add_uint(doc, no, "cycle_quota_gb", nc->traffic_quota_gb);
        if (is_admin) yyjson_mut_obj_add_bool(doc, no, "full_alert", nc->full_alert);
        yyjson_mut_obj_add_uint(doc, no, "reset_day", nc->reset_day);
        uint64_t billed = (lv != NULL) ? culse_ledger_billed_bytes(&lv->ledger, nc->billing_mode) : 0ULL;
        yyjson_mut_obj_add_uint(doc, no, "cycle_used_bytes", billed);
        if (!draft && sampled && tick - lv->last_metric_ms < 10000 && !lv->today_gap &&
            lv->forecast_day >= now/86400*86400 && !lv->net_baseline_pending &&
            lv->forecast_after > now && !lv->metrics.net_invalid &&
            billed < hub_quota_bytes(nc) && lv->forecast_days >= 3) {
            yyjson_mut_obj_add_int(doc, no, "forecast_day", lv->forecast_day);
            yyjson_mut_obj_add_uint(doc, no, "forecast_days", lv->forecast_days);
        }
        /* This cycle's download and upload, which the billed figure above is made from; the board adds them up */
        yyjson_mut_obj_add_uint(doc, no, "cycle_rx_bytes", (lv != NULL) ? lv->ledger.rx_bytes : 0ULL);
        yyjson_mut_obj_add_uint(doc, no, "cycle_tx_bytes", (lv != NULL) ? lv->ledger.tx_bytes : 0ULL);
        /* Lifetime counters: the same deltas as the cycle ledger, never reset by a rollover */
        yyjson_mut_obj_add_uint(doc, no, "total_rx_bytes", (lv != NULL) ? lv->ledger.total_rx : 0ULL);
        yyjson_mut_obj_add_uint(doc, no, "total_tx_bytes", (lv != NULL) ? lv->ledger.total_tx : 0ULL);

        /* Public telemetry (1% integers + capacities + ZRAM ratio + TCP/UDP + Load + OS) */
        if (lv != NULL && lv->has_hello) {
            add_text(doc, no, "os_family", lv->hello.os_family);
            add_text(doc, no, "os_full", lv->hello.os_full);
            add_text(doc, no, "arch", lv->hello.arch);
            add_text(doc, no, "virt", lv->hello.virt);
            yyjson_mut_obj_add_uint(doc, no, "cores", lv->hello.cpu_cores);
            if (is_admin) {
                add_text(doc, no, "kernel", lv->hello.kernel);
                if (lv->hello.cpu_quota_milli && lv->hello.cpu_quota_milli < (uint32_t)lv->hello.cpu_cores * 1000U)
                    yyjson_mut_obj_add_uint(doc, no, "cpu_quota_milli", lv->hello.cpu_quota_milli);
            }
        }
        if (lv != NULL && lv->has_metrics) {
            const culse_msg_metrics_t *m = &lv->metrics;
            uint32_t cpu_pct = (m->cpu_permille + 5U) / 10U;
            if (cpu_pct > 100U) cpu_pct = 100U;
            yyjson_mut_obj_add_uint(doc, no, "cpu", cpu_pct);
            if (is_admin && online && m->has_steal)
                yyjson_mut_obj_add_uint(doc, no, "steal_permille", m->steal_permille);
            yyjson_mut_obj_add_uint(doc, no, "ram_pct", culse_pct_u64(m->mem_used_bytes, m->mem_total_bytes));
            yyjson_mut_obj_add_uint(doc, no, "ram_used_mb", m->mem_used_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "ram_total_mb", m->mem_total_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "swap_pct", culse_pct_u64(m->swap_used_bytes, m->swap_total_bytes));
            yyjson_mut_obj_add_uint(doc, no, "swap_used_mb", m->swap_used_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "swap_total_mb", m->swap_total_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "zram_pct", culse_pct_u64(m->zram_orig_bytes, m->zram_total_bytes));
            yyjson_mut_obj_add_uint(doc, no, "zram_orig_mb", m->zram_orig_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "zram_compr_mb", m->zram_compr_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "zram_orig_bytes", m->zram_orig_bytes);
            yyjson_mut_obj_add_uint(doc, no, "zram_compr_bytes", m->zram_compr_bytes);
            yyjson_mut_obj_add_uint(doc, no, "zram_total_mb", m->zram_total_bytes / (1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "disk_pct", culse_pct_u64(m->disk_used_bytes, m->disk_total_bytes));
            yyjson_mut_obj_add_uint(doc, no, "disk_used_gb", m->disk_used_bytes / (1024ULL * 1024ULL * 1024ULL));
            yyjson_mut_obj_add_uint(doc, no, "disk_total_gb", m->disk_total_bytes / (1024ULL * 1024ULL * 1024ULL));
            /* f_bfree includes reserved blocks. Subtract before rounding to the public GiB pair. */
            if (is_admin && m->disk_total_bytes && m->disk_total_bytes >= m->disk_used_bytes)
                yyjson_mut_obj_add_uint(doc, no, "disk_free_mib",
                    (m->disk_total_bytes - m->disk_used_bytes) / (1024ULL * 1024ULL));
            if (online && m->has_disk_io) {
                yyjson_mut_obj_add_uint(doc, no, "disk_read_bps", m->disk_read_bps);
                yyjson_mut_obj_add_uint(doc, no, "disk_write_bps", m->disk_write_bps);
            }
            if (online && m->has_processes) yyjson_mut_obj_add_uint(doc, no, "processes", m->procs);
            yyjson_mut_obj_add_uint(doc, no, "rx_bps", online ? m->net_rx_bps : 0ULL);
            yyjson_mut_obj_add_uint(doc, no, "tx_bps", online ? m->net_tx_bps : 0ULL);
            yyjson_mut_obj_add_real(doc, no, "load1", (double)m->load1_x100 / 100.0);
            yyjson_mut_obj_add_real(doc, no, "load5", (double)m->load5_x100 / 100.0);
            yyjson_mut_obj_add_real(doc, no, "load15", (double)m->load15_x100 / 100.0);
            yyjson_mut_obj_add_uint(doc, no, "tcp", m->tcp_conns);
            yyjson_mut_obj_add_uint(doc, no, "udp", m->udp_conns);
            yyjson_mut_obj_add_uint(doc, no, "uptime", online ? m->uptime_sec : 0ULL);
        }

        yyjson_mut_val *parr = yyjson_mut_arr(doc);
        if (lv != NULL) {
            for (size_t k = 0; k < cfg->ping_count; k++) {
                const culse_ping_cfg_t *pc = &cfg->pings[k];
                if (!pc->enabled || !visible_probe(pc, is_admin) || !culse_ping_assigned(nc, pc)) continue;
                for (uint8_t j = 0; j < lv->ping_count && j < CULSE_MAX_PING_TARGETS; j++) {
                    if (lv->pings[j].target_id != pc->id) continue;
                    bool unavailable = !lv->pings[j].ok && lv->pings[j].rtt_us >= CULSE_PING_UNAVAILABLE;
                    if (!is_admin && unavailable) break;
                    yyjson_mut_val *po = yyjson_mut_obj(doc);
                    yyjson_mut_obj_add_uint(doc, po, "target_id", lv->pings[j].target_id);
                    yyjson_mut_obj_add_real(doc, po, "rtt_ms", unavailable ? 0 : (double)lv->pings[j].rtt_us / 1000.0);
                    if (unavailable) add_text(doc, po, "error",
                        lv->pings[j].rtt_us == CULSE_PING_DENIED ? "permission" :
                        lv->pings[j].rtt_us == CULSE_PING_DNS ? "dns" : "unavailable");
                    yyjson_mut_obj_add_bool(doc, po, "ok", lv->pings[j].ok != 0U);
                    /* The sample timestamp distinguishes equal readings within one minute. */
                    yyjson_mut_val *harr = include_ping_hist ? yyjson_mut_arr(doc) : NULL;
                    for (uint8_t hi = 0; hi < lv->ping_hist_count && hi < CULSE_MAX_PING_TARGETS; hi++) {
                        const culse_ping_hist_t *ph = &lv->ping_hist[hi];
                        if (ph->target_id != pc->id) continue;
                        if (!unavailable && ph->len) {
                            yyjson_mut_obj_add_int(doc, po, "minute", ph->last_sample / 60);
                            yyjson_mut_obj_add_int(doc, po, "sample_ts", ph->last_sample);
                        }
                        if (harr) {
                            for (uint8_t m = 0; m < ph->len && m < CULSE_PING_HIST_CAP; m++) {
                                uint8_t idx = (uint8_t)((ph->head + m) % CULSE_PING_HIST_CAP);
                                yyjson_mut_arr_append(harr, yyjson_mut_sint(doc, ph->rtt_ms[idx]));
                            }
                        }
                        break;
                    }
                    if (harr) yyjson_mut_obj_add_val(doc, po, "hist", harr);
                    yyjson_mut_arr_append(parr, po);
                    break;
                }
            }
        }
        yyjson_mut_obj_add_val(doc, no, "pings", parr);

        /* Admin-only sensitive metadata (omitted cleanly from Guest JSON) */
        if (is_admin) {
            add_network_admin(doc, no, cfg, nc, lv);
            yyjson_mut_obj_add_bool(doc, no, "hidden", nc->hidden);
            add_text(doc, no, "ip4", (lv != NULL) ? lv->ip4 : "");
            add_text(doc, no, "ip6", (lv != NULL) ? lv->ip6 : "");
            add_text(doc, no, "private_remark", nc->private_remark);
            yyjson_mut_obj_add_bool(doc, no, "auto_renew", nc->auto_renew);
            add_text(doc, no, "agent_version", (lv != NULL && lv->has_hello) ? lv->hello.agent_ver : "");
        }

        yyjson_mut_arr_append(narr, no);
    }
    yyjson_mut_obj_add_val(doc, root, "nodes", narr);

    char *out = yyjson_mut_write(doc, 0, NULL);
    yyjson_mut_doc_free(doc);
    return out;
}

char *culse_proj_state_json_ex(culse_hub_t *hub, bool is_admin, bool include_ping_hist) {
    return project_state(hub, is_admin, include_ping_hist, NULL);
}

char *hub_guest_preview(culse_hub_t *hub, const culse_node_cfg_t *draft) {
    return draft ? project_state(hub, false, true, draft) : NULL;
}

char *culse_proj_state_json(culse_hub_t *hub, bool is_admin) {
    return culse_proj_state_json_ex(hub, is_admin, true);
}

culse_err_t culse_proj_history_check(culse_hub_t *hub, const char *node_id, const char *range, bool is_admin) {
    if (hub == NULL || node_id == NULL || range == NULL || !range_known(range)) return CULSE_ERR_INVAL;
    const culse_config_t *cfg = culse_hub_config(hub);
    for (size_t i = 0; i < cfg->node_count; i++) {
        if (strcmp(cfg->nodes[i].id, node_id) != 0) continue;
        /* A hidden node answers a guest exactly like a node that does not exist */
        return (!is_admin && !visible_node(&cfg->nodes[i])) ? CULSE_ERR_AUTH : CULSE_OK;
    }
    return CULSE_ERR_AUTH;
}

/* Counts, device metadata and live steal stay off the guest feed. Only
 * bounded time-bucket aggregates go to the visible node's history. */
static double rounded_ratio(uint64_t value, uint64_t weight, double factor) {
    double ratio = (double)value / (double)weight * factor;
    /* Round once after aggregation. Guard conversion for malformed stored counters. */
    if (ratio >= 1e12) return ratio;
    return (double)(uint64_t)(ratio * 100.0 + 0.5) / 100.0;
}

static void add_pressure(yyjson_mut_doc *doc, yyjson_mut_val *a, uint64_t us, uint64_t ms) {
    if (!ms) yyjson_mut_arr_add_null(doc, a);
    else yyjson_mut_arr_add_real(doc, a, rounded_ratio(us, ms, 0.1));
}

static void add_perf(yyjson_mut_doc *doc, yyjson_mut_val *o, const culse_perf_t *p) {
    if (p->disk_n) {
        yyjson_mut_val *a = yyjson_mut_obj_add_arr(doc, o, "disk");
        yyjson_mut_arr_add_uint(doc, a, p->read_sum / p->disk_n);
        yyjson_mut_arr_add_uint(doc, a, p->write_sum / p->disk_n);
    }
    if (p->steal_n)
        yyjson_mut_obj_add_real(doc, o, "steal", rounded_ratio(p->steal_sum, p->steal_n, 0.1));
    if (p->load_n) {
        yyjson_mut_val *a = yyjson_mut_obj_add_arr(doc, o, "load");
        yyjson_mut_arr_add_real(doc, a, rounded_ratio(p->load_one, p->load_n, 0.01));
        yyjson_mut_arr_add_real(doc, a, rounded_ratio(p->load_five, p->load_n, 0.01));
        yyjson_mut_arr_add_real(doc, a, rounded_ratio(p->load_fifteen, p->load_n, 0.01));
    }
    if (p->cpu_ms || p->mem_ms || p->io_ms) {
        yyjson_mut_val *a = yyjson_mut_obj_add_arr(doc, o, "psi");
        add_pressure(doc, a, p->cpu_us, p->cpu_ms);
        add_pressure(doc, a, p->mem_us, p->mem_ms);
        add_pressure(doc, a, p->io_us, p->io_ms);
    }
    if (p->ops_ms) {
        yyjson_mut_val *a = yyjson_mut_obj_add_arr(doc, o, "iops");
        yyjson_mut_arr_add_real(doc, a, rounded_ratio(p->read_ops, p->ops_ms, 1000.0));
        yyjson_mut_arr_add_real(doc, a, rounded_ratio(p->write_ops, p->ops_ms, 1000.0));
    }
    if (p->sent)
        yyjson_mut_obj_add_real(doc, o, "retrans", rounded_ratio(p->resent, p->sent, 100.0));
}

char *culse_proj_history_json(culse_hub_t *hub, const char *node_id,
                              const char *range, bool is_admin, culse_err_t *out_err) {
    culse_err_t chk = culse_proj_history_check(hub, node_id, range, is_admin);
    if (out_err) *out_err = chk;
    if (chk != CULSE_OK) return NULL;

    culse_storage_t *db = culse_hub_storage(hub);
    int64_t now = culse_now_utc_sec();

    const latency_window_t *w = latency_window(range);
    if (w) {
        char *body = latency_json(hub, node_id, w, now, *range == 'q');
        if (!body && out_err) *out_err = CULSE_ERR_IO;
        return body;
    }
    if (!strncmp(range, "up", 2)) {
        char *body = hub_uptime_json(hub, node_id, range, now);
        if (!body && out_err) *out_err = CULSE_ERR_IO;
        return body;
    }
    /* Unprefixed ranges keep the legacy response; the charts request metrics and
     * carrier history independently so a CPU range change never re-reads pings. */
    bool metrics_only = *range == 'm';
    if (metrics_only) ++range;
    culse_hist_point_t *mpts = calloc(360U, sizeof(*mpts));
    culse_ping_point_t *ppts = metrics_only ? NULL : calloc(1024U, sizeof(*ppts));
    if (!mpts || (!metrics_only && !ppts)) {
        free(mpts);
        free(ppts);
        if (out_err) *out_err = CULSE_ERR_NOMEM;
        return NULL;
    }

    size_t mcnt = 0, pcnt = 0;
    if (db && (culse_storage_query_metrics(db, node_id, range, now, mpts, 360U, &mcnt) != CULSE_OK ||
               (!metrics_only && culse_storage_query_ping(db, node_id, range, now, ppts, 1024U, &pcnt) != CULSE_OK))) {
        free(mpts);
        free(ppts);
        if (out_err) *out_err = CULSE_ERR_IO;
        return NULL;
    }

    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    if (doc == NULL) {
        free(mpts);
        free(ppts);
        if (out_err) *out_err = CULSE_ERR_NOMEM;
        return NULL;
    }

    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);
    add_text(doc, root, "node_id", node_id);
    add_text(doc, root, "range", range);
    if (metrics_only) yyjson_mut_obj_add_int(doc, root, "step", culse_storage_metric_step(range, 360U));
    yyjson_mut_obj_add_bool(doc, root, "fine", true); /* constant since guests get the full envelope too */
    /* The hub's clock when the window was cut, so a page can lay the points on the same time grid */
    yyjson_mut_obj_add_int(doc, root, "now", now);

    yyjson_mut_val *marr = yyjson_mut_arr(doc);
    for (size_t i = 0; i < mcnt; i++) {
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_obj_add_int(doc, o, "ts", mpts[i].ts);
        yyjson_mut_obj_add_real(doc, o, "cpu", (double)mpts[i].cpu_avg / 10.0);
        yyjson_mut_obj_add_uint(doc, o, "mem", mpts[i].mem_avg);
        yyjson_mut_obj_add_uint(doc, o, "zram", mpts[i].zram_avg);
        yyjson_mut_obj_add_uint(doc, o, "swap", mpts[i].swap_avg);
        if (metrics_only) add_perf(doc, o, &mpts[i].perf);
        if (metrics_only && mpts[i].has_connections) {
            yyjson_mut_val *pair = yyjson_mut_obj_add_arr(doc, o, "conns");
            yyjson_mut_arr_add_uint(doc, pair, mpts[i].tcp_avg);
            yyjson_mut_arr_add_uint(doc, pair, mpts[i].udp_avg);
        }
        if (mpts[i].net_missing) {
            yyjson_mut_obj_add_null(doc, o, "rx");
            yyjson_mut_obj_add_null(doc, o, "tx");
        } else {
            yyjson_mut_obj_add_uint(doc, o, "rx", mpts[i].rx_avg);
            yyjson_mut_obj_add_uint(doc, o, "tx", mpts[i].tx_avg);
            yyjson_mut_obj_add_uint(doc, o, "rx_max", mpts[i].rx_max);
            yyjson_mut_obj_add_uint(doc, o, "tx_max", mpts[i].tx_max);
        }
        yyjson_mut_obj_add_real(doc, o, "cpu_min", (double)mpts[i].cpu_min / 10.0);
        yyjson_mut_obj_add_real(doc, o, "cpu_max", (double)mpts[i].cpu_max / 10.0);
        yyjson_mut_obj_add_uint(doc, o, "mem_min", mpts[i].mem_min);
        yyjson_mut_obj_add_uint(doc, o, "mem_max", mpts[i].mem_max);
        yyjson_mut_arr_append(marr, o);
    }
    yyjson_mut_obj_add_val(doc, root, "metrics", marr);

    yyjson_mut_val *parr = yyjson_mut_arr(doc);
    for (size_t i = 0; i < pcnt; i++) {
        if (!visible_probe(hub_assigned_ping(hub, node_id, ppts[i].target_id), is_admin)) continue;
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_obj_add_int(doc, o, "ts", ppts[i].ts);
        yyjson_mut_obj_add_uint(doc, o, "target_id", ppts[i].target_id);
        if (ppts[i].loss_permille >= 1000U) {
            /* No probe answered: there is no latency to show, only the loss */
            yyjson_mut_obj_add_uint(doc, o, "loss", 100U);
            yyjson_mut_arr_append(parr, o);
            continue;
        }
        yyjson_mut_obj_add_real(doc, o, "rtt_ms", (double)ppts[i].rtt_avg_us / 1000.0);
        yyjson_mut_obj_add_real(doc, o, "loss", (double)ppts[i].loss_permille / 10.0);
        yyjson_mut_obj_add_real(doc, o, "rtt_min", (double)ppts[i].rtt_min_us / 1000.0);
        yyjson_mut_obj_add_real(doc, o, "rtt_max", (double)ppts[i].rtt_max_us / 1000.0);
        yyjson_mut_arr_append(parr, o);
    }
    yyjson_mut_obj_add_val(doc, root, "pings", parr);

    char *out = yyjson_mut_write(doc, 0, NULL);
    yyjson_mut_doc_free(doc);
    free(mpts);
    free(ppts);
    if (out_err) *out_err = (out != NULL) ? CULSE_OK : CULSE_ERR_NOMEM;
    return out;
}
