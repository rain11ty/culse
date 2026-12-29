/* Administrator session inventory and audit trail. Only bounded device labels cross
 * the HTTP/storage boundary. A recognized browser never skips an authentication step. */
#include "hub_internal.h"
#include "storage_internal.h"
#include "culse/mfa.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static culse_session_t *current(culse_hub_t *hub, const culse_http_req_t *req) {
    char sid[CULSE_SID_HEX_LEN + 8] = {0};
    culse_session_t *session = NULL;
    if (culse_http_cookie_get(req->headers, req->num_headers, "culse_sid", sid, sizeof(sid)))
        session = culse_auth_session(&hub->auth, sid);
    culse_wipe(sid, sizeof(sid));
    return session;
}

bool hub_require_recent(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req) {
    if (!hub_require_private_channel(hub, c, req)) return false;
    if (culse_auth_recent(current(hub, req), culse_now_mono_ms())) return true;
    hub_send_json(hub, c, 403, "Forbidden", NULL, hub->auth.factor.enabled ?
        "{\"error\":\"verify_required\",\"factor\":true}" :
        "{\"error\":\"verify_required\",\"factor\":false}");
    return false;
}

static void device_name(const culse_http_req_t *req, char out[40]) {
    const char *v = NULL;
    size_t n = 0;
    char ua[384] = {0};
    if (culse_http_header_get(req->headers, req->num_headers, "User-Agent", &v, &n))
        memcpy(ua, v, n < sizeof(ua) ? n : sizeof(ua)-1);
    const char *os = strstr(ua,"Windows") ? "Windows" : strstr(ua,"Android") ? "Android" :
        (strstr(ua,"iPad") || strstr(ua,"iPhone")) ? "iOS" : strstr(ua,"Macintosh") ? "macOS" :
        strstr(ua,"Linux") ? "Linux" : NULL;
    const char *app = strstr(ua,"Edg") ? "Edge" : strstr(ua,"OPR/") ? "Opera" :
        (strstr(ua,"Firefox/") || strstr(ua,"FxiOS/")) ? "Firefox" :
        (strstr(ua,"Chrome/") || strstr(ua,"CriOS/")) ? "Chrome" : strstr(ua,"Safari/") ? "Safari" : "—";
    (void)snprintf(out, 40, "%s%s%s", app, os ? " · " : "", os ? os : "");
}

static bool notices(culse_hub_t *hub) {
    int64_t value = 0;
    return culse_storage_report_cursor(hub->storage, "security_notify", &value, false) && value == 1;
}

/* Persist the first failed check immediately, then one counter update per
 * minute. Do not attribute a multi-browser burst to the first browser. */
void hub_security_flush(culse_hub_t *hub, uint64_t ms) {
    if (!hub->failure_count || ms < hub->login_failure_after) return;
#if CULSE_HAVE_SQLITE3
    if (hub->failure_count > 1 && hub->failure_row && hub->storage && hub->storage->conn) {
        sqlite3_stmt *st = NULL;
        bool ok = sqlite3_prepare_v2(hub->storage->conn,
            "UPDATE security_events SET attempts=?,device='' WHERE id=? AND kind='failed'",
            -1, &st, NULL) == SQLITE_OK;
        if (ok) {
            sqlite3_bind_int64(st, 1, hub->failure_count);
            sqlite3_bind_int64(st, 2, hub->failure_row);
            ok = sqlite3_step(st) == SQLITE_DONE;
        }
        sqlite3_finalize(st);
        if (!ok) CULSE_LOGW("security", "cannot save failed verification count");
    }
#endif
    hub->failure_row = 0;
    hub->failure_count = 0;
}

void hub_security_record(culse_hub_t *hub, const culse_http_req_t *req, const char *kind) {
    uint64_t ms = culse_now_mono_ms();
    bool failed = !strcmp(kind, "failed");
    /* A stream of bad logins must not drive disk writes or evict useful history. */
    if (failed) {
        hub_security_flush(hub, ms);
        if (hub->failure_count) {
            if (hub->failure_count < UINT32_MAX) ++hub->failure_count;
            return;
        }
        hub->failure_count = 1;
        hub->login_failure_after = ms + 60000;
    }
    char device[40];
    device_name(req, device);
#if CULSE_HAVE_SQLITE3
    sqlite3_stmt *st = NULL;
    if (hub->storage && hub->storage->conn &&
        sqlite3_prepare_v2(hub->storage->conn, "INSERT INTO security_events(ts,kind,device) VALUES(?,?,?)",
                           -1, &st, NULL) == SQLITE_OK) {
        sqlite3_bind_int64(st, 1, culse_now_utc_sec());
        sqlite3_bind_text(st, 2, kind, -1, SQLITE_STATIC);
        sqlite3_bind_text(st, 3, device, -1, SQLITE_STATIC);
        if (sqlite3_step(st) != SQLITE_DONE) CULSE_LOGW("security", "activity log unavailable");
        else if (failed) hub->failure_row = sqlite3_last_insert_rowid(hub->storage->conn);
    }
    sqlite3_finalize(st);
#endif
    const char *reason = !strcmp(kind, "new_device") ? "未识别的浏览器登录" :
        !strcmp(kind, "recovery") ? "使用了恢复码" :
        !strcmp(kind, "password") ? "已修改管理员凭据" :
        !strcmp(kind, "disable") ? "已关闭两步验证" : NULL;
    if (!reason || (!strcmp(kind, "new_device") && ms < hub->notice_after) || !notices(hub)) return;
    if (!strcmp(kind, "new_device")) hub->notice_after = ms + 60000;
    culse_alert_cfg_t cfg = hub_build_alert_cfg(hub);
    if (culse_alert_cfg_has_channel(&cfg)) {
        char body[240];
        (void)snprintf(body, sizeof(body), "Culse 管理员安全提醒\n%s · %s\n若非本人操作，请检查会话并修改凭据。", reason, device);
        (void)hub_notify(hub, &cfg, "security", "", kind, body);
    }
    culse_wipe(&cfg, sizeof(cfg));
}

void hub_security_login(culse_hub_t *hub, const culse_http_req_t *req, const char *sid,
                        bool recovery, char *extra, size_t cap, bool https) {
    culse_session_t *session = culse_auth_session(&hub->auth, sid);
    if (!session) return;
    device_name(req, session->device);
    char cookie[40] = {0};
    uint64_t ms = culse_now_mono_ms();
    bool known = false;
    size_t oldest = 0;
    if (!culse_http_cookie_get(req->headers, req->num_headers, "culse_browser", cookie, sizeof(cookie)))
        cookie[0] = 0;
    for (size_t i = 0; i < CULSE_MAX_SESSIONS; i++) {
        if (hub->browsers[i].until_ms > ms && !strcmp(hub->browsers[i].marker, cookie)) known = true;
        if (hub->browsers[i].until_ms < hub->browsers[oldest].until_ms) oldest = i;
    }
    if (!known) {
        uint8_t tag[16];
        if (culse_random_bytes(tag, sizeof(tag)) == CULSE_OK) {
            char *marker = hub->browsers[oldest].marker;
            (void)culse_hex_encode(tag, sizeof(tag), marker, 33);
            hub->browsers[oldest].until_ms = ms + 2592000000ULL;
            (void)snprintf(extra, cap,
                "Set-Cookie: culse_browser=%s; HttpOnly; SameSite=Strict%s; Path=/api/login; Max-Age=2592000\r\n",
                marker, https ? "; Secure" : "");
        }
        culse_wipe(tag, sizeof(tag));
    }
    hub_security_record(hub, req, recovery ? "recovery" : known ? "login" : "new_device");
}

static void write_inventory(culse_hub_t *hub, hub_conn_t *c, culse_session_t *me) {
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *root = doc ? yyjson_mut_obj(doc) : NULL;
    yyjson_mut_val *sessions = root ? yyjson_mut_obj_add_arr(doc, root, "sessions") : NULL;
    yyjson_mut_val *events = root ? yyjson_mut_obj_add_arr(doc, root, "events") : NULL;
    if (!events || !sessions) goto fail;
    yyjson_mut_doc_set_root(doc, root);
    yyjson_mut_obj_add_bool(doc, root, "notify", notices(hub));
    uint64_t now = culse_now_mono_ms();
    for (size_t i = 0; i < CULSE_MAX_SESSIONS; i++) {
        const culse_session_t *s = &hub->auth.sessions[i];
        if (!s->active || s->expires_at_ms <= now) continue;
        yyjson_mut_val *o = yyjson_mut_arr_add_obj(doc, sessions);
        yyjson_mut_obj_add_bool(doc, o, "current", s == me);
        yyjson_mut_obj_add_uint(doc, o, "ref", s->ref);
        yyjson_mut_obj_add_int(doc, o, "created", s->created_at);
        yyjson_mut_obj_add_int(doc, o, "seen", s->last_seen);
        yyjson_mut_obj_add_int(doc, o, "expires", culse_now_utc_sec()+(int64_t)((s->expires_at_ms-now)/1000U));
        yyjson_mut_obj_add_str(doc, o, "device", s->device);
    }
    bool available = false;
#if CULSE_HAVE_SQLITE3
    sqlite3_stmt *st = NULL;
    if (hub->storage && hub->storage->conn && sqlite3_prepare_v2(hub->storage->conn,
        "SELECT ts,kind,device,attempts,id FROM security_events WHERE ts>=? ORDER BY id DESC LIMIT 128",
        -1, &st, NULL) == SQLITE_OK) {
        sqlite3_bind_int64(st, 1, culse_now_utc_sec()-2592000);
        int rc;
        while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
            int64_t attempts = sqlite3_column_int64(st, 4) == hub->failure_row ?
                (int64_t)hub->failure_count : sqlite3_column_int64(st, 3);
            yyjson_mut_val *o = yyjson_mut_arr_add_obj(doc, events);
            if (!o || !yyjson_mut_obj_add_int(doc, o, "ts", sqlite3_column_int64(st, 0)) ||
                !yyjson_mut_obj_add_strcpy(doc, o, "kind", (const char *)sqlite3_column_text(st, 1)) ||
                (attempts > 1 && !yyjson_mut_obj_add_int(doc, o, "attempts", attempts)) ||
                !yyjson_mut_obj_add_strcpy(doc, o, "device", attempts > 1 ? "" : (const char *)sqlite3_column_text(st, 2))) {
                sqlite3_finalize(st);
                goto fail;
            }
        }
        available = rc == SQLITE_DONE;
    }
    sqlite3_finalize(st);
#endif
    yyjson_mut_obj_add_bool(doc, root, "available", available);
    char *body = yyjson_mut_write(doc, 0, NULL);
    if (body) {
        hub_send_json(hub, c, 200, "OK", "Cache-Control: no-store\r\n", body);
        free(body);
        yyjson_mut_doc_free(doc);
        return;
    }
fail:
    yyjson_mut_doc_free(doc);
    hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"history_unavailable\"}");
}

static void reverify(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req,
                     culse_session_t *me, yyjson_val *root) {
    if (hub_kdf_defer(hub, c)) return;
    char ip[64];
    hub_req_client_ip(c, req, ip, sizeof(ip));
    uint64_t before = hub->auth.kdf_runs;
    unsigned remaining = culse_mfa_remaining(&hub->auth);
    culse_err_t err = culse_auth_verify_password(&hub->auth, ip,
        yyjson_get_str(yyjson_obj_get(root, "password")));
    hub_kdf_note(hub, before);
    if (err == CULSE_OK && hub->auth.factor.enabled)
        err = culse_mfa_prove(&hub->auth, yyjson_get_str(yyjson_obj_get(root, "code")), culse_now_utc_sec());
    if (err == CULSE_OK) {
        me->verified_ms = culse_now_mono_ms();
        hub_security_record(hub, req, remaining > culse_mfa_remaining(&hub->auth) ? "recovery" : "verify");
        hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
    } else if (err == CULSE_ERR_LIMIT) {
        hub_send_json(hub, c, 429, "Too Many Requests", NULL, "{\"error\":\"rate_limited\"}");
    } else if (err == CULSE_ERR_AUTH || err == CULSE_ERR_INVAL) {
        hub_security_record(hub, req, "failed");
        hub_send_json(hub, c, 403, "Forbidden", NULL, "{\"error\":\"invalid_factor\"}");
    } else hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"auth_unavailable\"}");
}

void hub_admin_security(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    if (!hub_require_private_channel(hub, c, x->req)) return;
    culse_session_t *me = current(hub, x->req);
    if (!me) {
        hub_send_json(hub, c, 401, "Unauthorized", NULL, "{\"error\":\"auth_required\"}");
        return;
    }
    if (!strcmp(x->req->method, "GET")) { write_inventory(hub, c, me); return; }
    yyjson_doc *doc = hub_read_json(x->body, x->body_len);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    const char *action = yyjson_get_str(yyjson_obj_get(root, "action"));
    if (action && !strcmp(action, "verify")) {
        reverify(hub, c, x->req, me, root);
    } else if (!hub_require_recent(hub, c, x->req)) {
        /* The browser must explicitly confirm and retry the original operation. */
    } else if (action && !strcmp(action, "notify") && yyjson_is_bool(yyjson_obj_get(root, "enabled"))) {
        int64_t enabled = yyjson_is_true(yyjson_obj_get(root, "enabled"));
        if (culse_storage_report_cursor(hub->storage, "security_notify", &enabled, true)) {
            hub_security_record(hub, x->req, enabled ? "notices_on" : "notices_off");
            hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
        } else hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"save_failed\"}");
    } else if (action && (!strcmp(action, "revoke") || !strcmp(action, "others"))) {
        bool all = !strcmp(action, "others"), found = false;
        uint64_t ref = yyjson_get_uint(yyjson_obj_get(root, "ref"));
        for (size_t i = 0; i < CULSE_MAX_SESSIONS; ++i) {
            culse_session_t *s = &hub->auth.sessions[i];
            if (s == me || !s->active || (!all && s->ref != ref)) continue;
            char sid[65];
            (void)culse_hex_encode(s->sid, sizeof(s->sid), sid, sizeof(sid));
            culse_auth_logout(&hub->auth, sid);
            culse_wipe(sid, sizeof(sid));
            found = true;
        }
        if (found) hub_security_record(hub, x->req, "revoke");
        if (found || all) hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
        else hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"session_changed\"}");
    } else hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_request\"}");
    yyjson_doc_free(doc);
}
