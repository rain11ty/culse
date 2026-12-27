/* One-time agent installation. Only fake nodes and process-local clocks are used. */
#include "../src/hub/hub_internal.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void lifecycle(void) {
    culse_auth_t auth;
    culse_auth_init(&auth, NULL);
    char token[128], a[128], b[128], node[32], ref[17], prev[17];
    const uint64_t now = 30201;
    assert(culse_auth_enroll_issue(&auth, "missing", now, a, sizeof(a)) != CULSE_OK);
    assert(culse_auth_issue_node_token(&auth, "sample", token, sizeof(token)) == CULSE_OK);
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(culse_auth_enroll_remaining(&auth, "sample", now, ref) == 600000);
    assert(strlen(ref) == 16 && !strstr(a, token));
    assert(!culse_auth_verify_node_token(&auth, a, node, sizeof(node)));
    assert(!culse_auth_enroll_take(&auth, token, now, node));
    assert(culse_auth_verify_node_token(&auth, token, node, sizeof(node)));
    assert(culse_auth_enroll_remaining(&auth, "sample", now + 599999, ref) == 1);
    assert(culse_auth_enroll_take(&auth, a, now + 599999, node));
    assert(!strcmp(node, "sample") && !culse_auth_enroll_take(&auth, a, now + 599999, node));
    assert(!culse_auth_enroll_remaining(&auth, "sample", now + 599999, ref));
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(!culse_auth_enroll_take(&auth, a, now + 600000, node));
    assert(!culse_auth_enroll_take(&auth, a, now + 1, node));

    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(culse_auth_enroll_remaining(&auth, "sample", now, prev));
    assert(culse_auth_enroll_issue(&auth, "sample", now, b, sizeof(b)) == CULSE_OK);
    assert(strcmp(a, b) && !culse_auth_enroll_take(&auth, a, now, node));
    assert(culse_auth_enroll_remaining(&auth, "sample", now, ref));
    assert(!culse_auth_enroll_cancel(&auth, "sample", prev));
    assert(culse_auth_enroll_cancel(&auth, "sample", ref));
    assert(!culse_auth_enroll_take(&auth, b, now, node));
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(culse_auth_issue_node_token(&auth, "sample", token, sizeof(token)) == CULSE_OK);
    assert(!culse_auth_enroll_take(&auth, a, now, node));
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(!culse_auth_enroll_take(&auth, a, now - 1U, node));
    assert(!culse_auth_enroll_take(&auth, a, now + 1U, node));
    assert(culse_auth_issue_node_token(&auth, "other", token, sizeof(token)) == CULSE_OK);
    assert(culse_auth_enroll_issue(&auth, "other", now, b, sizeof(b)) == CULSE_OK);
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(culse_auth_enroll_take(&auth, b, now, node) && !strcmp(node, "other"));
    assert(culse_auth_enroll_take(&auth, a, now, node) && !strcmp(node, "sample"));
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    culse_auth_enroll_clear(&auth);
    assert(!culse_auth_enroll_take(&auth, a, now, node));
    assert(culse_auth_enroll_issue(&auth, "sample", now, a, sizeof(a)) == CULSE_OK);
    assert(culse_auth_revoke_node_token(&auth, "sample") == CULSE_OK);
    assert(culse_auth_issue_node_token(&auth, "sample", token, sizeof(token)) == CULSE_OK);
    assert(!culse_auth_enroll_take(&auth, a, now, node));
}

int main(void) {
    lifecycle();
    puts("PASS test_enrollment: node binding, single redemption, cancellation and expiry");
    return 0;
}
