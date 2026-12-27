#ifndef CULSE_AUTH_H
#define CULSE_AUTH_H

#include "culse/common.h"
#include "culse/config.h"
#include "culse/crypto.h"

#define CULSE_MAX_SESSIONS   32U
#define CULSE_MAX_RATELIMIT  64U
#define CULSE_SID_HEX_LEN    64U
#define CULSE_SESSION_TTL    86400LL
#define CULSE_ADMIN_USER_MAX 32U
#define CULSE_ADMIN_USER_DEFAULT "admin"
#define CULSE_ENROLL_TTL_MS 600000U
#define CULSE_ENROLL_PREFIX "culse_join_"

typedef struct {
    uint64_t issued_ms;
    uint8_t digest[CULSE_HASH_BYTES];
    char ref[17]; /* Non-secret handle for cancelling exactly the displayed grant. */
} culse_enrollment_t;

typedef struct {
    char    node_id[32];
    uint8_t token_hash[CULSE_HASH_BYTES];
    culse_enrollment_t enrollment; /* Volatile. Never saved to secrets, SQLite or backups. */
} culse_node_secret_t;

typedef struct {
    bool     active;
    uint8_t  sid[32];
    uint64_t expires_at_ms;
    uint64_t verified_ms;
    int64_t  created_at;
    int64_t  last_seen;
    uint32_t ref; /* Public handle for the sessions UI, unrelated to the bearer secret. */
    char     device[40];
} culse_session_t;

typedef enum {
    CULSE_RL_EMPTY  = 0,
    CULSE_RL_WINDOW = 1,
    CULSE_RL_LOCKED = 2
} culse_rl_state_t;

typedef struct {
    culse_rl_state_t state;
    char             ip[64];
    uint64_t         window_start_ms;
    uint32_t         fails;
    uint64_t         locked_until_ms;
} culse_ratelimit_t;

#define CULSE_RECOVERY_COUNT 6U

typedef struct {
    bool     enabled;
    uint8_t  key[20];
    uint64_t last_step;
    uint8_t  recovery[CULSE_RECOVERY_COUNT][CULSE_HASH_BYTES];
} culse_factor_t;

typedef struct {
    culse_factor_t factor;
    uint8_t session[32];
    uint64_t started_ms;
} culse_pending_factor_t;

typedef struct {
    char                secrets_path[256];
    char                admin_user[CULSE_ADMIN_USER_MAX + 1U];
    char                admin_pw_hash[CULSE_PWHASH_MAX_LEN];
    culse_factor_t      factor;
    culse_pending_factor_t pending;
    unsigned            factor_fails;
    uint64_t            factor_at_ms;
    char                telegram_bot_token[128];
    char                webhook_secret[128];
    /* Bind each secret to its exact recipient, even across interrupted settings changes. */
    char                telegram_recipient[64];
    char                webhook_recipient[256];
    bool                recipients_bound;
    /*
     * The verification table for agents. Its home is the nodes table (one row holds a node and
     * the hash of its token); this copy is filled from there at start and kept in step with it.
     */
    size_t              node_secret_count;
    culse_node_secret_t node_secrets[CULSE_MAX_NODES];
    /*
     * True while the secrets file still carries `node_token.<id>` lines written by a hub that
     * kept them there. The hub moves them into the nodes table at start, clears this and rewrites
     * the file without them; until that has worked, culse_auth_save keeps writing them back.
     */
    bool                node_tokens_in_file;

    culse_session_t     sessions[CULSE_MAX_SESSIONS];
    uint32_t            next_session_ref;
    culse_ratelimit_t   ratelimits[CULSE_MAX_RATELIMIT];
    /* Guesses left (x1000) for clients the full table cannot hold; see auth.c */
    int64_t             overflow_milli;
    uint64_t            overflow_at_ms;
    /* Argon2 time left (us) before verifications are refused; see auth.c */
    int64_t             kdf_budget_us;
    uint64_t            kdf_at_ms;
    /* Verifications run so far; the hub watches it to keep to one per event-loop tick */
    uint64_t            kdf_runs;

    uint32_t            argon2_mem_kib;
    uint32_t            argon2_passes;
} culse_auth_t;

void culse_auth_init(culse_auth_t *auth, const char *secrets_path);
culse_err_t culse_auth_load_or_bootstrap(culse_auth_t *auth, const char *initial_pw_opt,
                                         char *out_generated_pw, size_t gen_cap);
culse_err_t culse_auth_save(const culse_auth_t *auth);

/* Admin credentials & session management (with per-IP brute-force rate limit) */
/* 1-32 characters of [A-Za-z0-9_.-]. */
bool culse_auth_username_valid(const char *username);
culse_err_t culse_auth_set_username(culse_auth_t *auth, const char *username);
culse_err_t culse_auth_set_password(culse_auth_t *auth, const char *new_pw);
/*
 * A wrong username and a wrong password are indistinguishable: both return CULSE_ERR_AUTH, both
 * count toward the rate limit, and the Argon2 verification runs either way. CULSE_ERR_LIMIT, with
 * no verification run, while the client is locked out, while the limiter table is full and the
 * shared overflow allowance is used up, or while the global Argon2 time budget is spent.
 */
culse_err_t culse_auth_login_code(culse_auth_t *auth, const char *client_ip, const char *username,
                                  const char *password, const char *code,
                                  char out_sid[CULSE_SID_HEX_LEN + 1U], bool *needs_code);
culse_err_t culse_auth_login(culse_auth_t *auth, const char *client_ip, const char *username,
                             const char *password, char out_sid[CULSE_SID_HEX_LEN + 1U]);
/*
 * Checks the admin password alone (a signed-in admin confirming a credential change). Same Argon2
 * verification and the same per-client rate limit as a login: CULSE_OK, CULSE_ERR_AUTH for a wrong
 * or missing password, CULSE_ERR_LIMIT while the client is locked out.
 */
culse_err_t culse_auth_verify_password(culse_auth_t *auth, const char *client_ip, const char *password);
culse_session_t *culse_auth_session(culse_auth_t *auth, const char *sid);
bool culse_auth_recent(const culse_session_t *session, uint64_t now_ms);
bool culse_auth_verify_session(culse_auth_t *auth, const char *sid);
void culse_auth_logout(culse_auth_t *auth, const char *sid);
/* Revoke pending setup, open grants and sessions. NULL keeps no session. */
void culse_auth_credentials_changed(culse_auth_t *auth, const char *keep_sid);

/* Node bearer token management (BLAKE2b-256 + constant-time verify) */
/* A fresh token: the plaintext is shown to the admin once, only its hash is ever stored. */
culse_err_t culse_auth_new_node_token(char *out_plaintext_token, size_t out_cap,
                                      uint8_t out_hash[CULSE_HASH_BYTES]);
/*
 * The three below change the verification table in memory only; the caller writes the nodes
 * table, where the hashes are kept.
 */
/* Puts a node's hash into the table (replacing the one it had). */
culse_err_t culse_auth_set_node_token(culse_auth_t *auth, const char *node_id,
                                      const uint8_t hash[CULSE_HASH_BYTES]);
/* new + set in one step. */
culse_err_t culse_auth_issue_node_token(culse_auth_t *auth, const char *node_id,
                                        char *out_plaintext_token, size_t out_cap);
culse_err_t culse_auth_revoke_node_token(culse_auth_t *auth, const char *node_id);
bool culse_auth_verify_node_token(const culse_auth_t *auth, const char *bearer_token,
                                  char *out_node_id, size_t node_id_cap);

/* Serialized by the Hub loop. Issue never rotates the current node token.
 * Taking a grant consumes it even if a subsequent token write or response fails. */
uint64_t culse_enroll_now_ms(void);
culse_err_t culse_auth_enroll_issue(culse_auth_t *auth, const char *id, uint64_t now_ms,
                                    char *code, size_t cap);
unsigned culse_auth_enroll_remaining(culse_auth_t *auth, const char *id, uint64_t now_ms,
                                     char ref[17]);
bool culse_auth_enroll_take(culse_auth_t *auth, const char *code, uint64_t now_ms, char id[32]);
bool culse_auth_enroll_cancel(culse_auth_t *auth, const char *id, const char *ref);
void culse_auth_enroll_clear(culse_auth_t *auth);

#endif /* CULSE_AUTH_H */
