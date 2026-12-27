#include "culse/config.h"

#include <ctype.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

const char *culse_theme_to_str(culse_theme_t t) {
    switch (t) {
        case CULSE_THEME_LIGHT: return "light";
        case CULSE_THEME_DARK:  return "dark";
        case CULSE_THEME_AUTO:
        default:                return "auto";
    }
}

culse_theme_t culse_theme_from_str(const char *s) {
    if (!s) return CULSE_THEME_AUTO;
    if (strcmp(s, "light") == 0) return CULSE_THEME_LIGHT;
    if (strcmp(s, "dark") == 0 || strcmp(s, "green") == 0 ||
        strcmp(s, "cyan") == 0 || strcmp(s, "amber") == 0) return CULSE_THEME_DARK;
    return CULSE_THEME_AUTO;
}

const char *culse_billing_mode_to_str(culse_billing_mode_t m) {
    switch (m) {
        case CULSE_BILL_OUTBOUND: return "outbound";
        case CULSE_BILL_INBOUND:  return "inbound";
        case CULSE_BILL_MAX:      return "max";
        case CULSE_BILL_BOTH:
        default:                  return "both";
    }
}

culse_billing_mode_t culse_billing_mode_from_str(const char *s) {
    if (s != NULL) {
        if (strcmp(s, "outbound") == 0) return CULSE_BILL_OUTBOUND;
        if (strcmp(s, "inbound") == 0) return CULSE_BILL_INBOUND;
        if (strcmp(s, "max") == 0) return CULSE_BILL_MAX;
    }
    return CULSE_BILL_BOTH;
}

int32_t culse_priority_clamp(int64_t v) {
    if (v < (int64_t)CULSE_PRIORITY_MIN) return CULSE_PRIORITY_MIN;
    if (v > (int64_t)CULSE_PRIORITY_MAX) return CULSE_PRIORITY_MAX;
    return (int32_t)v;
}

static const char *const CYCLE_NAMES[] = {
    "month", "quarter", "halfyear", "year", "2year", "3year", "once"
};

const char *culse_bill_cycle_to_str(culse_bill_cycle_t c) {
    size_t i = (size_t)c;
    return i < sizeof(CYCLE_NAMES) / sizeof(CYCLE_NAMES[0]) ? CYCLE_NAMES[i] : CYCLE_NAMES[0];
}

culse_bill_cycle_t culse_bill_cycle_from_str(const char *s) {
    if (s != NULL) {
        for (size_t i = 0; i < sizeof(CYCLE_NAMES) / sizeof(CYCLE_NAMES[0]); i++) {
            if (strcmp(s, CYCLE_NAMES[i]) == 0) return (culse_bill_cycle_t)i;
        }
    }
    return CULSE_CYCLE_MONTH;
}

void culse_currency_normalize(char dst[4], const char *src) {
    static const char *const known[] = { "USD", "CNY", "EUR", "GBP", "JPY", "CAD" };
    const char *pick = known[0];
    if (src != NULL) {
        for (size_t i = 0; i < sizeof(known) / sizeof(known[0]); i++) {
            if (strcmp(src, known[i]) == 0) { pick = known[i]; break; }
        }
    }
    memcpy(dst, pick, 4U);
}

unsigned culse_bill_cycle_months(culse_bill_cycle_t c) {
    switch (c) {
        case CULSE_CYCLE_MONTH:    return 1U;
        case CULSE_CYCLE_QUARTER:  return 3U;
        case CULSE_CYCLE_HALFYEAR: return 6U;
        case CULSE_CYCLE_YEAR:     return 12U;
        case CULSE_CYCLE_2YEAR:    return 24U;
        case CULSE_CYCLE_3YEAR:    return 36U;
        case CULSE_CYCLE_ONCE:
        default:                   return 0U;
    }
}

static int days_in_month(int year, int mon) {
    static const int dim[12] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
    if (mon == 2 && ((year % 4 == 0 && year % 100 != 0) || year % 400 == 0)) return 29;
    return dim[mon - 1];
}

/* Strict YYYY-MM-DD with a real calendar day. */
static bool parse_ymd(const char *s, int *y, int *m, int *d) {
    if (s == NULL || strlen(s) != 10U || s[4] != '-' || s[7] != '-') return false;
    for (size_t i = 0; i < 10U; i++) {
        if (i == 4U || i == 7U) continue;
        if (!isdigit((unsigned char)s[i])) return false;
    }
    *y = (s[0] - '0') * 1000 + (s[1] - '0') * 100 + (s[2] - '0') * 10 + (s[3] - '0');
    *m = (s[5] - '0') * 10 + (s[6] - '0');
    *d = (s[8] - '0') * 10 + (s[9] - '0');
    if (*y < 1 || *m < 1 || *m > 12 || *d < 1 || *d > days_in_month(*y, *m)) return false;
    return true;
}

bool culse_bill_next_expiry(const char *expires_at, culse_bill_cycle_t cycle,
                            const char *today, char out[11]) {
    int ey, em, ed, ty, tm, td;
    long step = (long)culse_bill_cycle_months(cycle);
    if (out == NULL || step == 0L) return false;
    if (!parse_ymd(expires_at, &ey, &em, &ed) || !parse_ymd(today, &ty, &tm, &td)) return false;
    if (strcmp(expires_at, today) >= 0) return false; /* zero-padded ISO dates order as strings */

    long base = (long)ey * 12L + (long)(em - 1);
    long gap  = ((long)ty * 12L + (long)(tm - 1)) - base;
    long k = gap / step;
    if (k < 1L) k = 1L;
    for (int guard = 0; guard < 4; guard++, k++) {
        long idx = base + k * step;
        int ny = (int)(idx / 12L);
        int nm = (int)(idx % 12L) + 1;
        if (ny > 9999) return false;
        int dim = days_in_month(ny, nm);
        int nd = ed > dim ? dim : ed;
        if (ny > ty || (ny == ty && (nm > tm || (nm == tm && nd >= td)))) {
            out[0] = (char)('0' + ny / 1000);
            out[1] = (char)('0' + (ny / 100) % 10);
            out[2] = (char)('0' + (ny / 10) % 10);
            out[3] = (char)('0' + ny % 10);
            out[4] = '-';
            out[5] = (char)('0' + nm / 10);
            out[6] = (char)('0' + nm % 10);
            out[7] = '-';
            out[8] = (char)('0' + nd / 10);
            out[9] = (char)('0' + nd % 10);
            out[10] = '\0';
            return true;
        }
    }
    return false;
}

/* Days since 1970-01-01 (Howard Hinnant's exact civil-date formula, zero DST/TZ dependence). */
static long days_from_civil(int y, int m, int d) {
    y -= (m <= 2) ? 1 : 0;
    long era = (y >= 0 ? y : y - 399) / 400;
    unsigned yoe = (unsigned)(y - era * 400);
    unsigned doy = (153U * (unsigned)(m + (m > 2 ? -3 : 9)) + 2U) / 5U + (unsigned)d - 1U;
    unsigned doe = yoe * 365U + yoe / 4U - yoe / 100U + doy;
    return era * 146097L + (long)doe - 719468L;
}

bool culse_ymd_days_until(const char *expires_at, const char *today, int *out_days) {
    int ey, em, ed, ty, tm, td;
    if (out_days == NULL) return false;
    if (!parse_ymd(expires_at, &ey, &em, &ed) || !parse_ymd(today, &ty, &tm, &td)) return false;
    long diff = days_from_civil(ey, em, ed) - days_from_civil(ty, tm, td);
    *out_days = (int)diff;
    return true;
}

void culse_config_init_defaults(culse_config_t *cfg) {
    if (cfg == NULL) return;
    memset(cfg, 0, sizeof(*cfg));
    culse_strlcpy_clean(cfg->listen_addr, sizeof(cfg->listen_addr), "127.0.0.1");
    cfg->listen_port = 28080U;
    culse_strlcpy_clean(cfg->sqlite_path, sizeof(cfg->sqlite_path), "/var/lib/culse/culse.db");
    culse_strlcpy_clean(cfg->secrets_file, sizeof(cfg->secrets_file), "/etc/culse/secrets.ini");

    culse_strlcpy_clean(cfg->site_title, sizeof(cfg->site_title), "culse");
    cfg->theme = CULSE_THEME_AUTO;
    cfg->globe_default_open = true;
    cfg->offline_grace_sec = 90U;
    cfg->traffic_warn_pct = 85U;
    cfg->expiry_warn_days = 7U;
    cfg->rules.resource_hold_sec = 300U;
    cfg->rules.report_hour = 9U;
    cfg->rules.report_utc_offset = 8;
    cfg->rules.network_count = 3;
    cfg->rules.network_ms = 250;
    cfg->rules.network_mask = 7;
    cfg->rules.renewal_hour = 9;
    cfg->rules.renewal_count = 3;
    cfg->rules.renewal_days[0] = 7;
    cfg->rules.renewal_days[1] = 3;
    cfg->rules.renewal_days[2] = 1;
}

bool culse_notify_rule_set(culse_notify_rules_t *rules, const char *key, int64_t value) {
    if (rules == NULL || key == NULL) return false;
    if (strcmp(key, "resource_hold_sec") == 0) {
        if (value < 1 || value > 86400) return false;
        rules->resource_hold_sec = (uint32_t)value;
    } else if (strcmp(key, "network_ms") == 0) {
        if (value < 0 || value > 5000) return false;
        rules->network_ms = (uint16_t)value;
    } else if (strcmp(key, "network_count") == 0) {
        if (value < 2 || value > 10) return false;
        rules->network_count = (uint8_t)value;
    } else if (strcmp(key, "network_mask") == 0) {
        if (value < 1 || value > 7) return false;
        rules->network_mask = (uint8_t)value;
    } else if (strcmp(key, "renewal_hour") == 0) {
        if (value < 0 || value > 23) return false;
        rules->renewal_hour = (uint8_t)value;
    } else if (strcmp(key, "report_hour") == 0) {
        if (value < 0 || value > 23) return false;
        rules->report_hour = (uint8_t)value;
    } else if (strcmp(key, "report_utc_offset") == 0) {
        if (value < -12 || value > 14) return false;
        rules->report_utc_offset = (int8_t)value;
    } else if (strcmp(key, "cpu_warn_pct") == 0) {
        if (value < 0 || value > 100) return false;
        rules->cpu_warn_pct = (uint8_t)value;
    } else if (strcmp(key, "ram_warn_pct") == 0) {
        if (value < 0 || value > 100) return false;
        rules->ram_warn_pct = (uint8_t)value;
    } else if (strcmp(key, "disk_warn_pct") == 0) {
        if (value < 0 || value > 100) return false;
        rules->disk_warn_pct = (uint8_t)value;
    } else if (strcmp(key, "rx_warn_mbps") == 0) {
        if (value < 0 || value > 1000000) return false;
        rules->rx_warn_mbps = (uint32_t)value;
    } else if (strcmp(key, "tx_warn_mbps") == 0) {
        if (value < 0 || value > 1000000) return false;
        rules->tx_warn_mbps = (uint32_t)value;
    } else if (strcmp(key, "daily_warn_gib") == 0) {
        if (value < 0 || value > 1000000) return false;
        rules->daily_warn_gib = (uint32_t)value;
    } else {
        if (value != 0 && value != 1) return false;
        if (strcmp(key, "report_daily") == 0) rules->report_daily = value != 0;
        else if (strcmp(key, "network_enabled") == 0) rules->network_enabled = value != 0;
        else if (strcmp(key, "report_weekly") == 0) rules->report_weekly = value != 0;
        else if (strcmp(key, "report_monthly") == 0) rules->report_monthly = value != 0;
        else return false;
    }
    return true;
}

const char *const culse_override_keys[CULSE_OVERRIDE_COUNT] = {
    "cpu_warn_pct", "ram_warn_pct", "disk_warn_pct", "rx_warn_mbps", "tx_warn_mbps", "resource_hold_sec"
};

void culse_effective_rules(const culse_notify_rules_t *base, const culse_node_cfg_t *n,
                           culse_notify_rules_t *out) {
    *out = *base;
    for (size_t i = 0; i < CULSE_OVERRIDE_COUNT; ++i) {
        if (n->override_mask & (1U << i))
            (void)culse_notify_rule_set(out, culse_override_keys[i], n->overrides[i]);
    }
}

bool culse_ping_assigned(const culse_node_cfg_t *n, const culse_ping_cfg_t *p) {
    if (!n || !p || !p->id) return false;
    for (size_t i = 0; i < CULSE_MAX_TARGETS && n->exceptions[i]; ++i)
        if (n->exceptions[i] == p->id) return p->only;
    return !p->only;
}

bool culse_ping_assignment(culse_node_cfg_t *n, const culse_ping_cfg_t *p, bool assigned) {
    if (!n || !p || !p->id) return false;
    size_t i = 0;
    while (i < CULSE_MAX_TARGETS && n->exceptions[i] && n->exceptions[i] != p->id) ++i;
    if (assigned == p->only) {
        if (i == CULSE_MAX_TARGETS) return false;
        n->exceptions[i] = p->id;
    } else if (i < CULSE_MAX_TARGETS && n->exceptions[i]) {
        memmove(n->exceptions+i, n->exceptions+i+1, (CULSE_MAX_TARGETS-1-i)*sizeof(n->exceptions[0]));
        n->exceptions[CULSE_MAX_TARGETS-1] = 0;
    }
    return true;
}

void culse_node_cfg_init(culse_node_cfg_t *node, const char *id) {
    if (node == NULL) return;
    memset(node, 0, sizeof(*node));
    culse_strlcpy_clean(node->id, sizeof(node->id), id);
    culse_strlcpy_clean(node->name, sizeof(node->name), id);
    culse_currency_normalize(node->currency, NULL);
    node->bill_cycle = CULSE_CYCLE_MONTH;
    node->billing_mode = CULSE_BILL_BOTH;
    node->reset_day = 1U;
    node->auto_renew = true;
}

/*
 * Minimal INI walk: trims, skips blanks and comments, tracks the current section and hands every
 * key/value to `fn`. A section header without ']' is a broken file.
 */
typedef void (*ini_kv_fn)(void *ctx, const char *section, const char *key, const char *value);

static culse_err_t ini_walk(const char *path, ini_kv_fn fn, void *ctx) {
    FILE *fp = fopen(path, "r");
    if (fp == NULL) return CULSE_ERR_IO;

    char section[96] = "";
    char line[2048];
    for (;;) {
        size_t used = 0;
        int ch;
        while ((ch = fgetc(fp)) != EOF && ch != '\n') {
            if (ch == 0 || used + 1U >= sizeof(line)) goto malformed;
            line[used++] = (char)ch;
        }
        if (ch == EOF && ferror(fp)) { fclose(fp); return CULSE_ERR_IO; }
        if (ch == EOF && used == 0U) break;
        line[used] = '\0';
        char *s = culse_trim_inplace(line);
        if (*s == '\0' || *s == '#' || *s == ';') continue;

        if (*s == '[') {
            char *rb = strchr(s, ']');
            if (!rb || rb[1] != '\0') goto malformed;
            *rb = '\0';
            char *name = culse_trim_inplace(s + 1);
            if (!*name || strlen(name) >= sizeof(section)) goto malformed;
            culse_strlcpy(section, sizeof(section), name);
            continue;
        }

        char *eq = strchr(s, '=');
        if (!eq || eq == s) goto malformed;
        *eq = '\0';
        fn(ctx, section, culse_trim_inplace(s), culse_trim_inplace(eq + 1));
    }
    return fclose(fp) == 0 ? CULSE_OK : CULSE_ERR_IO;
malformed:
    fclose(fp);
    return CULSE_ERR_PROTO;
}

typedef struct {
    culse_config_t *cfg;
    size_t          ignored;
    unsigned        seen;
    bool            invalid;
} install_ctx_t;

static void install_kv(void *ctx, const char *section, const char *k, const char *v) {
    install_ctx_t *ic = ctx;
    culse_config_t *cfg = ic->cfg;
    unsigned bit;
    char *dst = NULL;
    size_t cap = 0U;
    if (strcmp(section, "hub") != 0) {
        ic->ignored++;
        return;
    }
    if (strcmp(k, "listen_addr") == 0) {
        bit = 1U; dst = cfg->listen_addr; cap = sizeof(cfg->listen_addr);
    } else if (strcmp(k, "listen_port") == 0) {
        bit = 2U;
    } else if (strcmp(k, "sqlite_path") == 0) {
        bit = 4U; dst = cfg->sqlite_path; cap = sizeof(cfg->sqlite_path);
    } else if (strcmp(k, "secrets_file") == 0) {
        bit = 8U; dst = cfg->secrets_file; cap = sizeof(cfg->secrets_file);
    } else {
        ic->ignored++;
        return;
    }
    if ((ic->seen & bit) || !*v) { ic->invalid = true; return; }
    for (const unsigned char *p = (const unsigned char *)v; *p; p++) {
        if (*p < 0x20U || *p == 0x7fU) { ic->invalid = true; return; }
    }
    ic->seen |= bit;
    if (dst != NULL) {
        if (strlen(v) >= cap) ic->invalid = true;
        else culse_strlcpy(dst, cap, v);
    } else {
        unsigned long pv = strtoul(v, NULL, 10);
        if (strlen(v) > 5U || v[strspn(v, "0123456789")] || pv == 0UL || pv > 65535UL) ic->invalid = true;
        else cfg->listen_port = (uint16_t)pv;
    }
}

culse_err_t culse_config_load(const char *path, culse_config_t *cfg, size_t *out_ignored) {
    if (out_ignored != NULL) *out_ignored = 0U;
    if (path == NULL || cfg == NULL) return CULSE_ERR_INVAL;
    culse_config_init_defaults(cfg);
    install_ctx_t ic = { .cfg = cfg, .ignored = 0U };
    culse_err_t err = ini_walk(path, install_kv, &ic);
    if (ic.invalid && err == CULSE_OK) err = CULSE_ERR_PROTO;
    if (err != CULSE_OK) culse_config_init_defaults(cfg);
    if (out_ignored != NULL) *out_ignored = ic.ignored;
    return err;
}
