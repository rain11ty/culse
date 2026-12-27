#include "culse/auth.h"
#include "culse/mfa.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define CULSE_RL_WINDOW_MS  60000ULL
#define CULSE_RL_LOCKOUT_MS 900000ULL

/*
 * Guesses from clients the full limiter table cannot hold share one bucket: 8 at once, then one
 * more every 7.5 s. Rotating addresses therefore buys an attacker this much and nothing more.
 */
#define CULSE_RL_OVERFLOW_BURST    8LL
#define CULSE_RL_OVERFLOW_EVERY_MS 7500ULL

/*
 * Argon2 runs on the event loop. All verifications together may spend 2 s in a burst and then a
 * quarter of the time that passes (250 ms per second); beyond that a login is refused at once
 * (429) instead of queueing behind the hashes.
 */
#define CULSE_KDF_BUDGET_MAX_US    2000000LL
#define CULSE_KDF_REFILL_US_PER_MS 250LL

void culse_auth_init(culse_auth_t *auth, const char *secrets_path) {
    if (auth == NULL) return;
    memset(auth, 0, sizeof(*auth));
    culse_strlcpy_clean(auth->secrets_path, sizeof(auth->secrets_path),
                        (secrets_path && secrets_path[0]) ? secrets_path : "/etc/culse/secrets.ini");
    culse_strlcpy_clean(auth->admin_user, sizeof(auth->admin_user), CULSE_ADMIN_USER_DEFAULT);
    /* Default 16 MiB, 3 passes — safe on 128–256MB VPS while remaining memory-hard */
    auth->argon2_mem_kib = 16384U;
    auth->argon2_passes = 3U;
    auth->overflow_milli = CULSE_RL_OVERFLOW_BURST * 1000LL;
    auth->overflow_at_ms = culse_now_mono_ms();
    auth->kdf_budget_us = CULSE_KDF_BUDGET_MAX_US;
    auth->kdf_at_ms = culse_now_mono_ms();
}

static uint64_t mono_us(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0ULL;
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000L);
}

/* Takes one guess from the shared overflow bucket; false when it is empty. */
static bool overflow_take(culse_auth_t *auth, uint64_t now_ms) {
    int64_t max = CULSE_RL_OVERFLOW_BURST * 1000LL;
    uint64_t elapsed = (now_ms > auth->overflow_at_ms) ? now_ms - auth->overflow_at_ms : 0ULL;
    if (elapsed >= CULSE_RL_OVERFLOW_EVERY_MS * (uint64_t)CULSE_RL_OVERFLOW_BURST) {
        auth->overflow_milli = max;
        auth->overflow_at_ms = now_ms;
    } else {
        int64_t add = (int64_t)(elapsed * 1000ULL / CULSE_RL_OVERFLOW_EVERY_MS);
        if (add > 0) { /* frequent calls must not reset the clock before anything accrued */
            auth->overflow_milli += add;
            if (auth->overflow_milli > max) auth->overflow_milli = max;
            auth->overflow_at_ms = now_ms;
        }
    }
    if (auth->overflow_milli < 1000LL) return false;
    auth->overflow_milli -= 1000LL;
    return true;
}

/* True while the Argon2 time budget has anything left. */
static bool kdf_admit(culse_auth_t *auth, uint64_t now_ms) {
    if (now_ms > auth->kdf_at_ms) {
        uint64_t elapsed = now_ms - auth->kdf_at_ms;
        uint64_t add = (elapsed > (uint64_t)(CULSE_KDF_BUDGET_MAX_US / CULSE_KDF_REFILL_US_PER_MS))
            ? (uint64_t)CULSE_KDF_BUDGET_MAX_US : elapsed * (uint64_t)CULSE_KDF_REFILL_US_PER_MS;
        auth->kdf_budget_us += (int64_t)add;
        if (auth->kdf_budget_us > CULSE_KDF_BUDGET_MAX_US) auth->kdf_budget_us = CULSE_KDF_BUDGET_MAX_US;
        auth->kdf_at_ms = now_ms;
    }
    return auth->kdf_budget_us > 0LL;
}

/* Charges the time one verification took, measured from t0_us. */
static void kdf_charge(culse_auth_t *auth, uint64_t t0_us) {
    uint64_t dt = mono_us() - t0_us;
    if (dt == 0ULL) dt = 1ULL;
    if (dt > (uint64_t)CULSE_KDF_BUDGET_MAX_US) dt = (uint64_t)CULSE_KDF_BUDGET_MAX_US;
    auth->kdf_budget_us -= (int64_t)dt;
    auth->kdf_runs++;
}

static culse_err_t set_node_hash(culse_auth_t *auth, const char *node_id,
                                 const uint8_t hash[CULSE_HASH_BYTES]) {
    for (size_t i = 0; i < auth->node_secret_count; i++) {
        if (strcmp(auth->node_secrets[i].node_id, node_id) == 0) {
            culse_wipe(&auth->node_secrets[i].enrollment, sizeof(culse_enrollment_t));
            memcpy(auth->node_secrets[i].token_hash, hash, CULSE_HASH_BYTES);
            return CULSE_OK;
        }
    }
    if (auth->node_secret_count >= CULSE_MAX_NODES) return CULSE_ERR_LIMIT;
    culse_node_secret_t *ns = &auth->node_secrets[auth->node_secret_count++];
    memset(ns, 0, sizeof(*ns));
    culse_strlcpy_clean(ns->node_id, sizeof(ns->node_id), node_id);
    memcpy(ns->token_hash, hash, CULSE_HASH_BYTES);
    return CULSE_OK;
}

culse_err_t culse_auth_save(const culse_auth_t *auth) {
    if (auth == NULL || auth->secrets_path[0] == '\0') return CULSE_ERR_INVAL;

    char tmp[320];
    int n = snprintf(tmp, sizeof(tmp), "%s.tmp.XXXXXX", auth->secrets_path);
    if (n < 0 || (size_t)n >= sizeof(tmp)) return CULSE_ERR_LIMIT;

    int fd = mkostemp(tmp, O_CLOEXEC);
    if (fd < 0) return CULSE_ERR_IO;
    if (fchmod(fd, 0600) != 0) {
        close(fd);
        (void)unlink(tmp);
        return CULSE_ERR_IO;
    }

    FILE *fp = fdopen(fd, "w");
    if (fp == NULL) {
        close(fd);
        (void)unlink(tmp);
        return CULSE_ERR_IO;
    }

    fprintf(fp, "# culse secrets (chmod 0600; never expose)\n");
    fprintf(fp, "admin_user = %s\n", auth->admin_user);
    /* Old binaries must not silently fall back to password-only login on downgrade. */
    fprintf(fp, "admin_password_hash = %s%s\n", auth->factor.enabled ? "mfa1:" : "", auth->admin_pw_hash);
    if (auth->factor.enabled) {
        char record[CULSE_MFA_RECORD_SIZE + 1];
        culse_mfa_encode(&auth->factor, record);
        fprintf(fp, "admin_mfa = %s\n", record);
        culse_wipe(record, sizeof(record));
    }
    fprintf(fp, "telegram_bot_token = %s\n", auth->telegram_bot_token);
    fprintf(fp, "webhook_secret = %s\n", auth->webhook_secret);
    if (auth->recipients_bound) {
        fprintf(fp, "telegram_recipient = %s\n", auth->telegram_recipient);
        fprintf(fp, "webhook_recipient = %s\n", auth->webhook_recipient);
    }

    /* Node token hashes live in the nodes table; see node_tokens_in_file for the one exception */
    if (auth->node_tokens_in_file) {
        char hex[CULSE_HASH_BYTES * 2U + 1U];
        for (size_t i = 0; i < auth->node_secret_count; i++) {
            (void)culse_hex_encode(auth->node_secrets[i].token_hash, CULSE_HASH_BYTES, hex, sizeof(hex));
            fprintf(fp, "node_token.%s = %s\n", auth->node_secrets[i].node_id, hex);
        }
    }

    bool ok = !ferror(fp) && (fflush(fp) == 0) && (fsync(fileno(fp)) == 0);
    if (fclose(fp) != 0) ok = false;
    if (!ok || rename(tmp, auth->secrets_path) != 0) {
        (void)unlink(tmp);
        return CULSE_ERR_IO;
    }
    /* A rename has committed. A directory sync failure cannot safely undo it. */
    char *sep = strrchr(tmp, '/');
    if (sep) sep[sep == tmp ? 1 : 0] = '\0';
    int parent = open(sep ? tmp : ".", O_DIRECTORY | O_CLOEXEC | O_RDONLY);
    if (parent < 0 || fsync(parent) != 0) CULSE_LOGW("auth", "credential directory sync failed");
    if (parent >= 0) close(parent);
    return CULSE_OK;
}

static bool read_secret_field(char *dst, size_t cap, const char *v) {
    if (strlen(v) >= cap) return false;
    for (const unsigned char *p = (const unsigned char *)v; *p; p++) {
        if (*p < ' ' || *p == 0x7f) return false;
    }
    culse_strlcpy(dst, cap, v);
    return true;
}

culse_err_t culse_auth_load_or_bootstrap(culse_auth_t *auth, const char *initial_pw_opt,
                                         char *out_generated_pw, size_t gen_cap) {
    if (out_generated_pw && gen_cap > 0U) culse_wipe(out_generated_pw, gen_cap);
    if (auth == NULL) return CULSE_ERR_INVAL;

    int fd = open(auth->secrets_path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd >= 0) {
        struct stat sb;
        if (fstat(fd, &sb) != 0 || !S_ISREG(sb.st_mode) || (sb.st_mode & 0077U) != 0U) {
            close(fd);
            CULSE_LOGE("auth", "credentials must be a private regular file (mode 0600)");
            return CULSE_ERR_IO;
        }
        FILE *fp = fdopen(fd, "r");
        if (!fp) { close(fd); return CULSE_ERR_IO; }
        char line[512];
        bool tg_bound = false, wh_bound = false;
        bool protected_hash = false, hash_seen = false;
        for (;;) {
            size_t n = 0;
            int ch;
            while ((ch = fgetc(fp)) != EOF && ch != '\n') {
                if (ch == 0 || n >= sizeof(line) - 1U) goto malformed;
                line[n++] = (char)ch;
            }
            if (ch == EOF && n == 0U) break;
            line[n] = '\0';
            char *s = culse_trim_inplace(line);
            if (*s == '\0' || *s == '#' || *s == ';') continue;
            char *eq = strchr(s, '=');
            if (eq == NULL || eq == s) goto malformed;
            *eq = '\0';
            char *k = culse_trim_inplace(s);
            char *v = culse_trim_inplace(eq + 1);
            if (strcmp(k, "admin_user") == 0) {
                if (culse_auth_username_valid(v)) {
                    culse_strlcpy_clean(auth->admin_user, sizeof(auth->admin_user), v);
                } else {
                    CULSE_LOGW("auth", "ignoring invalid admin_user in %s", auth->secrets_path);
                }
            } else if (strcmp(k, "admin_password_hash") == 0) {
                if (hash_seen) goto malformed;
                hash_seen = true;
                protected_hash = strncmp(v, "mfa1:", 5) == 0;
                if (protected_hash) v += 5;
                if (!read_secret_field(auth->admin_pw_hash, sizeof(auth->admin_pw_hash), v)) goto malformed;
            } else if (strcmp(k, "admin_mfa") == 0) {
                if (auth->factor.enabled || !culse_mfa_decode(&auth->factor, v)) goto malformed;
            } else if (strcmp(k, "telegram_bot_token") == 0) {
                if (!read_secret_field(auth->telegram_bot_token, sizeof(auth->telegram_bot_token), v)) goto malformed;
            } else if (strcmp(k, "webhook_secret") == 0) {
                if (!read_secret_field(auth->webhook_secret, sizeof(auth->webhook_secret), v)) goto malformed;
            } else if (strcmp(k, "telegram_recipient") == 0) {
                if (!read_secret_field(auth->telegram_recipient, sizeof(auth->telegram_recipient), v)) goto malformed;
                tg_bound = true;
            } else if (strcmp(k, "webhook_recipient") == 0) {
                if (!read_secret_field(auth->webhook_recipient, sizeof(auth->webhook_recipient), v)) goto malformed;
                wh_bound = true;
            } else if (strncmp(k, "node_token.", 11U) == 0 && k[11] != '\0') {
                uint8_t h[CULSE_HASH_BYTES];
                size_t dlen = 0;
                if (culse_hex_decode(v, strlen(v), h, sizeof(h), &dlen) == CULSE_OK &&
                    dlen == CULSE_HASH_BYTES) {
                    (void)set_node_hash(auth, k + 11U, h);
                    auth->node_tokens_in_file = true;
                }
            }
        }
        culse_wipe(line, sizeof(line));
        if (ferror(fp)) { fclose(fp); return CULSE_ERR_IO; }
        if (fclose(fp) != 0) return CULSE_ERR_IO;
        if (protected_hash != auth->factor.enabled || tg_bound != wh_bound || !auth->admin_pw_hash[0]) return CULSE_ERR_PROTO;
        auth->recipients_bound = tg_bound;
        return CULSE_OK;
malformed:
        culse_wipe(line, sizeof(line));
        fclose(fp);
        return CULSE_ERR_PROTO;
    }
    if (errno != ENOENT) return CULSE_ERR_IO;

    char pw_buf[64];
    if (initial_pw_opt != NULL && initial_pw_opt[0] != '\0') {
        if (strlen(initial_pw_opt) >= sizeof(pw_buf) || strpbrk(initial_pw_opt, "\r\n")) return CULSE_ERR_INVAL;
        culse_strlcpy_clean(pw_buf, sizeof(pw_buf), initial_pw_opt);
    } else {
        uint8_t rnd[12];
        culse_err_t err = culse_random_bytes(rnd, sizeof(rnd));
        if (err != CULSE_OK) return err;
        (void)culse_hex_encode(rnd, sizeof(rnd), pw_buf, sizeof(pw_buf));
        culse_wipe(rnd, sizeof(rnd));
    }

    culse_err_t err = culse_auth_set_password(auth, pw_buf);
    if (err == CULSE_OK && (!initial_pw_opt || !*initial_pw_opt) && out_generated_pw && gen_cap > 0U)
        culse_strlcpy_clean(out_generated_pw, gen_cap, pw_buf);
    culse_wipe(pw_buf, sizeof(pw_buf));
    return err;
}

bool culse_auth_username_valid(const char *username) {
    if (username == NULL || username[0] == '\0') return false;
    size_t n = 0;
    for (; username[n] != '\0'; n++) {
        unsigned char ch = (unsigned char)username[n];
        if (n >= CULSE_ADMIN_USER_MAX) return false;
        if (!isalnum(ch) && ch != '_' && ch != '.' && ch != '-') return false;
    }
    return true;
}

void culse_auth_credentials_changed(culse_auth_t *auth, const char *keep_sid) {
    uint8_t current[32] = {0};
    size_t n = 0;
    bool keep = keep_sid && strlen(keep_sid) == CULSE_SID_HEX_LEN &&
        culse_hex_decode(keep_sid, CULSE_SID_HEX_LEN, current, sizeof(current), &n) == CULSE_OK &&
        n == sizeof(current);
    for (size_t i = 0; i < CULSE_MAX_SESSIONS; ++i) {
        culse_session_t *session = &auth->sessions[i];
        if (!keep || !culse_consttime_eq32(current, session->sid))
            culse_wipe(session, sizeof(*session));
    }
    culse_wipe(current, sizeof(current));
    culse_wipe(&auth->pending, sizeof(auth->pending));
    culse_auth_enroll_clear(auth);
}

culse_err_t culse_auth_set_username(culse_auth_t *auth, const char *username) {
    if (auth == NULL || !culse_auth_username_valid(username)) return CULSE_ERR_INVAL;
    char prev[sizeof(auth->admin_user)];
    memcpy(prev, auth->admin_user, sizeof(prev));
    culse_strlcpy_clean(auth->admin_user, sizeof(auth->admin_user), username);
    culse_err_t err = culse_auth_save(auth);
    if (err != CULSE_OK) memcpy(auth->admin_user, prev, sizeof(prev));
    else if (strcmp(prev, auth->admin_user) != 0) culse_auth_credentials_changed(auth, NULL);
    return err;
}

/*
 * Zero-pads a username into the fixed 32-byte block that culse_consttime_eq32 compares. Returns
 * false for input that cannot be a username at all (empty or longer than the block).
 */
static bool pad_username(uint8_t out[32], const char *username) {
    memset(out, 0, 32U);
    if (username == NULL) return false;
    size_t n = 0;
    while (n <= CULSE_ADMIN_USER_MAX && username[n] != '\0') n++;
    if (n == 0U || n > CULSE_ADMIN_USER_MAX) return false;
    memcpy(out, username, n);
    return true;
}

culse_err_t culse_auth_set_password(culse_auth_t *auth, const char *new_pw) {
    if (auth == NULL || new_pw == NULL || new_pw[0] == '\0') return CULSE_ERR_INVAL;

    char next_hash[CULSE_PWHASH_MAX_LEN];
    culse_err_t err = culse_password_hash(new_pw, strlen(new_pw),
                                          auth->argon2_mem_kib, auth->argon2_passes,
                                          next_hash, sizeof(next_hash));
    if (err != CULSE_OK) return err;

    char prev_hash[CULSE_PWHASH_MAX_LEN];
    memcpy(prev_hash, auth->admin_pw_hash, sizeof(prev_hash));
    memcpy(auth->admin_pw_hash, next_hash, sizeof(auth->admin_pw_hash));
    culse_wipe(next_hash, sizeof(next_hash));

    err = culse_auth_save(auth);
    if (err != CULSE_OK) {
        memcpy(auth->admin_pw_hash, prev_hash, sizeof(auth->admin_pw_hash));
        culse_wipe(prev_hash, sizeof(prev_hash));
        return err;
    }

    culse_wipe(prev_hash, sizeof(prev_hash));
    /* Invalidate existing sessions only after the new hash is durably written */
    culse_auth_credentials_changed(auth, NULL);
    return CULSE_OK;
}

static void rl_advance(culse_ratelimit_t *rl, uint64_t now_ms) {
    if (rl->state == CULSE_RL_LOCKED) {
        if (now_ms >= rl->locked_until_ms) {
            rl->state = CULSE_RL_WINDOW;
            rl->fails = 0U;
            rl->window_start_ms = now_ms;
            rl->locked_until_ms = 0ULL;
        }
    } else if (rl->state == CULSE_RL_WINDOW) {
        if (now_ms >= rl->window_start_ms && (now_ms - rl->window_start_ms) >= CULSE_RL_WINDOW_MS) {
            rl->fails = 0U;
            rl->window_start_ms = now_ms;
        }
    }
}

/*
 * Finds a client's limiter entry or makes one. A new client may only take an empty entry or one
 * with nothing on it (no strikes in its window, no lockout): an entry that is counting or locked is
 * never given up for another key, so rotating addresses cannot wipe a lockout. NULL when every
 * entry is busy; the caller then charges the shared overflow bucket instead.
 */
static culse_ratelimit_t *find_or_alloc_rl(culse_auth_t *auth, const char *ip, uint64_t now_ms) {
    culse_ratelimit_t *free_slot = NULL;
    culse_ratelimit_t *oldest_idle = NULL;

    for (size_t i = 0; i < CULSE_MAX_RATELIMIT; i++) {
        culse_ratelimit_t *rl = &auth->ratelimits[i];
        rl_advance(rl, now_ms);
        if (rl->state != CULSE_RL_EMPTY && strcmp(rl->ip, ip) == 0) {
            return rl;
        }
        if (rl->state == CULSE_RL_EMPTY) {
            if (free_slot == NULL) free_slot = rl;
        } else if (rl->state == CULSE_RL_WINDOW && rl->fails == 0U) {
            if (oldest_idle == NULL || rl->window_start_ms < oldest_idle->window_start_ms) {
                oldest_idle = rl;
            }
        }
    }

    culse_ratelimit_t *victim = free_slot ? free_slot : oldest_idle;
    if (victim == NULL) return NULL;
    memset(victim, 0, sizeof(*victim));
    victim->state = CULSE_RL_WINDOW;
    culse_strlcpy_clean(victim->ip, sizeof(victim->ip), ip);
    victim->window_start_ms = now_ms;
    return victim;
}

/*
 * Everything that must hold before an Argon2 verification may run: the client is not locked out
 * (or, when the table is full, the overflow bucket has a guess left) and the time budget is not
 * spent. *out_rl is the client's entry, NULL for an overflow guess.
 */
static culse_err_t admit_attempt(culse_auth_t *auth, const char *ip, uint64_t now_ms,
                                 culse_ratelimit_t **out_rl) {
    culse_ratelimit_t *rl = find_or_alloc_rl(auth, ip, now_ms);
    *out_rl = rl;
    if (rl != NULL && rl->state == CULSE_RL_LOCKED) return CULSE_ERR_LIMIT;
    if (!kdf_admit(auth, now_ms)) return CULSE_ERR_LIMIT;
    if (rl == NULL && !overflow_take(auth, now_ms)) return CULSE_ERR_LIMIT;
    return CULSE_OK;
}

static void strike(culse_ratelimit_t *rl, const char *ip, uint64_t now_ms, const char *what) {
    if (rl == NULL) return;
    rl->fails++;
    if (rl->fails >= 5U) {
        rl->state = CULSE_RL_LOCKED;
        rl->locked_until_ms = now_ms + CULSE_RL_LOCKOUT_MS;
        CULSE_LOGW("auth", "rate-limited %s from %s (15m lockout)", what, ip);
    }
}

culse_err_t culse_auth_login(culse_auth_t *auth, const char *client_ip, const char *username,
                             const char *password, char out_sid[CULSE_SID_HEX_LEN + 1U]) {
    return culse_auth_login_code(auth, client_ip, username, password, NULL, out_sid, NULL);
}

culse_err_t culse_auth_login_code(culse_auth_t *auth, const char *client_ip, const char *username,
                                  const char *password, const char *code,
                                  char out_sid[CULSE_SID_HEX_LEN + 1U], bool *needs_code) {
    if (needs_code) *needs_code = false;
    if (auth == NULL || username == NULL || password == NULL || out_sid == NULL) return CULSE_ERR_INVAL;
    out_sid[0] = '\0';

    uint64_t now_ms = culse_now_mono_ms();
    const char *ip = (client_ip && client_ip[0]) ? client_ip : "unknown";
    culse_ratelimit_t *rl = NULL;
    culse_err_t err = admit_attempt(auth, ip, now_ms, &rl);
    if (err != CULSE_OK) return err;

    size_t password_len = strnlen(password, CULSE_PASSWORD_MAX_BYTES + 1U);
    if (password_len > CULSE_PASSWORD_MAX_BYTES) {
        strike(rl, ip, now_ms, "login");
        return CULSE_ERR_AUTH;
    }
    /* Both checks always run, so a wrong username costs the same Argon2 pass as a wrong password. */
    uint8_t want[32], got[32];
    bool want_ok = pad_username(want, auth->admin_user);
    bool got_ok = pad_username(got, username);
    bool user_ok = culse_consttime_eq32(want, got);
    user_ok = user_ok && want_ok && got_ok;
    culse_wipe(want, sizeof(want));
    culse_wipe(got, sizeof(got));

    bool valid = false;
    uint64_t t0 = mono_us();
    err = culse_password_verify(password, password_len, auth->admin_pw_hash, &valid);
    kdf_charge(auth, t0);
    if (err != CULSE_OK) return err;
    if (!valid || !user_ok) {
        strike(rl, ip, now_ms, "login");
        return CULSE_ERR_AUTH;
    }
    if (auth->factor.enabled) {
        if (!code || !*code) {
            if (needs_code) *needs_code = true;
            return CULSE_ERR_AUTH;
        }
        err = culse_mfa_prove(auth, code, culse_now_utc_sec());
        if (err != CULSE_OK) {
            if (err == CULSE_ERR_AUTH) strike(rl, ip, now_ms, "login");
            return err;
        }
    }

    if (rl != NULL) {
        rl->state = CULSE_RL_WINDOW;
        rl->fails = 0U;
        rl->locked_until_ms = 0ULL;
        rl->window_start_ms = now_ms;
    }

    uint8_t raw[32];
    err = culse_random_bytes(raw, sizeof(raw));
    if (err != CULSE_OK) return err;
    (void)culse_hex_encode(raw, sizeof(raw), out_sid, CULSE_SID_HEX_LEN + 1U);

    /* Store raw 32-byte session ID in free or oldest slot */
    size_t slot = 0;
    uint64_t min_exp = auth->sessions[0].expires_at_ms;
    for (size_t i = 0; i < CULSE_MAX_SESSIONS; i++) {
        if (!auth->sessions[i].active || auth->sessions[i].expires_at_ms <= now_ms) {
            slot = i;
            break;
        }
        if (auth->sessions[i].expires_at_ms < min_exp) {
            min_exp = auth->sessions[i].expires_at_ms;
            slot = i;
        }
    }
    culse_session_t *s = &auth->sessions[slot];
    culse_wipe(s, sizeof(*s));
    s->verified_ms = now_ms;
    s->created_at = s->last_seen = culse_now_utc_sec();
    if (++auth->next_session_ref == 0) ++auth->next_session_ref;
    s->ref = auth->next_session_ref;
    auth->sessions[slot].active = true;
    memcpy(auth->sessions[slot].sid, raw, sizeof(auth->sessions[slot].sid));
    auth->sessions[slot].expires_at_ms = now_ms + (uint64_t)CULSE_SESSION_TTL * 1000ULL;
    culse_wipe(raw, sizeof(raw));
    return CULSE_OK;
}

culse_err_t culse_auth_verify_password(culse_auth_t *auth, const char *client_ip, const char *password) {
    if (auth == NULL) return CULSE_ERR_INVAL;
    /* Not sending one is not a guess: refused without a verification and without a strike */
    if (password == NULL || password[0] == '\0') return CULSE_ERR_AUTH;
    uint64_t now_ms = culse_now_mono_ms();
    const char *ip = (client_ip && client_ip[0]) ? client_ip : "unknown";
    culse_ratelimit_t *rl = NULL;
    culse_err_t err = admit_attempt(auth, ip, now_ms, &rl);
    if (err != CULSE_OK) return err;

    /* The same Argon2 verification as a login */
    bool valid = false;
    uint64_t t0 = mono_us();
    size_t len = strnlen(password, CULSE_PASSWORD_MAX_BYTES + 1U);
    if (len > CULSE_PASSWORD_MAX_BYTES) {
        strike(rl, ip, now_ms, "password check");
        return CULSE_ERR_AUTH;
    }
    err = culse_password_verify(password, len, auth->admin_pw_hash, &valid);
    kdf_charge(auth, t0);
    if (err != CULSE_OK) return err;
    if (!valid) {
        strike(rl, ip, now_ms, "password check");
        return CULSE_ERR_AUTH;
    }
    if (rl) rl->fails = 0U;
    return CULSE_OK;
}

culse_session_t *culse_auth_session(culse_auth_t *auth, const char *sid) {
    if (auth == NULL || sid == NULL || strlen(sid) != CULSE_SID_HEX_LEN) return NULL;
    uint64_t now_ms = culse_now_mono_ms();
    uint8_t cand[32];
    size_t dl = 0;
    if (culse_hex_decode(sid, CULSE_SID_HEX_LEN, cand, sizeof(cand), &dl) != CULSE_OK || dl != 32U) {
        return NULL;
    }
    culse_session_t *matched = NULL;
    for (size_t i = 0; i < CULSE_MAX_SESSIONS; i++) {
        bool live = auth->sessions[i].active && auth->sessions[i].expires_at_ms > now_ms;
        bool eq = culse_consttime_eq32(cand, auth->sessions[i].sid);
        if (live && eq) {
            matched = &auth->sessions[i];
        }
    }
    culse_wipe(cand, sizeof(cand));
    return matched;
}

bool culse_auth_verify_session(culse_auth_t *auth, const char *sid) {
    return culse_auth_session(auth, sid) != NULL;
}

bool culse_auth_recent(const culse_session_t *s, uint64_t now_ms) {
    return s && s->active && s->verified_ms && s->verified_ms <= now_ms &&
           now_ms < s->expires_at_ms && now_ms - s->verified_ms < 300000U;
}

void culse_auth_logout(culse_auth_t *auth, const char *sid) {
    if (auth && sid) culse_mfa_cancel(auth, sid);
    if (auth == NULL || sid == NULL || strlen(sid) != CULSE_SID_HEX_LEN) return;
    uint8_t cand[32];
    size_t dl = 0;
    if (culse_hex_decode(sid, CULSE_SID_HEX_LEN, cand, sizeof(cand), &dl) != CULSE_OK || dl != 32U) {
        return;
    }
    for (size_t i = 0; i < CULSE_MAX_SESSIONS; i++) {
        if (auth->sessions[i].active && culse_consttime_eq32(cand, auth->sessions[i].sid)) {
            culse_wipe(&auth->sessions[i], sizeof(auth->sessions[i]));
        }
    }
    culse_wipe(cand, sizeof(cand));
}

culse_err_t culse_auth_new_node_token(char *out_plaintext_token, size_t out_cap,
                                      uint8_t out_hash[CULSE_HASH_BYTES]) {
    if (out_plaintext_token == NULL || out_cap < 80U || out_hash == NULL) return CULSE_ERR_INVAL;
    uint8_t raw[CULSE_TOKEN_BYTES];
    char hex[CULSE_TOKEN_BYTES * 2U + 1U];
    culse_err_t err = culse_random_bytes(raw, sizeof(raw));
    if (err != CULSE_OK) return err;
    (void)culse_hex_encode(raw, sizeof(raw), hex, sizeof(hex));
    culse_wipe(raw, sizeof(raw));

    (void)snprintf(out_plaintext_token, out_cap, "culse_tk_%s", hex);
    culse_wipe(hex, sizeof(hex));
    culse_token_hash((const uint8_t *)out_plaintext_token, strlen(out_plaintext_token), out_hash);
    return CULSE_OK;
}

culse_err_t culse_auth_set_node_token(culse_auth_t *auth, const char *node_id,
                                      const uint8_t hash[CULSE_HASH_BYTES]) {
    if (auth == NULL || node_id == NULL || node_id[0] == '\0' || hash == NULL) return CULSE_ERR_INVAL;
    return set_node_hash(auth, node_id, hash);
}

culse_err_t culse_auth_issue_node_token(culse_auth_t *auth, const char *node_id,
                                        char *out_plaintext_token, size_t out_cap) {
    if (auth == NULL || node_id == NULL || node_id[0] == '\0') return CULSE_ERR_INVAL;
    uint8_t h[CULSE_HASH_BYTES];
    culse_err_t err = culse_auth_new_node_token(out_plaintext_token, out_cap, h);
    if (err == CULSE_OK) err = culse_auth_set_node_token(auth, node_id, h);
    culse_wipe(h, sizeof(h));
    return err;
}

culse_err_t culse_auth_revoke_node_token(culse_auth_t *auth, const char *node_id) {
    if (auth == NULL || node_id == NULL) return CULSE_ERR_INVAL;
    for (size_t i = 0; i < auth->node_secret_count; i++) {
        if (strcmp(auth->node_secrets[i].node_id, node_id) == 0) {
            if (i + 1U < auth->node_secret_count) {
                memmove(&auth->node_secrets[i], &auth->node_secrets[i + 1U],
                        (auth->node_secret_count - i - 1U) * sizeof(auth->node_secrets[0]));
            }
            auth->node_secret_count--;
            culse_wipe(&auth->node_secrets[auth->node_secret_count], sizeof(auth->node_secrets[0]));
            return CULSE_OK;
        }
    }
    return CULSE_OK;
}

bool culse_auth_verify_node_token(const culse_auth_t *auth, const char *bearer_token,
                                  char *out_node_id, size_t node_id_cap) {
    if (auth == NULL || bearer_token == NULL || bearer_token[0] == '\0') return false;
    uint8_t cand[CULSE_HASH_BYTES];
    culse_token_hash((const uint8_t *)bearer_token, strlen(bearer_token), cand);

    bool matched = false;
    for (size_t i = 0; i < auth->node_secret_count; i++) {
        if (culse_consttime_eq32(cand, auth->node_secrets[i].token_hash)) {
            if (out_node_id != NULL && node_id_cap > 0U) {
                culse_strlcpy_clean(out_node_id, node_id_cap, auth->node_secrets[i].node_id);
            }
            matched = true;
        }
    }
    culse_wipe(cand, sizeof(cand));
    return matched;
}

/* On Linux this clock advances through suspend and is immune to wall clock changes. */
uint64_t culse_enroll_now_ms(void) {
#ifdef CLOCK_BOOTTIME
    struct timespec t;
    if (clock_gettime(CLOCK_BOOTTIME, &t) != 0) return 0;
    return (uint64_t)t.tv_sec * 1000ULL + (uint64_t)t.tv_nsec / 1000000ULL;
#else
    return culse_now_mono_ms();
#endif
}

static culse_enrollment_t *grant_for(culse_auth_t *auth, const char *id) {
    if (!auth || !id) return NULL;
    for (size_t i = 0; i < auth->node_secret_count; ++i) {
        if (!strcmp(auth->node_secrets[i].node_id, id)) return &auth->node_secrets[i].enrollment;
    }
    return NULL;
}

static unsigned grant_left(culse_enrollment_t *grant, uint64_t now) {
    if (!grant || !grant->issued_ms) return 0;
    if (now < grant->issued_ms || now - grant->issued_ms >= CULSE_ENROLL_TTL_MS) {
        culse_wipe(grant, sizeof(*grant));
        return 0;
    }
    return CULSE_ENROLL_TTL_MS - (unsigned)(now - grant->issued_ms);
}

culse_err_t culse_auth_enroll_issue(culse_auth_t *auth, const char *id, uint64_t now_ms,
                                    char *code, size_t cap) {
    culse_enrollment_t *g = grant_for(auth, id);
    const size_t prefix = sizeof(CULSE_ENROLL_PREFIX) - 1U;
    if (!g || !code || !now_ms || cap < prefix + 2U * CULSE_TOKEN_BYTES + 1U) return CULSE_ERR_INVAL;

    uint8_t raw[CULSE_TOKEN_BYTES + 8U];
    culse_err_t err = culse_random_bytes(raw, sizeof(raw));
    if (err == CULSE_OK) {
        memcpy(code, CULSE_ENROLL_PREFIX, prefix);
        (void)culse_hex_encode(raw, CULSE_TOKEN_BYTES, code + prefix, cap - prefix);
        (void)culse_hex_encode(raw + CULSE_TOKEN_BYTES, 8U, g->ref, sizeof(g->ref));
        culse_token_hash((const uint8_t *)code, strlen(code), g->digest);
        g->issued_ms = now_ms;
    }
    culse_wipe(raw, sizeof(raw));
    return err;
}

unsigned culse_auth_enroll_remaining(culse_auth_t *auth, const char *id, uint64_t now_ms,
                                     char ref[17]) {
    culse_enrollment_t *g = grant_for(auth, id);
    unsigned left = grant_left(g, now_ms);
    if (ref) culse_strlcpy(ref, 17U, left ? g->ref : "");
    return left;
}

bool culse_auth_enroll_cancel(culse_auth_t *auth, const char *id, const char *ref) {
    culse_enrollment_t *g = grant_for(auth, id);
    if (!g || !g->issued_ms || !ref || strcmp(g->ref, ref)) return false;
    culse_wipe(g, sizeof(*g));
    return true;
}

void culse_auth_enroll_clear(culse_auth_t *auth) {
    for (size_t i = 0; i < auth->node_secret_count; ++i)
        culse_wipe(&auth->node_secrets[i].enrollment, sizeof(culse_enrollment_t));
}

/* Validate the public envelope independently of the secret digest match. */
static bool enrollment_format(const char *code, size_t len) {
    const size_t prefix = sizeof(CULSE_ENROLL_PREFIX) - 1U;
    return code && strnlen(code, len + 1U) == len &&
           strncmp(code, CULSE_ENROLL_PREFIX, prefix) == 0;
}

bool culse_auth_enroll_take(culse_auth_t *auth, const char *code, uint64_t now_ms, char id[32]) {
    const size_t len = sizeof(CULSE_ENROLL_PREFIX) - 1U + 2U * CULSE_TOKEN_BYTES;
    if (!auth || !id || !enrollment_format(code, len)) return false;
    uint8_t digest[CULSE_HASH_BYTES];
    culse_token_hash((const uint8_t *)code, len, digest);
    bool matched = false;
    for (size_t i = 0; i < auth->node_secret_count; ++i) {
        culse_node_secret_t *ns = &auth->node_secrets[i];
        if (grant_left(&ns->enrollment, now_ms) &&
            culse_consttime_eq32(ns->enrollment.digest, digest)) {
            culse_strlcpy(id, 32U, ns->node_id);
            culse_wipe(&ns->enrollment, sizeof(ns->enrollment));
            matched = true;
        }
    }
    culse_wipe(digest, sizeof(digest));
    return matched;
}
