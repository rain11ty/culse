#ifndef CULSE_CONFIG_H
#define CULSE_CONFIG_H

#include "culse/common.h"
#include "culse/version.h"

#define CULSE_MAX_NODES 256U
#define CULSE_MAX_TARGETS 32U /* site library; wire and per-node cap stays eight */
#define CULSE_MAX_TAGS 6U
#define CULSE_OVERRIDE_COUNT 6U
#define CULSE_RENEW_LIMIT 5U

typedef enum {
    CULSE_THEME_AUTO  = 0, /* follow the visitor's OS colour scheme */
    CULSE_THEME_LIGHT = 1,
    CULSE_THEME_DARK  = 2
} culse_theme_t;

/* Display order on the board: higher first. Out-of-range values are clamped. */
#define CULSE_PRIORITY_MIN (-9999)
#define CULSE_PRIORITY_MAX 9999

typedef enum {
    CULSE_BILL_BOTH     = 0, /* rx + tx */
    CULSE_BILL_OUTBOUND = 1, /* tx only */
    CULSE_BILL_MAX      = 2, /* max(rx, tx) */
    CULSE_BILL_INBOUND  = 3  /* rx only */
} culse_billing_mode_t;

typedef enum {
    CULSE_CYCLE_MONTH    = 0,
    CULSE_CYCLE_QUARTER  = 1,
    CULSE_CYCLE_HALFYEAR = 2,
    CULSE_CYCLE_YEAR     = 3,
    CULSE_CYCLE_2YEAR    = 4,
    CULSE_CYCLE_3YEAR    = 5,
    CULSE_CYCLE_ONCE     = 6  /* one-off purchase, never renews */
} culse_bill_cycle_t;

typedef struct {
    uint16_t id;
    char     name[48];
    char     host[128];
    uint16_t port;
    uint16_t interval_sec;
    bool     enabled;
    bool     icmp;
    bool     only;       /* whitelist, otherwise all except the per-node exceptions */
    uint8_t  carrier;    /* 0 custom, 1 telecom, 2 unicom, 3 mobile */
} culse_ping_cfg_t;

typedef enum {
    CULSE_ACCESS_ACTIVE = 0,
    CULSE_ACCESS_PAUSED = 1,   /* token revoked; the retained history still belongs to this node */
    CULSE_ACCESS_WAITING = 2,  /* new credential issued, awaiting a metric after HELLO */
    CULSE_ACCESS_ARCHIVED = 3  /* paused, admin history only; explicitly restore before issuing credentials */
} culse_access_state_t;

typedef struct {
    char                 id[32];
    char                 name[64];
    int32_t              priority;        /* CULSE_PRIORITY_MIN..MAX, default 0 */
    bool                 hidden;
    /* Last answer of the local .mmdb for this node's address; never set by hand, empty until resolved */
    char                 region[8];       /* ISO 3166-1 alpha-2 */
    double               lat;
    double               lon;
    bool                 has_coords;
    culse_billing_mode_t billing_mode;
    uint64_t             traffic_quota_gb;
    bool                 quota_decimal; /* false: legacy GiB, true: GB */
    bool                 full_alert;
    uint8_t              reset_day;       /* 1..28 */
    double               price;           /* per bill_cycle, 0 => free / unset */
    char                 currency[4];     /* USD | CNY | EUR | GBP | JPY | CAD */
    culse_bill_cycle_t   bill_cycle;
    char                 expires_at[16];  /* YYYY-MM-DD */
    int64_t              mute_until;    /* fault notifications only, UTC seconds */
    int64_t              forecast_since;
    culse_access_state_t access_state;
    bool                 auto_renew;      /* roll expires_at forward by bill_cycle while the node is online */
    char                 public_remark[128];
    char                 private_remark[128];
    char                 group_name[65];
    char                 tags[6 * 49];    /* comma separated, max 12 Unicode characters each */
    bool                 public_labels;
    char                 interfaces[CULSE_IFACE_LIST_SIZE]; /* empty = auto */
    uint16_t             exceptions[CULSE_MAX_TARGETS]; /* IDs differing from default assignment */
    uint8_t              override_mask; /* a set bit with zero value explicitly disables a rule */
    uint32_t             overrides[CULSE_OVERRIDE_COUNT];
} culse_node_cfg_t;

typedef struct {
    uint8_t  cpu_warn_pct;       /* 0 disables a resource threshold */
    uint8_t  ram_warn_pct;
    uint8_t  disk_warn_pct;
    uint32_t rx_warn_mbps;       /* 0..1000000, 1 Mbps = 125000 bytes/sec */
    uint32_t tx_warn_mbps;
    uint32_t daily_warn_gib;     /* 0 disables the daily traffic alert, max 1000000 GiB */
    uint32_t resource_hold_sec;  /* 1..86400 */
    bool     report_daily;
    bool     report_weekly;
    bool     report_monthly;
    uint8_t  report_hour;        /* 0..23 in the configured fixed UTC offset */
    int8_t   report_utc_offset;  /* -12..14 hours */
    bool     network_enabled;
    uint8_t  network_count;
    uint16_t network_ms;       /* 0 = timeouts only */
    uint8_t  network_mask;     /* one bit per carrier */
    bool     renewal_custom;   /* false = continue to honor legacy single-day setting */
    uint8_t  renewal_hour;
    uint8_t  renewal_count;
    uint16_t renewal_days[CULSE_RENEW_LIMIT];
} culse_notify_rules_t;

/* Validate before narrowing, for both API requests and persisted settings. */
bool culse_notify_rule_set(culse_notify_rules_t *rules, const char *key, int64_t value);

/*
 * Only the first four fields come from culse.ini (install-time, read once at start, never written
 * back). Everything below them lives in SQLite and is edited from the back office.
 */
typedef struct {
    /* culse.ini [hub] */
    char               listen_addr[64];
    uint16_t           listen_port;
    char               sqlite_path[256];
    char               secrets_file[256];

    /* settings table */
    char               site_title[64];
    culse_theme_t      theme;
    bool               globe_default_open;
    char               mmdb_url[512];     /* direct link the admin last downloaded the .mmdb from */
    uint32_t           offline_grace_sec;
    uint8_t            traffic_warn_pct;
    uint16_t           expiry_warn_days;
    culse_notify_rules_t rules;
    char               telegram_chat_id[64];
    char               webhook_url[256];

    /* ping_targets table */
    size_t             ping_count;
    culse_ping_cfg_t   pings[CULSE_MAX_TARGETS];

    /* nodes table */
    size_t             node_count;
    culse_node_cfg_t   nodes[CULSE_MAX_NODES];
} culse_config_t;

extern const char *const culse_override_keys[CULSE_OVERRIDE_COUNT];
void culse_effective_rules(const culse_notify_rules_t *base, const culse_node_cfg_t *n,
                           culse_notify_rules_t *out);
bool culse_ping_assigned(const culse_node_cfg_t *n, const culse_ping_cfg_t *p);
bool culse_ping_assignment(culse_node_cfg_t *n, const culse_ping_cfg_t *p, bool assigned);
void culse_config_init_defaults(culse_config_t *cfg);
/* Zeroes a node and gives it the defaults of a freshly added one (name = id, USD, monthly, renewing). */
void culse_node_cfg_init(culse_node_cfg_t *node, const char *id);
/*
 * Defaults, then the four install-time keys of [hub]. Every other key or section is skipped and
 * only counted in *out_ignored (may be NULL): nothing that lives in the database can be set here.
 */
culse_err_t culse_config_load(const char *path, culse_config_t *cfg, size_t *out_ignored);

const char *culse_theme_to_str(culse_theme_t t);
/* Legacy dark names (green/cyan/amber) map to DARK; unknown or NULL fall back to AUTO. */
culse_theme_t culse_theme_from_str(const char *s);
const char *culse_billing_mode_to_str(culse_billing_mode_t m);
/* Unknown or NULL fall back to BOTH. */
culse_billing_mode_t culse_billing_mode_from_str(const char *s);
const char *culse_bill_cycle_to_str(culse_bill_cycle_t c);
/* Unknown or NULL fall back to MONTH. */
culse_bill_cycle_t culse_bill_cycle_from_str(const char *s);
/* Copies a supported ISO 4217 code into dst; anything else becomes "USD". */
void culse_currency_normalize(char dst[4], const char *src);
int32_t culse_priority_clamp(int64_t v);

/* Length of one payment period in months; 0 for a one-off purchase. */
unsigned culse_bill_cycle_months(culse_bill_cycle_t c);
/*
 * Renewal date for a lapsed node. When expires_at (YYYY-MM-DD) is strictly before today and the
 * cycle renews, writes the first date expires_at + k * cycle (k >= 1) that is not before today and
 * returns true. Every candidate is derived from the original date, so a month-end day is clamped
 * per month instead of drifting. Returns false (out untouched) when nothing is due or input is bad.
 */
bool culse_bill_next_expiry(const char *expires_at, culse_bill_cycle_t cycle,
                            const char *today, char out[11]);
/* Whole calendar days from `today` to `expires_at` (both YYYY-MM-DD; negative if already past). */
bool culse_ymd_days_until(const char *expires_at, const char *today, int *out_days);

#endif /* CULSE_CONFIG_H */
