#include "../src/hub/hub_internal.h"
#include "culse/collector.h"
#include "culse/tcping.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#if CULSE_HAVE_SQLITE3
#include <sqlite3.h>
#endif

static void interfaces(void) {
    assert(culse_iface_list_valid("eth0,ens1"));
    assert(!culse_iface_list_valid("eth0,eth0"));
    assert(!culse_iface_list_valid("eth0,"));
    assert(!culse_iface_list_valid("../lo"));
    assert(!culse_iface_list_valid("lo"));
    assert(culse_iface_selection_allowed("eth0,eth1,!br0", "eth1,eth0"));
    assert(culse_iface_selection_allowed("eth0,eth1,!br0", "br0"));
    assert(!culse_iface_selection_allowed("eth0,eth1,!br0", "eth1,br0"));
    assert(!culse_iface_selection_allowed("eth0,eth1,!br0", "eth2"));
    assert(!culse_iface_selection_allowed("eth0,eth1,!br0", "eth0,eth0"));
    char path[] = "/tmp/culse-net-XXXXXX";
    int fd = mkstemp(path);
    assert(fd >= 0);
    FILE *f = fdopen(fd, "w");
    assert(f);
    fputs("Inter-| Receive |Transmit\n face | bytes\n"
          " eth0: 200 0 0 0 0 0 0 0 300\n ens1: 10 0 0 0 0 0 0 0 30\n"
          " docker0: 20 0 0 0 0 0 0 0 10\n"
          " lo: 100 0 0 0 0 0 0 0 100\n", f);
    assert(fclose(f) == 0);
    culse_msg_metrics_t m = {0};
    assert(culse_net_selected_from(path, "/missing", "eth0", &m) == CULSE_OK);
    assert(m.net_rx_total == 200 && m.net_tx_total == 300 && !strcmp(m.effective, "eth0"));
    uint64_t h = m.iface_hash;
    assert(culse_net_selected_from(path, "/missing", "eth0,ens1", &m) == CULSE_OK);
    assert(m.net_rx_total == 210 && m.net_tx_total == 330 && m.iface_hash != h);
    assert(culse_net_selected_from(path, "/missing", "docker0", &m) == CULSE_OK);
    assert(culse_net_selected_from(path, "/missing", "eth0,docker0", &m) != CULSE_OK);
    assert(culse_net_selected_from(path, "/missing", "eth0,absent", &m) != CULSE_OK);
    assert(unlink(path) == 0);
    culse_traffic_ledger_t ledger = {.rx_bytes = 10, .tx_bytes = 40};
    assert(culse_ledger_billed_bytes(&ledger, CULSE_BILL_INBOUND) == 10);
    assert(culse_ledger_billed_bytes(&ledger, CULSE_BILL_BOTH) == 50);
    (void)culse_ledger_apply_sample(&ledger, 120000, 1, "boot", 1, 200, 300);
    culse_delta_t d = culse_ledger_apply_sample(&ledger, 120002, 1, "boot", 2, 99999, 88888);
    assert(!d.rx && !d.tx);
}

static void wire_extensions(void) {
    uint8_t bytes[2048];
    size_t len = 0;
    culse_msg_ping_config_t c = {.count=1, .interfaces="eth0,ens1", .items={
        {.host="127.0.0.1", .interval_sec=60, .target_id=2, .port=0}
    }}, decoded;
    assert(culse_wire_encode_ping_config(1, &c, bytes, sizeof(bytes), &len) != CULSE_OK);
    c.net_v1 = true;
    assert(culse_wire_encode_ping_config(1, &c, bytes, sizeof(bytes), &len) == CULSE_OK);
    assert(culse_wire_decode_ping_config(bytes, len-1, NULL, &decoded) != CULSE_OK);
    assert(culse_wire_decode_ping_config(bytes, len, NULL, &decoded) == CULSE_OK);
    assert(decoded.net_v1 && !decoded.items[0].port && !strcmp(decoded.interfaces, "eth0,ens1"));
    culse_msg_metrics_t m = {.net_v1=true, .net_invalid=true, .selected="ens1",
        .available="eth0,!br0", .effective="eth0"}, copy;
    assert(culse_wire_encode_metrics(2, &m, bytes, sizeof(bytes), &len) == CULSE_OK);
    assert(culse_wire_decode_metrics(bytes, len, NULL, &copy) == CULSE_OK);
    assert(copy.net_invalid && !strcmp(copy.selected, "ens1") && !strcmp(copy.available, "eth0,!br0"));
    culse_tcping_sched_t sched;
    culse_tcping_init(&sched);
    culse_tcping_update_config(&sched, &decoded);
    culse_msg_ping_result_t result;
    assert(culse_tcping_tick(&sched, culse_now_mono_ms(), &result));
    assert(result.count == 1);
    assert(result.items[0].ok || result.items[0].rtt_us >= CULSE_PING_UNAVAILABLE);
    fprintf(stderr, "ICMP datagram loopback: %s\n", result.items[0].ok ? "reply" : "unsupported");
    strcpy(decoded.items[0].host, "10.0.0.1");
    culse_tcping_update_config(&sched, &decoded);
    assert(culse_tcping_tick(&sched, culse_now_mono_ms(), &result));
    assert(!result.items[0].ok && result.items[0].rtt_us == CULSE_PING_UNAVAILABLE);
    /* DNS and policy failures are not network timeouts. Old hubs only know 0. */
    strcpy(decoded.items[0].host, "unresolved.invalid");
    for (int i = 0; i < 3; i++) {
        decoded.items[0].port = i ? 443 : 0;
        decoded.net_v1 = i != 2;
        culse_tcping_update_config(&sched, &decoded);
        assert(culse_tcping_tick(&sched, culse_now_mono_ms(), &result));
        assert(!result.items[0].ok && result.items[0].rtt_us == (i == 2 ? 0 : CULSE_PING_DNS));
    }
}

static void exchange(void) {
    const char *xml = "<gesmes:Envelope><Cube><Cube time='2026-12-22'>"
        "<Cube currency='USD' rate='1.0690'/><Cube currency='GBP' rate='0.83609'/>"
        "<Cube currency='CNY' rate='7.1692'/><Cube currency='JPY' rate='172.84'/>"
        "<Cube currency='CAD' rate='1.5345'/></Cube></Cube></gesmes:Envelope>";
    culse_fx_t f = {0};
    assert(hub_parse_fx(xml, "2026-12-23", &f));
    assert(f.cad == 1.5345 && f.cny == 7.1692);
    assert(!hub_parse_fx(xml, "2026-12-21", &f));
    assert(!hub_parse_fx(xml, "2026-12-31", &f));
    char *bad = strdup(xml);
    assert(bad);
    strstr(bad, "CAD")[0] = 'B';
    assert(!hub_parse_fx(bad, "2026-12-23", &f));
    free(bad);
    assert(!hub_parse_fx("<Cube time='", "2026-12-23", &f));
    assert(f.cad == 1.5345 && !strcmp(f.date, "2026-12-22"));
}

#if CULSE_HAVE_SQLITE3
static void policies(culse_hub_t *h) {
    assert(strcmp(hub_billing_label(CULSE_BILL_BOTH), "上下行合计") == 0);
    assert(strcmp(hub_billing_label(CULSE_BILL_MAX), "上下行取大值") == 0);
    assert(strcmp(hub_billing_label(CULSE_BILL_INBOUND), "仅下载") == 0);
    assert(strcmp(hub_billing_label(CULSE_BILL_OUTBOUND), "仅上传") == 0);
    culse_config_t *cfg = &h->cfg;
    culse_node_cfg_t *n = &cfg->nodes[0];
    culse_node_cfg_init(n, "node");
    cfg->node_count = 1;
    cfg->ping_count = 2;
    cfg->pings[0] = (culse_ping_cfg_t){.id=1, .carrier=1, .name="CT", .host="127.0.0.1",
        .port=443, .interval_sec=60, .enabled=true};
    cfg->pings[1] = (culse_ping_cfg_t){.id=2, .carrier=3, .name="CM", .host="127.0.0.1",
        .icmp=true, .only=true, .interval_sec=60, .enabled=true};
    const char *body = "{\"group\":\"分组\",\"tags\":[\"public\",\"PUBLIC\",\"线路\"],"
        "\"overrides\":{\"cpu_warn_pct\":0,\"resource_hold_sec\":12},\"probe_ids\":[2],"
        "\"interfaces\":[\"eth0\",\"ens1\"]}";
    yyjson_doc *doc = hub_read_json(body, strlen(body));
    assert(doc && hub_node_policy(cfg, n, yyjson_doc_get_root(doc)));
    yyjson_doc_free(doc);
    assert(!strcmp(n->tags, "public,线路") && !n->public_labels);
    assert(!culse_ping_assigned(n,&cfg->pings[0]) && culse_ping_assigned(n,&cfg->pings[1]));
    cfg->rules.cpu_warn_pct = 80;
    cfg->rules.ram_warn_pct = 77;
    culse_notify_rules_t r;
    culse_effective_rules(&cfg->rules, n, &r);
    assert(!r.cpu_warn_pct && r.ram_warn_pct == 77 && r.resource_hold_sec == 12);
    n->billing_mode = CULSE_BILL_INBOUND;
    assert(culse_storage_node_save(h->storage, n, NULL) == CULSE_OK);
    assert(culse_storage_pings_save(h->storage, cfg) == CULSE_OK);
    assert(culse_storage_settings_save(h->storage, cfg) == CULSE_OK);
    culse_config_t *stored = calloc(1, sizeof(*stored));
    assert(stored);
    culse_config_init_defaults(stored);
    assert(culse_storage_config_load(h->storage, stored) == CULSE_OK);
    assert(stored->nodes[0].billing_mode == CULSE_BILL_INBOUND && stored->pings[1].icmp);
    assert(!strcmp(stored->nodes[0].interfaces, "eth0,ens1"));
    assert(culse_ping_assigned(&stored->nodes[0], &stored->pings[1]));
    assert(!culse_ping_assigned(&stored->nodes[0], &stored->pings[0]));
    assert(stored->nodes[0].override_mask == n->override_mask);
    free(stored);
    char *json = culse_proj_state_json(h, false);
    assert(json && !strstr(json, "分组") && !strstr(json, "eth0") && !strstr(json, "127.0.0.1"));
    assert(!strstr(json, "\"CT\"") && strstr(json, "\"CM\""));
    free(json);
    n->public_labels = true;
    strcpy(cfg->pings[1].host,"node.example");
    strcpy(cfg->pings[1].name,"Label NODE.EXAMPLE");

    json = culse_proj_state_json(h, false);
    assert(json && strstr(json, "分组") && !strstr(json, "overrides") && !strstr(json, "probe_ids"));
    assert(strstr(json, "\"Probe\"") && !strstr(json, "NODE.EXAMPLE"));
    free(json);
}

static void cache_diffs(culse_hub_t *h) {
    /* The first AND last bins can change as a window rolls. Compare the
     * actual overlapping rows, not just a last timestamp. */
    const char *old = "{\"metrics\":[{\"ts\":1},{\"ts\":2},{\"ts\":3},{\"ts\":4},{\"ts\":5},{\"ts\":6},{\"ts\":7}]}";
    const char *now = "{\"metrics\":[{\"ts\":2,\"rx\":1},{\"ts\":3},{\"ts\":4},{\"ts\":5},{\"ts\":6},{\"ts\":7},{\"ts\":8}]}";
    hist_cache_t *a = hub_hist_cache_put(h, "node", "m24h", false, strdup(old), 100, 0);
    char rev[sizeof(a->revision)];
    memcpy(rev, a->revision, sizeof(rev));
    assert(strlen(rev) == 16 && !strcmp(hub_history_payload(a, ""), old));
    assert(!strcmp(hub_history_payload(a, rev), "{\"unchanged\":true}"));
    hist_cache_t *b = hub_hist_cache_put(h, "node", "m24h", false, strdup(now), 70100, 0);
    assert(a == b && strcmp(b->revision, rev));
    const char *patch = hub_history_payload(b, rev);
    assert(strstr(patch, "\"_reuse\":[[1,2,5]]") && strstr(patch, "\"rx\":1") && strstr(patch,"\"ts\":8"));
    assert(!strcmp(hub_history_payload(b, "other"), now));
    assert(!hub_hist_cache_get(h,"node","m24h",true,70101));
    assert(hub_hist_cache_get(h,"node","m24h",false,70101) == b);
    char *up = hub_history_delta("{\"buckets\":[{\"start\":1,\"up\":3},{\"start\":2}]}",
                                "{\"buckets\":[{\"start\":1,\"up\":3},{\"start\":2,\"up\":4}]}");
    assert(up && strstr(up, "\"_reuse\":[[0,0,1]]") && strstr(up, "\"up\":4"));
    free(up);
    char *latency = hub_history_delta("{\"series\":[{\"carrier\":1,\"points\":[[0,2,1,1.5],[1,2,2,5]]}]}",
                                      "{\"series\":[{\"carrier\":1,\"points\":[[0,2,1,1.5],[1,2,1,6]]}]}");
    assert(latency && strstr(latency,"\"_reuse\":[[0,0,1]]") && strstr(latency, "[1,2,1,6]"));
    free(latency);
    assert(!hub_history_delta(old, "invalid"));
    hub_forget_unknown_ping_samples(h);
}

static void live_diff(void) {
    const char *a = "{\"server_ts\":1,\"is_admin\":false,\"site\":{\"title\":\"demo\"},"
                    "\"nodes\":[{\"id\":\"one\",\"name\":\"keep\",\"cpu\":12,\"age\":0}]}";
    const char *b = "{\"server_ts\":3,\"is_admin\":false,\"site\":{\"title\":\"demo\"},"
                    "\"nodes\":[{\"id\":\"one\",\"name\":\"keep\",\"cpu\":0,\"age\":null}]}";
    yyjson_doc *prev = yyjson_read(a, strlen(a), 0);
    yyjson_doc *now = yyjson_read(b, strlen(b), 0);
    assert(prev && now);
    char *patch = hub_live_delta(prev, now);
    assert(patch && strstr(patch, "\"base_ts\":1") && strstr(patch, "\"server_ts\":3"));
    assert(strstr(patch, "\"cpu\":0") && strstr(patch, "\"age\":null") && !strstr(patch, "keep"));
    free(patch);
    assert(!hub_live_delta(now, now) && !hub_live_delta(NULL, now));
    const char *invalid[] = {
        "{\"server_ts\":4,\"is_admin\":true,\"site\":{\"title\":\"demo\"},\"nodes\":[]}",
        "{\"server_ts\":4,\"is_admin\":false,\"site\":{\"title\":\"demo\"},"
        "\"nodes\":[{\"id\":\"one\",\"name\":\"keep\",\"cpu\":0}]}",
        "{\"server_ts\":4,\"is_admin\":false,\"site\":{\"title\":\"demo\"},"
        "\"nodes\":[{\"id\":\"other\",\"name\":\"keep\",\"cpu\":0,\"age\":0}]}"
    };
    for (size_t i = 0; i < sizeof(invalid)/sizeof(invalid[0]); ++i) {
        yyjson_doc *other = yyjson_read(invalid[i], strlen(invalid[i]), 0);
        assert(other && !hub_live_delta(prev, other));
        yyjson_doc_free(other);
    }
    yyjson_doc_free(now);
    yyjson_doc_free(prev);
}

static void guest_probes(culse_hub_t *h, culse_node_live_t *lv) {
    culse_ping_cfg_t *custom = &h->cfg.pings[h->cfg.ping_count++];
    *custom = (culse_ping_cfg_t){.id=73, .enabled=true, .name="private-route", .port=80,
                                 .host="route.example", .interval_sec=30};
    lv->ping_count = 1;
    lv->pings[0] = (culse_ping_sample_t){.target_id=73, .ok=1, .rtt_us=1234};
    culse_ping_row_t row = {.node_id="node", .target_id=73, .ts=culse_now_utc_sec()-120,
                            .ok=1, .rtt_us=1234};
    assert(culse_storage_flush_batch(h->storage, NULL, 0, &row, 1, NULL, 0) == CULSE_OK);
    for (int admin = 0; admin <= 1; ++admin) {
        for (int hist = 0; hist <= 1; ++hist) {
            char *body = culse_proj_state_json_ex(h, admin, hist);
            assert(body && (strstr(body, "private-route") != NULL) == admin);
            assert((strstr(body, "\"target_id\":73") != NULL) == admin);
            free(body);
        }
        culse_err_t err;
        char *legacy = culse_proj_history_json(h, "node", "1h", admin, &err);
        assert(legacy && err == CULSE_OK && (strstr(legacy, "\"target_id\":73") != NULL) == admin);
        free(legacy);
    }
    --h->cfg.ping_count;
    lv->ping_count = 0;
    culse_ping_cfg_t *p = &h->cfg.pings[1];
    strcpy(p->host, "long-private-target-name-that-exceeds-the-alias-length.example");
    culse_strlcpy(p->name, sizeof(p->name), p->host);
    char *body = culse_proj_state_json(h, false);
    assert(body && !strstr(body, "long-private-target"));
    free(body);
}

static void observations(culse_hub_t *h, culse_node_live_t *lv) {
    int64_t t = 1800000000;
    lv->presence = CULSE_NODE_ONLINE;
    /* Keep an already assigned ICMP target even after a downgrade, but
     * do not add a second one if the node is known to lack the capability. */
    lv->has_hello = true;
    lv->net_v1 = false;
    culse_node_cfg_t draft = h->cfg.nodes[0];
    assert(hub_icmp_compatible(h, &h->cfg, &draft));
    h->cfg.pings[0].icmp = true;
    assert(culse_ping_assignment(&draft, &h->cfg.pings[0], true));
    assert(!hub_icmp_compatible(h, &h->cfg, &draft));
    lv->net_v1 = true;
    assert(hub_icmp_compatible(h, &h->cfg, &draft));
    lv->pings[0] = (culse_ping_sample_t){.target_id=2, .rtt_us=CULSE_PING_DENIED};
    lv->ping_count = 1;
    assert(!hub_icmp_compatible(h, &h->cfg, &draft));
    lv->pings[0].rtt_us = CULSE_PING_DNS;
    assert(hub_icmp_compatible(h, &h->cfg, &draft));
    const culse_msg_metrics_t saved_metrics = lv->metrics;
    const bool sampled = lv->has_metrics;
    lv->hello.cpu_cores = 4;
    lv->hello.cpu_quota_milli = 1500;
    lv->has_metrics = true;
    lv->metrics.has_steal = true;
    lv->metrics.steal_permille = 34;
    lv->metrics.disk_total_bytes = 11ULL << 30;
    lv->metrics.disk_used_bytes = (10ULL << 30) + (256ULL << 20);
    char *state = culse_proj_state_json(h, true);
    assert(state && strstr(state, "\"error\":\"dns\""));
    assert(strstr(state,"\"disk_free_mib\":768") && strstr(state,"\"cpu_quota_milli\":1500"));
    assert(strstr(state,"\"steal_permille\":34"));
    free(state);
    state = culse_proj_state_json(h, false);
    assert(state && !strstr(state, "\"error\":\"dns\"") && !strstr(state, "\"target_id\":2"));
    assert(!strstr(state,"disk_free_mib") && !strstr(state,"cpu_quota_milli") && !strstr(state,"steal_permille"));
    lv->metrics = saved_metrics;
    lv->has_metrics = sampled;
    free(state);
    lv->ping_count = 0;
    h->cfg.pings[0].icmp = false;
    hub_observe(h,lv,t,1000,"abc",false,false);
    hub_observe(h,lv,t+2,3000,NULL,true,true);
    hub_observe(h,lv,t+21,22000,"abc",false,false);
    assert(lv->observation.start == t);
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h,lv,t+23,24000,NULL,true,true);
    hub_observe(h,lv,t+54,55000,NULL,false,true);
    assert(lv->observation.down && lv->observation.start == t+23);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h,lv,t+63,64000,"abc",false,false);
    assert(!lv->observation.down && lv->observation.start == t+63);
    hub_observe(h,lv,t+103,104000,NULL,false,true);
    assert(!lv->observation.start);
    culse_uptime_bucket_t b[2] = {{.start=t, .stop=t+30},{.start=t+30, .stop=t+103}};
    assert(culse_storage_buckets(h->storage, "node", b, 2));
    assert(b[0].up == 23 && b[0].down == 7 && b[0].incidents == 1);
    assert(b[1].up == 10 && b[1].down == 33 && !b[1].incidents && b[1].continued);
    culse_node_event_t events[5];
    size_t count;
    assert(culse_storage_timeline(h->storage, "node", "presence", t, 0, events, 5, &count));
    assert(count == 1 && events[0].status == 1 && events[0].stop-events[0].start == 40);
    hub_observe(h,lv,t+110,111000,"xyz",false,true);
    assert(lv->observation.start == t+110);
    assert(hub_window_start(t,24,8) == t-86400);
    assert((hub_window_start(t,7,8)+28800)%86400 == 0);
    culse_delta_t delta = {.rx=11,.tx=19};
    int64_t day = hub_window_start(t,1,8);
    hub_today(h, lv, t, &delta, false);
    assert(lv->today.rx == 11 && lv->today.tx == 19);
    hub_today(h, lv, t+2, NULL, true);
    culse_period_bytes_t period;
    assert(lv->today_gap && culse_storage_period_bytes(h->storage, lv->node_id, day, day+86400, &period));
    assert(period.partial && !period.hours);
    assert(culse_storage_period_bytes(h->storage, lv->node_id, day-86400, day, &period));
    assert(!period.partial);
    lv->today_start = 0; /* reopening today's counters after restart */
    hub_today(h, lv, t+5, NULL, false);
    assert(lv->today_gap);
    hub_today(h, lv, day+86400, NULL, false);
    assert(!lv->today_gap && !lv->today.hours);
}

static void restart_streak(culse_hub_t *h) {
    const int64_t t = 1800000000;
    culse_node_seen_t prior = { .last_seen=t-600, .online_since=t-7200, .online_boot="same" };
    culse_node_live_t *lv = culse_hub_find_live(h, "resume", true);
    assert(lv);
    for (int k=0; k<5; ++k) {
        memset(&lv->observation, 0, sizeof(lv->observation));
        lv->presence = CULSE_NODE_OFFLINE_GRACE;
        hub_resume_observation(lv, &prior, t, 1000);
        hub_observe_reconnect(h, lv, t+3, 4000);
        assert(!lv->observation.start); /* not even a fresh handshake is a sample */
        lv->presence = CULSE_NODE_ONLINE;
        int delay = k==3 ? 30 : 5;
        hub_observe(h, lv, t+delay, 1000+1000U*(unsigned)delay,
                    k==1 ? "new" : k==2 ? "" : "same", false, false);
        assert(lv->observation.start == t+delay);
        assert(lv->observation.online_since == (k==0 ? t-7200 : t+delay));
        if (!k) {
            hub_observe(h, lv, t+7, 8000, "same", false, true);
            culse_uptime_bucket_t b = { .start=t-600, .stop=t+7 };
            assert(culse_storage_buckets(h->storage, "resume", &b, 1));
            assert(b.up==2 && b.down==0); /* no fabricated coverage during downtime */
        }
        if (k==3) prior.last_seen=t+1; /* future timestamp */
    }
}

static void disconnect_clock(culse_hub_t *h) {
    const int64_t t = 1799998000;
    culse_node_live_t *lv = culse_hub_find_live(h, "clock", true);
    assert(lv);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t, 1000, "boot", false, false);
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+25, 26000, NULL, true, true);
    hub_observe(h, lv, t+32, 33000, NULL, false, false);
    assert(!lv->observation.down); /* Only seven seconds disconnected. */
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t+32, 33000, "boot", false, false);
    hub_observe(h, lv, t+75, 76000, NULL, false, false);
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+80, 81000, NULL, true, true);
    hub_observe(h, lv, t+110, 111000, NULL, false, true);
    assert(lv->observation.down && lv->observation.start == t+80);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t+115, 116000, "boot", false, true);
    assert(culse_hub_flush_now(h) == CULSE_OK);
    culse_uptime_bucket_t b = {.start=t, .stop=t+115};
    assert(culse_storage_buckets(h->storage, "clock", &b, 1));
    assert(b.up == 20 && b.down == 35 && b.incidents == 1);
    hub_observe(h, lv, t+132, 133000, "boot", false, true);
    assert(lv->observation.start == t+132); /* 17 seconds of heartbeats are not continuous metrics. */
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+134, 135000, NULL, true, true);
    hub_observe_reconnect(h, lv, t+138, 139000);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t+153, 154000, "boot", false, true);
    assert(lv->observation.start == t+153); /* no metrics for 15 seconds after the handshake */
    /* A handshake without a sample cannot move the end of the last observed
     * interval, but the second disconnect still gets its own grace clock. */
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+155, 156000, NULL, true, true);
    hub_observe_reconnect(h, lv, t+158, 159000);
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+159, 160000, NULL, true, true);
    assert(lv->observation.saved == t+155);
    hub_observe(h, lv, t+185, 186000, NULL, false, false);
    assert(!lv->observation.down);
    hub_observe(h, lv, t+189, 190000, NULL, false, true);
    assert(lv->observation.down && lv->observation.start == t+159);
    assert(culse_hub_flush_now(h) == CULSE_OK);
    b = (culse_uptime_bucket_t){.start=t+153, .stop=t+189};
    assert(culse_storage_buckets(h->storage, "clock", &b, 1));
    assert(b.up == 2 && b.down == 30);
    hub_observe_reconnect(h, lv, t+190, 191000);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t+190, 191000, "boot", false, true);
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+192, 193000, NULL, true, true);
    hub_observe_reconnect(h, lv, t+205, 206000);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t+206, 207000, "boot", false, true);
    assert(lv->observation.start == t+190);
}

static void pending_intervals(culse_hub_t *h, const char *file) {
    sqlite3 *control = NULL;
    assert(sqlite3_open(file, &control) == SQLITE_OK);
    const int64_t t = 1799996000;
    culse_node_live_t *lv = culse_hub_find_live(h, "retry", true);
    assert(lv);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t, 1000, "a", false, false);
    assert(sqlite3_exec(control, "CREATE TRIGGER fail_interval BEFORE INSERT ON availability"
                                " BEGIN SELECT RAISE(ABORT,'injected write error'); END", NULL, NULL, NULL) == SQLITE_OK);
    lv->presence = CULSE_NODE_OFFLINE_GRACE;
    hub_observe(h, lv, t+4, 5000, NULL, true, true);
    hub_observe(h, lv, t+40, 41000, NULL, false, true);
    assert(culse_hub_flush_now(h) == CULSE_ERR_IO);
    lv->presence = CULSE_NODE_ONLINE;
    hub_observe(h, lv, t+44, 45000, "a", false, true);
    hub_observe(h, lv, t+46, 47000, "a", false, true);
    for (int i = 0; i < 2; ++i) {
        culse_uptime_bucket_t b = {.start=t, .stop=t+46};
        assert(culse_storage_buckets(h->storage, "retry", &b, 1));
        assert(b.up == 6 && b.down == 40 && b.incidents == 1);
        if (!i) assert(sqlite3_exec(control, "DROP TRIGGER fail_interval", NULL, NULL, NULL) == SQLITE_OK);
        assert(culse_hub_flush_now(h) == CULSE_OK);
    }
    assert(sqlite3_close(control) == SQLITE_OK);
}

static void retry_today(culse_hub_t *h, const char *file) {
    const int64_t t = 1800000000;
    culse_node_live_t *lv = culse_hub_find_live(h, "today", true);
    assert(lv);
    culse_metric_row_t usage = {.node_id="today", .ts=t, .rx_delta=310, .tx_delta=410, .samples=1};
    assert(culse_storage_flush_batch(h->storage, &usage, 1, NULL, 0, NULL, 0) == CULSE_OK);
    sqlite3 *control = NULL;
    assert(sqlite3_open(file, &control) == SQLITE_OK);
    /* The hourly totals remain intact, but their gap metadata is temporarily unreadable. */
    assert(sqlite3_exec(control, "ALTER TABLE traffic_gaps RENAME TO unavailable", NULL, NULL, NULL) == SQLITE_OK);
    culse_delta_t d = {.rx=7, .tx=9};
    hub_today(h, lv, t+1, &d, false);
    assert(lv->today_retry);
    assert(sqlite3_exec(control, "ALTER TABLE unavailable RENAME TO traffic_gaps", NULL, NULL, NULL) == SQLITE_OK);
    assert(sqlite3_close(control) == SQLITE_OK);
    hub_today(h, lv, t+70, &d, false);
    assert(!lv->today_gap && !lv->today_retry && lv->today.rx == 324 && lv->today.tx == 428);
    hub_today(h, lv, t+130, NULL, false);
    assert(!lv->today_gap && !lv->today_retry && lv->today.rx == 324 && lv->today.tx == 428);
}

static void retry_today_after_flush(culse_hub_t *h, const char *file) {
    const int64_t t = 1800000000;
    culse_node_live_t *lv = culse_hub_find_live(h, "durable", true);
    sqlite3 *control = NULL;
    assert(lv && sqlite3_open(file, &control) == SQLITE_OK);
    assert(sqlite3_exec(control, "ALTER TABLE traffic_gaps RENAME TO missing", NULL, NULL, NULL) == SQLITE_OK);
    culse_delta_t d = {.rx=7, .tx=9};
    hub_today(h, lv, t, &d, false);
    assert(lv->today_retry && !h->flush_acc_cnt);
    h->flush_acc_cnt = 1;
    culse_strlcpy(h->flush_acc[0].node_id, sizeof(h->flush_acc[0].node_id), "durable");
    h->flush_acc[0].ts_min = t;
    h->flush_acc[0].rx_delta = d.rx;
    h->flush_acc[0].tx_delta = d.tx;
    h->flush_acc[0].samples = 1;
    assert(culse_hub_flush_now(h) == CULSE_OK);
    assert(sqlite3_exec(control, "ALTER TABLE missing RENAME TO traffic_gaps", NULL, NULL, NULL) == SQLITE_OK);
    assert(sqlite3_close(control) == SQLITE_OK);
    hub_today(h, lv, t+40, NULL, false);
    assert(!lv->today_retry && lv->today.rx == 7 && lv->today.tx == 9);
}

static void restart_budget(culse_hub_t *h) {
    const int64_t t = 1799986000;
    culse_node_live_t *lv = culse_hub_find_live(h, "burst", true);
    assert(lv);
    lv->presence = CULSE_NODE_ONLINE;
    for (int i = 0; i < 20; ++i)
        hub_observe(h, lv, t+i, 1000U*(uint64_t)(1+i), i%2 ? "x" : "y", false, false);
    culse_node_event_t rows[8];
    size_t count;
    assert(culse_storage_timeline(h->storage, "burst", "presence", t, 0, rows, 8, &count));
    assert(count == 1 && !strcmp(rows[0].detail, "reboot"));
    hub_observe(h, lv, t+65, 66000, "z", false, false);
    assert(culse_storage_timeline(h->storage, "burst", "presence", t, 0, rows, 8, &count));
    assert(count == 2 && rows[1].rule.observed == 19);
    assert(culse_storage_incident(h->storage, "burst", t, "resource", "CPU", "limit", 0));
    for (int i = 0; i < 516; ++i)
        assert(culse_storage_incident(h->storage, "burst", t+80+i, "presence", "reboot", "boot_changed", 3));
    assert(culse_storage_monitor_prune(h->storage, t+1000));
    assert(culse_storage_timeline(h->storage, "burst", "resource", t, 0, rows, 8, &count));
    assert(count == 1 && rows[0].status == 0);
    int64_t cursor = 0;
    size_t total = 0;
    do {
        assert(culse_storage_timeline(h->storage, "burst", "presence", t, cursor, rows, 8, &count));
        if (count) cursor = rows[count-1].id;
        total += count;
    } while (count);
    assert(total == 512);
}

static void quality(culse_hub_t *h, culse_node_live_t *lv) {
    const culse_ping_cfg_t *p = &h->cfg.pings[1];
    int64_t t = 1800000000;
    culse_ping_sample_t v = {.target_id=2};
    h->cfg.rules.network_enabled = true;
    lv->presence = CULSE_NODE_ONLINE;
    lv->last_metric_ms = 1000;
    for (int i = 0; i < 6; ++i) {
        v.rtt_us = i == 1 ? CULSE_PING_DNS : i == 2 ? CULSE_PING_DENIED : 0;
        hub_check_quality(h, lv, p, &v, t+i*60, 1000);
        if (i < 5) assert(!lv->quality[2].since);
        if (i == 4) hub_refresh_quality(h, false); /* unrelated node edit */
    }
    assert(lv->quality[2].since == t+300);
    assert(!lv->quality[2].notified && lv->quality[2].unconfigured);
    v.ok = 1;
    v.rtt_us = 250000;
    hub_check_quality(h, lv, p, &v, t+360,1000);
    assert(lv->quality[2].since);
    hub_check_quality(h, lv, p, &v, t+420,1000);
    assert(!lv->quality[2].since);
    v.rtt_us++;
    assert(!lv->quality[2].unconfigured);
    for (int i = 8; i <= 10; ++i) hub_check_quality(h, lv, p, &v, t+i*60,1000);
    assert(lv->quality[2].since == t+600);
    culse_node_event_t rows[5];
    size_t count;
    assert(culse_storage_timeline(h->storage, "node", "network", t, 0, rows, 5, &count));
    assert(count == 2 && !strcmp(rows[0].reason,"latency") && rows[1].status == 1);
    assert(rows[0].rule.threshold == 250 && rows[0].rule.consecutive == 3);
    assert(rows[0].rule.observed > 250 && rows[0].rule.observed < 251 && rows[1].rule.observed == 0);
    assert(rows[1].rule.consecutive == 3 && rows[1].rule.icmp == p->icmp);
    assert(culse_storage_monitor_start(h->storage));
    assert(culse_storage_timeline(h->storage, "node", "network", t, 0, rows, 5, &count));
    assert(rows[0].status == 2);
    /* Threshold inherits, hold time comes from the node. Later changes must
     * not rewrite the measurement or effective rule in the event. */
    lv->metrics.mem_used_bytes = 82;
    lv->metrics.mem_total_bytes = 100;
    for (uint64_t ms = 10000; ms <= 22000; ms += 2000)
        hub_check_resources(h, lv, &h->cfg.nodes[0], ms);
    h->cfg.rules.ram_warn_pct = 91;
    assert(culse_storage_timeline(h->storage, "node", "resource", 0, 0, rows, 5, &count));
    assert(count == 1 && rows[0].rule.observed == 82 && rows[0].rule.threshold == 77);
    assert(rows[0].rule.hold_sec == 12 && !rows[0].rule.threshold_override && rows[0].rule.hold_override);
    h->cfg.rules.ram_warn_pct = 77;
    lv->metrics.mem_used_bytes = 20;
    for (uint64_t ms = 24000; ms < 36000; ms += 2000)
        hub_check_resources(h, lv, &h->cfg.nodes[0], ms);
    assert(culse_storage_timeline(h->storage, "node", "resource", 0, 0, rows, 5, &count));
    assert(count == 1 && rows[0].status == 0);
    hub_check_resources(h, lv, &h->cfg.nodes[0], 36000);
    assert(culse_storage_timeline(h->storage, "node", "resource", 0, 0, rows, 5, &count));
    assert(count == 1 && rows[0].status == 1);
}

static void serial_probes(culse_hub_t *h) {
    const int64_t t = 1800000000;
    culse_node_live_t *lv = culse_hub_find_live(h, "serial", true);
    assert(lv);
    lv->presence = CULSE_NODE_ONLINE;
    const size_t count = h->cfg.ping_count;
    culse_ping_cfg_t saved[2] = {h->cfg.pings[0],h->cfg.pings[1]};
    h->cfg.ping_count = 8;
    for (unsigned i = 0; i < 8; ++i)
        h->cfg.pings[i] = (culse_ping_cfg_t){.id=i+1, .enabled=true, .interval_sec=5, .carrier=i ? 0 : 1};
    culse_node_cfg_init(&h->cfg.nodes[h->cfg.node_count++], "serial");
    culse_ping_sample_t lost = {.target_id=1};
    const int times[] = {0, 20, 90, 110, 130};
    for (int i = 0; i < 5; ++i) {
        uint64_t ms = 1000U + (uint64_t)times[i]*1000;
        lv->last_metric_ms = ms;
        hub_check_quality(h, lv, &h->cfg.pings[0], &lost, t+times[i], ms);
        if (i < 4) assert(!lv->quality[0].since); /* genuine gaps still reset */
    }
    assert(lv->quality[0].since == t+130);
    --h->cfg.node_count;
    h->cfg.ping_count = count;
    h->cfg.pings[0] = saved[0];
    h->cfg.pings[1] = saved[1];
}

static void series(culse_hub_t *h) {
    int64_t t = 1800000000;
    culse_ping_row_t p[] = {
        {.node_id="node", .target_id=2, .ts=t, .rtt_us=5000, .ok=1},
        {.node_id="node", .target_id=2, .ts=t+5, .rtt_us=7000, .ok=1},
        {.node_id="node", .target_id=2, .ts=t+65, .ok=0},
        {.node_id="node", .target_id=2, .ts=t+180, .ok=0}
    };
    assert(culse_storage_flush_batch(h->storage, NULL,0,p,4,NULL,0) == CULSE_OK);
    culse_latency_t b[3] = {0};
    assert(culse_storage_latency(h->storage,"node",2,t,t+360,120,b,3));
    assert(b[0].sent == 3 && b[0].answered == 2 && b[0].sum_us == 12000);
    assert(b[1].sent == 1 && !b[1].answered && !b[2].sent);
    assert(culse_storage_metric_step("1h",360) == 60);
    assert(culse_storage_metric_step("24h",360) == 240);
    assert(culse_storage_metric_step("7d",360) == 1800);
    assert(culse_storage_metric_step("30d",360) == 7200);
    assert(culse_storage_metric_step("1y",360) == 90000);
    /* The current bucket ends at the last complete minute, never at a future boundary. */
    memset(b, 0, sizeof(b));
    assert(culse_storage_latency(h->storage, "node", 2, t, t+60, 120, b, 3));
    assert(b[0].sent == 2 && !b[1].sent);
    const int64_t noon = 1800000000/86400*86400 + 4*3600; /* 12:00 in UTC+8 */
    int64_t cut = noon+45*60;
    int64_t start = hub_latency_start(cut, 14400, 180);
    assert(start + 179*14400 == noon);
    assert(hub_latency_start(noon, 14400, 180) == noon - 180*14400);
    assert(hub_latency_start(cut, 86400, 365)+364*86400 == noon-12*3600);
    assert(hub_latency_start(cut, 600, 144) == cut - 86400);
    int64_t prev = culse_now_utc_sec()/60*60 - 1;
    hub_hist_cache_put(h, "node", "p24h", false, strdup("old minute"), 1234, prev);
    assert(!hub_hist_cache_get(h, "node", "p24h", false, 1235));
    hub_hist_cache_put(h, "node", "p7d", false, strdup("cached"), 1234, prev);
    assert(hub_hist_cache_get(h, "node", "p7d", false, 1234+299999));
    assert(!hub_hist_cache_get(h, "node", "p7d", false, 1234+300000));
    hub_hist_cache_put(h, "node", "p1y", false, strdup("cached"), 1234, prev);
    assert(hub_hist_cache_get(h, "node", "p1y", false, 1234+1799999));
    assert(!hub_hist_cache_get(h, "node", "p1y", false, 1234+1800000));
    hub_forget_unknown_ping_samples(h); /* drop the test entries */
    culse_err_t result;
    /* Real-time projection fixtures must not leak into the fixed-date annual rollup. */
    culse_storage_t *saved_storage = h->storage;
    h->storage = NULL;
    assert(culse_storage_open(":memory:", &h->storage) == CULSE_OK);
    culse_metric_row_t extra = {.node_id="node", .ts=culse_now_utc_sec()-120,
        .perf={.cpu_us=125000,.cpu_ms=2000,.io_ms=2000,.ops_ms=2000,.read_ops=7,
               .steal_sum=25,.steal_n=2,.disk_n=1,.read_sum=1536,.sent=1000,.resent=3}};
    assert(culse_storage_flush_batch(h->storage,&extra,1,NULL,0,NULL,0) == CULSE_OK);
    char *metrics = culse_proj_history_json(h, "node", "m24h", false, &result);
    assert(metrics && result == CULSE_OK && strstr(metrics, "\"range\":\"24h\"") &&
           strstr(metrics, "\"pings\":[]") && strstr(metrics, "\"metrics\":"));
    assert(strstr(metrics,"\"psi\":[6.25,null,0.0]") && strstr(metrics,"\"iops\":[3.5,0.0]"));
    assert(strstr(metrics,"\"steal\":1.25") && strstr(metrics,"\"retrans\":0.3") && strstr(metrics,"\"disk\":[1536,0]"));
    assert(!strstr(metrics,"steal_permille") && !strstr(metrics,"out_segs"));
    free(metrics);
    culse_storage_close(h->storage);
    h->storage = saved_storage;
    assert(culse_proj_history_check(h, "node", "mup7d", false) == CULSE_ERR_INVAL);
    assert(culse_proj_history_check(h, "node", "mp1y", false) == CULSE_ERR_INVAL);
    const char *ranges[] = {"p10m","p30m","p1h","p6h","p12h","p24h","p2d","p4d","p7d","p30d","p1y",
                            "up24h","up7d","up30d"};
    for (size_t i = 0; i < sizeof(ranges)/sizeof(*ranges); ++i) {
        culse_err_t err;
        char *body = culse_proj_history_json(h, "node", ranges[i], false, &err);
        assert(err == CULSE_OK && body && !strstr(body, "127.0.0.1"));
        assert(strstr(body, i < 11 ? "\"carrier\":3" : "\"buckets\""));
        free(body);
    }
}

static void exact_quality(culse_hub_t *h) {
    int64_t end = culse_now_utc_sec()/60*60, t = end-420;
    const uint16_t id = h->cfg.pings[1].id; /* the assigned carrier only */
    culse_ping_row_t rows[8] = {0};
    const int offset[] = {0,30,60,90,120,255,285,315};
    const uint32_t rtt[] = {1000, 3000, 0, 9000, 5000, 7000, 21000, 4000};
    for (unsigned i=0; i<8; ++i) {
        rows[i] = (culse_ping_row_t){.node_id="node", .ts=t+offset[i], .target_id=id,
            .rtt_us=rtt[i], .ok=i != 2, .interval=i==6 ? 60 : 30};
    }
    assert(culse_storage_flush_batch(h->storage,NULL,0,rows,7,NULL,0) == CULSE_OK);
    culse_quality_t q;
    assert(culse_storage_quality(h->storage,"node",id,t,end,rows+7,1,&q));
    assert(q.complete && q.sent==8 && q.answered==7 && q.p50_us==5000 && q.p95_us==21000);
    assert(q.pairs==2 && q.change_us==6000 && q.last_loss==t+60);
    assert(!culse_storage_quality(h->storage,"node",id,t-86400,end,NULL,0,&q));
    assert(culse_storage_quality(h->storage,"node",id,t+60,t+120,NULL,0,&q));
    assert(q.sent==2 && q.answered==1 && !q.pairs && q.p50_us==9000);
    assert(culse_proj_history_check(h, "node", "q2d", false) == CULSE_ERR_INVAL);
    culse_err_t err;
    char *v = culse_proj_history_json(h,"node","q10m",false,&err);
    assert(v && err == CULSE_OK && strstr(v,"\"p95\":21") && strstr(v,"\"variation\":3"));
    assert(!strstr(v,"host") && !strstr(v,"points") && !strstr(v,"127.0.0.1") && !strstr(v,"\"target_id\":1"));
    free(v);
    rows[7].interval = 0; /* upgraded historical minute without individual replies */
    assert(culse_storage_flush_batch(h->storage,NULL,0,rows+7,1,NULL,0) == CULSE_OK);
    assert(culse_storage_quality(h->storage,"node",id,t,end,NULL,0,&q));
    assert(!q.complete && !q.p95_us);
}

static void missing_network(culse_hub_t *h, const char *file) {
    /* A missing interface is not a measured zero. Keep CPU, exclude bad rates
     * and do not mark an hour with just missing samples as traffic coverage. */
    int64_t t = 1800000000;
    culse_msg_metrics_t m = {.cpu_permille=400, .net_rx_bps=120, .net_tx_bps=30, .tcp_conns=18};
    m.perf_mask = CULSE_PERF_CPU | CULSE_PERF_IOPS | CULSE_PERF_TCP | CULSE_PERF_LOAD;
    m.perf_ms = 2000;
    m.stalled_us[0] = 400000;
    m.reads = 30;
    m.writes = 5;
    m.out_segs = 400;
    m.retrans_segs = 12;
    m.load5_x100 = 125;
    m.has_steal = m.has_disk_io = true;
    m.steal_permille = 15;
    m.disk_read_bps = 65536;
    assert(hub_coalesce_metric_sample(h, "node", t, &m, 300, 100));
    m.perf_mask = 0;
    m.has_steal = m.has_disk_io = false;
    m.cpu_permille = 600;
    m.net_invalid = true;
    m.tcp_conns = 30;
    assert(hub_coalesce_metric_sample(h, "node", t+2, &m, 50, 25));
    assert(culse_hub_flush_now(h) == CULSE_OK);
    assert(hub_coalesce_metric_sample(h, "node", t+4, &m, 50, 25));
    assert(hub_coalesce_metric_sample(h, "node", t+3600, &m, 0, 0));
    assert(culse_hub_flush_now(h) == CULSE_OK);
    culse_period_bytes_t period;
    assert(culse_storage_period_bytes(h->storage, "node", t, t+7200, &period));
    assert(period.hours == 1 && period.rx == 300 && period.tx == 100);
    culse_hist_point_t pts[360];
    size_t count = 0;
    /* One lost probe plus 99 replies in the same hour, with an RTT sum
     * that cannot be recovered by multiplying a rounded average. */
    culse_ping_row_t probes[100] = {0};
    for (int i = 0; i < 100; ++i) {
        probes[i] = (culse_ping_row_t){ .node_id="node", .target_id=70, .ts=t+i*5,
            .ok=i!=0, .rtt_us=i==0 ? 0U : i==1 ? 10001U : 10000U };
    }
    assert(culse_storage_flush_batch(h->storage, NULL,0,probes,100,NULL,0) == CULSE_OK);
    assert(culse_storage_rollup_and_prune(h->storage, t+7200) == CULSE_OK);
    culse_latency_t long_window[30] = {0};
    assert(culse_storage_latency(h->storage,"node",70,t,t+30*86400,86400,long_window,30));
    assert(long_window[0].sent == 100 && long_window[0].answered == 99 && long_window[0].sum_us == 990001);
    const char *ranges[] = {"24h","7d","1y"};
    for (unsigned i = 0; i < 3; ++i) {
        assert(culse_storage_query_metrics(h->storage, "node", ranges[i], t+7200, pts, 360, &count) == CULSE_OK);
        assert(count && !pts[0].net_missing && pts[0].rx_avg == 120 && pts[0].tx_avg == 30);
        assert(pts[0].has_connections && pts[0].udp_avg == 0);
        const culse_perf_t *perf = &pts[0].perf;
        assert(perf->cpu_us == 400000 && perf->cpu_ms == 2000 && !perf->mem_ms);
        assert(perf->disk_n == 1 && perf->read_sum == 65536 && perf->load_five == 125);
        assert(perf->steal_n == 1 && perf->steal_sum == 15 && perf->read_ops == 30 && perf->ops_ms == 2000);
        assert(perf->sent == 400 && perf->resent == 12);
        assert(pts[0].tcp_avg == (i == 2 ? 27U : 26U));
        if (i != 2) {
            assert(count == 2 && pts[1].net_missing && pts[1].cpu_avg == 600);
            assert(pts[1].has_connections && pts[1].tcp_avg == 30);
            assert(pts[0].cpu_avg >= 533 && pts[0].cpu_avg <= 534);
        }
    }
    /* A pre-upgrade hourly row must remain an explicit gap, not 0 TCP/UDP. */
    sqlite3 *control = NULL;
    assert(sqlite3_open(file, &control) == SQLITE_OK);
    assert(sqlite3_exec(control, "UPDATE metrics_1h SET tcp_sum=NULL,udp_sum=NULL,conn_samples=NULL "
                         "WHERE node_id='node'", NULL, NULL, NULL) == SQLITE_OK);
    assert(sqlite3_close(control) == SQLITE_OK);
    assert(culse_storage_query_metrics(h->storage, "node", "1y", t+7200, pts, 360, &count) == CULSE_OK);
    assert(count && !pts[0].has_connections && pts[0].rx_avg == 120);
}

static void renewals(culse_hub_t *h) {
    culse_node_cfg_t *n = &h->cfg.nodes[0];
    strcpy(n->expires_at, "2026-12-31");
    h->cfg.rules.renewal_custom = true;
    assert(culse_hub_check_expiry_alerts(h,"2026-12-24") == 1);
    assert(culse_hub_check_expiry_alerts(h,"2026-12-27") == 0);
    assert(culse_hub_check_expiry_alerts(h,"2026-12-28") == 1);
    h->live[0].expiry_alerted_date[0] = 0;
    assert(culse_hub_check_expiry_alerts(h,"2026-12-28") == 0);
    n->bill_cycle = CULSE_CYCLE_ONCE;
    assert(culse_hub_check_expiry_alerts(h,"2026-12-30") == 0);
}
#endif

int main(void) {
    interfaces();
    wire_extensions();
    exchange();
#if CULSE_HAVE_SQLITE3
    char dir[] = "/tmp/culse-monitor-XXXXXX", file[128];
    assert(mkdtemp(dir));
    snprintf(file,sizeof(file),"%s/data.db",dir);
    culse_hub_t *h = calloc(1, sizeof(*h));
    assert(h);
    culse_config_init_defaults(&h->cfg);
    assert(culse_storage_open(file, &h->storage) == CULSE_OK);
    assert(culse_storage_config_load(h->storage, &h->cfg) == CULSE_OK);
    const culse_notify_rules_t *r = &h->cfg.rules;
    assert(r->cpu_warn_pct == 80 && r->ram_warn_pct == 80 && r->disk_warn_pct == 80);
    assert(r->resource_hold_sec == 300 && !r->rx_warn_mbps && !r->tx_warn_mbps);
    assert(r->daily_warn_gib == 50 && !r->report_daily && !r->report_weekly && !r->report_monthly);
    assert(!r->network_enabled && r->network_ms == 250 && r->network_count == 3 && r->network_mask == 7);
    assert(r->renewal_custom && r->renewal_count == 3 && r->renewal_hour == 9);
    policies(h);
    live_diff();
    cache_diffs(h);
    culse_node_live_t *lv = culse_hub_find_live(h,"node",true);
    assert(lv);
    guest_probes(h,lv);
    observations(h,lv);
    restart_streak(h);
    disconnect_clock(h);
    pending_intervals(h, file);
    retry_today(h, file);
    retry_today_after_flush(h, file);
    restart_budget(h);
    quality(h,lv);
    serial_probes(h);
    series(h);
    exact_quality(h);
    missing_network(h, file);
    renewals(h);
    assert(culse_storage_node_delete(h->storage,"node") == CULSE_OK);
    culse_storage_close(h->storage);
    free(h);
    assert(unlink(file) == 0 && rmdir(dir) == 0);
#endif
    fprintf(stderr, "PASS test_monitor: policies, net-v1, rates, observations, traffic, alerts and latency\n");
    return 0;
}
