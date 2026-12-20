#ifndef CULSE_ALERTS_H
#define CULSE_ALERTS_H

#include "culse/common.h"

typedef struct {
    char tg_bot_token[128];
    char tg_chat_id[64];
    char webhook_url[256];
    char webhook_secret[128];
} culse_alert_cfg_t;

/* Static URL policy. Actual resolved addresses are checked again when connecting. */
bool culse_webhook_allowed(const char *url);

/* A channel counts as configured with a bot token and a chat id (Telegram), or a URL (webhook) */
bool culse_alert_cfg_has_channel(const culse_alert_cfg_t *cfg);

/* Send one alert synchronously (returns CULSE_OK if at least one configured channel succeeded) */
culse_err_t culse_alert_send_sync(const culse_alert_cfg_t *cfg,
                                  const char *event_type,
                                  const char *node_id,
                                  const char *message);

/* Alerts waiting for delivery, the one being delivered included */
#define CULSE_ALERT_QUEUE_CAP 64U
#define CULSE_ALERT_MESSAGE_CAP 4096U

/*
 * Queues an alert for the delivery thread, so the epoll loop never waits on the network. A channel
 * with a transient failure is retried after 5 and 30 s. Returns false when the alert
 * was not taken (queue full): the caller keeps its "not yet alerted" state and offers it again later.
 * With no channel configured there is nothing to deliver and it returns true.
 */
bool culse_alert_dispatch_async(const culse_alert_cfg_t *cfg,
                                const char *event_type,
                                const char *node_id,
                                const char *message);

/* Shared receipt. A worker never borrows the hub or its SQLite connection. */
typedef struct culse_receipt culse_receipt_t;
typedef enum {
    CULSE_DELIVERY_WAITING, CULSE_DELIVERY_OK, CULSE_DELIVERY_RETRY, CULSE_DELIVERY_REJECTED
} culse_delivery_t;
culse_receipt_t *culse_alert_track(const culse_alert_cfg_t *cfg, const char *event,
                                    const char *node, const char *message);
culse_delivery_t culse_receipt_status(const culse_receipt_t *receipt);
void culse_receipt_retain(culse_receipt_t *receipt);
/* A completed channel is observable even while the other one is retrying.
 * An unaddressed channel stays WAITING. */
culse_delivery_t culse_receipt_result(const culse_receipt_t *receipt, int channel, int *http_code);
void culse_receipt_release(culse_receipt_t *receipt);

/*
 * A test message sent through every configured channel on a worker thread, with its outcome kept
 * for the back office. With both channels configured both must succeed; the error is the first
 * failure, Telegram being tried first. Error codes: telegram_http_<status> / webhook_http_<status>
 * for an answer outside 2xx, telegram_failed / webhook_failed when no answer came (connect, TLS,
 * timeout, a URL that cannot be used).
 */
typedef enum {
    CULSE_ALERT_TEST_IDLE = 0,
    CULSE_ALERT_TEST_RUNNING,
    CULSE_ALERT_TEST_OK,
    CULSE_ALERT_TEST_ERROR
} culse_alert_test_state_t;

typedef struct {
    culse_alert_test_state_t state;
    int                      http_code[2]; /* -1: not attempted, 0: no response */
    char                     error[32]; /* empty unless state is ERROR */
} culse_alert_test_status_t;

typedef struct culse_alert_test culse_alert_test_t;

const char *culse_alert_test_state_str(culse_alert_test_state_t st);
/* Starts the worker with a copy of cfg; CULSE_ERR_INVAL when no channel is configured in it. */
culse_err_t culse_alert_test_start(const culse_alert_cfg_t *cfg, culse_alert_test_t **out);
void culse_alert_test_status(culse_alert_test_t *t, culse_alert_test_status_t *out);
/* Drops the caller's reference; a worker still sending finishes and frees it. Never blocks. */
void culse_alert_test_release(culse_alert_test_t *t);

/* Where the Telegram Bot API is reached; NULL restores https://api.telegram.org. For tests. */
void culse_alert_set_telegram_api(const char *base_url);

#endif /* CULSE_ALERTS_H */
