#include "../src/hub/hub_internal.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if CULSE_HAVE_SQLITE3
static void forecast(culse_hub_t *h, culse_node_cfg_t *n, culse_node_live_t *lv) {
    const int64_t day = 86400, end = 1797292800, now = end + 3600; /* Dec 15 UTC */
    const uint64_t gb = 1ULL<<30;
    n->reset_day = 1;
    n->traffic_quota_gb = 240;
    lv->ledger = (culse_traffic_ledger_t){ .rx_bytes=120*gb, .tx_bytes=168*gb, .cycle_key=202612 };
    assert(!hub_forecast(h, n, lv, now));
    culse_metric_row_t rows[72] = {0};
    for (size_t i=0; i<72; ++i) {
        strcpy(rows[i].node_id, n->id);
        rows[i].ts = end - 3*day + (int64_t)i*3600;
        rows[i].traffic_only = true;
        rows[i].rx_delta = gb;
        rows[i].tx_delta = gb/2;
    }
    assert(culse_storage_flush_batch(h->storage, rows, 72, NULL, 0, NULL, 0) == CULSE_OK);
    assert(!hub_forecast(h,n,lv,now)); /* no availability evidence */
    assert(culse_storage_interval(h->storage, n->id, end-3*day, end, true));
    n->billing_mode = CULSE_BILL_INBOUND;
    assert(hub_forecast(h,n,lv,now) == end+5*day);
    n->billing_mode = CULSE_BILL_OUTBOUND;
    assert(hub_forecast(h,n,lv,now) == end+6*day);
    n->billing_mode = CULSE_BILL_MAX;
    assert(hub_forecast(h,n,lv,now) == end+5*day); /* receive overtakes transmit */
    n->billing_mode = CULSE_BILL_BOTH;
    assert(!hub_forecast(h,n,lv,now)); /* already exhausted */
    n->traffic_quota_gb = 360;
    assert(hub_forecast(h,n,lv,now) == end+2*day);
    assert(lv->forecast_days == 3);
    n->forecast_since = end-3*day+1;
    assert(!hub_forecast(h,n,lv,now));
    n->forecast_since = 0;
    n->traffic_quota_gb = 5000;
    assert(!hub_forecast(h,n,lv,now)); /* the next reset wins */
    n->traffic_quota_gb = 360;
    n->reset_day = 14;
    assert(!hub_forecast(h,n,lv,now));
    n->reset_day = 1;
    n->billing_mode = CULSE_BILL_INBOUND;
    n->traffic_quota_gb = 240;
    assert(hub_forecast(h,n,lv,now) == end+5*day);
    lv->net_baseline_pending = true;
    assert(!hub_forecast(h,n,lv,now));
    lv->net_baseline_pending = false;
    n->reset_day = 27;
    assert(!hub_forecast(h,n,lv,now)); /* ledger not yet rebased */
    lv->ledger.cycle_key = 202611;
    assert(hub_forecast(h,n,lv,now) == end+5*day); /* previous month */
    rows[0].rx_delta = 32*gb;
    rows[0].tx_delta = 0;
    assert(culse_storage_flush_batch(h->storage, rows, 1, NULL, 0, NULL, 0) == CULSE_OK);
    assert(!hub_forecast(h,n,lv,now)); /* a single large spike makes the forecast unreliable */
    n->billing_mode = CULSE_BILL_OUTBOUND;
    assert(hub_forecast(h,n,lv,now) == end+6*day); /* same spike is immaterial for upload-only */
    assert(culse_storage_mark_gap(h->storage, n->id, end));
    assert(!hub_forecast(h,n,lv,now)); /* UTC gap survives a Beijing day change */
    assert(!hub_forecast(h,n,lv,end+20*3600));
    assert(!hub_forecast(h,n,lv,now+day)); /* the missing hour is now in a prior day */
}
static void quiet_hours(culse_hub_t *h, culse_node_cfg_t *n, culse_node_live_t *lv) {
    int64_t t = culse_now_utc_sec();
    h->cfg.rules.cpu_warn_pct = 80;
    h->cfg.rules.resource_hold_sec = 2;
    lv->presence = CULSE_NODE_ONLINE;
    lv->metrics.cpu_permille = 900;
    assert(!hub_maintenance(h, n, t+7*86400+1, t));
    assert(hub_maintenance(h, n, t+1800, t));
    hub_check_resources(h, lv, n, 2000);
    hub_check_resources(h, lv, n, 5000);
    assert(lv->resources[0].incident && !h->event_count);
    culse_config_t *loaded = calloc(1, sizeof(*loaded));
    assert(loaded && culse_storage_config_load(h->storage, loaded) == CULSE_OK);
    assert(loaded->nodes[0].mute_until == t+1800);
    free(loaded);
    char *json = culse_proj_state_json(h, false);
    assert(json && !strstr(json, "mute_until") && !strstr(json, "access_state"));
    free(json);
    lv->metrics.cpu_permille = 100;
    hub_check_resources(h, lv, n, 6000);
    hub_check_resources(h, lv, n, 9000);
    assert(!lv->resources[0].incident);
    hub_operations_tick(h, t+1799, 9000);
    assert(n->mute_until);
    hub_operations_tick(h, t+1800, 10000);
    assert(!n->mute_until && !h->event_count);
    assert(hub_maintenance(h, n, t+7200, t));
    lv->metrics.cpu_permille = 900;
    hub_check_resources(h, lv, n, 11000);
    hub_check_resources(h, lv, n, 14000);
    assert(lv->resources[0].incident);
    assert(hub_maintenance(h, n, 0, t+60));
    assert(!n->mute_until && !lv->resources[0].route.waiting);
}

static void security_channels(culse_hub_t *h) {
    int64_t enabled = 1;
    assert(culse_storage_report_cursor(h->storage, "security_notify", &enabled, true));
    culse_http_req_t req = {0};
    strcpy(h->cfg.webhook_url, "http://legacy.invalid/hook");
    assert(!culse_webhook_allowed(h->cfg.webhook_url));
    hub_security_record(h, &req, "password");
    assert(!h->event_count);
    h->cfg.webhook_url[0] = 0;

    hub_security_record(h, &req, "failed");
    int64_t row = h->failure_row;
    uint64_t until = h->login_failure_after;
    hub_security_record(h, &req, "failed");
    hub_security_flush(h, until - 1);
    assert(row && h->failure_row == row && h->failure_count == 2 && h->login_failure_after == until);
    hub_security_flush(h, until);
    assert(!h->failure_row && !h->failure_count);
    hub_security_record(h, &req, "failed");
    assert(h->failure_row > row && h->failure_count == 1);
}

static void stop_agent(culse_hub_t *h, culse_node_cfg_t *n) {
    char old[128], replacement[128], code[128], id[32];
    assert(hub_rotate_node_token(h, n, old));
    assert(culse_auth_verify_node_token(&h->auth, old, id, sizeof(id)));
    assert(culse_auth_enroll_issue(&h->auth, n->id, 123, code, sizeof(code)) == CULSE_OK);
    assert(hub_pause_agent(h, n));
    assert(n->access_state == CULSE_ACCESS_PAUSED);
    assert(!culse_auth_verify_node_token(&h->auth, old, id, sizeof(id)));
    assert(!culse_auth_enroll_take(&h->auth, code, 124, id));
    assert(hub_rotate_node_token(h, n, replacement));
    assert(n->access_state == CULSE_ACCESS_WAITING);
    assert(!culse_auth_verify_node_token(&h->auth, old, id, sizeof(id)));
    assert(culse_auth_verify_node_token(&h->auth, replacement, id, sizeof(id)));
    hub_first_report(h, n);
    assert(!n->access_state);
    assert(culse_auth_enroll_issue(&h->auth, n->id, 125, code, sizeof(code)) == CULSE_OK);
    assert(hub_archive_node(h, n, true));
    assert(n->access_state == CULSE_ACCESS_ARCHIVED && n->hidden);
    assert(!culse_auth_verify_node_token(&h->auth, replacement, id, sizeof(id)));
    assert(!hub_rotate_node_token(h, n, replacement));
    assert(!hub_pause_agent(h, n));
    assert(!hub_archive_node(h, n, true));
    assert(hub_archive_node(h, n, false));
    assert(n->access_state == CULSE_ACCESS_PAUSED && n->hidden);
    assert(!culse_auth_enroll_take(&h->auth, code, 126, id));
    assert(!culse_auth_verify_node_token(&h->auth, old, id, sizeof(id)));
}
#endif

int main(void) {
#if CULSE_HAVE_SQLITE3
    char file[] = "/tmp/culse-ops-XXXXXX";
    int fd = mkstemp(file);
    assert(fd >= 0 && close(fd) == 0);
    culse_hub_t *h = calloc(1, sizeof(*h));
    assert(h);
    culse_config_init_defaults(&h->cfg);
    assert(culse_storage_open(file, &h->storage) == CULSE_OK);
    culse_node_cfg_t *n = &h->cfg.nodes[h->cfg.node_count++];
    culse_node_cfg_init(n, "demo");
    culse_node_live_t *lv = culse_hub_find_live(h, n->id, true);
    assert(lv);
    n->traffic_quota_gb = 1000;
    assert(hub_quota_bytes(n) == 1073741824000ULL);
    n->quota_decimal = true;
    n->full_alert = true;
    assert(hub_quota_bytes(n) == 1000000000000ULL);
    assert(hub_quota_due(n, 85, 0, 849999999999ULL) == 0);
    assert(hub_quota_due(n, 85, 0, 850000000000ULL) == 85);
    assert(hub_quota_due(n, 85, 85, 999999999999ULL) == 0);
    assert(hub_quota_due(n, 85, 85, 1000000000000ULL) == 100);
    assert(hub_quota_due(n, 85, 0, 1050000000000ULL) == 100);
    assert(!hub_quota_due(n, 85, 100, 1100000000000ULL));
    n->full_alert = n->quota_decimal = false;
    forecast(h, n, lv);
    quiet_hours(h, n, lv);
    stop_agent(h, n);
    security_channels(h);
    culse_storage_close(h->storage);
    free(h);
    assert(unlink(file) == 0);
#endif
    puts("PASS test_operations");
    return 0;
}
