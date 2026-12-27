#ifndef CULSE_MFA_H
#define CULSE_MFA_H

#include "culse/auth.h"

#define CULSE_RECOVERY_HEX_LEN 32U

/* Only the pending setup response carries plaintext codes. */
typedef struct {
    char secret[33];
    char codes[CULSE_RECOVERY_COUNT][CULSE_RECOVERY_HEX_LEN + 1U];
} culse_setup_codes_t;

uint64_t culse_mfa_match(const uint8_t key[20], const char *code, int64_t sec, uint64_t last_step);
culse_err_t culse_mfa_begin(culse_auth_t *auth, const char *sid, culse_setup_codes_t *out, uint64_t now);
culse_err_t culse_mfa_enable(culse_auth_t *auth, const char *sid, const char *code, int64_t sec, uint64_t now);
void culse_mfa_expire(culse_auth_t *auth, uint64_t now);
void culse_mfa_cancel(culse_auth_t *auth, const char *sid);
culse_err_t culse_mfa_prove(culse_auth_t *auth, const char *code, int64_t sec);
/* Requires a current password and current second factor. */
culse_err_t culse_mfa_change(culse_auth_t *auth, const char *sid, const char *code, culse_setup_codes_t *renew);
unsigned culse_mfa_remaining(const culse_auth_t *auth);

/* Versioned, canonical representation in the owner-only secrets file. */
#define CULSE_MFA_RECORD_SIZE (3U + 40U + 16U + 2U * CULSE_HASH_BYTES * CULSE_RECOVERY_COUNT)
void culse_mfa_encode(const culse_factor_t *factor, char out[CULSE_MFA_RECORD_SIZE + 1]);
bool culse_mfa_decode(culse_factor_t *factor, const char *record);

#endif
