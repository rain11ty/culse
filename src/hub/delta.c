/* Optional wire deltas are computed only after the ordinary, role-specific
 * projection. NULL always means send the complete, compatible representation. */
#include "hub_internal.h"

#include <stdlib.h>
#include <string.h>

/* Keep the protocol deliberately narrow. No deletes or user-provided paths:
 * membership, field-set, configuration and role changes get a full snapshot. */
char *hub_live_delta(yyjson_doc *prev, yyjson_doc *current) {
    if (!prev || !current) return NULL;
    yyjson_val *a = yyjson_doc_get_root(prev), *b = yyjson_doc_get_root(current);
    int64_t base = yyjson_get_sint(yyjson_obj_get(a, "server_ts"));
    int64_t stamp = yyjson_get_sint(yyjson_obj_get(b, "server_ts"));
    if (base <= 0 || stamp <= base || yyjson_obj_size(a) != yyjson_obj_size(b)) return NULL;
    yyjson_val *key, *val;
    size_t i, max;
    yyjson_obj_foreach(b, i, max, key, val) {
        if (yyjson_equals_str(key, "nodes") || yyjson_equals_str(key, "server_ts")) continue;
        if (!yyjson_equals(val, yyjson_obj_get(a, yyjson_get_str(key)))) return NULL;
    }
    yyjson_val *old = yyjson_obj_get(a, "nodes"), *nodes = yyjson_obj_get(b, "nodes");
    if (!yyjson_is_arr(old) || !yyjson_is_arr(nodes) || yyjson_arr_size(old) != yyjson_arr_size(nodes)) return NULL;

    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    if (!d) return NULL;
    char *body = NULL;
    yyjson_mut_val *root = yyjson_mut_obj(d), *changes = yyjson_mut_arr(d);
    yyjson_mut_doc_set_root(d, root);
    if (!yyjson_mut_obj_add_int(d, root, "base_ts", base) ||
        !yyjson_mut_obj_add_int(d, root, "server_ts", stamp) ||
        !yyjson_mut_obj_add_val(d, root, "changes", changes)) goto done;
    yyjson_arr_iter iter = yyjson_arr_iter_with(old);
    yyjson_val *node;
    yyjson_arr_foreach(nodes, i, max, node) {
        yyjson_val *prior = yyjson_arr_iter_next(&iter);
        if (!yyjson_equals(yyjson_obj_get(prior, "id"), yyjson_obj_get(node, "id")) ||
            yyjson_obj_size(prior) != yyjson_obj_size(node)) goto done;
        yyjson_mut_val *fields = yyjson_mut_obj(d);
        if (!fields || !yyjson_mut_arr_append(changes, fields)) goto done;
        yyjson_obj_iter keys = yyjson_obj_iter_with(prior);
        size_t j, len;
        yyjson_obj_foreach(node, j, len, key, val) {
            const char *name = yyjson_get_str(key);
            yyjson_val *before = yyjson_obj_iter_get(&keys, name);
            if (!before) goto done;
            if (strcmp(name, "id") && yyjson_equals(before, val)) continue;
            if (!yyjson_mut_obj_add_val(d, fields, name, yyjson_val_mut_copy(d, val))) goto done;
        }
    }
    body = yyjson_mut_write(d, 0, NULL);
done:
    yyjson_mut_doc_free(d);
    return body;
}

/* History rows are sorted by time, or by grid index for sparse ping series.
 * Keep one contiguous run of exactly equal rows. Both partial edges, late
 * corrections and missing samples stay in the new payload. This is linear
 * in the returned rows and does not require keeping two complete windows. */
static int64_t row_key(yyjson_val *row, const char *field) {
    return yyjson_get_sint(field ? yyjson_obj_get(row, field) : yyjson_arr_get_first(row));
}

static bool reuse_rows(yyjson_mut_doc *d, yyjson_mut_val *spans, yyjson_val *old, yyjson_val *now,
                       yyjson_mut_val *dest, const char *field, bool *changed) {
    if (!yyjson_is_arr(old) || !yyjson_is_arr(now) || !dest) return false;
    yyjson_arr_iter x = yyjson_arr_iter_with(old), y = yyjson_arr_iter_with(now);
    yyjson_val *a = yyjson_arr_iter_next(&x), *b = yyjson_arr_iter_next(&y);
    size_t i = 0, j = 0, run = 0, start = 0, offset = 0, keep = 0;
    while (a && b) {
        int64_t left = row_key(a, field), right = row_key(b, field);
        if (left == right && yyjson_equals(a, b)) {
            if (++run > keep) {
                keep = run;
                start = j+1-run;
                offset = i+1-run;
            }
        } else run = 0;
        if (left <= right) { ++i; a = yyjson_arr_iter_next(&x); }
        if (left >= right) { ++j; b = yyjson_arr_iter_next(&y); }
    }
    if (keep && !yyjson_mut_arr_remove_range(dest, start, keep)) return false;
    *changed |= keep > 0;
    yyjson_mut_val *span = yyjson_mut_arr(d);
    return span && yyjson_mut_arr_add_uint(d, span, start) && yyjson_mut_arr_add_uint(d, span, offset)
        && yyjson_mut_arr_add_uint(d, span, keep) && yyjson_mut_arr_append(spans, span);
}

char *hub_history_delta(const char *prev, const char *current) {
    if (!prev || !current) return NULL;
    const size_t limit = 128*1024;
    size_t old_len = strlen(prev), len = strlen(current);
    if (old_len > limit || len > limit) return NULL;
    yyjson_doc *a = yyjson_read(prev, old_len, 0), *b = yyjson_read(current, len, 0);
    yyjson_mut_doc *d = b ? yyjson_doc_mut_copy(b, NULL) : NULL;
    char *body = NULL;
    if (!a || !d) goto done;
    yyjson_val *p = yyjson_doc_get_root(a), *n = yyjson_doc_get_root(b);
    yyjson_mut_val *root = yyjson_mut_doc_get_root(d), *spans = yyjson_mut_arr(d);
    bool changed = false;
    if (!spans || !yyjson_mut_obj_add_val(d, root, "_reuse", spans)) goto done;
    if (yyjson_obj_get(n, "series")) {
        yyjson_val *x = yyjson_obj_get(p, "series"), *y = yyjson_obj_get(n, "series");
        yyjson_mut_val *z = yyjson_mut_obj_get(root, "series");
        if (yyjson_arr_size(x) != yyjson_arr_size(y) || yyjson_arr_size(y) > 3) goto done;
        for (size_t k = 0; k < yyjson_arr_size(y); ++k) {
            yyjson_val *before = yyjson_arr_get(x, k), *after = yyjson_arr_get(y, k);
            if (!yyjson_equals(yyjson_obj_get(before, "carrier"), yyjson_obj_get(after, "carrier")) ||
                !reuse_rows(d, spans, yyjson_obj_get(before, "points"), yyjson_obj_get(after, "points"),
                            yyjson_mut_obj_get(yyjson_mut_arr_get(z, k), "points"), NULL, &changed)) goto done;
        }
    } else {
        bool metrics = yyjson_obj_get(n, "metrics") != NULL;
        const char *key = metrics ? "metrics" : "buckets";
        if (!reuse_rows(d, spans, yyjson_obj_get(p, key), yyjson_obj_get(n, key),
                        yyjson_mut_obj_get(root, key), metrics ? "ts" : "start", &changed)) goto done;
    }
    if (changed) body = yyjson_mut_write(d, 0, NULL);
done:
    yyjson_mut_doc_free(d);
    yyjson_doc_free(b);
    yyjson_doc_free(a);
    return body;
}
