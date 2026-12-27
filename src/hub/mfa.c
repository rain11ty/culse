#include "culse/mfa.h"

#include <stdlib.h>
#include <string.h>

#if CULSE_HAVE_MBEDTLS
#include <psa/crypto.h>
#endif

/* RFC 6238 with the widely supported authenticator defaults. The existing TLS provider
 * supplies HMAC. A build without it refuses to load protected credentials. */
uint64_t culse_mfa_match(const uint8_t key[20], const char *code, int64_t sec, uint64_t last_step) {
#if CULSE_HAVE_MBEDTLS
    if (!code || strlen(code) != 6 || sec < 30 || psa_crypto_init() != PSA_SUCCESS) return 0;
    psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
    psa_algorithm_t alg = PSA_ALG_HMAC(PSA_ALG_SHA_1);
    psa_set_key_type(&attr, PSA_KEY_TYPE_HMAC);
    psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_SIGN_MESSAGE);
    psa_set_key_algorithm(&attr, alg);
    mbedtls_svc_key_id_t id = MBEDTLS_SVC_KEY_ID_INIT;
    psa_status_t imported = psa_import_key(&attr, key, 20, &id);
    psa_reset_key_attributes(&attr);
    if (imported != PSA_SUCCESS) return 0;

    uint64_t step = (uint64_t)sec / 30U, matched = 0;
    uint8_t mac[20], input[32] = {0}, expected[32] = {0};
    memcpy(input, code, 6);
    for (uint64_t k = step - 1; k <= step + 1; ++k) {
        uint8_t counter[8];
        for (unsigned j = 0; j < 8; ++j) counter[7 - j] = (uint8_t)(k >> (8 * j));
        size_t size = 0;
        if (psa_mac_compute(id, alg, counter, sizeof(counter), mac, sizeof(mac), &size) != PSA_SUCCESS ||
            size != sizeof(mac)) { matched = 0; break; }
        unsigned pos = mac[19] & 15U;
        uint32_t value = (uint32_t)(mac[pos] & 127U) << 24 | (uint32_t)mac[pos+1] << 16 |
                         (uint32_t)mac[pos+2] << 8 | mac[pos+3];
        for (unsigned j = 0; j < 6; ++j) {
            expected[5-j] = (uint8_t)('0' + value % 10U);
            value /= 10U;
        }
        if (culse_consttime_eq32(input, expected) && k > last_step) matched = k;
    }
    culse_wipe(mac, sizeof(mac));
    culse_wipe(expected, sizeof(expected));
    culse_wipe(input, sizeof(input));
    return psa_destroy_key(id) == PSA_SUCCESS ? matched : 0;
#else
    (void)key; (void)code; (void)sec; (void)last_step;
    return 0;
#endif
}

void culse_mfa_encode(const culse_factor_t *factor, char out[CULSE_MFA_RECORD_SIZE + 1]) {
    uint8_t bytes[(CULSE_MFA_RECORD_SIZE - 3U) / 2];
    memcpy(bytes, factor->key, 20);
    for (unsigned i = 0; i < 8; ++i) bytes[20+i] = (uint8_t)(factor->last_step >> (8 * i));
    memcpy(bytes + 28, factor->recovery, sizeof(factor->recovery));
    memcpy(out, "v1:", 3);
    (void)culse_hex_encode(bytes, sizeof(bytes), out + 3, sizeof(bytes) * 2U + 1);
    culse_wipe(bytes, sizeof(bytes));
}

bool culse_mfa_decode(culse_factor_t *factor, const char *record) {
    uint8_t bytes[(CULSE_MFA_RECORD_SIZE - 3U) / 2];
    size_t n = 0;
    bool ok = CULSE_HAVE_MBEDTLS && strlen(record) == CULSE_MFA_RECORD_SIZE &&
        !memcmp(record, "v1:", 3) &&
        culse_hex_decode(record+3, sizeof(bytes)*2, bytes, sizeof(bytes), &n) == CULSE_OK && n == sizeof(bytes);
    if (ok) {
        factor->last_step = 0;
        memcpy(factor->key, bytes, 20);
        for (unsigned i = 0; i < 8; ++i) factor->last_step |= (uint64_t)bytes[20+i] << (8 * i);
        memcpy(factor->recovery, bytes + 28, sizeof(factor->recovery));
        factor->enabled = true;
    }
    culse_wipe(bytes, sizeof(bytes));
    return ok;
}

static culse_err_t recovery_codes(culse_factor_t *factor, culse_setup_codes_t *out) {
    uint8_t raw[16];
    for (size_t i = 0; i < CULSE_RECOVERY_COUNT; ++i) {
        if (culse_random_bytes(raw, sizeof(raw)) != CULSE_OK) {
            culse_wipe(raw, sizeof(raw));
            return CULSE_ERR_IO;
        }
        (void)culse_hex_encode(raw, sizeof(raw), out->codes[i], sizeof(out->codes[i]));
        culse_token_hash(raw, sizeof(raw), factor->recovery[i]);
    }
    culse_wipe(raw, sizeof(raw));
    return CULSE_OK;
}

unsigned culse_mfa_remaining(const culse_auth_t *auth) {
    uint8_t empty[32] = {0};
    unsigned count = 0;
    for (size_t i = 0; i < CULSE_RECOVERY_COUNT; ++i)
        if (!culse_consttime_eq32(empty, auth->factor.recovery[i])) ++count;
    return count;
}

static bool owns_setup(const culse_auth_t *auth, const char *sid) {
    if (!auth->pending.factor.enabled || !sid) return false;
    uint8_t digest[32];
    culse_token_hash((const uint8_t *)sid, strlen(sid), digest);
    bool ok = culse_consttime_eq32(digest, auth->pending.session);
    culse_wipe(digest, sizeof(digest));
    return ok;
}

void culse_mfa_cancel(culse_auth_t *auth, const char *sid) {
    if (owns_setup(auth, sid)) culse_wipe(&auth->pending, sizeof(auth->pending));
}

void culse_mfa_expire(culse_auth_t *auth, uint64_t now) {
    if (auth->pending.factor.enabled &&
        (now < auth->pending.started_ms || now - auth->pending.started_ms >= 300000U))
        culse_wipe(&auth->pending, sizeof(auth->pending));
}

culse_err_t culse_mfa_begin(culse_auth_t *auth, const char *sid, culse_setup_codes_t *out, uint64_t now) {
    if (!CULSE_HAVE_MBEDTLS) return CULSE_ERR_UNSUPPORTED;
    if (auth->factor.enabled || !culse_auth_verify_session(auth, sid)) return CULSE_ERR_AUTH;
    culse_pending_factor_t *p = &auth->pending;
    culse_wipe(p, sizeof(*p));
    if (culse_random_bytes(p->factor.key, sizeof(p->factor.key)) != CULSE_OK ||
        recovery_codes(&p->factor, out) != CULSE_OK) {
        culse_wipe(out, sizeof(*out));
        culse_wipe(p, sizeof(*p));
        return CULSE_ERR_IO;
    }
    static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    unsigned acc = 0, bits = 0, j = 0;
    for (size_t i = 0; i < sizeof(p->factor.key); ++i) {
        acc = (acc << 8) | p->factor.key[i];
        bits += 8;
        while (bits >= 5) { bits -= 5; out->secret[j++] = alphabet[(acc >> bits) & 31U]; }
    }
    out->secret[j] = 0;
    p->factor.enabled = true;
    p->started_ms = now;
    culse_token_hash((const uint8_t *)sid, strlen(sid), p->session);
    return CULSE_OK;
}

static bool limited(culse_auth_t *auth) {
    uint64_t now = culse_now_mono_ms();
    if (now - auth->factor_at_ms >= 300000U) auth->factor_fails = 0;
    if (!auth->factor_fails) auth->factor_at_ms = now;
    return auth->factor_fails >= 5;
}

static culse_err_t reject_code(culse_auth_t *auth) {
    ++auth->factor_fails;
    return CULSE_ERR_AUTH;
}

/* Commit the counter or spent recovery code before granting access. No session or grant
 * is invalidated on failed persistence. Configuration changes only keep the initiating SID. */
static culse_err_t commit(culse_auth_t *auth, const culse_factor_t *next, const char *sid) {
    culse_factor_t prev = auth->factor;
    auth->factor = *next;
    culse_err_t err = culse_auth_save(auth);
    if (err != CULSE_OK) auth->factor = prev;
    culse_wipe(&prev, sizeof(prev));
    if (err != CULSE_OK) return err;
    auth->factor_fails = 0;
    if (sid) culse_auth_credentials_changed(auth, sid);
    return CULSE_OK;
}

culse_err_t culse_mfa_enable(culse_auth_t *auth, const char *sid, const char *code, int64_t sec, uint64_t now) {
    culse_mfa_expire(auth, now);
    if (auth->factor.enabled || !owns_setup(auth, sid) || !culse_auth_verify_session(auth, sid))
        return CULSE_ERR_AUTH;
    if (limited(auth)) return CULSE_ERR_LIMIT;
    culse_factor_t *factor = &auth->pending.factor;
    factor->last_step = culse_mfa_match(factor->key, code, sec, 0);
    if (!factor->last_step) return reject_code(auth);
    return commit(auth, factor, sid);
}

static bool consume(culse_factor_t *factor, const char *code, int64_t sec) {
    if (!code || !*code) return false;
    if (strlen(code) == CULSE_RECOVERY_HEX_LEN) {
        uint8_t raw[16], digest[32];
        size_t n = 0;
        bool ok = culse_hex_decode(code, CULSE_RECOVERY_HEX_LEN, raw, sizeof(raw), &n) == CULSE_OK && n == sizeof(raw);
        bool matched = false;
        if (ok) {
            culse_token_hash(raw, sizeof(raw), digest);
            for (size_t i = 0; i < CULSE_RECOVERY_COUNT; ++i) {
                if (culse_consttime_eq32(digest, factor->recovery[i])) {
                    culse_wipe(factor->recovery[i], sizeof(factor->recovery[i]));
                    matched = true;
                }
            }
        }
        culse_wipe(raw, sizeof(raw));
        culse_wipe(digest, sizeof(digest));
        return matched;
    }
    uint64_t step = culse_mfa_match(factor->key, code, sec, factor->last_step);
    if (!step) return false;
    factor->last_step = step;
    return true;
}

static culse_err_t prove(culse_auth_t *auth, const char *code, int64_t sec, const char *sid, culse_setup_codes_t *renew) {
    if (!auth->factor.enabled) return CULSE_ERR_AUTH;
    if (limited(auth)) return CULSE_ERR_LIMIT;
    culse_factor_t next = auth->factor;
    culse_err_t err;
    if (!consume(&next, code, sec)) err = reject_code(auth);
    else if (renew && recovery_codes(&next, renew) != CULSE_OK) err = CULSE_ERR_IO;
    else {
        if (sid && !renew) culse_wipe(&next, sizeof(next));
        err = commit(auth, &next, sid);
    }
    culse_wipe(&next, sizeof(next));
    return err;
}

culse_err_t culse_mfa_prove(culse_auth_t *auth, const char *code, int64_t sec) {
    return prove(auth, code, sec, NULL, NULL);
}

culse_err_t culse_mfa_change(culse_auth_t *auth, const char *sid, const char *code, culse_setup_codes_t *renew) {
    if (!sid || !culse_auth_verify_session(auth, sid)) return CULSE_ERR_AUTH;
    return prove(auth, code, culse_now_utc_sec(), sid, renew);
}
