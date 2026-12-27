#include "hub_internal.h"

#include <ctype.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* Accept only the simple, dated, daily ECB table. No DTD, entity expansion,
 * generic XML processing or partial update of an older batch. */
static bool attribute(const char *p, const char *end, const char *name, char *out, size_t cap) {
    size_t len = strlen(name);
    while (p < end && (size_t)(end-p) > len+3) {
        if (isspace((unsigned char)*p) && !memcmp(p+1, name, len) && p[1+len] == '=') {
            char quote = p[len+2];
            if (quote != '\'' && quote != '"') return false;
            p += len+3;
            const char *close = memchr(p, quote, (size_t)(end-p));
            if (!close || close <= p || (size_t)(close-p) >= cap) return false;
            memcpy(out, p, (size_t)(close-p));
            out[close-p] = 0;
            return true;
        }
        ++p;
    }
    return false;
}

bool hub_parse_fx(const char *xml, const char *today, culse_fx_t *snapshot) {
    if (!xml || !today || !snapshot || strnlen(xml, CULSE_FX_MAX_BYTES+1) > CULSE_FX_MAX_BYTES ||
        strstr(xml, "<!") || !strstr(xml, "</gesmes:Envelope>")) return false;
    culse_fx_t next = {0};
    const char *table = strstr(xml, "<Cube time=");
    const char *start = table ? strchr(table, '>') : NULL;
    const char *end = start ? strstr(start, "</Cube>") : NULL;
    int age = 0;
    if (!end || strstr(start, "<Cube time=") ||
        !attribute(table, start, "time", next.date, sizeof(next.date)) ||
        !culse_ymd_days_until(today, next.date, &age) || age < 0 || age > 7 ||
        strcmp(next.date, snapshot->date) < 0) return false;
    const char *keys[] = { "USD", "GBP", "CAD", "CNY", "JPY" };
    double *values[] = { &next.usd, &next.gbp, &next.cad, &next.cny, &next.jpy };
    const char *p = start+1;
    unsigned seen = 0;
    while (p < end) {
        if (isspace((unsigned char)*p)) { ++p; continue; }
        const char *tail = strstr(p, "/>");
        char code[4], number[32];
        if (!tail || tail >= end || strncmp(p, "<Cube ", 6) ||
            !attribute(p, tail, "currency", code, sizeof(code)) ||
            !attribute(p, tail, "rate", number, sizeof(number))) return false;
        for (unsigned i = 0; i < 5; ++i) {
            if (strcmp(code, keys[i])) continue;
            if (seen & (1U << i) || strspn(number, "0123456789.") != strlen(number)) return false;
            char *rest = NULL;
            double value = strtod(number, &rest);
            if (*rest || !(value > 0 && value < 1000000)) return false;
            *values[i] = value;
            seen |= 1U << i;
        }
        p = tail+2;
    }
    if (seen != 31) return false;
    next.checked = snapshot->checked;
    *snapshot = next;
    return true;
}

void hub_update_fx(culse_hub_t *hub, int64_t now, bool schedule) {
    if (hub->fx_job) {
        culse_fetch_status_t status;
        culse_fetch_status(hub->fx_job, &status);
        if (status.state == CULSE_FETCH_RUNNING) return;
        time_t local = (time_t)(now+8*3600);
        struct tm t;
        char date[11];
        if (gmtime_r(&local, &t) && strftime(date, sizeof(date), "%Y-%m-%d", &t) == 10 &&
            hub_parse_fx(culse_fetch_fx_xml(hub->fx_job), date, &hub->fx))
            hub->fx.checked = now;
        culse_fetch_release(hub->fx_job);
        hub->fx_job = NULL;
        (void)culse_storage_fx(hub->storage, &hub->fx, true);
        return;
    }
    if (!schedule || !hub->storage || now <= 0) return;
    int64_t since = hub_window_start(now, 1, 8);
    if (hub->fx.checked >= since || hub->fx.checked <= -since) return;
    for (size_t i = 0; i < hub->cfg.node_count; ++i) {
        const culse_node_cfg_t *n = &hub->cfg.nodes[i];
        if (n->hidden || n->price <= 0 || !strcmp(n->currency, "CNY")) continue;
        /* Persist the attempted day before starting. A negative timestamp
         * means no validated new batch, even after an interrupted request. */
        hub->fx.checked = -now;
        (void)culse_storage_fx(hub->storage, &hub->fx, true);
#if !defined(CULSE_TEST_LOOPBACK)
        if (!getenv("CULSE_DISABLE_FX")) (void)culse_fetch_fx_start(&hub->fx_job);
#endif
        break;
    }
}
