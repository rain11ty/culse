/*
 * The hub's HTTP routes: a table matched in order, the request helpers the routes share, and the
 * public routes. Back-office routes live in http_admin.c, WebSocket sessions in server.c.
 */
#include "hub_internal.h"
#include "culse/mfa.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>

/* ---- Request helpers ---- */

static bool parse_ip_slice(const char *p, size_t len, char *out, size_t cap) {
    while (len > 0U && (*p == ' ' || *p == '\t')) { p++; len--; }
    while (len > 0U && (p[len - 1U] == ' ' || p[len - 1U] == '\t')) len--;
    if (len == 0U || len >= cap || len >= 64U) return false;
    char tmp[64];
    memcpy(tmp, p, len);
    tmp[len] = '\0';
    struct in_addr a4;
    struct in6_addr a6;
    if (inet_pton(AF_INET, tmp, &a4) == 1) {
        return inet_ntop(AF_INET, &a4, out, (socklen_t)cap) != NULL;
    }
    if (inet_pton(AF_INET6, tmp, &a6) == 1) {
        if (IN6_IS_ADDR_V4MAPPED(&a6)) {
            memcpy(&a4, &a6.s6_addr[12], sizeof(a4));
            return inet_ntop(AF_INET, &a4, out, (socklen_t)cap) != NULL;
        }
        return inet_ntop(AF_INET6, &a6, out, (socklen_t)cap) != NULL;
    }
    return false;
}

/*
 * Resolve real client IP when sitting behind a local reverse proxy (loopback socket peer only).
 * The login rate limit is keyed by this, so a client must not be able to choose it. The last entry
 * of X-Forwarded-For is the one the local proxy appended (nginx $proxy_add_x_forwarded_for) or
 * wrote (Caddy); everything before it, and X-Real-IP from a proxy that does not set it, is whatever
 * the client sent. X-Real-IP is used only when there is no X-Forwarded-For at all.
 */
void hub_req_client_ip(const hub_conn_t *c, const culse_http_req_t *req, char *out, size_t cap) {
    culse_strlcpy(out, cap, c->peer_ip);
    if (!hub_peer_is_loopback(c->peer_ip)) return;

    const char *v = NULL;
    size_t vl = 0;
    /* A proxy that adds its own header line instead of extending the client's: the last line counts */
    for (size_t i = 0; i < req->num_headers; i++) {
        const culse_http_hdr_t *h = &req->headers[i];
        if (culse_ieq_slice(h->name, h->name_len, "X-Forwarded-For")) {
            v = h->value;
            vl = h->value_len;
        }
    }
    if (v != NULL) {
        const char *end = v + vl;
        while (end > v && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == ',')) end--;
        const char *start = end;
        while (start > v && start[-1] != ',') start--;
        (void)parse_ip_slice(start, (size_t)(end - start), out, cap);
        return;
    }
    if (culse_http_header_get(req->headers, req->num_headers, "X-Real-IP", &v, &vl)) {
        (void)parse_ip_slice(v, vl, out, cap);
    }
}

/* The trusted proxy normalizes the address. Do not trust a raw forwarding header from a CDN. */
void hub_req_agent_ip(const hub_conn_t *c, const culse_http_req_t *req, char *out, size_t cap) {
    hub_req_client_ip(c, req, out, cap);
}

static bool req_is_https(const hub_conn_t *c, const culse_http_req_t *req) {
    if (!hub_peer_is_loopback(c->peer_ip)) return false;
    const char *v = NULL;
    size_t vl = 0;
    if (!culse_http_header_get(req->headers, req->num_headers, "X-Forwarded-Proto", &v, &vl)) {
        return false;
    }
    /* A trusted proxy may pass a comma-separated chain. The left-most value is
     * the scheme seen by the browser. Whitespace around it is harmless. */
    const char *start = v;
    const char *end = v + vl;
    while (start < end && (*start == ' ' || *start == '\t')) start++;
    const char *comma = memchr(start, ',', (size_t)(end - start));
    if (comma != NULL) end = comma;
    while (end > start && (end[-1] == ' ' || end[-1] == '\t')) end--;
    return (size_t)(end - start) == 5U && culse_ieq_slice(start, 5U, "https");
}

/* Browser Origin must match the proxy-normalized scheme, host and effective port. */
static bool req_origin_ok(const hub_conn_t *c, const culse_http_req_t *req) {
    const char *o = NULL, *h = NULL;
    size_t ol = 0, hl = 0;
    if (!culse_http_header_get(req->headers, req->num_headers, "Origin", &o, &ol)) return true;
    if (!culse_http_header_get(req->headers, req->num_headers, "Host", &h, &hl)) return false;
    const char *prefix = req_is_https(c, req) ? "https://" : "http://";
    size_t plen = strlen(prefix);
    if (ol <= plen || !culse_ieq_slice(o, plen, prefix)) return false;

    char origin[192], host[192];
    if (ol >= sizeof(origin) || hl + plen >= sizeof(host)) return false;
    memcpy(origin, o, ol);
    origin[ol] = '\0';
    memcpy(host, prefix, plen);
    memcpy(host + plen, h, hl);
    host[plen + hl] = '\0';
    if (strpbrk(origin + plen, "/?") || strpbrk(host + plen, "/?")) return false;
    culse_url_t a, b;
    return culse_url_parse(origin, &a) == CULSE_OK && culse_url_parse(host, &b) == CULSE_OK &&
           a.port == b.port && culse_ieq_slice(a.host, strlen(a.host), b.host);
}

static bool extract_query_param(const char *query, const char *key, char *out, size_t cap) {
    if (query == NULL || key == NULL || out == NULL || cap == 0U) return false;
    size_t klen = strlen(key);
    const char *p = query;
    while (*p != '\0') {
        const char *amp = strchr(p, '&');
        size_t slen = amp ? (size_t)(amp - p) : strlen(p);
        if (slen > klen && strncmp(p, key, klen) == 0 && p[klen] == '=') {
            size_t vlen = slen - klen - 1U;
            if (vlen >= cap) vlen = cap - 1U;
            memcpy(out, p + klen + 1U, vlen);
            out[vlen] = '\0';
            return true;
        }
        p = amp ? (amp + 1) : (p + slen);
    }
    return false;
}

bool hub_req_is_admin(culse_hub_t *hub, const culse_http_req_t *req) {
    char sid[CULSE_SID_HEX_LEN + 8U];
    if (!culse_http_cookie_get(req->headers, req->num_headers, "culse_sid", sid, sizeof(sid))) {
        return false;
    }
    culse_session_t *session = culse_auth_session(&hub->auth, sid);
    if (session) session->last_seen = culse_now_utc_sec();
    culse_wipe(sid, sizeof(sid));
    return session != NULL;
}

/*
 * Enforces the contract JSON payload size (CULSE_MAX_JSON_BYTES) and maximum nesting depth
 * (CULSE_MAX_JSON_DEPTH = 16) before invoking yyjson_read().
 */
static bool json_depth_within_limit(const char *body, size_t len, unsigned max_depth) {
    unsigned depth = 0U;
    bool in_str = false;
    bool esc = false;
    for (size_t i = 0; i < len; i++) {
        char ch = body[i];
        if (in_str) {
            if (esc) { esc = false; continue; }
            if (ch == '\\') { esc = true; continue; }
            if (ch == '"') in_str = false;
            continue;
        }
        if (ch == '"') {
            in_str = true;
        } else if (ch == '{' || ch == '[') {
            if (++depth > max_depth) return false;
        } else if (ch == '}' || ch == ']') {
            if (depth > 0U) depth--;
        }
    }
    return true;
}

/* The raw depth check below also bounds this walk. Validate decoded keys and
 * strings before passing any part of the document to NUL-terminated C APIs. */
static bool json_values_valid(yyjson_val *v) {
    if (yyjson_is_str(v)) return strlen(yyjson_get_str(v)) == yyjson_get_len(v);
    size_t idx, max;
    yyjson_val *key, *item;
    if (yyjson_is_obj(v)) {
        if (yyjson_obj_size(v) > 128U) return false;
        yyjson_obj_foreach(v, idx, max, key, item) {
            const char *name = yyjson_get_str(key);
            if (!name || strlen(name) != yyjson_get_len(key) ||
                yyjson_obj_get(v, name) != item ||
                !json_values_valid(item)) return false;
        }
    } else if (yyjson_is_arr(v)) {
        yyjson_arr_foreach(v, idx, max, item) {
            if (!json_values_valid(item)) return false;
        }
    }
    return true;
}

yyjson_doc *hub_read_json(const char *body, size_t body_len) {
    if (body == NULL || body_len == 0U || body_len > CULSE_MAX_JSON_BYTES) return NULL;
    if (!json_depth_within_limit(body, body_len, CULSE_MAX_JSON_DEPTH)) return NULL;
    /* JSON text is UTF-8; checked here as well so no flag of the parser can let a broken string in */
    if (!culse_utf8_valid(body, body_len)) return NULL;
    yyjson_doc *doc = yyjson_read(body, body_len, 0);
    if (!doc) return NULL;
    if (!json_values_valid(yyjson_doc_get_root(doc))) {
        yyjson_doc_free(doc);
        return NULL;
    }
    return doc;
}

/*
 * Argon2 runs on the event loop, so at most one verification runs per loop tick: a request that
 * would run a second keeps its bytes, is marked deferred, and is taken up again on the next tick
 * (with no wait in epoll), after the events that came in meanwhile. auth.c caps the total time.
 */
bool hub_kdf_defer(culse_hub_t *hub, hub_conn_t *c) {
    if (hub->kdf_used_tick != hub->loop_tick) return false;
    c->deferred = true;
    return true;
}

void hub_kdf_note(culse_hub_t *hub, uint64_t runs_before) {
    if (hub->auth.kdf_runs != runs_before) hub->kdf_used_tick = hub->loop_tick;
}

/* ---- Public routes ---- */

/* Bounded failure tracking, independent of login and agent heartbeats. A trusted
 * local proxy supplies the source address and terminates the HTTPS connection. */
static enroll_limit_t *enroll_limit(culse_hub_t *hub, hub_conn_t *c,
                                   const culse_http_req_t *req, uint64_t now) {
    char ip[64];
    hub_req_client_ip(c, req, ip, sizeof(ip));
    enroll_limit_t *slot = hub->enroll_limits;
    for (size_t i = 0; i < sizeof(hub->enroll_limits) / sizeof(*slot); ++i) {
        enroll_limit_t *cur = &hub->enroll_limits[i];
        if (!strcmp(ip, cur->client)) {
            if (now >= cur->start_ms && now - cur->start_ms < 60000U) return cur;
            slot = cur;
            break;
        }
        if (cur->start_ms < slot->start_ms) slot = cur;
    }
    culse_strlcpy(slot->client, sizeof(slot->client), ip);
    slot->start_ms = now;
    slot->failures = 0;
    return slot;
}

static void route_agent_enroll(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    if (!req_is_https(c, req) ||
        culse_http_header_get(req->headers, req->num_headers, "Origin", NULL, NULL) ||
        culse_http_header_get(req->headers, req->num_headers, "Cookie", NULL, NULL)) {
        hub_send_json(hub, c, 403, "Forbidden", NULL, "{\"error\":\"enrollment_https_required\"}");
        return;
    }
    if (req->query[0] || x->body_len) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_request\"}");
        return;
    }
    uint64_t now = culse_enroll_now_ms();
    enroll_limit_t *limit = enroll_limit(hub, c, req, now);
    if (limit->failures >= 12U) {
        hub_send_json(hub, c, 429, "Too Many Requests", NULL, "{\"error\":\"rate_limited\"}");
        return;
    }
    /* Do not yield between checking and burning the grant. Even if a write or
     * the connection fails the caller must obtain a new grant, never replay. */
    char code[128], id[32];
    bool ok = culse_http_bearer_token(req->headers, req->num_headers, code, sizeof(code)) &&
              culse_auth_enroll_take(&hub->auth, code, now, id);
    culse_wipe(code, sizeof(code));
    culse_node_cfg_t *node = ok ? hub_find_node_cfg(hub, id) : NULL;
    if (!node || node->access_state == CULSE_ACCESS_ARCHIVED || culse_node_is_online(culse_hub_find_live(hub, id, false))) {
        limit->failures++;
        hub_send_json(hub, c, 401, "Unauthorized", NULL, "{\"error\":\"invalid_enrollment\"}");
        return;
    }
    char token[128];
    if (hub_rotate_node_token(hub, node, token)) {
        hub_access_event(hub, node->id, "redeemed");
        limit->failures = 0;
        hub_send_http(hub, c, 200, "OK", "text/plain; charset=utf-8",
                      "Cache-Control: no-store, private\r\n", (const uint8_t *)token, strlen(token));
    } else {
        hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"enrollment_failed\"}");
    }
    culse_wipe(token, sizeof(token));
}

/* Authenticated agent egress-IP echo (used by NAT IPv4 agents over forced AF_INET) */
static void route_agent_ip(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    char bearer[160];
    char node_id[32];
    bool ok = culse_http_bearer_token(req->headers, req->num_headers, bearer, sizeof(bearer)) &&
              culse_auth_verify_node_token(&hub->auth, bearer, node_id, sizeof(node_id));
    culse_wipe(bearer, sizeof(bearer));
    if (!ok) {
        hub_send_json(hub, c, 401, "Unauthorized", NULL, "{\"error\":\"invalid_token\"}");
        return;
    }
    char client_ip[64];
    hub_req_agent_ip(c, req, client_ip, sizeof(client_ip));
    char out[96];
    (void)snprintf(out, sizeof(out), "{\"ip\":\"%s\"}", client_ip);
    hub_send_json(hub, c, 200, "OK", "Cache-Control: no-store\r\n", out);
}

/* Public and role-projected state */
static void route_state(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    bool is_admin = x->is_admin;
    char *json = culse_proj_state_json_ex(hub, is_admin, true);
    if (json == NULL) {
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"oom\"}");
        return;
    }
    hub_send_json(hub, c, 200, "OK", "Cache-Control: no-store\r\n", json);
    free(json);
}

/* GET /api/nodes/<id>/history */
static void route_history(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    bool is_admin = x->is_admin;
    const char *rest = req->path + 11U;
    const char *slash = strchr(rest, '/');
    size_t idlen = (size_t)(slash - rest);
    if (idlen == 0U || idlen >= 32U) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_node_id\"}");
        return;
    }
    char node_id[32];
    memcpy(node_id, rest, idlen);
    node_id[idlen] = '\0';

    char range[16] = "24h";
    (void)extract_query_param(req->query, "range", range, sizeof(range));

    /* Who may see the node is decided for every request; the answer itself may come from the cache */
    culse_err_t err = culse_proj_history_check(hub, node_id, range, is_admin);
    /* Only legacy (unprefixed) histories can include administrator-only probes. */
    bool private_probes = is_admin && range[0] >= '0' && range[0] <= '9';
    uint64_t now_ms = culse_now_mono_ms();
    const hist_cache_t *entry = err == CULSE_OK ?
        hub_hist_cache_get(hub, node_id, range, private_probes, now_ms) : NULL;
    if (!entry && err == CULSE_OK) {
        int64_t now_utc = culse_now_utc_sec();
        char *json = culse_proj_history_json(hub, node_id, range, is_admin, &err);
        if (json) entry = hub_hist_cache_put(hub, node_id, range, private_probes, json, now_ms, now_utc);
    }
    if (!entry) {
        if (err == CULSE_ERR_INVAL) {
            hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_range\"}");
        } else if (err == CULSE_ERR_AUTH) {
            hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"not_found\"}");
        } else if (err == CULSE_ERR_IO) {
            hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"history_unavailable\"}");
        } else {
            hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"oom\"}");
        }
        return;
    }
    char since[18] = "", headers[96] = "Cache-Control: no-store\r\n";
    if (*entry->revision) {
        snprintf(headers, sizeof(headers), "Cache-Control: no-store\r\nX-Culse-Revision: %s\r\n", entry->revision);
        (void)extract_query_param(req->query, "since", since, sizeof(since));
    }
    hub_send_json(hub, c, 200, "OK", headers, hub_history_payload(entry, since));
}

/* Exact times and causes are never included in a visitor's time buckets. */
static void route_timeline(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    char node[33] = "", kind[16] = "", range[12] = "30d", cursor[24] = "";
    (void)extract_query_param(x->req->query, "node", node, sizeof(node));
    (void)extract_query_param(x->req->query, "kind", kind, sizeof(kind));
    (void)extract_query_param(x->req->query, "range", range, sizeof(range));
    (void)extract_query_param(x->req->query, "before", cursor, sizeof(cursor));
    char *end = NULL;
    int64_t before = strtoll(cursor, &end, 10);
    size_t n = !strcmp(range, "24h") ? 24U : !strcmp(range, "7d") ? 7U : 30U;
    if (!hub_find_node_cfg(hub, node) || !end || *end || before < 0 ||
        (n == 30 && strcmp(range, "30d")) ||
        (*kind && strcmp(kind, "presence") && strcmp(kind, "resource") &&
         strcmp(kind, "network") && strcmp(kind, "renewal") && strcmp(kind, "access"))) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_query\"}");
        return;
    }
    int64_t since = hub_window_start(culse_now_utc_sec(), n, hub->cfg.rules.report_utc_offset);
    culse_node_event_t events[6];
    size_t count = 0;
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    char *body = NULL;
    if (doc && culse_storage_timeline(hub->storage, node, kind, since, before, events, 6, &count)) {
        yyjson_mut_val *root = yyjson_mut_obj(doc), *rows = yyjson_mut_arr(doc);
        yyjson_mut_doc_set_root(doc, root);
        yyjson_mut_obj_add_val(doc, root, "events", rows);
        yyjson_mut_obj_add_bool(doc, root, "more", count > 5);
        for (size_t i = 0; i < count && i < 5; ++i) {
            yyjson_mut_val *o = yyjson_mut_obj(doc);
            yyjson_mut_obj_add_int(doc, o, "id", events[i].id);
            yyjson_mut_obj_add_int(doc, o, "start", events[i].start);
            yyjson_mut_obj_add_int(doc, o, "stop", events[i].stop);
            yyjson_mut_obj_add_int(doc, o, "status", events[i].status);
            yyjson_mut_obj_add_strcpy(doc, o, "kind", events[i].kind);
            yyjson_mut_obj_add_strcpy(doc, o, "detail", events[i].detail);
            yyjson_mut_obj_add_strcpy(doc, o, "reason", events[i].reason);
            const culse_event_rule_t *rule = &events[i].rule;
            if (rule->hold_sec || rule->consecutive)
                yyjson_mut_obj_add_uint(doc, o, "threshold", rule->threshold);
            if (!strcmp(events[i].detail, "reboot")) {
                if (rule->observed > 1) yyjson_mut_obj_add_real(doc, o, "occurrences", rule->observed);
            } else if (rule->observed > 0) yyjson_mut_obj_add_real(doc, o, "observed", rule->observed);
            if (rule->hold_sec) {
                yyjson_mut_obj_add_uint(doc, o, "hold_sec", rule->hold_sec);
                yyjson_mut_obj_add_bool(doc, o, "threshold_override", rule->threshold_override);
                yyjson_mut_obj_add_bool(doc, o, "hold_override", rule->hold_override);
            }
            if (rule->consecutive) {
                yyjson_mut_obj_add_uint(doc, o, "consecutive", rule->consecutive);
                yyjson_mut_obj_add_str(doc, o, "protocol", rule->icmp ? "icmp" : "tcp");
            }
            yyjson_mut_arr_append(rows, o);
        }
        body = yyjson_mut_write(doc, 0, NULL);
    }
    yyjson_mut_doc_free(doc);
    if (body) hub_send_json(hub, c, 200, "OK", "Cache-Control: no-store\r\n", body);
    else hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"history_unavailable\"}");
    free(body);
}

/* The installed reverse proxy sets X-Forwarded-Proto. Direct loopback is for SSH forwarding. */
static bool private_channel(const hub_conn_t *c, const culse_http_req_t *req) {
    const char *v;
    size_t n;
    if (req_is_https(c, req)) return true;
    if (!hub_peer_is_loopback(c->peer_ip) ||
        !culse_http_header_get(req->headers, req->num_headers, "Host", &v, &n) || n > 128) return false;
    char url[144];
    (void)snprintf(url, sizeof(url), "http://%.*s", (int)n, v);
    culse_url_t parsed;
    return !memchr(v, '/', n) && culse_url_parse(url, &parsed) == CULSE_OK &&
        (hub_peer_is_loopback(parsed.host) || culse_ieq_slice(parsed.host, strlen(parsed.host), "localhost"));
}

/* Credentials must never be issued over a plaintext LAN connection, even
 * when an administrator already has a valid session. */
bool hub_require_private_channel(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req) {
    if (private_channel(c, req)) return true;
    hub_send_json(hub, c, 403, "Forbidden", NULL, "{\"error\":\"secure_channel_required\"}");
    return false;
}

static void route_mfa(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    if (!hub_require_private_channel(hub, c, req)) return;
    if (!strcmp(req->method, "GET")) {
        char body[112];
        snprintf(body, sizeof(body), "{\"supported\":%s,\"enabled\":%s,\"remaining\":%u}",
                 CULSE_HAVE_MBEDTLS ? "true" : "false", hub->auth.factor.enabled ? "true" : "false",
                 culse_mfa_remaining(&hub->auth));
        hub_send_json(hub, c, 200, "OK", NULL, body);
        return;
    }
    if (hub_kdf_defer(hub, c)) return;
    yyjson_doc *doc = hub_read_json(x->body, x->body_len);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    const char *action = yyjson_get_str(yyjson_obj_get(root, "action"));
    const char *code = yyjson_get_str(yyjson_obj_get(root, "code"));
    char sid[CULSE_SID_HEX_LEN + 8U] = {0};
    culse_setup_codes_t out = {0};
    culse_err_t err = CULSE_ERR_INVAL;
    if (action && culse_http_cookie_get(req->headers, req->num_headers, "culse_sid", sid, sizeof(sid))) {
        if (!strcmp(action, "enable")) {
            err = culse_mfa_enable(&hub->auth, sid, code, culse_now_utc_sec(), culse_now_mono_ms());
        } else if (!strcmp(action, "cancel")) {
            culse_mfa_cancel(&hub->auth, sid);
            err = CULSE_OK;
        } else if (!strcmp(action, "begin") || !strcmp(action, "disable") || !strcmp(action, "renew")) {
            char ip[64];
            hub_req_client_ip(c, req, ip, sizeof(ip));
            uint64_t before = hub->auth.kdf_runs;
            err = culse_auth_verify_password(&hub->auth, ip, yyjson_get_str(yyjson_obj_get(root, "password")));
            hub_kdf_note(hub, before);
            if (err == CULSE_OK) {
                if (!strcmp(action, "begin")) err = culse_mfa_begin(&hub->auth, sid, &out, culse_now_mono_ms());
                else err = culse_mfa_change(&hub->auth, sid, code, !strcmp(action, "renew") ? &out : NULL);
            }
        }
    }
    if (err == CULSE_OK && action && (!strcmp(action,"enable") || !strcmp(action,"renew") || !strcmp(action,"disable"))) {
        culse_session_t *session = culse_auth_session(&hub->auth, sid);
        if (session) session->verified_ms = culse_now_mono_ms();
        /* A successful reset or disable can consume the previous recovery set.
         * Its size afterwards cannot tell us how the challenge was satisfied. */
        if (strcmp(action, "enable") && code && strlen(code) == CULSE_RECOVERY_HEX_LEN)
            hub_security_record(hub, req, "recovery");
        hub_security_record(hub, req, action);
    } else if (err == CULSE_ERR_AUTH) hub_security_record(hub, req, "failed");
    if (doc) yyjson_doc_free(doc);
    culse_wipe(sid, sizeof(sid));
    if (err == CULSE_OK && out.codes[0][0]) {
        /* Only generated base32/hex strings, never interpolate request values. */
        char body[128 + CULSE_RECOVERY_COUNT * 36];
        size_t pos = (size_t)snprintf(body, sizeof(body), "{\"secret\":\"%s\",\"codes\":[", out.secret);
        for (unsigned i = 0; i < CULSE_RECOVERY_COUNT; ++i)
            pos += (size_t)snprintf(body + pos, sizeof(body) - pos, "%s\"%s\"", i ? "," : "", out.codes[i]);
        memcpy(body + pos, "]}", 3);
        hub_send_json(hub, c, 200, "OK", NULL, body);
        culse_wipe(body, sizeof(body));
    } else if (err == CULSE_OK) {
        hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
    } else if (err == CULSE_ERR_LIMIT) {
        hub_send_json(hub, c, 429, "Too Many Requests", NULL, "{\"error\":\"rate_limited\"}");
    } else if (err == CULSE_ERR_AUTH) {
        hub_send_json(hub, c, 403, "Forbidden", NULL, "{\"error\":\"invalid_factor\"}");
    } else if (err == CULSE_ERR_INVAL) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_request\"}");
    } else {
        hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"auth_unavailable\"}");
    }
    culse_wipe(&out, sizeof(out));
}

static void route_login(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    const char *body = x->body;
    size_t body_len = x->body_len;
    if (hub_kdf_defer(hub, c)) return;
    yyjson_doc *doc = hub_read_json(body, body_len);
    if (doc == NULL) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_json\"}");
        return;
    }
    yyjson_val *lroot = yyjson_doc_get_root(doc);
    const char *user_str = yyjson_get_str(yyjson_obj_get(lroot, "username"));
    const char *pw_str = yyjson_get_str(yyjson_obj_get(lroot, "password"));
    char sid[CULSE_SID_HEX_LEN + 1U];
    char client_ip[64];
    hub_req_client_ip(c, req, client_ip, sizeof(client_ip));
    /* A missing field is one more wrong credential: same answer, same rate limit */
    uint64_t kdf_runs = hub->auth.kdf_runs;
    if (hub->auth.factor.enabled && !hub_require_private_channel(hub, c, req)) {
        yyjson_doc_free(doc);
        return;
    }
    unsigned remaining = culse_mfa_remaining(&hub->auth);
    bool challenge = false;
    culse_err_t err = culse_auth_login_code(&hub->auth, client_ip, user_str ? user_str : "",
        pw_str ? pw_str : "", yyjson_get_str(yyjson_obj_get(lroot, "code")), sid, &challenge);
    hub_kdf_note(hub, kdf_runs);
    yyjson_doc_free(doc);
    if (err == CULSE_ERR_AUTH && !challenge) hub_security_record(hub, req, "failed");

    if (err == CULSE_ERR_LIMIT) {
        hub_send_json(hub, c, 429, "Too Many Requests", NULL, "{\"error\":\"rate_limited\"}");
        return;
    }
    if (err != CULSE_OK && err != CULSE_ERR_AUTH) {
        hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"auth_unavailable\"}");
        return;
    }
    if (err != CULSE_OK) {
        hub_send_json(hub, c, 401, "Unauthorized", NULL, challenge ?
            "{\"error\":\"factor_required\"}" : "{\"error\":\"invalid_credentials\"}");
        return;
    }
    char cookie_hdr[400];
    char extra[152] = {0};
    hub_security_login(hub, req, sid, remaining > culse_mfa_remaining(&hub->auth),
                       extra, sizeof(extra), req_is_https(c, req));
    const char *sec = req_is_https(c, req) ? "; Secure" : "";
    (void)snprintf(cookie_hdr, sizeof(cookie_hdr),
                   "Cache-Control: no-store\r\nSet-Cookie: culse_sid=%s; HttpOnly; SameSite=Strict%s; Path=/; Max-Age=86400\r\n",
                   sid, sec);
    culse_strlcpy(cookie_hdr + strlen(cookie_hdr), sizeof(cookie_hdr) - strlen(cookie_hdr), extra);
    culse_wipe(extra, sizeof(extra));
    culse_wipe(sid, sizeof(sid));
    hub_send_json(hub, c, 200, "OK", cookie_hdr, "{\"ok\":true}");
    culse_wipe(cookie_hdr, sizeof(cookie_hdr));
}

static void route_logout(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    char sid[CULSE_SID_HEX_LEN + 8U];
    if (culse_http_cookie_get(req->headers, req->num_headers, "culse_sid", sid, sizeof(sid))) {
        if (x->is_admin) hub_security_record(hub, req, "logout");
        culse_auth_logout(&hub->auth, sid);
    }
    culse_wipe(sid, sizeof(sid));
    char cookie_hdr[160];
    const char *sec = req_is_https(c, req) ? "; Secure" : "";
    (void)snprintf(cookie_hdr, sizeof(cookie_hdr),
                   "Cache-Control: no-store\r\nSet-Cookie: culse_sid=; HttpOnly; SameSite=Strict%s; Path=/; Max-Age=0\r\n",
                   sec);
    hub_send_json(hub, c, 200, "OK", cookie_hdr, "{\"ok\":true}");
    culse_wipe(cookie_hdr, sizeof(cookie_hdr));
}

/* Upgrades to WebSocket: the session code lives in server.c */
static void route_ws_agent(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    hub_ws_upgrade_agent(hub, c, x->req);
}

static void route_ws_live(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    char mode[8] = "";
    c->live_delta = extract_query_param(x->req->query, "delta", mode, sizeof(mode)) && !strcmp(mode, "1");
    c->live_synced = false;
    hub_ws_upgrade_live(hub, c, x->req);
}

typedef enum {
    MATCH_EXACT,       /* the path is `path` */
    MATCH_PREFIX,      /* the path starts with `path` */
    MATCH_ID_SUFFIX,   /* `path` + something + `suffix` (the middle may hold '/') */
    MATCH_SEGMENT      /* `path` + a segment without '/' (may be empty) + `suffix` */
} route_match_t;

typedef enum {
    ACCESS_ANY,   /* answered before the session cookie is looked at */
    ACCESS_ROLE,  /* gets is_admin */
    ACCESS_ADMIN  /* admins only: 401 auth_required for everyone else */
} route_access_t;

typedef void (*route_fn_t)(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x);

typedef struct {
    const char    *method;
    const char    *path;
    const char    *suffix;
    route_match_t  match;
    route_access_t access;
    route_fn_t     fn;
} route_t;

/* Tried in order; the ACCESS_ANY routes come first */
static const route_t k_routes[] = {
    { "GET",    "/ws/agent",                 NULL,        MATCH_EXACT,     ACCESS_ANY,   route_ws_agent },
    { "GET",    "/ws/live",                  NULL,        MATCH_EXACT,     ACCESS_ANY,   route_ws_live },
    { "POST",   "/api/agent/enroll",          NULL,          MATCH_EXACT,   ACCESS_ANY,   route_agent_enroll },
    { "GET",    "/api/agent/ip",             NULL,        MATCH_EXACT,     ACCESS_ANY,   route_agent_ip },
    { "GET",    "/api/state",                NULL,        MATCH_EXACT,     ACCESS_ROLE,  route_state },
    { "GET",    "/api/nodes/",               "/history",  MATCH_SEGMENT,   ACCESS_ROLE,  route_history },
    { "POST",   "/api/login",                NULL,        MATCH_EXACT,     ACCESS_ROLE,  route_login },
    { "POST",   "/api/logout",               NULL,        MATCH_EXACT,     ACCESS_ROLE,  route_logout },
    { "POST",   "/api/admin/nodes",          NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_node_save },
    { "POST",   "/api/admin/nodes/preview",  NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_node_preview },
    { "POST",   "/api/admin/nodes/batch",    NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_node_batch },
    { "POST",   "/api/admin/nodes/",         "/traffic",  MATCH_ID_SUFFIX, ACCESS_ADMIN, hub_admin_node_traffic },
    { "POST",   "/api/admin/nodes/",         "/operations", MATCH_SEGMENT, ACCESS_ADMIN, hub_admin_operations },
    { "GET",    "/api/admin/nodes/",         "/enrollment", MATCH_SEGMENT, ACCESS_ADMIN, hub_admin_enrollment },
    { "POST",   "/api/admin/nodes/",         "/enrollment", MATCH_SEGMENT, ACCESS_ADMIN, hub_admin_enrollment },
    { "DELETE", "/api/admin/nodes/",         "/enrollment", MATCH_SEGMENT, ACCESS_ADMIN, hub_admin_enrollment },
    { "POST",   "/api/admin/nodes/",         "/token",    MATCH_ID_SUFFIX, ACCESS_ADMIN, hub_admin_node_token },
    { "DELETE", "/api/admin/nodes/",         NULL,        MATCH_PREFIX,    ACCESS_ADMIN, hub_admin_node_delete },
    { "GET",    "/api/admin/security",       NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_security },
    { "POST",   "/api/admin/security",       NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_security },
    { "GET",    "/api/admin/mfa",            NULL,        MATCH_EXACT,     ACCESS_ADMIN, route_mfa },
    { "POST",   "/api/admin/mfa",            NULL,        MATCH_EXACT,     ACCESS_ADMIN, route_mfa },
    { "POST",   "/api/admin/settings",       NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_settings },
    { "POST",   "/api/admin/geoip/download", NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_geoip_download },
    { "POST",   "/api/admin/pings",          NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_pings },
    { "GET",    "/api/admin/nodes/events",   NULL,        MATCH_EXACT,     ACCESS_ADMIN, route_timeline },
    { "GET",    "/api/admin/alerts/history", NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_alert_history },
    { "POST",   "/api/admin/alerts/test",    NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_alert_test },
    { "GET",    "/api/admin/backup",         NULL,        MATCH_EXACT,     ACCESS_ADMIN, hub_admin_backup },
};

static bool route_matches(const route_t *r, const culse_http_req_t *req) {
    if (strcmp(req->method, r->method) != 0) return false;
    const char *path = req->path;
    size_t plen = strlen(r->path);
    switch (r->match) {
    case MATCH_EXACT:
        return strcmp(path, r->path) == 0;
    case MATCH_PREFIX:
        return strncmp(path, r->path, plen) == 0;
    case MATCH_ID_SUFFIX: {
        size_t len = strlen(path), slen = strlen(r->suffix);
        return strncmp(path, r->path, plen) == 0 && len > plen + slen &&
               strcmp(path + len - slen, r->suffix) == 0;
    }
    case MATCH_SEGMENT: {
        const char *slash = (strncmp(path, r->path, plen) == 0) ? strchr(path + plen, '/') : NULL;
        return slash != NULL && strcmp(slash, r->suffix) == 0;
    }
    }
    return false;
}

/* Embedded web assets for any other GET (client-side routes fall back to "/"), else 404 */
static void route_static(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req) {
    if (strcmp(req->method, "GET") == 0) {
        const culse_asset_t *asset = culse_asset_find(req->path);
        if (asset == NULL && strncmp(req->path, "/api/", 5U) != 0 &&
            strncmp(req->path, "/assets/", 8U) != 0) {
            asset = culse_asset_find("/");
        }
        if (asset != NULL) {
            bool hashed = (strncmp(asset->path, "/assets/", 8U) == 0);
            const char *extra = asset->gzipped
                ? (hashed
                    ? "Content-Encoding: gzip\r\nVary: Accept-Encoding\r\nCache-Control: public, max-age=31536000, immutable\r\n"
                    : "Content-Encoding: gzip\r\nVary: Accept-Encoding\r\nCache-Control: no-cache\r\n")
                : "Cache-Control: no-cache\r\n";
            hub_send_http(hub, c, 200, "OK", asset->content_type, extra, asset->data, asset->len);
            return;
        }
    }
    hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"not_found\"}");
}

void hub_http_dispatch(culse_hub_t *hub, hub_conn_t *c, const culse_http_req_t *req,
                       const char *body, size_t body_len) {
    bool is_get = strcmp(req->method, "GET") == 0;
    /* A connection that took one of the slots kept for agents may only become an agent */
    if (c->reserved && !(is_get && strcmp(req->path, "/ws/agent") == 0)) {
        hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"busy\"}");
        return;
    }
    /* Cross-site guard: agents (/ws/agent) are not browsers and are not asked */
    if (((!is_get && strncmp(req->path, "/api/", 5U) == 0) ||
         (is_get && strcmp(req->path, "/ws/live") == 0)) && !req_origin_ok(c, req)) {
        hub_send_json(hub, c, 403, "Forbidden", NULL, "{\"error\":\"bad_origin\"}");
        return;
    }

    hub_http_ctx_t x = { .req = req, .body = body, .body_len = body_len, .is_admin = false };
    bool role_known = false;
    for (size_t i = 0; i < sizeof(k_routes) / sizeof(k_routes[0]); i++) {
        const route_t *r = &k_routes[i];
        if (r->access != ACCESS_ANY && !role_known) {
            x.is_admin = hub_req_is_admin(hub, req);
            c->is_admin = x.is_admin;
            role_known = true;
        }
        if (!route_matches(r, req)) continue;
        if (r->access == ACCESS_ADMIN && !x.is_admin) {
            hub_send_json(hub, c, 401, "Unauthorized", NULL, "{\"error\":\"auth_required\"}");
            return;
        }
        r->fn(hub, c, &x);
        return;
    }
    /* Anything else under /api/admin/ is for admins too, and does not exist for them either */
    if (strncmp(req->path, "/api/admin/", 11U) == 0) {
        if (!x.is_admin) {
            hub_send_json(hub, c, 401, "Unauthorized", NULL, "{\"error\":\"auth_required\"}");
        } else {
            hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"not_found\"}");
        }
        return;
    }
    route_static(hub, c, req);
}
