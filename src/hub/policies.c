/* Admin edits are validated on a private copy before committing it to SQLite. */
#include "hub_internal.h"
#include "culse/net.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

/* The event loop checks the draft and commits the edit without interleaving
 * other writes. Older clients can still omit the precondition. */
bool hub_revision_matches(culse_hub_t *hub, hub_conn_t *c, yyjson_val *root, uint64_t revision) {
    yyjson_val *v = yyjson_obj_get(root, "if_revision");
    if (!v || (yyjson_is_uint(v) && yyjson_get_uint(v) == revision)) return true;
    hub_send_json(hub, c, 409, "Conflict", NULL, "{\"error\":\"config_changed\"}");
    return false;
}

/* Unknown capabilities are allowed until the first report. An existing
 * assignment survives an agent downgrade or a change of host permissions. */
bool hub_icmp_compatible(culse_hub_t *hub, const culse_config_t *cfg, const culse_node_cfg_t *node) {
    const culse_node_live_t *lv = culse_hub_find_live(hub, node->id, false);
    if (!lv || !lv->has_hello) return true;
    bool blocked = !lv->net_v1;
    if (culse_node_is_online(lv)) {
        for (uint8_t i = 0; i < lv->ping_count; ++i)
            if (!lv->pings[i].ok && lv->pings[i].rtt_us == CULSE_PING_DENIED) blocked = true;
    }
    if (!blocked) return true;
    for (size_t i = 0; i < cfg->ping_count; ++i) {
        const culse_ping_cfg_t *p = &cfg->pings[i];
        if (p->icmp && p->enabled && culse_ping_assigned(node, p) &&
            !hub_assigned_ping(hub, node->id, p->id)) return false;
    }
    return true;
}

static bool label(const char *s, size_t limit, bool empty) {
    if (!s || (!*s && !empty) || *s == ' ') return false;
    size_t n = 0;
    const unsigned char *p = (const unsigned char *)s;
    for (; *p; ++p) {
        if (*p == ',' || *p < 32 || *p == 127) return false;
        if ((*p & 0xc0U) != 0x80U && ++n > limit) return false;
    }
    return !n || p[-1] != ' ';
}

/* ASCII case-insensitive, preserving the first spelling and stable display order. */
static bool edit_tags(culse_node_cfg_t *n, yyjson_val *values, bool remove) {
    if (!yyjson_is_arr(values) || yyjson_arr_size(values) > 6) return false;
    size_t i, max;
    yyjson_val *v;
    yyjson_arr_foreach(values, i, max, v) {
        const char *s = yyjson_get_str(v);
        if (!label(s, 12, false)) return false;
        char *p = n->tags;
        size_t count = 0;
        while (*p) {
            size_t len = strcspn(p, ",");
            if (len == strlen(s) && !strncasecmp(s, p, len)) break;
            ++count;
            p += len;
            if (*p) ++p;
        }
        if (*p && remove) {
            char *end = strchr(p, ',');
            if (end) memmove(p, end+1, strlen(end+1)+1);
            else if (p == n->tags) *p = 0;
            else p[-1] = 0;
        } else if (!*p && !remove) {
            if (count >= 6 || (size_t)(p-n->tags) + (count != 0) + strlen(s) >= sizeof(n->tags)) return false;
            if (count) *p++ = ',';
            memcpy(p, s, strlen(s)+1);
        }
    }
    return true;
}

static bool group_edit(culse_node_cfg_t *n, yyjson_val *v) {
    if (!v) return true;
    const char *s = yyjson_get_str(v);
    if (!label(s, 16, true)) return false;
    memcpy(n->group_name, s, strlen(s)+1);
    return true;
}

static const culse_ping_cfg_t *target(const culse_config_t *cfg, uint64_t id) {
    for (size_t i = 0; i < cfg->ping_count; ++i)
        if (cfg->pings[i].id == id) return &cfg->pings[i];
    return NULL;
}

static bool capacity(const culse_config_t *cfg, const culse_node_cfg_t *n) {
    size_t active = 0;
    unsigned carriers = 0;
    for (size_t i = 0; i < cfg->ping_count; ++i) {
        const culse_ping_cfg_t *p = &cfg->pings[i];
        if (!p->enabled || !(n ? culse_ping_assigned(n, p) : !p->only)) continue;
        if (++active > CULSE_MAX_PING_TARGETS) return false;
        if (p->carrier) {
            if (carriers & (1U << p->carrier)) return false;
            carriers |= 1U << p->carrier;
        }
    }
    return true;
}

static bool read_interfaces(culse_node_cfg_t *n, yyjson_val *v) {
    if (!yyjson_is_arr(v) || yyjson_arr_size(v) > CULSE_IFACE_MAX) return false;
    size_t i, max;
    yyjson_val *item;
    n->interfaces[0] = 0;
    yyjson_arr_foreach(v, i, max, item) {
        const char *s = yyjson_get_str(item);
        if (!culse_iface_valid(s) || culse_iface_contains(n->interfaces, s)) return false;
        size_t len = strlen(n->interfaces);
        if (i) n->interfaces[len++] = ',';
        memcpy(n->interfaces+len, s, strlen(s)+1);
    }
    return true;
}

bool hub_node_policy(const culse_config_t *cfg, culse_node_cfg_t *n, yyjson_val *root) {
    if (!group_edit(n, yyjson_obj_get(root, "group"))) return false;
    yyjson_val *tags = yyjson_obj_get(root, "tags");
    if (tags) {
        n->tags[0] = 0;
        if (!edit_tags(n, tags, false)) return false;
    }
    yyjson_val *pub = yyjson_obj_get(root, "public_labels");
    if (pub && !yyjson_is_bool(pub)) return false;
    if (pub) n->public_labels = yyjson_get_bool(pub);
    yyjson_val *ifs = yyjson_obj_get(root, "interfaces");
    if (ifs && !read_interfaces(n, ifs)) return false;
    yyjson_val *r = yyjson_obj_get(root, "overrides");
    if (r) {
        if (!yyjson_is_obj(r)) return false;
        culse_notify_rules_t test = cfg->rules;
        n->override_mask = 0;
        memset(n->overrides, 0, sizeof(n->overrides));
        size_t fields = 0;
        for (size_t i = 0; i < CULSE_OVERRIDE_COUNT; ++i) {
            yyjson_val *v = yyjson_obj_get(r, culse_override_keys[i]);
            if (!v) continue;
            ++fields;
            if (yyjson_is_null(v)) continue;
            if (!yyjson_is_uint(v) || yyjson_get_uint(v) > UINT32_MAX ||
                !culse_notify_rule_set(&test, culse_override_keys[i], (int64_t)yyjson_get_uint(v)))
                return false;
            n->overrides[i] = (uint32_t)yyjson_get_uint(v);
            n->override_mask |= (uint8_t)(1U << i);
        }
        if (fields != yyjson_obj_size(r)) return false;
    }
    yyjson_val *ids = yyjson_obj_get(root, "probe_ids");
    if (ids) {
        if (!yyjson_is_arr(ids) || yyjson_arr_size(ids) > CULSE_MAX_TARGETS) return false;
        memset(n->exceptions, 0, sizeof(n->exceptions));
        for (size_t i = 0; i < cfg->ping_count; ++i)
            if (!culse_ping_assignment(n, &cfg->pings[i], false)) return false;
        size_t i, max;
        yyjson_val *id;
        yyjson_arr_foreach(ids, i, max, id) {
            const culse_ping_cfg_t *p = target(cfg, yyjson_get_uint(id));
            if (!p || !culse_ping_assignment(n, p, true)) return false;
        }
    }
    return capacity(cfg, n);
}

static bool selection(const culse_config_t *cfg, yyjson_val *ids, bool *selected) {
    if (!yyjson_is_arr(ids) || yyjson_arr_size(ids) > cfg->node_count) return false;
    size_t i, max;
    yyjson_val *id;
    yyjson_arr_foreach(ids, i, max, id) {
        if (!yyjson_is_str(id)) return false;
        size_t j = 0;
        while (j < cfg->node_count && strcmp(cfg->nodes[j].id, yyjson_get_str(id))) ++j;
        if (j == cfg->node_count || selected[j]) return false;
        selected[j] = true;
    }
    return true;
}

void hub_admin_node_batch(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    yyjson_doc *doc = hub_read_json(x->body, x->body_len);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    if (!hub_revision_matches(hub, c, root, hub->nodes_revision)) {
        yyjson_doc_free(doc);
        return;
    }
    yyjson_val *ids = yyjson_obj_get(root, "ids");
    yyjson_val *group = yyjson_obj_get(root, "group");
    yyjson_val *add = yyjson_obj_get(root, "add_tags");
    yyjson_val *remove = yyjson_obj_get(root, "remove_tags");
    bool selected[CULSE_MAX_NODES] = {false};
    culse_node_cfg_t *changes = NULL;
    if (!yyjson_arr_size(ids) || !selection(&hub->cfg, ids, selected) ||
        (!group && !add && !remove)) goto invalid;
    changes = calloc(yyjson_arr_size(ids), sizeof(*changes));
    if (!changes) goto failed;
    size_t count = 0;
    for (size_t i = 0; i < hub->cfg.node_count; ++i) {
        if (!selected[i]) continue;
        culse_node_cfg_t *n = &changes[count++];
        *n = hub->cfg.nodes[i];
        if (!group_edit(n, group) || (remove && !edit_tags(n, remove, true)) ||
            (add && !edit_tags(n, add, false))) goto invalid;
    }
    if (hub->storage && culse_storage_nodes_save(hub->storage, changes, count) != CULSE_OK)
        goto failed;
    count = 0;
    for (size_t i = 0; i < hub->cfg.node_count; ++i)
        if (selected[i]) hub->cfg.nodes[i] = changes[count++];
    ++hub->nodes_revision;
    hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
    goto done;
invalid:
    hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_batch\"}");
    goto done;
failed:
    hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"save_failed\"}");
done:
    free(changes);
    yyjson_doc_free(doc);
}

static bool read_target(const culse_config_t *old, culse_config_t *next, yyjson_val *item,
                        yyjson_val *arr) {
    yyjson_val *id = yyjson_obj_get(item, "id");
    if (id && (!yyjson_is_uint(id) || yyjson_get_uint(id) > UINT16_MAX)) return false;
    uint16_t tid = (uint16_t)yyjson_get_uint(id);
    if (tid && target(next, tid)) return true; /* legacy duplicate id */
    const culse_ping_cfg_t *prev = target(old, tid);
    culse_ping_cfg_t *p = &next->pings[next->ping_count];
    if (prev) *p = *prev;
    else {
        memset(p, 0, sizeof(*p));
        p->id = tid;
        p->enabled = true;
        p->interval_sec = 30;
    }
    /* {"id":n} keeps a target intact, avoiding resending all membership lists. */
    if (!prev || yyjson_obj_size(item) != 1) {
        const char *host = yyjson_get_str(yyjson_obj_get(item, "host"));
        const char *name = yyjson_get_str(yyjson_obj_get(item, "name"));
        yyjson_val *proto = yyjson_obj_get(item, "protocol");
        yyjson_val *iv = yyjson_obj_get(item, "interval_sec");
        yyjson_val *en = yyjson_obj_get(item, "enabled");
        yyjson_val *carrier = yyjson_obj_get(item, "carrier");
        uint64_t port = yyjson_get_uint(yyjson_obj_get(item, "port"));
        if (proto) {
            const char *s = yyjson_get_str(proto);
            if (!s || (strcmp(s, "icmp") && strcmp(s, "tcp"))) return false;
            p->icmp = !strcmp(s, "icmp");
        }
        if (!host || !*host || strlen(host) >= sizeof(p->host) ||
            (!p->icmp && (!port || port > UINT16_MAX)) || (en && !yyjson_is_bool(en)) ||
            (iv && (!yyjson_is_uint(iv) || yyjson_get_uint(iv) < 5 || yyjson_get_uint(iv) > 3600)) ||
            (carrier && (!yyjson_is_uint(carrier) || yyjson_get_uint(carrier) > 3))) return false;
        if (en) p->enabled = yyjson_get_bool(en);
        if (p->enabled && !culse_ping_host(host)) return false;
        if (iv) p->interval_sec = (uint16_t)yyjson_get_uint(iv);
        if (carrier) p->carrier = (uint8_t)yyjson_get_uint(carrier);
        culse_strlcpy_clean(p->name, sizeof(p->name), name && *name ? name : "Probe");
        culse_strlcpy_clean(p->host, sizeof(p->host), host);
        p->port = p->icmp ? 0 : (uint16_t)port;
        if (prev && (strcasecmp(prev->host, p->host) || prev->icmp != p->icmp || prev->port != p->port))
            p->id = 0;
    }
    if (!p->id) {
        for (uint16_t k = 1; k; ++k) {
            if (target(old, k) || target(next, k)) continue;
            size_t i, max;
            yyjson_val *v;
            bool reserved = false;
            yyjson_arr_foreach(arr, i, max, v)
                if (yyjson_get_uint(yyjson_obj_get(v, "id")) == k) reserved = true;
            if (!reserved) { p->id = k; break; }
        }
    }
    bool members[CULSE_MAX_NODES] = {false};
    yyjson_val *scope = yyjson_obj_get(item, "scope");
    yyjson_val *ids = yyjson_obj_get(item, "ids");
    if (scope) {
        const char *s = yyjson_get_str(scope);
        if (!s || (strcmp(s, "all") && strcmp(s, "only") && strcmp(s, "exclude"))) return false;
        p->only = !strcmp(s, "only");
        if (ids && !selection(old, ids, members)) return false;
        if (!strcmp(s, "all") && yyjson_arr_size(ids)) return false;
        if (p->only && !yyjson_arr_size(ids) && p->enabled && !prev) return false;
    } else if (ids) return false;
    for (size_t i = 0; i < next->node_count; ++i) {
        bool assigned = scope ? (p->only == members[i]) :
                        prev ? culse_ping_assigned(&old->nodes[i], prev) : !p->only;
        if (!culse_ping_assignment(&next->nodes[i], p, assigned)) return false;
    }
    ++next->ping_count;
    return true;
}

void hub_admin_pings(culse_hub_t *hub, hub_conn_t *c, const hub_http_ctx_t *x) {
    yyjson_doc *doc = hub_read_json(x->body, x->body_len);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    if (!hub_revision_matches(hub, c, root, hub->nodes_revision)) {
        yyjson_doc_free(doc);
        return;
    }
    yyjson_val *arr = yyjson_obj_get(root, "targets");
    culse_config_t *next = NULL;
    if (!yyjson_is_arr(arr) || yyjson_arr_size(arr) > CULSE_MAX_TARGETS) goto invalid;
    next = malloc(sizeof(*next));
    if (!next) goto failed;
    *next = hub->cfg;
    next->ping_count = 0;
    for (size_t n = 0; n < next->node_count; ++n)
        memset(next->nodes[n].exceptions, 0, sizeof(next->nodes[n].exceptions));
    size_t i, max;
    yyjson_val *item;
    yyjson_arr_foreach(arr, i, max, item) {
        uint64_t id = yyjson_get_uint(yyjson_obj_get(item, "id"));
        bool duplicate = false;
        for (size_t j = 0; id && j < i; ++j)
            if (yyjson_get_uint(yyjson_obj_get(yyjson_arr_get(arr, j), "id")) == id) duplicate = true;
        if (!duplicate && !read_target(&hub->cfg, next, item, arr)) goto invalid;
    }
    if (!capacity(next, NULL)) goto invalid; /* also protect future nodes */
    for (size_t n = 0; n < next->node_count; ++n) {
        if (!capacity(next, &next->nodes[n])) goto invalid;
        if (!hub_icmp_compatible(hub, next, &next->nodes[n])) {
            hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"icmp_blocked\"}");
            goto done;
        }
    }
    if (!hub_store_pings(hub, next)) goto failed;
    hub->cfg = *next;
    hub_forget_unknown_ping_samples(hub);
    hub_push_ping_config_all(hub);
    ++hub->nodes_revision;
    hub_send_json(hub, c, 200, "OK", NULL, "{\"ok\":true}");
    goto done;
invalid:
    hub_send_json(hub, c, 400, "Bad Request", NULL, "{\"error\":\"invalid_ping\"}");
    goto done;
failed:
    hub_send_json(hub, c, 500, "Internal Server Error", NULL, "{\"error\":\"save_failed\"}");
done:
    yyjson_doc_free(doc);
    free(next);
}
