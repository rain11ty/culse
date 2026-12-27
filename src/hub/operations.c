#include "hub_internal.h"

#include <stdio.h>
#include <string.h>

/* Only fixed action names enter the journal. No input payload, token, reference, address or hash. */
void hub_access_event(culse_hub_t *hub, const char *id, const char *action) {
    if (hub->storage && !culse_storage_incident(hub->storage, id, culse_now_utc_sec(), "access", action, "", 3))
        CULSE_LOGW("hub", "could not append a node operation");
}

static bool replace_token(culse_hub_t *hub, culse_node_cfg_t *nc, char token[128], culse_access_state_t state) {
    culse_node_cfg_t next = *nc;
    next.access_state = state;
    if (state == CULSE_ACCESS_PAUSED) next.mute_until = 0;
    uint8_t hash[CULSE_HASH_BYTES];
    /* Always store the new hash and access state in the same durable row. */
    bool ok = culse_auth_new_node_token(token, 128, hash) == CULSE_OK &&
              hub_store_node(hub, &next, hash) &&
              culse_auth_set_node_token(&hub->auth, nc->id, hash) == CULSE_OK;
    culse_wipe(hash, sizeof(hash));
    if (ok) *nc = next;
    return ok;
}

bool hub_rotate_node_token(culse_hub_t *hub, culse_node_cfg_t *nc, char token[128]) {
    return replace_token(hub, nc, token, CULSE_ACCESS_WAITING);
}

bool hub_pause_agent(culse_hub_t *hub, culse_node_cfg_t *node) {
    char discarded[128];
    bool ok = replace_token(hub, node, discarded, CULSE_ACCESS_PAUSED);
    culse_wipe(discarded, sizeof(discarded));
    if (!ok) return false;
    for (size_t k = 0; k < CULSE_MAX_CONNS; k++) {
        hub_conn_t *c = &hub->conns[k];
        if (c->state == CONN_ST_WS_AGENT && !strcmp(c->node_id, node->id)) hub_conn_close(hub, c);
    }
    culse_node_live_t *lv = culse_hub_find_live(hub, node->id, false);
    if (lv) {
        hub_clear_alarm_routes(hub, lv);
        lv->net_baseline_pending = true;
        lv->forecast_day = lv->forecast_after = 0;
        lv->summary_queued = false;
    }
    ++hub->nodes_revision;
    hub_access_event(hub, node->id, "paused");
    return true;
}

void hub_first_report(culse_hub_t *hub, culse_node_cfg_t *node) {
    if (node->access_state != CULSE_ACCESS_WAITING) return;
    culse_node_cfg_t next = *node;
    next.access_state = CULSE_ACCESS_ACTIVE;
    if (!hub_store_node(hub, &next, NULL)) return;
    *node = next;
    hub_access_event(hub, node->id, "connected");
}

/* A quiet period does not alter presence, incident tracking or metering. */
static bool summarize(culse_hub_t *hub, culse_node_cfg_t *n, culse_node_live_t *lv, int64_t now) {
    if (!lv || lv->summary_queued) return true;
    bool offline = lv->presence == CULSE_NODE_OFFLINE_ALERTED;
    char msg[384];
    size_t used = (size_t)snprintf(msg, sizeof(msg), "[culse] 维护结束 · %s · 仍有异常", n->name);
    const size_t prefix = used;
    if (offline) {
        used += (size_t)snprintf(msg+used, sizeof(msg)-used, " · 节点离线");
    } else if (culse_node_is_online(lv)) {
        static const char *const resources[] = { "CPU", "内存", "磁盘", "下载", "上传" };
        static const char *const carriers[] = { "电信", "联通", "移动" };
        for (size_t i = 0; i < 5; ++i) {
            if (lv->resources[i].incident)
                used += (size_t)snprintf(msg+used, sizeof(msg)-used, " · %s", resources[i]);
        }
        for (unsigned i = 0; i < 3; ++i) {
            if (lv->quality[i].since)
                used += (size_t)snprintf(msg+used, sizeof(msg)-used, " · %s", carriers[i]);
        }
    }
    if (used == prefix) return true;
    if (!hub_notify_summary(hub, lv, offline, msg, now)) return false;
    lv->summary_queued = true;
    return true;
}

bool hub_maintenance(culse_hub_t *hub, culse_node_cfg_t *node, int64_t until, int64_t now) {
    if (node->access_state == CULSE_ACCESS_PAUSED || (until && (until <= now || until-now > 7*86400)))
        return false;
    if (node->mute_until == until) return true;
    culse_node_live_t *lv = culse_hub_find_live(hub, node->id, false);
    if (!until && !summarize(hub, node, lv, now)) return false;
    culse_node_cfg_t next = *node;
    next.mute_until = until;
    if (!hub_store_node(hub, &next, NULL)) return false;
    *node = next;
    if (lv) {
        if (until) hub_clear_alarm_routes(hub, lv);
        lv->summary_queued = false;
    }
    ++hub->nodes_revision;
    hub_access_event(hub, node->id, until ? "quiet" : "resumed");
    return true;
}

void hub_operations_tick(culse_hub_t *hub, int64_t now, uint64_t ms) {
    if (ms-hub->last_ops_ms < 1000U) return;
    hub->last_ops_ms = ms;
    for (size_t i = 0; i < hub->cfg.node_count; ++i) {
        culse_node_cfg_t *n = &hub->cfg.nodes[i];
        if (n->mute_until && now >= n->mute_until) (void)hub_maintenance(hub, n, 0, now);
    }
    hub_flush_quality(hub, ms);
    hub_forecast_tick(hub, now);
}

void hub_admin_operations(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    const char *start = x->req->path + sizeof("/api/admin/nodes/") - 1U;
    size_t len = strcspn(start, "/");
    char id[32];
    if (!len || len >= sizeof(id)) goto missing;
    memcpy(id, start, len);
    id[len] = 0;
    culse_node_cfg_t *node = hub_find_node_cfg(hub, id);
    if (!node) goto missing;
    yyjson_doc *doc = hub_read_json(x->body, x->body_len);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    if (root && !hub_revision_matches(hub, c, root, hub->nodes_revision)) {
        yyjson_doc_free(doc);
        return;
    }
    yyjson_val *until = yyjson_obj_get(root, "mute_until");
    bool pause = yyjson_is_true(yyjson_obj_get(root, "pause"));
    int64_t now = culse_now_utc_sec(), end = yyjson_get_sint(until);
    bool valid = (pause && !until) || (!pause && yyjson_is_uint(until) &&
        node->access_state != CULSE_ACCESS_PAUSED && (!end || (end > now && end <= now+7*86400)));
    if (doc) yyjson_doc_free(doc);
    if (!valid) {
        hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_operation\"}");
        return;
    }
    bool ok = pause ? hub_pause_agent(hub, node) : hub_maintenance(hub, node, end, now);
    if (ok) {
        char result[80];
        (void)snprintf(result, sizeof(result), "{\"ok\":true,\"revision\":%llu}",
                       (unsigned long long)hub->nodes_revision);
        hub_send_json(hub, c, 200, "OK", NULL, result);
    } else hub_send_json(hub, c, 503, "Service Unavailable", NULL, "{\"error\":\"save_failed\"}");
    return;
missing:
    hub_send_json(hub, c, 404, "Not Found", NULL, "{\"error\":\"invalid_node\"}");
}
