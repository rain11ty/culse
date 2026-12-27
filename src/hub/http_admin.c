/*
 * The back-office routes under /api/admin/ (the route table in http_routes.c lets only admins in),
 * and the jobs some of them start: GeoIP download, alert test, backup.
 */
#include "hub_internal.h"
#include "culse/mfa.h"
#include "culse/net.h"

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct {
    char          site_title[64];
    culse_theme_t theme;
    bool          globe_default_open;
    uint32_t      offline_grace_sec;
    uint8_t       traffic_warn_pct;
    uint16_t      expiry_warn_days;
    culse_notify_rules_t rules;
    char          telegram_chat_id[64];
    char          webhook_url[256];
} settings_snapshot_t;

/* Streams a finished backup file (taking over bfd) as the answer to c */
static void send_backup_file(culse_hub_t *hub, hub_conn_t *c, int bfd) {
    struct stat sb;
    if (fstat(bfd, &sb) != 0 || !S_ISREG(sb.st_mode) || sb.st_size <= 0) {
        close(bfd);
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"backup_read\"}");
        return;
    }
    uint64_t total_len = (uint64_t)sb.st_size;
    char hdr[1536];
    int hn = snprintf(hdr, sizeof(hdr),
                      "HTTP/1.1 200 OK\r\n"
                      "Content-Type: application/octet-stream\r\n"
                      "Content-Length: %llu\r\n"
                      "Content-Disposition: attachment; filename=\"culse-backup.db\"\r\n"
                      "Cache-Control: no-store\r\n"
                      "X-Content-Type-Options: nosniff\r\n"
                      "X-Frame-Options: DENY\r\n"
                      "Referrer-Policy: no-referrer\r\n"
                      "Connection: close\r\n"
                      "\r\n",
                      (unsigned long long)total_len);
    if (hn <= 0 || (size_t)hn >= sizeof(hdr) || !hub_conn_queue_tx(hub, c, (const uint8_t *)hdr, (size_t)hn)) {
        close(bfd);
        hub_conn_close(hub, c);
        return;
    }
    if (total_len > 0ULL) {
        c->stream_fd = bfd;
        c->stream_rem = total_len;
        hub_conn_transition(hub, c, CONN_ST_HTTP_STREAMING);
    } else {
        close(bfd);
        hub_conn_transition(hub, c, CONN_ST_HTTP_DRAINING);
    }
}

/* Answers the admin who asked for a backup once the worker is done; on the loop thread, like every answer */
void hub_poll_backup(culse_hub_t *hub) {
    culse_err_t res = CULSE_ERR_IO;
    if (hub->backup_job == NULL || !culse_storage_backup_poll(hub->backup_job, &res)) return;
    hub_conn_t *c = hub_conn_from_key(hub, hub->backup_conn_key);
    hub->backup_conn_key = 0ULL;
    if (c != NULL && c->state != CONN_ST_HTTP_WAITING) c = NULL;
    /* A queued export does not outlive its administrator session. */
    if (c && !culse_auth_verify_session(&hub->auth, c->admin_sid)) {
        hub_send_json(hub, c, 401, "Unauthorized", "Cache-Control: no-store\r\n", "{\"error\":\"auth_required\"}");
        c = NULL;
    }
    /* Opened before the job is released, which removes the file; the descriptor still reads it */
    int bfd = -1;
    if (c != NULL && res == CULSE_OK) bfd = open(culse_storage_backup_path(hub->backup_job), O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    culse_storage_backup_release(hub->backup_job);
    hub->backup_job = NULL;
    if (bfd >= 0) {
        send_backup_file(hub, c, bfd);
    } else if (c != NULL) { /* else the admin went away meanwhile */
        hub_send_json(hub, c, 500, "Internal Server Error", NULL,
                      res != CULSE_OK ? "{\"error\":\"backup_failed\"}" : "{\"error\":\"backup_read\"}");
    }
}

/* Takes the outcome of a finished alert test, which admins then see in site.alert_test */
void hub_poll_alert_test(culse_hub_t *hub) {
    if (hub->alert_test == NULL) return;
    culse_alert_test_status_t st;
    culse_alert_test_status(hub->alert_test, &st);
    if (st.state == CULSE_ALERT_TEST_RUNNING) return;
    hub->alert_test_last = st;
    hub_record_test(hub, &st);
    culse_alert_test_release(hub->alert_test);
    hub->alert_test = NULL;
}

/* Test and save interpret the same partial form. Omitted values keep the saved value.
 * Changing a recipient needs a fresh secret or an explicit clear, never silent reuse. */
static bool channel_value(yyjson_val *root, const char *key, char *dst, size_t cap) {
    yyjson_val *v = yyjson_obj_get(root, key);
    if (!v) return true;
    const char *s = yyjson_get_str(v);
    if (!s || yyjson_get_len(v) >= cap || strlen(s) != yyjson_get_len(v)) return false;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p < 0x21U || *p > 0x7eU) return false;
    }
    culse_wipe(dst, cap);
    culse_strlcpy(dst, cap, s);
    return true;
}

static bool read_channels(const culse_hub_t *hub, yyjson_val *root, culse_alert_cfg_t *ac, bool saving) {
    if (!channel_value(root, "telegram_chat_id", ac->tg_chat_id, sizeof(ac->tg_chat_id)) ||
        !channel_value(root, "telegram_bot_token", ac->tg_bot_token, sizeof(ac->tg_bot_token)) ||
        !channel_value(root, "webhook_url", ac->webhook_url, sizeof(ac->webhook_url)) ||
        !channel_value(root, "webhook_secret", ac->webhook_secret, sizeof(ac->webhook_secret))) return false;
    if (strpbrk(ac->tg_bot_token, "/?#\\%") != NULL) return false;
    if (ac->webhook_url[0] && !culse_webhook_allowed(ac->webhook_url)) {
        /* Let an operator edit unrelated settings on an upgraded hub. A legacy
         * webhook stays disabled and cannot be added, tested or given a new secret. */
        if (!saving || strcmp(ac->webhook_url, hub->cfg.webhook_url) ||
            yyjson_obj_get(root, "webhook_secret")) return false;
    }
    if (strcmp(ac->tg_chat_id, hub->cfg.telegram_chat_id) != 0) {
        if (!ac->tg_chat_id[0]) culse_wipe(ac->tg_bot_token, sizeof(ac->tg_bot_token));
        else if (hub->auth.telegram_bot_token[0] && !yyjson_obj_get(root, "telegram_bot_token")) return false;
    }
    if (strcmp(ac->webhook_url, hub->cfg.webhook_url) != 0) {
        if (!ac->webhook_url[0]) culse_wipe(ac->webhook_secret, sizeof(ac->webhook_secret));
        else if (hub->auth.webhook_secret[0] && !yyjson_obj_get(root, "webhook_secret")) return false;
    }
    return true;
}

static void bind_recipients(culse_auth_t *auth, const char *chat, const char *url) {
    culse_strlcpy(auth->telegram_recipient, sizeof(auth->telegram_recipient), chat);
    culse_strlcpy(auth->webhook_recipient, sizeof(auth->webhook_recipient), url);
    auth->recipients_bound = true;
}

/* Grants exist only on the single Hub loop. Status and cancellation use an
 * independent, non-authorizing reference, never the code or its digest. */
static bool archived(culse_hub_t *hub, hub_conn_t *c, const culse_node_cfg_t *node) {
    if (!node || node->access_state != CULSE_ACCESS_ARCHIVED) return false;
    hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"node_archived\"}");
    return true;
}

static void issue_enrollment(culse_hub_t *hub, hub_conn_t *c, const char *id, bool created) {
    if (culse_node_is_online(culse_hub_find_live(hub, id, false))) {
        hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"node_online\"}");
        return;
    }
    char code[128] = "", ref[17], body[320];
    uint64_t now = culse_enroll_now_ms();
    if (culse_auth_enroll_issue(&hub->auth, id, now, code, sizeof(code)) != CULSE_OK) {
        /* The new node is already durable. Let the UI retry issuance for
         * this id rather than retrying creation with a new random id. */
        if (created) {
            snprintf(body, sizeof(body), "{\"ok\":true,\"id\":\"%s\",\"expires_in\":0}", id);
            hub_send_json(hub, c, 200, "OK", NULL, body);
            return;
        }
        hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"enrollment_unavailable\"}");
        return;
    }
    hub_access_event(hub, id, "issued");
    unsigned ms = culse_auth_enroll_remaining(&hub->auth, id, now, ref);
    snprintf(body, sizeof(body),
             "{\"ok\":true,\"id\":\"%s\",\"code\":\"%s\",\"ref\":\"%s\",\"expires_in\":%u}",
             id, code, ref, ms / 1000U);
    culse_wipe(code, sizeof(code));
    hub_send_json(hub, c, 200, "OK", NULL, body);
    culse_wipe(body, sizeof(body));
}

/* /api/admin/nodes/<id>/enrollment — invalidating a stale tab must not
 * invalidate a newer command issued by a different administrator. */
void hub_admin_enrollment(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const char *start = x->req->path + sizeof("/api/admin/nodes/") - 1U;
    size_t len = strcspn(start, "/");
    char id[32];
    if (!len || len >= sizeof(id)) goto missing;
    memcpy(id, start, len);
    id[len] = 0;
    if (!hub_find_node_cfg(hub, id)) goto missing;
    if (!strcmp(x->req->method, "POST")) {
        if (!hub_require_recent(hub, c, x->req)) return;
        if (archived(hub, c, hub_find_node_cfg(hub, id))) return;
        issue_enrollment(hub, c, id, false);
    } else if (!strcmp(x->req->method, "DELETE")) {
        yyjson_doc *doc = hub_read_json(x->body, x->body_len);
        const char *ref = doc ? yyjson_get_str(yyjson_obj_get(yyjson_doc_get_root(doc), "ref")) : NULL;
        bool ok = culse_auth_enroll_cancel(&hub->auth, id, ref);
        if (ok) hub_access_event(hub, id, "revoked");
        yyjson_doc_free(doc);
        if (ok) hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
        else hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"enrollment_changed\"}");
    } else {
        char ref[17], out[96];
        unsigned ms = culse_auth_enroll_remaining(&hub->auth, id, culse_enroll_now_ms(), ref);
        snprintf(out, sizeof(out), "{\"ref\":\"%s\",\"expires_in\":%u}", ref, (ms + 999U) / 1000U);
        hub_send_json(hub, c, 200, "OK", NULL, out);
    }
    return;
missing:
    hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"invalid_node\"}");
}

/* POST /api/admin/nodes: add a node, or change one */
static void node_draft(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x, bool preview) {
    const char *body = x->body;
    size_t body_len = x->body_len;
    yyjson_doc *doc = hub_read_json(body, body_len);
    if (doc == NULL) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_json\"}");
        return;
    }
    yyjson_val *root = yyjson_doc_get_root(doc);
    if (!hub_revision_matches(hub, c, root, hub->nodes_revision)) {
        yyjson_doc_free(doc);
        return;
    }
    const char *id = yyjson_get_str(yyjson_obj_get(root, "id"));
    const char *name = yyjson_get_str(yyjson_obj_get(root, "name"));
    /*
     * "create" is the add form. Its id may be left out and is then generated, and an id that
     * is already in use is refused: adding must never overwrite a node that exists.
     */
    bool want_new = yyjson_is_true(yyjson_obj_get(root, "create"));
    yyjson_val *enroll_arg = yyjson_obj_get(root, "enroll");
    if (enroll_arg && (!want_new || !yyjson_is_bool(enroll_arg))) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_enrollment_mode\"}");
        return;
    }
    bool enroll = yyjson_is_true(enroll_arg);
    char gen_id[NODE_ID_GEN_LEN + 1U];
    if (want_new && (id == NULL || id[0] == '\0') && hub->cfg.node_count < CULSE_MAX_NODES) {
        if (!hub_gen_node_id(hub, gen_id)) {
            yyjson_doc_free(doc);
            hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"id_failed\"}");
            return;
        }
        id = gen_id;
    }
    culse_node_cfg_t *cur = (id != NULL) ? hub_find_node_cfg(hub, id) : NULL;
    if (want_new && cur != NULL) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"id_taken\"}");
        return;
    }
    if (archived(hub, c, cur)) {
        yyjson_doc_free(doc);
        return;
    }
    bool is_new = (cur == NULL);
    if (is_new && !preview && !hub_require_recent(hub, c, x->req)) {
        yyjson_doc_free(doc);
        return;
    }
    if (!hub_node_id_valid(id) ||
        (is_new && hub->cfg.node_count >= CULSE_MAX_NODES)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_node\"}");
        return;
    }
    /* Checked before anything is applied, so a rejected request changes nothing */
    yyjson_val *prio = yyjson_obj_get(root, "priority");
    if (prio != NULL && !yyjson_is_int(prio)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_priority\"}");
        return;
    }
    yyjson_val *qgb = yyjson_obj_get(root, "traffic_quota_gb");
    yyjson_val *decimal = yyjson_obj_get(root, "quota_decimal");
    yyjson_val *full = yyjson_obj_get(root, "full_alert");
    if ((qgb && (!yyjson_is_uint(qgb) || yyjson_get_uint(qgb) > TRAFFIC_QUOTA_GB_MAX)) ||
        (decimal && !yyjson_is_bool(decimal)) || (full && !yyjson_is_bool(full))) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_quota\"}");
        return;
    }

    /* Built on a copy: the node changes in memory only once the database has it */
    culse_node_cfg_t nd;
    if (is_new) culse_node_cfg_init(&nd, id);
    else nd = *cur;
    if (is_new || name != NULL) culse_strlcpy_clean(nd.name, sizeof(nd.name), (name && name[0]) ? name : id);
    if (prio != NULL) {
        nd.priority = yyjson_is_uint(prio)
            ? (yyjson_get_uint(prio) > (uint64_t)CULSE_PRIORITY_MAX ? CULSE_PRIORITY_MAX
                                                                    : (int32_t)yyjson_get_uint(prio))
            : culse_priority_clamp(yyjson_get_sint(prio));
    }
    /* "region" is not read: only the local .mmdb assigns one (refresh_node_geo) */
    yyjson_val *hid = yyjson_obj_get(root, "hidden");
    if (yyjson_is_bool(hid)) nd.hidden = yyjson_get_bool(hid);
    const char *bm = yyjson_get_str(yyjson_obj_get(root, "billing_mode"));
    if (bm) nd.billing_mode = culse_billing_mode_from_str(bm);
    if (qgb != NULL) nd.traffic_quota_gb = yyjson_get_uint(qgb);
    if (decimal) nd.quota_decimal = yyjson_is_true(decimal);
    if (full) nd.full_alert = yyjson_is_true(full);
    yyjson_val *rday = yyjson_obj_get(root, "reset_day");
    yyjson_val *pr = yyjson_obj_get(root, "price");
    yyjson_val *expiry = yyjson_obj_get(root, "expires_at");
    const char *ex = yyjson_get_str(expiry);
    int days;
    if ((rday && (!yyjson_is_uint(rday) || yyjson_get_uint(rday) < 1U || yyjson_get_uint(rday) > 28U)) ||
        (pr && (!yyjson_is_num(pr) || !(yyjson_get_num(pr) >= 0 && yyjson_get_num(pr) <= 1.0e9))) ||
        (expiry && (!ex || (ex[0] && !culse_ymd_days_until(ex, ex, &days)))) ||
        (yyjson_obj_get(root, "name") && !name)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_node_fields\"}");
        return;
    }
    if (rday) nd.reset_day = (uint8_t)yyjson_get_uint(rday);
    if (pr) nd.price = yyjson_get_num(pr);
    const char *cur_code = yyjson_get_str(yyjson_obj_get(root, "currency"));
    if (cur_code) culse_currency_normalize(nd.currency, cur_code);
    const char *cyc = yyjson_get_str(yyjson_obj_get(root, "bill_cycle"));
    if (cyc) nd.bill_cycle = culse_bill_cycle_from_str(cyc);
    if (ex) culse_strlcpy_clean(nd.expires_at, sizeof(nd.expires_at), ex);
    yyjson_val *arn = yyjson_obj_get(root, "auto_renew");
    if (yyjson_is_bool(arn)) nd.auto_renew = yyjson_get_bool(arn);
    const char *pubr = yyjson_get_str(yyjson_obj_get(root, "public_remark"));
    if (pubr) culse_strlcpy_clean(nd.public_remark, sizeof(nd.public_remark), pubr);
    const char *privr = yyjson_get_str(yyjson_obj_get(root, "private_remark"));
    if (privr) culse_strlcpy_clean(nd.private_remark, sizeof(nd.private_remark), privr);
    if (!hub_node_policy(&hub->cfg, &nd, root)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_policy\"}");
        return;
    }
    if (cur && !hub_icmp_compatible(hub, &hub->cfg, &nd)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"icmp_blocked\"}");
        return;
    }
    if (*nd.interfaces && (!cur || strcmp(cur->interfaces, nd.interfaces))) {
        const culse_node_live_t *lv = cur ? culse_hub_find_live(hub, cur->id, false) : NULL;
        if (!lv || !lv->net_v1 || !lv->metrics.net_v1 || !culse_node_is_online(lv) ||
            !lv->last_metric_ms || culse_now_mono_ms()-lv->last_metric_ms >= 10000 ||
            !culse_iface_selection_allowed(lv->metrics.available, nd.interfaces)) {
            yyjson_doc_free(doc);
            hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_interfaces\"}");
            return;
        }
    }
    if (preview) {
        yyjson_doc_free(doc);
        char *result = hub_guest_preview(hub, &nd);
        if (result) hub_send_json(hub, c, 200, "OK", NULL, result);
        else hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"unavailable\"}");
        free(result);
        return;
    }
    /* A previously private node or label becomes guest-visible on save.
     * Keep previews and moves toward more restrictive visibility unchallenged. */
    bool publishing = cur && !nd.hidden && (cur->hidden || (nd.public_labels && !cur->public_labels));
    if (publishing && !hub_require_recent(hub, c, x->req)) {
        yyjson_doc_free(doc);
        return;
    }
    if (is_new || strcmp(cur->interfaces, nd.interfaces) || cur->billing_mode != nd.billing_mode ||
        cur->reset_day != nd.reset_day) nd.forecast_since = culse_now_utc_sec();
    if (is_new && !enroll) nd.access_state = CULSE_ACCESS_WAITING;
    bool changed = cur && (strcmp(cur->interfaces, nd.interfaces) ||
                            memcmp(cur->exceptions, nd.exceptions, sizeof(nd.exceptions)));
    yyjson_doc_free(doc);

    /*
     * A new node and the hash of its token are one row written in one transaction, so a
     * node never exists without a token or a token without a node.
     */
    char token_plain[128] = "";
    uint8_t token_hash[CULSE_HASH_BYTES];
    if (is_new && (hub->auth.node_secret_count >= CULSE_MAX_NODES ||
                   culse_auth_new_node_token(token_plain, sizeof(token_plain), token_hash) != CULSE_OK)) {
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"token_failed\"}");
        return;
    }
    if (!hub_store_node(hub, &nd, is_new ? token_hash : NULL)) {
        culse_wipe(token_hash, sizeof(token_hash));
        culse_wipe(token_plain, sizeof(token_plain));
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"save_failed\"}");
        return;
    }
    if (is_new) {
        size_t cfg_i = hub->cfg.node_count++;
        cur = &hub->cfg.nodes[cfg_i];
        hub->cfg_live_idx[cfg_i] = -1;
        (void)culse_auth_set_node_token(&hub->auth, nd.id, token_hash);
        culse_wipe(token_hash, sizeof(token_hash));
    }
    if (!is_new && (nd.forecast_since != cur->forecast_since || hub_quota_bytes(&nd) != hub_quota_bytes(cur) ||
                    nd.billing_mode != cur->billing_mode || nd.reset_day != cur->reset_day)) {
        culse_node_live_t *live = culse_hub_find_live(hub, nd.id, false);
        if (live) live->forecast_day = live->forecast_after = 0;
    }
    *cur = nd;
    ++hub->nodes_revision;
    if (publishing) hub_security_record(hub, x->req, "publish");
    if (changed) {
        hub_forget_unknown_ping_samples(hub);
        hub_push_ping_config_node(hub, nd.id);
    }

    /* A one-click node starts with an unreachable random bearer. The long-term
     * credential is minted only at redemption, never returned to the browser. */
    if (enroll) {
        culse_wipe(token_plain, sizeof(token_plain));
        issue_enrollment(hub, c, cur->id, true);
        return;
    }
    /* Both id and generated token have restricted alphabets. No fallible JSON allocation
     * between committing the token hash and returning the one-time credential. */
    char out[256];
    if (is_new) {
        (void)snprintf(out, sizeof(out), "{\"ok\":true,\"id\":\"%s\",\"token\":\"%s\"}", cur->id, token_plain);
    } else {
        (void)snprintf(out, sizeof(out), "{\"ok\":true,\"id\":\"%s\",\"revision\":%llu}",
                       cur->id, (unsigned long long)hub->nodes_revision);
    }
    culse_wipe(token_plain, sizeof(token_plain));
    hub_send_json(hub, c, 200, "OK", NULL, out);
    culse_wipe(out, sizeof(out));
}

/* Use the same draft validation and public projection, but do not commit or issue credentials. */
void hub_admin_node_preview(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    node_draft(hub, c, x, true);
}

void hub_admin_node_save(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    node_draft(hub, c, x, false);
}

/* POST /api/admin/nodes/<id>/traffic — correct this cycle's and/or the lifetime rx/tx counters */
void hub_admin_node_traffic(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    const char *body = x->body;
    size_t body_len = x->body_len;
    size_t plen_path = strlen(req->path);
    char nid[32];
    size_t idlen = plen_path - 17U - 8U;
    if (idlen >= sizeof(nid)) {
        hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"not_found\"}");
        return;
    }
    memcpy(nid, req->path + 17U, idlen);
    nid[idlen] = '\0';
    const culse_node_cfg_t *nc = hub_find_node_cfg(hub, nid);
    if (nc == NULL) {
        hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"not_found\"}");
        return;
    }
    yyjson_doc *doc = hub_read_json(body, body_len);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    yyjson_val *rxv = yyjson_obj_get(root, "rx_bytes");
    yyjson_val *txv = yyjson_obj_get(root, "tx_bytes");
    yyjson_val *trv = yyjson_obj_get(root, "total_rx_bytes");
    yyjson_val *ttv = yyjson_obj_get(root, "total_tx_bytes");
    /* Either pair may be left out, but a pair that is named must be complete */
    bool has_cycle = (rxv != NULL || txv != NULL);
    bool has_total = (trv != NULL || ttv != NULL);
    bool cycle_ok = !has_cycle || (yyjson_is_uint(rxv) && yyjson_is_uint(txv));
    bool total_ok = !has_total || (yyjson_is_uint(trv) && yyjson_is_uint(ttv));
    culse_node_live_t *lv = culse_hub_find_live(hub, nid, true);
    if (lv == NULL || (!has_cycle && !has_total) || !cycle_ok || !total_ok) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_traffic\"}");
        return;
    }
    if (has_cycle) {
        lv->forecast_day = lv->forecast_after = 0;
        culse_ledger_set_usage(&lv->ledger, nid, culse_now_utc_sec(), nc->reset_day,
                               yyjson_get_uint(rxv), yyjson_get_uint(txv));
    }
    if (has_total) {
        culse_ledger_set_total(&lv->ledger, nid, yyjson_get_uint(trv), yyjson_get_uint(ttv));
    }
    lv->ledger_dirty = true;
    yyjson_doc_free(doc);
    CULSE_LOGI("hub", "traffic ledger corrected: node=%s", nid);
    hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
}

/*
 * POST /api/admin/nodes/<id>/token — a new agent token for a node whose token leaked. The old
 * one stops working at once and the agent connected with it is dropped; the node keeps its
 * settings and history. The new token is shown once, like the one given at creation.
 */
void hub_admin_node_token(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    if (!hub_require_recent(hub, c, x->req)) return;
    const culse_http_req_t *req = x->req;
    size_t plen_path = strlen(req->path);
    char nid[32];
    size_t idlen = plen_path - 17U - 6U;
    culse_node_cfg_t *nc = NULL;
    if (idlen < sizeof(nid)) {
        memcpy(nid, req->path + 17U, idlen);
        nid[idlen] = '\0';
        nc = hub_find_node_cfg(hub, nid);
    }
    if (nc == NULL) {
        hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"invalid_node\"}");
        return;
    }
    char token_plain[128];
    if (archived(hub, c, nc)) return;
    if (!hub_rotate_node_token(hub, nc, token_plain)) {
        culse_wipe(token_plain, sizeof(token_plain));
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"token_failed\"}");
        return;
    }
    for (size_t k = 0; k < CULSE_MAX_CONNS; k++) {
        if (hub->conns[k].state == CONN_ST_WS_AGENT && strcmp(hub->conns[k].node_id, nc->id) == 0) {
            hub_conn_close(hub, &hub->conns[k]);
        }
    }
    hub_access_event(hub, nc->id, "rotated");
    CULSE_LOGI("hub", "agent token reissued: node=%s", nc->id);
    char out[192];
    int on = snprintf(out, sizeof(out), "{\"ok\":true,\"token\":\"%s\"}", token_plain);
    culse_wipe(token_plain, sizeof(token_plain));
    if (on <= 0 || (size_t)on >= sizeof(out)) {
        culse_wipe(out, sizeof(out));
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"token_failed\"}");
        return;
    }
    hub_send_json(hub, c, 200, "OK", "Cache-Control: no-store\r\n", out);
    culse_wipe(out, sizeof(out));
}

/* DELETE /api/admin/nodes/<id> */
void hub_admin_node_delete(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    if (!hub_require_recent(hub, c, x->req)) return;
    const culse_http_req_t *req = x->req;
    const char *id = req->path + 17U;
    for (size_t i = 0; i < hub->cfg.node_count; i++) {
        if (strcmp(hub->cfg.nodes[i].id, id) == 0) {
            if (hub->storage != NULL && culse_storage_node_delete(hub->storage, id) != CULSE_OK) {
                hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"save_failed\"}");
                return;
            }
            hub_refresh_sqlite_bytes(hub);
            if (i + 1U < hub->cfg.node_count) {
                memmove(&hub->cfg.nodes[i], &hub->cfg.nodes[i + 1U],
                        (hub->cfg.node_count - i - 1U) * sizeof(hub->cfg.nodes[0]));
            }
            hub->cfg.node_count--;
            ++hub->nodes_revision;
            (void)culse_auth_revoke_node_token(&hub->auth, id);
            for (size_t k = 0; k < CULSE_MAX_CONNS; k++) {
                if (hub->conns[k].state == CONN_ST_WS_AGENT && strcmp(hub->conns[k].node_id, id) == 0) {
                    hub_conn_close_ex(hub, &hub->conns[k], false);
                }
            }
            hub_forget_node(hub, id);
            hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
            return;
        }
    }
    hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"not_found\"}");
}

/* Validate a partial settings update on a copy before changing the live configuration. */
static bool read_notify_rules(yyjson_val *root, culse_notify_rules_t *rules) {
    yyjson_val *og = yyjson_obj_get(root, "offline_grace_sec");
    yyjson_val *tw = yyjson_obj_get(root, "traffic_warn_pct");
    yyjson_val *ew = yyjson_obj_get(root, "expiry_warn_days");
    if ((og && (!yyjson_is_uint(og) || yyjson_get_uint(og) > 86400U)) ||
        (tw && (!yyjson_is_uint(tw) || yyjson_get_uint(tw) > 100U)) ||
        (ew && (!yyjson_is_uint(ew) || yyjson_get_uint(ew) > 365U))) return false;
    static const char *const numbers[] = {
        "cpu_warn_pct", "ram_warn_pct", "disk_warn_pct",
        "rx_warn_mbps", "tx_warn_mbps", "daily_warn_gib",
        "resource_hold_sec", "report_hour", "report_utc_offset",
        "network_count", "network_ms", "network_mask", "renewal_hour"
    };
    static const char *const flags[] = { "report_daily", "report_weekly", "report_monthly", "network_enabled" };
    for (size_t i = 0; i < sizeof(numbers) / sizeof(numbers[0]); i++) {
        yyjson_val *v = yyjson_obj_get(root, numbers[i]);
        if (v == NULL) continue;
        /* A large unsigned integer must not wrap into a valid negative offset. */
        if (!yyjson_is_int(v) || (yyjson_is_uint(v) && yyjson_get_uint(v) > (uint64_t)INT64_MAX) ||
            !culse_notify_rule_set(rules, numbers[i], yyjson_get_sint(v))) return false;
    }
    for (size_t i = 0; i < sizeof(flags) / sizeof(flags[0]); i++) {
        yyjson_val *v = yyjson_obj_get(root, flags[i]);
        if (v == NULL) continue;
        if (!yyjson_is_bool(v) || !culse_notify_rule_set(rules, flags[i], yyjson_get_bool(v))) return false;
    }
    yyjson_val *dates = yyjson_obj_get(root, "renewal_days");
    if (dates) {
        if (!yyjson_is_arr(dates) || yyjson_arr_size(dates) > CULSE_RENEW_LIMIT) return false;
        rules->renewal_custom = true;
        rules->renewal_count = 0;
        memset(rules->renewal_days, 0, sizeof(rules->renewal_days));
        size_t i, max;
        yyjson_val *day;
        bool custom_day = false;
        yyjson_arr_foreach(dates, i, max, day) {
            if (!yyjson_is_uint(day) || yyjson_get_uint(day) > 365) return false;
            uint64_t value = yyjson_get_uint(day);
            if (value != 7 && value != 3 && value != 1 && value != 0) {
                if (custom_day) return false;
                custom_day = true;
            }
            for (size_t j = 0; j < i; ++j)
                if (rules->renewal_days[j] == value) return false;
            rules->renewal_days[rules->renewal_count++] = (uint16_t)value;
        }
    } else if (ew) {
        rules->renewal_custom = false; /* a legacy client updating the single reminder */
    }
    return true;
}

static void restore_settings(culse_config_t *cfg, const settings_snapshot_t *prev) {
    memcpy(cfg->site_title, prev->site_title, sizeof(prev->site_title));
    cfg->theme              = prev->theme;
    cfg->globe_default_open = prev->globe_default_open;
    cfg->offline_grace_sec  = prev->offline_grace_sec;
    cfg->traffic_warn_pct   = prev->traffic_warn_pct;
    cfg->expiry_warn_days   = prev->expiry_warn_days;
    cfg->rules              = prev->rules;
    memcpy(cfg->telegram_chat_id, prev->telegram_chat_id, sizeof(prev->telegram_chat_id));
    memcpy(cfg->webhook_url, prev->webhook_url, sizeof(prev->webhook_url));
}

/* POST /api/admin/settings */
void hub_admin_settings(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const culse_http_req_t *req = x->req;
    const char *body = x->body;
    size_t body_len = x->body_len;
    yyjson_doc *doc = hub_read_json(body, body_len);
    if (doc == NULL) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_json\"}");
        return;
    }
    yyjson_val *root = yyjson_doc_get_root(doc);
    if (!hub_revision_matches(hub, c, root, hub->settings_revision)) {
        yyjson_doc_free(doc);
        return;
    }
    /* Checked before anything is applied, so a rejected request changes nothing */
    culse_notify_rules_t rules = hub->cfg.rules;
    if (!yyjson_is_obj(root) || !read_notify_rules(root, &rules)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_notify_rules\"}");
        return;
    }
    yyjson_val *auv = yyjson_obj_get(root, "admin_username");
    const char *new_user = yyjson_get_str(auv);
    if (auv != NULL && !culse_auth_username_valid(new_user)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_username\"}");
        return;
    }
    /*
     * Changing the credentials takes the current password, so a session left open (or
     * taken over) cannot lock the admin out. Checked before anything is applied.
     */
    const char *new_pw = yyjson_get_str(yyjson_obj_get(root, "new_password"));
    yyjson_val *pw_field = yyjson_obj_get(root, "new_password");
    yyjson_val *cur_field = yyjson_obj_get(root, "current_password");
    if (cur_field && (!yyjson_is_str(cur_field) || yyjson_get_len(cur_field) > CULSE_PASSWORD_MAX_BYTES)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 403, "Forbidden", NULL, "{\"error\":\"invalid_current_password\"}");
        return;
    }
    if (pw_field && (!new_pw || yyjson_get_len(pw_field) > CULSE_PASSWORD_MAX_BYTES)) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_password\"}");
        return;
    }
    bool user_change = new_user != NULL && strcmp(new_user, hub->auth.admin_user) != 0;
    bool pw_change = new_pw != NULL && new_pw[0] != '\0';
    if (user_change || pw_change) {
        if (!hub_require_private_channel(hub, c, req)) {
            yyjson_doc_free(doc);
            return;
        }
        if (hub_kdf_defer(hub, c)) {
            yyjson_doc_free(doc);
            return;
        }
        char client_ip[64];
        hub_req_client_ip(c, req, client_ip, sizeof(client_ip));
        uint64_t kdf_runs = hub->auth.kdf_runs;
        culse_err_t verr = culse_auth_verify_password(
            &hub->auth, client_ip, yyjson_get_str(yyjson_obj_get(root, "current_password")));
        hub_kdf_note(hub, kdf_runs);
        bool step_up = verr == CULSE_OK && hub->auth.factor.enabled;
        if (step_up) {
            const char *proof = yyjson_get_str(yyjson_obj_get(root, "code"));
            verr = culse_mfa_prove(&hub->auth, proof, culse_now_utc_sec());
            if (verr == CULSE_OK && proof && strlen(proof) == CULSE_RECOVERY_HEX_LEN)
                hub_security_record(hub, req, "recovery");
        }
        if (verr == CULSE_ERR_AUTH) hub_security_record(hub, req, "failed");
        if (verr != CULSE_OK) {
            yyjson_doc_free(doc);
            if (verr == CULSE_ERR_LIMIT) {
                hub_send_json(hub, c, 429, "Too Many Requests", NULL, "{\"error\":\"rate_limited\"}");
            } else if (verr != CULSE_ERR_AUTH) {
                hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"auth_unavailable\"}");
            } else {
                hub_send_json(hub, c, 403, "Forbidden", NULL, step_up ?
                    "{\"error\":\"invalid_factor\"}" : "{\"error\":\"invalid_current_password\"}");
            }
            return;
        }
    }
    culse_alert_cfg_t ac = hub_saved_channels(hub);
    if (!read_channels(hub, root, &ac, true)) {
        culse_wipe(&ac, sizeof(ac));
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_channel\"}");
        return;
    }

    /* Prepare all credentials on a private copy. Never publish a partial password or secret change. */
    culse_auth_t *next = NULL;
    bool recipient_change = strcmp(ac.tg_chat_id, hub->cfg.telegram_chat_id) != 0 ||
                            strcmp(ac.webhook_url, hub->cfg.webhook_url) != 0;
    bool has_secrets = hub->auth.telegram_bot_token[0] || hub->auth.webhook_secret[0];
    bool target_change = recipient_change || strcmp(ac.tg_bot_token, hub->auth.telegram_bot_token) ||
                         strcmp(ac.webhook_secret, hub->auth.webhook_secret);
    if (target_change && !user_change && !pw_change && !hub_require_recent(hub, c, req)) {
        culse_wipe(&ac, sizeof(ac));
        yyjson_doc_free(doc);
        return;
    }
    if (user_change || pw_change || (has_secrets && recipient_change) ||
        strcmp(ac.tg_bot_token, hub->auth.telegram_bot_token) != 0 ||
        strcmp(ac.webhook_secret, hub->auth.webhook_secret) != 0) {
        next = malloc(sizeof(*next));
        if (next == NULL) goto prepare_failed;
        *next = hub->auth;
        if (pw_change || user_change) {
            char sid[CULSE_SID_HEX_LEN + 8U] = {0};
            bool keep = !pw_change && culse_http_cookie_get(req->headers, req->num_headers, "culse_sid", sid, sizeof(sid));
            culse_auth_credentials_changed(next, keep ? sid : NULL);
            culse_wipe(sid, sizeof(sid));
        }
        if (user_change) culse_strlcpy(next->admin_user, sizeof(next->admin_user), new_user);
        if (pw_change) {
            if (culse_password_hash(new_pw, strlen(new_pw), next->argon2_mem_kib, next->argon2_passes,
                                    next->admin_pw_hash, sizeof(next->admin_pw_hash)) != CULSE_OK) goto prepare_failed;
        }
        memcpy(next->telegram_bot_token, ac.tg_bot_token, sizeof(next->telegram_bot_token));
        memcpy(next->webhook_secret, ac.webhook_secret, sizeof(next->webhook_secret));
        bind_recipients(next, ac.tg_chat_id, ac.webhook_url);
        /* Protect a legacy, unbound file against a crash between the DB and file commits. */
        if (has_secrets && recipient_change && !hub->auth.recipients_bound) {
            bind_recipients(&hub->auth, hub->cfg.telegram_chat_id, hub->cfg.webhook_url);
            if (culse_auth_save(&hub->auth) != CULSE_OK) {
                hub->auth.recipients_bound = false;
                goto prepare_failed;
            }
        }
    }
    /* Stack snapshot of only the editable settings fields (~400 B instead of 115 KiB) */
    settings_snapshot_t prev;
    memcpy(prev.site_title, hub->cfg.site_title, sizeof(prev.site_title));
    prev.theme              = hub->cfg.theme;
    prev.globe_default_open = hub->cfg.globe_default_open;
    prev.offline_grace_sec  = hub->cfg.offline_grace_sec;
    prev.traffic_warn_pct   = hub->cfg.traffic_warn_pct;
    prev.expiry_warn_days   = hub->cfg.expiry_warn_days;
    prev.rules              = hub->cfg.rules;
    memcpy(prev.telegram_chat_id, hub->cfg.telegram_chat_id, sizeof(prev.telegram_chat_id));
    memcpy(prev.webhook_url, hub->cfg.webhook_url, sizeof(prev.webhook_url));

    const char *st = yyjson_get_str(yyjson_obj_get(root, "site_title"));
    if (st && st[0]) culse_strlcpy_clean(hub->cfg.site_title, sizeof(hub->cfg.site_title), st);
    const char *th = yyjson_get_str(yyjson_obj_get(root, "theme"));
    if (th) hub->cfg.theme = culse_theme_from_str(th);
    yyjson_val *go = yyjson_obj_get(root, "globe_open");
    if (yyjson_is_bool(go)) hub->cfg.globe_default_open = yyjson_get_bool(go);
    /* GeoIP has nothing to set here: one fixed file, replaced through /api/admin/geoip/download */
    memcpy(hub->cfg.telegram_chat_id, ac.tg_chat_id, sizeof(hub->cfg.telegram_chat_id));
    memcpy(hub->cfg.webhook_url, ac.webhook_url, sizeof(hub->cfg.webhook_url));
    yyjson_val *og = yyjson_obj_get(root, "offline_grace_sec");
    yyjson_val *tw = yyjson_obj_get(root, "traffic_warn_pct");
    yyjson_val *ew = yyjson_obj_get(root, "expiry_warn_days");
    if (og) hub->cfg.offline_grace_sec = (uint32_t)yyjson_get_uint(og);
    if (tw) hub->cfg.traffic_warn_pct = (uint8_t)yyjson_get_uint(tw);
    if (ew) hub->cfg.expiry_warn_days = (uint16_t)yyjson_get_uint(ew);

    hub->cfg.rules = rules;
    if (!hub_store_settings(hub)) {
        restore_settings(&hub->cfg, &prev);
        goto prepare_failed;
    }
    if (next && culse_auth_save(next) != CULSE_OK) {
        restore_settings(&hub->cfg, &prev);
        if (!hub_store_settings(hub)) CULSE_LOGE("hub", "failed to restore settings after file error");
        goto prepare_failed;
    }
    if (prev.rules.network_enabled != rules.network_enabled ||
        prev.rules.network_count != rules.network_count || prev.rules.network_ms != rules.network_ms ||
        prev.rules.network_mask != rules.network_mask) hub_refresh_quality(hub, true);
    if (next) {
        hub->auth = *next;
        culse_wipe(next, sizeof(*next));
        free(next);
    }
    if (user_change || pw_change) {
        culse_wipe(hub->browsers, sizeof(hub->browsers));
        hub_security_record(hub, req, "password");
    }
    if (target_change) hub_security_record(hub, req, "channel");
    culse_wipe(&ac, sizeof(ac));
    yyjson_doc_free(doc);
    char result[96];
    (void)snprintf(result, sizeof(result), "{\"ok\":true,\"revision\":%llu}",
                   (unsigned long long)++hub->settings_revision);
    hub_send_json(hub, c, 200, "OK", NULL, result);
    return;

prepare_failed:
    if (next) { culse_wipe(next, sizeof(*next)); free(next); }
    culse_wipe(&ac, sizeof(ac));
    yyjson_doc_free(doc);
    hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"save_failed\"}");
}

/* POST /api/admin/geoip/download — fetch a .mmdb from a direct link into the data directory */
void hub_admin_geoip_download(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const char *body = x->body;
    size_t body_len = x->body_len;
    yyjson_doc *doc = hub_read_json(body, body_len);
    if (doc == NULL) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_json\"}");
        return;
    }
    const char *url = yyjson_get_str(yyjson_obj_get(yyjson_doc_get_root(doc), "url"));
    culse_err_t uerr = culse_fetch_url_check(url);
    if (uerr != CULSE_OK) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 400, "Bad Request", NULL,
                      uerr == CULSE_ERR_UNSUPPORTED ? "{\"error\":\"https_unsupported\"}"
                                                    : "{\"error\":\"invalid_url\"}");
        return;
    }
    hub_poll_mmdb_download(hub); /* settle a transfer that finished since the last tick */
    if (hub->mmdb_state == MMDB_ST_DOWNLOADING) {
        yyjson_doc_free(doc);
        hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"download_running\"}");
        return;
    }
    char dest[sizeof(hub->cfg.sqlite_path) + 16U];
    culse_hub_mmdb_path(hub, dest, sizeof(dest));
    culse_fetch_t *job = NULL;
    culse_err_t serr = (dest[0] != '\0') ? culse_fetch_start(url, dest, &job) : CULSE_ERR_LIMIT;
    yyjson_doc_free(doc);
    if (serr != CULSE_OK) {
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"download_start_failed\"}");
        return;
    }
    culse_fetch_release(hub->mmdb_fetch);
    hub->mmdb_fetch = job;
    hub->mmdb_state = MMDB_ST_DOWNLOADING;
    memset(&hub->mmdb_last_st, 0, sizeof(hub->mmdb_last_st));
    CULSE_LOGI("hub", "mmdb download started -> %s", dest);
    hub_send_json(hub, c, 202, "Accepted", NULL, "{\"ok\":true}");
}

/*
 * POST /api/admin/alerts/test — sends a test message with the saved channels, or with the
 * values in the body (unsaved form fields; omitted fields keep their saved value). Nothing in
 * the body is saved. The outcome shows in site.alert_test for admins.
 */
void hub_admin_alert_test(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const char *body = x->body;
    size_t body_len = x->body_len;
    culse_alert_cfg_t ac = hub_build_alert_cfg(hub);
    if (body_len > 0U) {
        yyjson_doc *doc = hub_read_json(body, body_len);
        yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
        if (!yyjson_is_obj(root)) {
            yyjson_doc_free(doc);
            culse_wipe(&ac, sizeof(ac));
            hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"bad_json\"}");
            return;
        }
        if (!read_channels(hub, root, &ac, false)) {
            yyjson_doc_free(doc);
            culse_wipe(&ac, sizeof(ac));
            hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_channel\"}");
            return;
        }
        yyjson_doc_free(doc);
    }
    if (!culse_alert_cfg_has_channel(&ac)) {
        culse_wipe(&ac, sizeof(ac));
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"no_channel\"}");
        return;
    }
    hub_poll_alert_test(hub); /* settle a test that finished since the last tick */
    if (hub->alert_test != NULL) {
        culse_wipe(&ac, sizeof(ac));
        hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"test_running\"}");
        return;
    }
    culse_err_t terr = culse_alert_test_start(&ac, &hub->alert_test);
    culse_wipe(&ac, sizeof(ac));
    if (terr != CULSE_OK) {
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"test_start_failed\"}");
        return;
    }
    memset(&hub->alert_test_last, 0, sizeof(hub->alert_test_last));
    hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
}

typedef struct {
    yyjson_mut_doc *doc;
    yyjson_mut_val *rows;
} event_list_t;

static bool append_event(const culse_event_t *event, void *ud) {
    static const char *const statuses[] = {
        "queued", "sent", "failed", "rejected", "interrupted", "unconfigured", "retrying"
    };
    static const char *const channels[] = { "telegram", "webhook", "none" };
    if ((size_t)event->state >= sizeof(statuses) / sizeof(statuses[0]) ||
        (size_t)event->channel >= sizeof(channels) / sizeof(channels[0])) return false;
    event_list_t *list = ud;
    yyjson_mut_doc *d = list->doc;
    yyjson_mut_val *o = yyjson_mut_obj(d);
    return o && yyjson_mut_obj_add_int(d, o, "id", event->id) &&
        yyjson_mut_obj_add_int(d, o, "ts", event->ts) &&
        yyjson_mut_obj_add_strcpy(d, o, "node", event->node) &&
        yyjson_mut_obj_add_strcpy(d, o, "kind", event->kind) &&
        yyjson_mut_obj_add_strcpy(d, o, "detail", event->detail) &&
        yyjson_mut_obj_add_str(d, o, "channel", channels[event->channel]) &&
        yyjson_mut_obj_add_str(d, o, "state", statuses[event->state]) &&
        yyjson_mut_obj_add_int(d, o, "code", event->http_code) &&
        yyjson_mut_obj_add_int(d, o, "duration", event->duration) &&
        yyjson_mut_arr_append(list->rows, o);
}

/* Served only on demand. No history is embedded in public or live snapshots. */
void hub_admin_alert_history(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    (void)x;
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    event_list_t list = { .doc = doc, .rows = doc ? yyjson_mut_arr(doc) : NULL };
    char *body = NULL;
    if (list.rows && culse_storage_events_each(hub->storage, culse_now_utc_sec(), append_event, &list)) {
        yyjson_mut_doc_set_root(doc, list.rows);
        body = yyjson_mut_write(doc, 0, NULL);
    }
    yyjson_mut_doc_free(doc);
    if (body) {
        hub_send_json(hub, c, 200, "OK", NULL, body);
        free(body);
    } else {
        hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"history_unavailable\"}");
    }
}

/* GET /api/admin/backup: a consistent copy of the database, made off the loop */
void hub_admin_backup(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    if (!hub_require_recent(hub, c, x->req)) return;
    hub_poll_backup(hub); /* settle one that finished since the last tick */
    if (hub->backup_job != NULL) {
        hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"backup_running\"}");
        return;
    }
    char ddir[sizeof(hub->cfg.sqlite_path)];
    culse_hub_data_dir(hub, ddir, sizeof(ddir));
    char bpath[320];
    uint32_t seq = ++hub->backup_seq;
    int bn = snprintf(bpath, sizeof(bpath), "%s%s.culse-backup-%ld-%u.db",
                      ddir,
                      (ddir[0] && strcmp(ddir, "/") == 0) ? "" : "/",
                      (long)getpid(), seq);
    if (!ddir[0] || bn < 0 || (size_t)bn >= sizeof(bpath)) {
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"backup_failed\"}");
        return;
    }
    if (!culse_http_cookie_get(x->req->headers, x->req->num_headers, "culse_sid",
                               c->admin_sid, sizeof(c->admin_sid))) {
        hub_send_json(hub, c, 401, "Unauthorized", NULL, "{\"error\":\"auth_required\"}");
        return;
    }
    /* VACUUM INTO takes as long as the database is big: it runs in a worker, and the answer follows */
    culse_backup_job_t *job = NULL;
    if (hub->storage == NULL || culse_storage_backup_start(hub->storage, bpath, &job) != CULSE_OK) {
        hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"backup_failed\"}");
        return;
    }
    hub_security_record(hub, x->req, "backup");
    hub->backup_job = job;
    hub->backup_conn_key = hub_conn_key(hub, c);
    hub_conn_transition(hub, c, CONN_ST_HTTP_WAITING);
    hub_poll_backup(hub); /* an in-memory database is copied already */
}
