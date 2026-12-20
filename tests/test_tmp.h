#ifndef CULSE_TEST_TMP_H
#define CULSE_TEST_TMP_H
#include <assert.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

/* Each test process owns its fixture paths, including simulated missing files. */
static char test_root[] = "/tmp/culse-test.XXXXXX";

static void test_root_cleanup(void) {
    if (chdir("/") == 0) (void)rmdir(test_root);
}

static void test_root_enter(void) {
    assert(mkdtemp(test_root) != NULL);
    assert(chdir(test_root) == 0);
    (void)umask(0077);
    assert(atexit(test_root_cleanup) == 0);
}
#endif
