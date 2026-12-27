#include "culse/mfa.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(void) {
    char path[] = "/tmp/culse-factor-XXXXXX";
    int fd = mkstemp(path);
    assert(fd >= 0 && close(fd) == 0 && unlink(path) == 0);
    static culse_auth_t a, b;
    culse_auth_init(&a, path);
    a.argon2_mem_kib = 64;
    a.argon2_passes = 1;
    const char *pw = "local-test-only";
    assert(culse_auth_load_or_bootstrap(&a, pw, NULL, 0) == CULSE_OK);
    char sid[65];
    assert(culse_auth_login(&a, "local", a.admin_user, pw, sid) == CULSE_OK);
    culse_session_t *current = culse_auth_session(&a, sid);
    assert(current && current->ref && current->verified_ms);
    assert(culse_auth_recent(current, current->verified_ms + 299999));
    assert(!culse_auth_recent(current, current->verified_ms + 300000));
    assert(!culse_auth_recent(current, current->verified_ms - 1));
    assert(!culse_auth_recent(NULL, current->verified_ms));
    assert(!culse_auth_session(&a, "unknown"));
    culse_setup_codes_t out;
#if CULSE_HAVE_MBEDTLS
    /* RFC 6238 appendix B, SHA-1 truncated to the usual 6 digits. */
    const uint8_t key[] = "12345678901234567890";
    assert(culse_mfa_match(key, "287082", 59, 0) == 1);
    assert(culse_mfa_match(key, "081804", 1111111109, 0) == 37037036);
    assert(!culse_mfa_match(key, "287082", 59, 1));
    assert(!culse_mfa_match(key, "287082", 91, 0));
    assert(!culse_mfa_match(key, "28708", 59, 0));
    assert(!culse_mfa_match(key, "287082 ", 59, 0));
    char other[65];
    assert(culse_auth_login(&a, "other", a.admin_user, pw, other) == CULSE_OK);
    assert(culse_mfa_begin(&a, sid, &out, 100) == CULSE_OK);
    assert(strlen(out.secret) == 32 && strlen(out.codes[0]) == 32);
    assert(culse_mfa_enable(&a, other, "287082", 59, 101) == CULSE_ERR_AUTH);
    assert(culse_mfa_enable(&a, sid, "287082", 59, 300100) == CULSE_ERR_AUTH);
    assert(!a.factor.enabled);
    assert(culse_mfa_begin(&a, sid, &out, 1000) == CULSE_OK);
    memcpy(a.pending.factor.key, key, 20);
    assert(culse_mfa_enable(&a, sid, "287082", 59, 1001) == CULSE_OK);
    assert(a.factor.enabled && culse_auth_verify_session(&a, sid) && !culse_auth_verify_session(&a, other));
    assert(culse_auth_login(&a, "local", a.admin_user, pw, other) == CULSE_ERR_AUTH);
    assert(!other[0] && culse_mfa_prove(&a, "287082", 59) == CULSE_ERR_AUTH);
    assert(culse_mfa_prove(&a, "081804", 1111111109) == CULSE_OK);
    culse_auth_init(&b, path);
    assert(culse_auth_load_or_bootstrap(&b, NULL, NULL, 0) == CULSE_OK && b.factor.enabled);
    assert(culse_mfa_prove(&b, "081804", 1111111109) == CULSE_ERR_AUTH);
    char saved[sizeof(b.secrets_path)];
    memcpy(saved, b.secrets_path, sizeof(saved));
    b.secrets_path[0] = 0;
    assert(culse_mfa_prove(&b, out.codes[0], 1111111109) != CULSE_OK);
    memcpy(b.secrets_path, saved, sizeof(saved));
    assert(culse_auth_login_code(&b, "local", b.admin_user, pw, out.codes[0], other, NULL) == CULSE_OK);
    culse_auth_init(&a, path);
    assert(culse_auth_load_or_bootstrap(&a, NULL, NULL, 0) == CULSE_OK);
    assert(culse_mfa_prove(&a, out.codes[0], 1111111109) == CULSE_ERR_AUTH);
    assert(culse_mfa_remaining(&a) == CULSE_RECOVERY_COUNT - 1);
    for (int i = 0; i < 4; ++i) assert(culse_mfa_prove(&a, "x", 1111111109) == CULSE_ERR_AUTH);
    assert(culse_mfa_prove(&a, out.codes[1], 1111111109) == CULSE_ERR_LIMIT);
#else
    assert(culse_mfa_begin(&a, sid, &out, 100) == CULSE_ERR_UNSUPPORTED);
#endif
    FILE *fp = fopen(path, "a");
    assert(fp && fprintf(fp, "admin_mfa = malformed\n") > 0 && fclose(fp) == 0);
    culse_auth_init(&b, path);
    assert(culse_auth_load_or_bootstrap(&b, NULL, NULL, 0) != CULSE_OK);
    assert(unlink(path) == 0);
    puts("PASS test_mfa");
    return 0;
}
