/*
 * culse — Executable Security & Storage Contract Tests (TEST-C-01 .. TEST-C-07)
 *
 * Mechanically verifies:
 *   TEST-C-01: Strict JSON key-set allowlist on Guest HTTP /api/state AND Guest WS /ws/live,
 *              hidden-node omission + 404 history parity, and 401 on all 12 /api/admin/ routes.
 *   TEST-C-02: Zero plaintext node tokens, admin password, Telegram bot token, or webhook secret
 *              anywhere in culse.db, culse.db-wal, or streamed GET /api/admin/backup bytes.
 *   TEST-C-03: Agent URL query-param token rejection (/ws/agent?token=... and /api/agent/ip?token=...).
 *   TEST-C-04: API-supplied region/lat/lon ignored on POST /api/admin/nodes (region is MMDB-only).
 *   TEST-C-05: Per-node and global probe caps, deletion cascade (SQLite + live pings),
 *              and zero ID reuse for targets added in the same save that drops an ID.
 *   TEST-C-06: Admin-only resource and traffic report rules, validation, rollback and persistence.
 *   TEST-C-07: Negotiated per-node TCP / ICMP, status and range isolation with a real agent.
 */

#include "culse/agent_client.h"
#include "culse/auth.h"
#include "culse/config.h"
#include "culse/http.h"
#include "culse/hub.h"
#include "culse/net.h"
#include "culse/storage.h"
#include "culse/version.h"
#include "culse/ws.h"

#include "yyjson.h"

#if CULSE_HAVE_SQLITE3
#include <sqlite3.h>
#endif

#include <assert.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void sleep_ms(long ms) {
    struct timespec ts = { .tv_sec = ms / 1000L, .tv_nsec = (ms % 1000L) * 1000000L };
    (void)nanosleep(&ts, NULL);
}

static void unlink_db(const char *db_path) {
    char side[320];
    (void)unlink(db_path);
    (void)snprintf(side, sizeof(side), "%s-wal", db_path);
    (void)unlink(side);
    (void)snprintf(side, sizeof(side), "%s-shm", db_path);
    (void)unlink(side);
}

static void write_ini(const char *ini_path, const char *db_path, const char *sec_path) {
    FILE *fp = fopen(ini_path, "w");
    assert(fp != NULL);
    fprintf(fp,
            "[hub]\n"
            "listen_addr = 127.0.0.1\n"
            "listen_port = 28080\n"
            "sqlite_path = %s\n"
            "secrets_file = %s\n",
            db_path, sec_path);
    assert(fclose(fp) == 0);
}

static bool bytes_contain(const uint8_t *hay, size_t hlen, const char *needle) {
    size_t nlen = strlen(needle);
    if (nlen == 0U || hlen < nlen) return false;
    for (size_t i = 0; i + nlen <= hlen; i++) {
        if (memcmp(hay + i, needle, nlen) == 0) return true;
    }
    return false;
}

static void assert_file_lacks_secrets(const char *path, const char *const *secrets, size_t nsec) {
    FILE *fp = fopen(path, "rb");
    if (fp == NULL) return;
    assert(fseek(fp, 0, SEEK_END) == 0);
    long sz = ftell(fp);
    assert(sz >= 0);
    assert(fseek(fp, 0, SEEK_SET) == 0);
    if (sz > 0) {
        uint8_t *buf = malloc((size_t)sz);
        assert(buf != NULL);
        size_t got = fread(buf, 1U, (size_t)sz, fp);
        assert(got == (size_t)sz);
        for (size_t i = 0; i < nsec; i++) {
            if (bytes_contain(buf, got, secrets[i])) {
                fprintf(stderr, "FAIL TEST-C-02: plaintext secret at index %zu found in %s\n", i, path);
                free(buf);
                fclose(fp);
                assert(0);
            }
        }
        free(buf);
    }
    assert(fclose(fp) == 0);
}

static int http_call_ex(uint16_t port, const char *method, const char *path,
                        const char *cookie, const char *extra_hdrs, const char *body,
                        uint8_t *out_resp, size_t out_cap, size_t *out_body_len,
                        char *out_cookie, size_t ck_cap) {
    culse_conn_t *c = NULL;
    assert(culse_conn_connect("127.0.0.1", port, false, 3000U, &c) == CULSE_OK);

    size_t blen = body ? strlen(body) : 0U;
    char req[2048];
    int rn = snprintf(req, sizeof(req),
                      "%s %s HTTP/1.1\r\n"
                      "Host: 127.0.0.1:%u\r\n"
                      "%s%s%s"
                      "%s"
                      "Content-Type: application/json\r\n"
                      "Content-Length: %zu\r\n"
                      "Connection: close\r\n\r\n",
                      method, path, port,
                      (cookie && cookie[0]) ? "Cookie: culse_sid=" : "",
                      (cookie && cookie[0]) ? cookie : "",
                      (cookie && cookie[0]) ? "\r\n" : "",
                      extra_hdrs ? extra_hdrs : "",
                      blen);
    assert(rn > 0 && (size_t)rn < sizeof(req));
    assert(culse_conn_write_all(c, (const uint8_t *)req, (size_t)rn) == CULSE_OK);
    if (blen > 0U) {
        assert(culse_conn_write_all(c, (const uint8_t *)body, blen) == CULSE_OK);
    }

    size_t got = 0;
    while (got + 1U < out_cap) {
        ssize_t n = culse_conn_read(c, out_resp + got, out_cap - 1U - got);
        if (n <= 0) break;
        got += (size_t)n;
    }
    out_resp[got] = '\0';
    culse_conn_close(c);

    culse_http_resp_t hr;
    assert(culse_http_parse_response((const char *)out_resp, got, &hr) == 0);
    if (out_cookie && ck_cap > 0U) {
        out_cookie[0] = '\0';
        const char *sc = NULL;
        size_t sclen = 0;
        if (culse_http_header_get(hr.headers, hr.num_headers, "Set-Cookie", &sc, &sclen)) {
            const char *eq = memchr(sc, '=', sclen);
            if (eq != NULL) {
                const char *v = eq + 1;
                const char *semi = memchr(v, ';', (size_t)((sc + sclen) - v));
                size_t vl = semi ? (size_t)(semi - v) : (size_t)((sc + sclen) - v);
                if (vl < ck_cap) {
                    memcpy(out_cookie, v, vl);
                    out_cookie[vl] = '\0';
                }
            }
        }
    }
    size_t body_len = got - hr.head_len;
    memmove(out_resp, out_resp + hr.head_len, body_len);
    out_resp[body_len] = '\0';
    if (out_body_len) *out_body_len = body_len;
    return hr.status_code;
}

static int ws_read_first_text_frame(uint16_t port, const char *path,
                                    char *out_json, size_t out_cap) {
    culse_conn_t *c = NULL;
    assert(culse_conn_connect("127.0.0.1", port, false, 3000U, &c) == CULSE_OK);

    char key[CULSE_WS_KEY_B64_LEN + 1U];
    assert(culse_ws_make_client_key(key, sizeof(key)) == CULSE_OK);

    char req[512];
    int rn = snprintf(req, sizeof(req),
                      "GET %s HTTP/1.1\r\n"
                      "Host: 127.0.0.1:%u\r\n"
                      "Upgrade: websocket\r\n"
                      "Connection: Upgrade\r\n"
                      "Sec-WebSocket-Key: %s\r\n"
                      "Sec-WebSocket-Version: 13\r\n\r\n",
                      path, port, key);
    assert(rn > 0 && (size_t)rn < sizeof(req));
    assert(culse_conn_write_all(c, (const uint8_t *)req, (size_t)rn) == CULSE_OK);

    uint8_t buf[65536];
    size_t got = 0;
    culse_http_resp_t hr;
    int head_rc = 1;
    while (got < sizeof(buf)) {
        ssize_t n = culse_conn_read(c, buf + got, sizeof(buf) - got);
        if (n <= 0) break;
        got += (size_t)n;
        head_rc = culse_http_parse_response((const char *)buf, got, &hr);
        if (head_rc <= 0) break;
    }
    assert(head_rc == 0);
    if (hr.status_code != 101) {
        culse_conn_close(c);
        return hr.status_code;
    }

    size_t rem = got - hr.head_len;
    memmove(buf, buf + hr.head_len, rem);
    got = rem;

    culse_ws_frame_t f;
    for (int tries = 0; tries < 40; tries++) {
        culse_ws_dec_status_t st = culse_ws_decode_frame(buf, got, false, &f);
        if (st == CULSE_WS_DEC_OK) {
            assert(f.opcode == CULSE_WS_OP_TEXT);
            assert(f.payload_len + 1U <= out_cap);
            memcpy(out_json, buf + f.header_len, f.payload_len);
            out_json[f.payload_len] = '\0';
            culse_conn_close(c);
            return 101;
        }
        assert(st == CULSE_WS_DEC_NEED_MORE);
        ssize_t n = culse_conn_read(c, buf + got, sizeof(buf) - got);
        assert(n > 0);
        got += (size_t)n;
    }
    culse_conn_close(c);
    assert(0);
    return -1;
}

static bool key_in_list(const char *key, const char *const *allow, size_t n) {
    for (size_t i = 0; i < n; i++) {
        if (strcmp(key, allow[i]) == 0) return true;
    }
    return false;
}

static void assert_obj_keys_allowed(const char *ctx, yyjson_val *obj,
                                    const char *const *allow, size_t n) {
    assert(yyjson_is_obj(obj));
    size_t idx, max;
    yyjson_val *k, *v;
    yyjson_obj_foreach(obj, idx, max, k, v) {
        (void)v;
        const char *ks = yyjson_get_str(k);
        assert(ks != NULL);
        if (!key_in_list(ks, allow, n)) {
            fprintf(stderr, "FAIL TEST-C-01: unauthorized key '%s' leaked in guest %s\n", ks, ctx);
            assert(0);
        }
    }
}

static void assert_strict_guest_projection(const char *transport, const char *json_str, bool is_http) {
    static const char *const root_allow[] = {
        "is_admin", "server_ts", "site", "ping_targets", "nodes"
    };
    static const char *const site_allow[] = {
        "title", "theme", "globe_open", "traffic_warn_pct", "fx"
    };
    static const char *const pt_allow[] = {
        "id", "name", "protocol", "carrier"
    };
    static const char *const node_allow[] = {
        "id", "name", "priority", "region", "region_name", "lat", "lon",
        "online_sec", "offline_sec", "today_rx_bytes", "today_tx_bytes", "today_incomplete",
        "net_invalid", "group", "tags",
        "online", "metric_age_sec", "public_remark", "price", "currency", "bill_cycle", "expires_at",
        "cycle_mode", "cycle_quota_gb", "quota_decimal", "reset_day", "cycle_used_bytes", "forecast_day", "forecast_days",
        "cycle_rx_bytes", "cycle_tx_bytes",
        "total_rx_bytes", "total_tx_bytes", "os_family", "os_full", "arch", "virt",
        "cores", "cpu", "ram_pct", "ram_used_mb", "ram_total_mb",
        "swap_pct", "swap_used_mb", "swap_total_mb",
        "zram_pct", "zram_orig_mb", "zram_compr_mb", "zram_orig_bytes", "zram_compr_bytes", "zram_total_mb",
        "disk_pct", "disk_used_gb", "disk_total_gb", "disk_read_bps", "disk_write_bps", "processes",
        "rx_bps", "tx_bps", "load1", "load5", "load15", "tcp", "udp", "uptime", "pings", "last_seen"
    };
    static const char *const ping_allow_http[] = {
        "target_id", "rtt_ms", "ok", "minute", "sample_ts", "hist"
    };
    static const char *const ping_allow_ws[] = {
        "target_id", "rtt_ms", "ok", "minute", "sample_ts"
    };

    yyjson_doc *doc = yyjson_read(json_str, strlen(json_str), 0);
    assert(doc != NULL);
    yyjson_val *root = yyjson_doc_get_root(doc);
    assert_obj_keys_allowed(transport, root, root_allow, sizeof(root_allow) / sizeof(root_allow[0]));
    assert(yyjson_obj_get(root, "version") == NULL);

    yyjson_val *is_admin = yyjson_obj_get(root, "is_admin");
    assert(yyjson_is_bool(is_admin) && !yyjson_get_bool(is_admin));

    yyjson_val *site = yyjson_obj_get(root, "site");
    assert_obj_keys_allowed("site", site, site_allow, sizeof(site_allow) / sizeof(site_allow[0]));

    yyjson_val *ptargs = yyjson_obj_get(root, "ping_targets");
    assert(yyjson_is_arr(ptargs));
    size_t i, n;
    yyjson_val *item;
    yyjson_arr_foreach(ptargs, i, n, item) {
        assert_obj_keys_allowed("ping_targets[*]", item, pt_allow, sizeof(pt_allow) / sizeof(pt_allow[0]));
    }

    yyjson_val *nodes = yyjson_obj_get(root, "nodes");
    assert(yyjson_is_arr(nodes));
    bool saw_pub = false;
    yyjson_arr_foreach(nodes, i, n, item) {
        assert_obj_keys_allowed("nodes[*]", item, node_allow, sizeof(node_allow) / sizeof(node_allow[0]));
        const char *id = yyjson_get_str(yyjson_obj_get(item, "id"));
        assert(id != NULL);
        assert(strcmp(id, "priv-hidden") != 0);
        if (strcmp(id, "pub-1") == 0) saw_pub = true;

        yyjson_val *pings = yyjson_obj_get(item, "pings");
        assert(yyjson_is_arr(pings));
        size_t pi, pn;
        yyjson_val *pitem;
        yyjson_arr_foreach(pings, pi, pn, pitem) {
            if (is_http) {
                assert_obj_keys_allowed("nodes[*].pings[*]", pitem, ping_allow_http,
                                        sizeof(ping_allow_http) / sizeof(ping_allow_http[0]));
                yyjson_val *hist = yyjson_obj_get(pitem, "hist");
                assert(yyjson_is_arr(hist));
                size_t hi, hn;
                yyjson_val *hv;
                yyjson_arr_foreach(hist, hi, hn, hv) {
                    assert(yyjson_is_int(hv) && yyjson_get_sint(hv) >= -1);
                }
            } else {
                assert_obj_keys_allowed("nodes[*].pings[*]", pitem, ping_allow_ws,
                                        sizeof(ping_allow_ws) / sizeof(ping_allow_ws[0]));
                assert(yyjson_obj_get(pitem, "hist") == NULL);
            }
        }
    }
    assert(saw_pub);
    yyjson_doc_free(doc);
}

typedef struct {
    culse_hub_t          *hub;
    volatile sig_atomic_t stop;
} hub_run_ctx_t;

static void *hub_thread_fn(void *arg) {
    hub_run_ctx_t *ctx = (hub_run_ctx_t *)arg;
    culse_hub_run(ctx->hub, &ctx->stop);
    return NULL;
}

typedef struct {
    char                  url[128];
    char                  token[128];
    volatile sig_atomic_t stop;
} agent_run_ctx_t;

static void *agent_thread_fn(void *arg) {
    agent_run_ctx_t *ctx = (agent_run_ctx_t *)arg;
    culse_agent_opts_t opts = {
        .hub_url = ctx->url,
        .token = ctx->token,
        .report_interval_ms = 500U,
        .keepalive_ms = 10000U,
        .connect_timeout_ms = 3000U
    };
    (void)culse_agent_run_session(&opts, &ctx->stop);
    return NULL;
}

static void extract_token(const char *resp, char *out, size_t cap) {
    const char *p = strstr(resp, "\"token\":\"");
    assert(p != NULL);
    p += 9;
    const char *end = strchr(p, '"');
    assert(end != NULL && (size_t)(end - p) < cap);
    memcpy(out, p, (size_t)(end - p));
    out[end - p] = '\0';
    assert(strncmp(out, "culse_tk_", 9U) == 0);
}

static void test_notify_rules(uint16_t port, const char *sid, const char *db_path, uint8_t *resp) {
    size_t len = 0;
    static const char settings[] = "/api/admin/settings";
    /* Remove the test channels before enabling reports, independent of the local time. */
    assert(http_call_ex(port, "POST", settings, sid, NULL,
                        "{\"telegram_chat_id\":\"\",\"webhook_url\":\"\","
                        "\"cpu_warn_pct\":100,\"ram_warn_pct\":85,\"disk_warn_pct\":90,"
                        "\"rx_warn_mbps\":1000000,\"tx_warn_mbps\":50,\"daily_warn_gib\":50,"
                        "\"resource_hold_sec\":86400,\"report_daily\":true,\"report_weekly\":true,"
                        "\"report_monthly\":true,\"report_hour\":23,\"report_utc_offset\":14}",
                        resp, 262144U, &len, NULL, 0U) == 200);
    assert(http_call_ex(port, "POST", settings, sid, NULL,
                        "{\"report_hour\":0,\"report_utc_offset\":-12,"
                        "\"network_count\":4,\"network_ms\":0,\"network_mask\":3,"
                        "\"network_enabled\":true,\"renewal_days\":[14,7,3,1,0],\"renewal_hour\":8}",
                        resp, 262144U, &len, NULL, 0U) == 200);
    static const char *const invalid[] = {
        "{\"cpu_warn_pct\":101}", "{\"ram_warn_pct\":-1}", "{\"disk_warn_pct\":99.5}",
        "{\"rx_warn_mbps\":1000001}", "{\"tx_warn_mbps\":-1}",
        "{\"rx_warn_mbps\":2.5}", "{\"tx_warn_mbps\":1000001}",
        "{\"daily_warn_gib\":-1}", "{\"daily_warn_gib\":1000001}",
        "{\"daily_warn_gib\":2.5}", "{\"daily_warn_gib\":\"50\"}", "{\"daily_warn_gib\":true}",
        "{\"resource_hold_sec\":0}", "{\"resource_hold_sec\":86401}",
        "{\"report_hour\":24}", "{\"report_hour\":\"8\"}", "{\"report_utc_offset\":15}",
        "{\"report_utc_offset\":-13}", "{\"report_utc_offset\":18446744073709551615}",
        "{\"network_ms\":5001}", "{\"network_mask\":0}", "{\"network_enabled\":1}",
        "{\"network_count\":1}", "{\"network_count\":11}", "{\"renewal_hour\":24}",
        "{\"renewal_days\":[3,3]}", "{\"renewal_days\":[14,15]}", "{\"renewal_days\":[366]}",
        "{\"report_daily\":null}", "{\"report_weekly\":1}",
        "{\"site_title\":\"wrong\",\"cpu_warn_pct\":0,\"report_monthly\":\"true\"}"
    };
    for (size_t i = 0; i < sizeof(invalid) / sizeof(invalid[0]); i++) {
        assert(http_call_ex(port, "POST", settings, sid, NULL, invalid[i],
                            resp, 262144U, &len, NULL, 0U) == 400);
    }
#if CULSE_HAVE_SQLITE3
    /* Force a failure after earlier keys have been written within the same transaction. */
    sqlite3 *raw = NULL;
    assert(sqlite3_open(db_path, &raw) == SQLITE_OK);
    assert(sqlite3_busy_timeout(raw, 3000) == SQLITE_OK);
    assert(sqlite3_exec(raw, "CREATE TRIGGER fail_report BEFORE INSERT ON settings "
                            "WHEN NEW.key='report_hour' BEGIN SELECT RAISE(ABORT,'test'); END;",
                        NULL, NULL, NULL) == SQLITE_OK);
    assert(http_call_ex(port, "POST", settings, sid, NULL,
                        "{\"cpu_warn_pct\":0,\"rx_warn_mbps\":0,\"tx_warn_mbps\":0,"
                        "\"daily_warn_gib\":0,\"report_daily\":false,\"report_hour\":1}",
                        resp, 262144U, &len, NULL, 0U) == 500);
    assert(sqlite3_exec(raw, "DROP TRIGGER fail_report;", NULL, NULL, NULL) == SQLITE_OK);
    assert(sqlite3_close(raw) == SQLITE_OK);

    culse_storage_t *db = NULL;
    culse_config_t *saved = malloc(sizeof(*saved));
    assert(saved != NULL);
    culse_config_init_defaults(saved);
    assert(culse_storage_open(db_path, &db) == CULSE_OK);
    assert(culse_storage_config_load(db, saved) == CULSE_OK);
    culse_storage_close(db);
    const culse_notify_rules_t *rules = &saved->rules;
    assert(rules->cpu_warn_pct == 100 && rules->ram_warn_pct == 85 && rules->disk_warn_pct == 90);
    assert(rules->rx_warn_mbps == 1000000 && rules->tx_warn_mbps == 50);
    assert(rules->daily_warn_gib == 50);
    assert(rules->resource_hold_sec == 86400);
    assert(rules->report_daily && rules->report_weekly && rules->report_monthly);
    assert(rules->report_hour == 0 && rules->report_utc_offset == -12);
    assert(rules->network_enabled && rules->network_count == 4 && !rules->network_ms && rules->network_mask == 3);
    assert(rules->renewal_hour == 8 && rules->renewal_count == 5 && rules->renewal_custom);
    assert(rules->renewal_days[0] == 14 && !rules->renewal_days[4]);
    free(saved);
#else
    (void)db_path;
#endif
    assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                        resp, 262144U, &len, NULL, 0U) == 200);
    yyjson_doc *doc = yyjson_read((const char *)resp, len, 0);
    assert(doc != NULL);
    yyjson_val *site = yyjson_obj_get(yyjson_doc_get_root(doc), "site");
    assert(yyjson_equals_str(yyjson_obj_get(site, "title"), "Contract Hub"));
    assert(yyjson_get_uint(yyjson_obj_get(site, "cpu_warn_pct")) == 100);
    assert(yyjson_get_uint(yyjson_obj_get(site, "ram_warn_pct")) == 85);
    assert(yyjson_get_uint(yyjson_obj_get(site, "disk_warn_pct")) == 90);
    assert(yyjson_get_uint(yyjson_obj_get(site, "rx_warn_mbps")) == 1000000);
    assert(yyjson_get_uint(yyjson_obj_get(site, "tx_warn_mbps")) == 50);
    assert(yyjson_get_uint(yyjson_obj_get(site, "daily_warn_gib")) == 50);
    assert(yyjson_get_uint(yyjson_obj_get(site, "resource_hold_sec")) == 86400);
    assert(yyjson_is_true(yyjson_obj_get(site, "report_daily")));
    assert(yyjson_is_true(yyjson_obj_get(site, "report_weekly")));
    assert(yyjson_is_true(yyjson_obj_get(site, "report_monthly")));
    yyjson_val *hour = yyjson_obj_get(site, "report_hour");
    assert(yyjson_is_uint(hour) && yyjson_get_uint(hour) == 0);
    assert(yyjson_get_sint(yyjson_obj_get(site, "report_utc_offset")) == -12);
    yyjson_doc_free(doc);
    assert(http_call_ex(port, "GET", "/api/state", NULL, NULL, NULL,
                        resp, 262144U, &len, NULL, 0U) == 200);
    assert_strict_guest_projection("HTTP /api/state (notification rules enabled)", (const char *)resp, true);
    fprintf(stderr, "PASS TEST-C-06: notification settings validated, persisted and private\n");
}

static void run_contract_suite(void) {
    long pid = (long)getpid();
    char ini_path[128], sec_path[128], db_path[128];
    (void)snprintf(ini_path, sizeof(ini_path), "./culse_ctr_%ld.ini", pid);
    (void)snprintf(sec_path, sizeof(sec_path), "./culse_ctr_sec_%ld.ini", pid);
    (void)snprintf(db_path,  sizeof(db_path),  "./culse_ctr_%ld.db", pid);
    (void)unlink(ini_path);
    (void)unlink(sec_path);
    unlink_db(db_path);

    write_ini(ini_path, db_path, sec_path);

    const char *admin_pw = "CtrAdminSecret_7744!";
    const char *tg_tok   = "123456:tg_secret_sentinel_9911";
    const char *wh_sec   = "wh_secret_sentinel_8822";

    assert(setenv("CULSE_ADMIN_PASSWORD", admin_pw, 1) == 0);
    culse_hub_t *hub = NULL;
    assert(culse_hub_create(ini_path, &hub) == CULSE_OK);
    const culse_notify_rules_t *defaults = &culse_hub_config(hub)->rules;
    assert(!defaults->rx_warn_mbps && !defaults->tx_warn_mbps);
    assert(defaults->resource_hold_sec == 300);
    assert(!defaults->network_enabled && defaults->network_count == 3 && defaults->network_ms == 250);
#if CULSE_HAVE_SQLITE3
    assert(defaults->cpu_warn_pct == 80 && defaults->ram_warn_pct == 80 && defaults->disk_warn_pct == 80);
    assert(defaults->daily_warn_gib == 50);
    assert(!defaults->report_daily && !defaults->report_weekly && !defaults->report_monthly);
    assert(defaults->renewal_custom && defaults->renewal_count == 3);
#else
    assert(!defaults->cpu_warn_pct && !defaults->ram_warn_pct && !defaults->disk_warn_pct);
    assert(!defaults->daily_warn_gib && !defaults->report_daily && !defaults->report_weekly &&
           !defaults->report_monthly);
#endif
    assert(defaults->report_hour == 9 && defaults->report_utc_offset == 8);
    culse_hub_auth(hub)->argon2_mem_kib = 1024U;
    culse_hub_auth(hub)->argon2_passes = 2U;
    assert(culse_auth_set_password(culse_hub_auth(hub), admin_pw) == CULSE_OK);

    assert(culse_hub_listen(hub, "127.0.0.1", 0U) == CULSE_OK);
    uint16_t port = culse_hub_port(hub);
    assert(port > 0U);

    hub_run_ctx_t hctx = { .hub = hub, .stop = 0 };
    pthread_t hth;
    assert(pthread_create(&hth, NULL, hub_thread_fn, &hctx) == 0);

    uint8_t *resp = calloc(1U, 262144U);
    assert(resp != NULL);
    size_t rlen = 0;

    /* Sign in as admin */
    char sid[128];
    char login_body[256];
    (void)snprintf(login_body, sizeof(login_body),
                   "{\"username\":\"admin\",\"password\":\"%s\"}", admin_pw);
    assert(http_call_ex(port, "POST", "/api/login", NULL, NULL, login_body,
                        resp, 262144U, &rlen, sid, sizeof(sid)) == 200);
    assert(strlen(sid) == CULSE_SID_HEX_LEN);

    /* Configure alert secrets (must live only in secrets.ini, never SQLite) */
    char set_body[512];
    (void)snprintf(set_body, sizeof(set_body),
                   "{\"site_title\":\"Contract Hub\",\"telegram_chat_id\":\"998877\","
                   "\"telegram_bot_token\":\"%s\",\"webhook_url\":\"https://example.invalid/hook\","
                   "\"webhook_secret\":\"%s\"}",
                   tg_tok, wh_sec);
    assert(http_call_ex(port, "POST", "/api/admin/settings", sid, NULL, set_body,
                        resp, 262144U, &rlen, NULL, 0U) == 200);

    /* Create public node + hidden node via admin API, capture plaintext tokens */
    char pub_tok[128], priv_tok[128];
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"pub-1\",\"name\":\"Public Node\",\"hidden\":false,"
                        "\"private_remark\":\"SECRET_REMARK_PUB\"}",
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    extract_token((const char *)resp, pub_tok, sizeof(pub_tok));

    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"priv-hidden\",\"name\":\"Hidden Node\",\"hidden\":true,"
                        "\"private_remark\":\"SECRET_REMARK_HIDDEN\"}",
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    extract_token((const char *)resp, priv_tok, sizeof(priv_tok));

    /* A second editor still holds this generation while the first saves. */
    assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL, resp, 262144U, &rlen, NULL, 0U) == 200);
    yyjson_doc *state_doc = yyjson_read((char *)resp, rlen, 0);
    assert(state_doc);
    yyjson_val *snapshot = yyjson_obj_get(yyjson_doc_get_root(state_doc), "site");
    uint64_t revision = yyjson_get_uint(yyjson_obj_get(snapshot, "nodes_revision"));
    assert(revision && yyjson_get_uint(yyjson_obj_get(snapshot, "settings_revision")));
    yyjson_doc_free(state_doc);
    char stale[256];
    (void)snprintf(stale, sizeof(stale), "{\"if_revision\":%llu,\"ids\":[\"pub-1\",\"priv-hidden\"],"
                   "\"group\":\"private_lab\",\"add_tags\":[\"Edge\",\"EDGE\",\"tag_private\"]}",
                   (unsigned long long)revision);
    /* Scope edits cannot change hidden status, tokens, or the rest of a policy. */
    assert(http_call_ex(port, "POST", "/api/admin/nodes/batch", sid, NULL,
                        stale, resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(http_call_ex(port, "POST", "/api/admin/nodes/batch", sid, NULL,
                        stale, resp, 262144U, &rlen, NULL, 0U) == 409);
    assert(strstr((char *)resp, "config_changed"));
    (void)snprintf(stale, sizeof(stale), "{\"if_revision\":%llu,\"id\":\"pub-1\",\"group\":\"discarded\"}",
                   (unsigned long long)revision);
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        stale, resp, 262144U, &rlen, NULL, 0U) == 409);
    assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL,
                        "{\"if_revision\":0,\"targets\":[]}", resp, 262144U, &rlen, NULL, 0U) == 409);
    assert(http_call_ex(port, "POST", "/api/admin/settings", sid, NULL,
                        "{\"if_revision\":0,\"cpu_warn_pct\":0}", resp, 262144U, &rlen, NULL, 0U) == 409);
    assert(http_call_ex(port, "POST", "/api/admin/nodes/batch", sid, NULL,
                        "{\"ids\":[\"pub-1\",\"missing\"],\"group\":\"discarded\"}",
                        resp, 262144U, &rlen, NULL, 0U) == 400);
    assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(strstr((char *)resp, "private_lab") && !strstr((char *)resp, "discarded"));
    assert(strstr((char *)resp, "\"tags\":[\"Edge\",\"tag_private\"]"));
    assert(http_call_ex(port, "GET", "/api/state", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(!strstr((char *)resp, "private_lab") && !strstr((char *)resp, "tag_private"));
    assert(http_call_ex(port, "GET", "/api/nodes/priv-hidden/history?range=p7d", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 404);
    assert(http_call_ex(port, "GET", "/api/nodes/priv-hidden/history?range=up30d", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 404);
    assert(http_call_ex(port, "GET", "/api/admin/nodes/events?node=pub-1", sid, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(strstr((char *)resp, "\"events\":[]"));
    assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL,
                        "{\"targets\":[{\"name\":\"PrivateProbe\",\"host\":\"127.0.0.1\","
                        "\"protocol\":\"icmp\",\"scope\":\"only\",\"ids\":[\"priv-hidden\"]}]}",
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(http_call_ex(port, "GET", "/api/state", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(!strstr((char *)resp, "PrivateProbe"));
    assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL,
                        "{\"targets\":[]}", resp, 262144U, &rlen, NULL, 0U) == 200);

    /* Invalid endpoints and out-of-range intervals must not silently replace the list. */
    assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL,
                        "{\"targets\":[{\"host\":\"10.0.0.1\",\"port\":80}]}",
                        resp, 262144U, &rlen, NULL, 0U) == 400);
    assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL,
                        "{\"targets\":[{\"host\":\"example.org\",\"port\":80,\"interval_sec\":3601}]}",
                        resp, 262144U, &rlen, NULL, 0U) == 400);
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"pub-1\",\"price\":1000000001}",
                        resp, 262144U, &rlen, NULL, 0U) == 400);
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"pub-1\",\"expires_at\":\"2025-02-29\"}",
                        resp, 262144U, &rlen, NULL, 0U) == 400);

    /* Configure an enabled TCPing target so ping_targets & node.pings are populated */
    char ping_body[512];
    (void)snprintf(ping_body, sizeof(ping_body),
                   "{\"targets\":[{\"id\":1,\"name\":\"LocalProbe\",\"host\":\"127.0.0.1\","
                   "\"port\":%u,\"carrier\":1,\"interval_sec\":5,\"enabled\":true},"
                   "{\"id\":2,\"name\":\"Echo\",\"host\":\"127.0.0.1\",\"protocol\":\"icmp\","
                   "\"carrier\":2,\"interval_sec\":5,\"scope\":\"only\",\"ids\":[\"pub-1\"]}]}",
                   port);
    assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL, ping_body,
                        resp, 262144U, &rlen, NULL, 0U) == 200);

    /* Connect real agent for pub-1 so HELLO + METRICS + PING_RESULT populate all fields */
    agent_run_ctx_t actx;
    memset(&actx, 0, sizeof(actx));
    (void)snprintf(actx.url, sizeof(actx.url), "ws://127.0.0.1:%u/ws/agent", port);
    strcpy(actx.token, pub_tok);
    pthread_t ath;
    assert(pthread_create(&ath, NULL, agent_thread_fn, &actx) == 0);

    bool online = false;
    for (int i = 0; i < 40; i++) {
        sleep_ms(120);
        assert(http_call_ex(port, "GET", "/api/state", NULL, NULL, NULL,
                            resp, 262144U, &rlen, NULL, 0U) == 200);
        if (strstr((const char *)resp, "\"online\":true") != NULL &&
            strstr((const char *)resp, "\"ram_total_mb\"") != NULL &&
            strstr((const char *)resp, "\"target_id\":1") != NULL) {
            online = true;
            break;
        }
    }
    assert(online);

    /* === TEST-C-01: Strict Guest Allowlist on HTTP /api/state AND WS /ws/live + 401 on all admin routes === */
    assert(strstr((const char *)resp, "\"minute\":") != NULL);
    assert_strict_guest_projection("HTTP /api/state", (const char *)resp, true);

    char *ws_json = calloc(1U, 65536U);
    assert(ws_json != NULL);
    assert(ws_read_first_text_frame(port, "/ws/live", ws_json, 65536U) == 101);
    assert_strict_guest_projection("WS /ws/live", ws_json, false);
    free(ws_json);

    /* Admin /api/state MUST include Hub version while guest omits it */
    assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    {
        yyjson_doc *adoc = yyjson_read((const char *)resp, rlen, 0);
        assert(adoc != NULL);
        const char *ver = yyjson_get_str(yyjson_obj_get(yyjson_doc_get_root(adoc), "version"));
        assert(ver != NULL && strcmp(ver, CULSE_VERSION) == 0);
        /* The outcome of the last alert test is for admins only (the guest allowlist has no such key) */
        yyjson_val *at = yyjson_obj_get(yyjson_obj_get(yyjson_doc_get_root(adoc), "site"), "alert_test");
        assert(yyjson_is_obj(at) && yyjson_obj_size(at) == 2U);
        assert(yyjson_is_str(yyjson_obj_get(at, "state")) && yyjson_is_str(yyjson_obj_get(at, "error")));
        yyjson_doc_free(adoc);
    }

    /* The same real agent must also return the ICMP target, including on
     * kernels that report an explicit permission/unavailable status. */
    bool echo = false;
    for (int i = 0; i < 40 && !echo; ++i) {
        assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                            resp, 262144U, &rlen, NULL, 0U) == 200);
        echo = strstr((char *)resp, "\"net_v1\":true") &&
               strstr((char *)resp, "\"target_id\":2") && strstr((char *)resp, "\"available_interfaces\":");
        if (!echo) sleep_ms(100);
    }
    assert(echo);
    assert(http_call_ex(port, "GET", "/api/nodes/pub-1/history?range=p7d", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(strstr((char *)resp, "\"count\":168") && strstr((char *)resp, "\"carrier\":2"));
    assert(!strstr((char *)resp, "127.0.0.1") && !strstr((char *)resp, "Echo"));
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"pub-1\",\"interfaces\":[\"culse_no_such\"]}",
                        resp, 262144U, &rlen, NULL, 0U) == 400);
    assert(strstr((char *)resp, "invalid_interfaces"));
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"pub-1\",\"probe_ids\":[1],\"billing_mode\":\"inbound\","
                        "\"overrides\":{\"cpu_warn_pct\":0,\"ram_warn_pct\":83}}",
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    /* Even a cached range must reflect the new assignment immediately. */
    assert(http_call_ex(port, "GET", "/api/nodes/pub-1/history?range=p7d", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(strstr((char *)resp, "\"carrier\":1") && !strstr((char *)resp, "\"carrier\":2"));
    assert(http_call_ex(port, "GET", "/api/state", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(!strstr((char *)resp, "Echo") && !strstr((char *)resp, "\"target_id\":2"));
    assert(!strstr((char *)resp, "overrides") && strstr((char *)resp, "\"cycle_mode\":\"inbound\""));
    assert(http_call_ex(port, "GET", "/api/nodes/pub-1/history?range=up24h", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    yyjson_doc *uptime = yyjson_read((const char *)resp, rlen, 0);
    assert(uptime && yyjson_arr_size(yyjson_obj_get(yyjson_doc_get_root(uptime), "buckets")) == 24);
    yyjson_doc_free(uptime);
    fprintf(stderr, "PASS TEST-C-07: live TCP/ICMP, interface validation, history and reassignment\n");

    /* Hidden node history answers guest identically to unknown node */
    assert(http_call_ex(port, "GET", "/api/nodes/priv-hidden/history?range=24h", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 404);
    assert(strcmp((const char *)resp, "{\"error\":\"not_found\"}") == 0);

    /* A stale install command must get a genuine 404, never the SPA entry point. */
    assert(http_call_ex(port, "GET", "/assets/culse-agent-linux-amd64-missing.bin", NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 404);

    /* All 15 /api/admin/ endpoints must reject unauthenticated guests with 401 */
    static const struct {
        const char *method;
        const char *path;
        const char *body;
    } admin_routes[] = {
        { "POST",   "/api/admin/nodes",               "{\"id\":\"unauth\"}" },
        { "DELETE", "/api/admin/nodes/pub-1",         NULL },
        { "POST",   "/api/admin/nodes/pub-1/traffic", "{\"rx_bytes\":1,\"tx_bytes\":1}" },
        { "POST",   "/api/admin/nodes/pub-1/token",   NULL },
        { "POST",   "/api/admin/nodes/preview",       "{}" },
        { "POST",   "/api/admin/nodes/pub-1/operations", "{}" },
        { "GET",    "/api/admin/nodes/pub-1/enrollment", NULL },
        { "POST",   "/api/admin/nodes/pub-1/enrollment", "{}" },
        { "DELETE", "/api/admin/nodes/pub-1/enrollment", "{}" },
        { "GET",    "/api/admin/mfa",                NULL },
        { "POST",   "/api/admin/mfa",                "{}" },
        { "GET",    "/api/admin/security",           NULL },
        { "POST",   "/api/admin/security",           "{}" },
        { "POST",   "/api/admin/settings",            "{\"site_title\":\"hacked\"}" },
        { "POST",   "/api/admin/geoip/download",      "{\"url\":\"https://example.invalid/g.mmdb\"}" },
        { "POST",   "/api/admin/pings",               "{\"targets\":[]}" },
        { "POST",   "/api/admin/alerts/test",         "{}" },
        { "GET",    "/api/admin/nodes/events?node=pub-1", NULL },
        { "POST",   "/api/admin/nodes/batch", "{}" },
        { "GET",    "/api/admin/alerts/history",      NULL },
        { "GET",    "/api/admin/backup",              NULL }
    };
    for (size_t i = 0; i < sizeof(admin_routes) / sizeof(admin_routes[0]); i++) {
        int st = http_call_ex(port, admin_routes[i].method, admin_routes[i].path,
                              NULL, NULL, admin_routes[i].body,
                              resp, 262144U, &rlen, NULL, 0U);
        if (st != 401) {
            fprintf(stderr, "FAIL TEST-C-01: %s %s returned %d to guest (expected 401)\n",
                    admin_routes[i].method, admin_routes[i].path, st);
            assert(0);
        }
    }
    fprintf(stderr, "PASS TEST-C-01: strict Guest JSON allowlist (HTTP + WS) & 401 on protected admin routes\n");

    assert(http_call_ex(port, "GET", "/api/admin/alerts/history", sid, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(resp[0] == '[' && !strstr((const char *)resp, "webhook_url") && !strstr((const char *)resp, "tg_bot_token"));

    /* === TEST-C-02: Zero plaintext tokens/secrets in SQLite DB, WAL, and streamed hot backup === */
    /* No grant, even one that is still active, may enter durable state. */
    assert(http_call_ex(port, "POST", "/api/admin/nodes/priv-hidden/enrollment", sid, NULL, "{}",
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    yyjson_doc *grant_doc = yyjson_read((char *)resp, rlen, 0);
    assert(grant_doc);
    const char *grant = yyjson_get_str(yyjson_obj_get(yyjson_doc_get_root(grant_doc), "code"));
    assert(grant && strlen(grant) == 75);
    const char *secrets[] = { pub_tok, priv_tok, admin_pw, tg_tok, wh_sec, grant };
    const size_t secret_count = sizeof(secrets) / sizeof(*secrets);
    assert_file_lacks_secrets(db_path, secrets, secret_count);
    char wal_path[160];
    (void)snprintf(wal_path, sizeof(wal_path), "%s-wal", db_path);
    assert_file_lacks_secrets(wal_path, secrets, secret_count);

#if CULSE_HAVE_SQLITE3
    assert(http_call_ex(port, "GET", "/api/admin/backup", sid, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(rlen > 100U && memcmp(resp, "SQLite format 3\0", 16U) == 0);
    for (size_t i = 0; i < secret_count; i++) {
        if (bytes_contain(resp, rlen, secrets[i])) {
            fprintf(stderr, "FAIL TEST-C-02: plaintext secret at index %zu found in /api/admin/backup\n", i);
            assert(0);
        }
    }
#endif
    yyjson_doc_free(grant_doc);
    fprintf(stderr, "PASS TEST-C-02: zero plaintext tokens/secrets in culse.db, WAL, and backup\n");

    /* === TEST-C-03: Agent URL query-param token rejection === */
    char qpath[256];
    (void)snprintf(qpath, sizeof(qpath), "/ws/agent?token=%s", pub_tok);
    char dummy[256];
    assert(ws_read_first_text_frame(port, qpath, dummy, sizeof(dummy)) == 401);

    (void)snprintf(qpath, sizeof(qpath), "/api/agent/ip?token=%s", pub_tok);
    assert(http_call_ex(port, "GET", qpath, NULL, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 401);

    /* Confirm proper Bearer header succeeds on /api/agent/ip */
    char auth_hdr[256];
    (void)snprintf(auth_hdr, sizeof(auth_hdr),
                   "User-Agent: culse/%s\r\nAuthorization: Bearer %s\r\n",
                   CULSE_VERSION, pub_tok);
    assert(http_call_ex(port, "GET", "/api/agent/ip", NULL, auth_hdr, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    fprintf(stderr, "PASS TEST-C-03: URL query-param token rejected (401); Bearer header accepted\n");

    /* === TEST-C-04: API-supplied region/lat/lon ignored (MMDB-only) === */
    assert(http_call_ex(port, "POST", "/api/admin/nodes", sid, NULL,
                        "{\"id\":\"geo-ignore\",\"name\":\"Geo Test\","
                        "\"region\":\"JP\",\"lat\":35.6762,\"lon\":139.6503}",
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                        resp, 262144U, &rlen, NULL, 0U) == 200);
    {
        yyjson_doc *doc = yyjson_read((const char *)resp, rlen, 0);
        assert(doc != NULL);
        yyjson_val *nodes = yyjson_obj_get(yyjson_doc_get_root(doc), "nodes");
        size_t i, n;
        yyjson_val *node;
        bool checked = false;
        yyjson_arr_foreach(nodes, i, n, node) {
            const char *id = yyjson_get_str(yyjson_obj_get(node, "id"));
            if (id && strcmp(id, "geo-ignore") == 0) {
                const char *reg = yyjson_get_str(yyjson_obj_get(node, "region"));
                assert(reg != NULL && reg[0] == '\0');
                assert(yyjson_obj_get(node, "lat") == NULL);
                assert(yyjson_obj_get(node, "lon") == NULL);
                checked = true;
            }
        }
        assert(checked);
        yyjson_doc_free(doc);
    }
    fprintf(stderr, "PASS TEST-C-04: manual API region/lat/lon ignored (MMDB-only)\n");

    /* === TEST-C-05: TCPing cap (>CULSE_MAX_PING_TARGETS), deletion cascade, and no ID reuse === */
    {
        /* Seed ping history for target #1 so we verify SQLite deletion cascade */
        culse_storage_t *db = culse_hub_storage(hub);
#if CULSE_HAVE_SQLITE3
        assert(db != NULL);
        culse_ping_row_t prow;
        memset(&prow, 0, sizeof(prow));
        strcpy(prow.node_id, "pub-1");
        prow.target_id = 1U;
        prow.ts = (int64_t)time(NULL) - 60;
        prow.rtt_us = 9500U;
        prow.ok = 1U;
        assert(culse_storage_flush_batch(db, NULL, 0U, &prow, 1U, NULL, 0U) == CULSE_OK);
#else
        (void)db;
#endif
        /* Wait briefly so agent may deliver live ping for target #1, then drop #1 & add unnamed target */
        sleep_ms(300);
        assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL,
                            "{\"targets\":[{\"name\":\"FreshTarget\",\"host\":\"127.0.0.1\","
                            "\"port\":80,\"interval_sec\":30,\"enabled\":true}]}",
                            resp, 262144U, &rlen, NULL, 0U) == 200);

        /* Verify new target did NOT reuse removed ID 1, and target #1 is gone from state & history */
        assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                            resp, 262144U, &rlen, NULL, 0U) == 200);
        yyjson_doc *doc = yyjson_read((const char *)resp, rlen, 0);
        assert(doc != NULL);
        yyjson_val *ptargs = yyjson_obj_get(yyjson_doc_get_root(doc), "ping_targets");
        assert(yyjson_arr_size(ptargs) == 1U);
        yyjson_val *t0 = yyjson_arr_get_first(ptargs);
        uint64_t new_id = yyjson_get_uint(yyjson_obj_get(t0, "id"));
        assert(new_id != 1U && new_id >= 2U);

        /* Confirm no node carries stale target_id=1 in live pings */
        yyjson_val *nodes = yyjson_obj_get(yyjson_doc_get_root(doc), "nodes");
        size_t i, n;
        yyjson_val *node;
        yyjson_arr_foreach(nodes, i, n, node) {
            yyjson_val *pings = yyjson_obj_get(node, "pings");
            size_t pi, pn;
            yyjson_val *pitem;
            yyjson_arr_foreach(pings, pi, pn, pitem) {
                assert(yyjson_get_uint(yyjson_obj_get(pitem, "target_id")) != 1U);
            }
        }
        yyjson_doc_free(doc);

        /* Confirm ping_1m / ping_1h history for target #1 was purged */
        assert(http_call_ex(port, "GET", "/api/nodes/pub-1/history?range=1h", sid, NULL, NULL,
                            resp, 262144U, &rlen, NULL, 0U) == 200);
        assert(strstr((const char *)resp, "\"target_id\":1") == NULL);

        /* The library can hold 32 targets, but a node cannot run ten */
        char many[2048];
        size_t off = (size_t)snprintf(many, sizeof(many), "{\"targets\":[");
        for (unsigned k = 0; k < CULSE_MAX_PING_TARGETS + 2U; k++) {
            off += (size_t)snprintf(many + off, sizeof(many) - off,
                                    "%s{\"name\":\"T%u\",\"host\":\"127.0.0.1\",\"port\":%u,\"interval_sec\":30,\"enabled\":true}",
                                    k ? "," : "", k + 1U, k + 1U);
        }
        (void)snprintf(many + off, sizeof(many) - off, "]}");
        int cap_st = http_call_ex(port, "POST", "/api/admin/pings", sid, NULL, many,
                                  resp, 262144U, &rlen, NULL, 0U);
        assert(cap_st == 400);
        assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                            resp, 262144U, &rlen, NULL, 0U) == 200);
        {
            yyjson_doc *cap_doc = yyjson_read((const char *)resp, rlen, 0);
            assert(cap_doc != NULL);
            yyjson_val *cap_pt = yyjson_obj_get(yyjson_doc_get_root(cap_doc), "ping_targets");
            assert(yyjson_is_arr(cap_pt) && yyjson_arr_size(cap_pt) <= CULSE_MAX_PING_TARGETS);
            yyjson_doc_free(cap_doc);
        }

        /* Fill the library with distinct per-node subsets. Eight on each node
         * must fit; the ninth, or a 33rd disabled target, rolls back the batch. */
        for (unsigned pass = 0; pass < 3; ++pass) {
            char body[8192];
            size_t used = (size_t)snprintf(body, sizeof(body), "{\"targets\":[");
            unsigned total = CULSE_MAX_TARGETS + (pass == 2);
            for (unsigned k = 0; k < total; ++k) {
                bool active = k < 2U * CULSE_MAX_PING_TARGETS + (pass == 1);
                const char *id = k % 2U ? "pub-1" : "priv-hidden";
                int written = snprintf(body + used, sizeof(body) - used,
                    "%s{\"id\":%u,\"name\":\"Monitor %u\",\"host\":\"127.0.0.1\",\"port\":%u,"
                    "\"enabled\":%s,\"scope\":\"only\",\"ids\":[\"%s\"]}",
                    k ? "," : "", 100U+k, k, 38000U+k, active ? "true" : "false", id);
                assert(written > 0 && (size_t)written + 3U < sizeof(body)-used);
                used += (size_t)written;
            }
            strcpy(body + used, "]}");
            assert(http_call_ex(port, "POST", "/api/admin/pings", sid, NULL, body,
                                resp, 262144U, &rlen, NULL, 0U) == (pass ? 400 : 200));
            assert(http_call_ex(port, "GET", "/api/state", sid, NULL, NULL,
                                resp, 262144U, &rlen, NULL, 0U) == 200);
            yyjson_doc *state = yyjson_read((char *)resp, rlen, 0);
            assert(state);
            yyjson_val *list = yyjson_obj_get(yyjson_doc_get_root(state), "ping_targets");
            assert(yyjson_arr_size(list) == CULSE_MAX_TARGETS);
            yyjson_val *extra = yyjson_arr_get(list, 2U * CULSE_MAX_PING_TARGETS);
            assert(yyjson_is_false(yyjson_obj_get(extra, "enabled")));
            yyjson_doc_free(state);
        }
    }
    fprintf(stderr, "PASS TEST-C-05: TCPing cap, deletion cascade, and no ID reuse\n");

    actx.stop = 1;
    (void)pthread_join(ath, NULL);

    /* An offline node the hub has heard from tells guests when that was, still within the allowlist */
    bool went_offline = false;
    for (int i = 0; i < 60 && !went_offline; i++) {
        sleep_ms(100);
        assert(http_call_ex(port, "GET", "/api/state", NULL, NULL, NULL,
                            resp, 262144U, &rlen, NULL, 0U) == 200);
        went_offline = strstr((const char *)resp, "\"online\":true") == NULL;
    }
    if (!went_offline) fprintf(stderr, "FAIL: node still online after its agent stopped: %s\n", (const char *)resp);
    assert(went_offline);
    assert_strict_guest_projection("HTTP /api/state (offline)", (const char *)resp, true);
    {
        yyjson_doc *odoc = yyjson_read((const char *)resp, rlen, 0);
        assert(odoc != NULL);
        bool saw_last_seen = false;
        size_t oi, on;
        yyjson_val *ov;
        yyjson_arr_foreach(yyjson_obj_get(yyjson_doc_get_root(odoc), "nodes"), oi, on, ov) {
            if (strcmp(yyjson_get_str(yyjson_obj_get(ov, "id")), "pub-1") != 0) continue;
            yyjson_val *ls = yyjson_obj_get(ov, "last_seen");
            assert(yyjson_is_int(ls) && yyjson_get_sint(ls) > 0);
            saw_last_seen = true;
        }
        assert(saw_last_seen);
        yyjson_doc_free(odoc);
    }

    test_notify_rules(port, sid, db_path, resp);
    hctx.stop = 1;
    (void)pthread_join(hth, NULL);
    culse_hub_destroy(hub);
    free(resp);

    (void)unlink(ini_path);
    (void)unlink(sec_path);
    unlink_db(db_path);
}

#include "test_tmp.h"

int main(void) {
    test_root_enter();
    run_contract_suite();
    fprintf(stderr, "PASS test_contracts: all 7 contract suites passed.\n");
    return 0;
}
