/* Optional, isolated storage baseline. No network, agent, credentials or live database. */
#include "culse/storage.h"
#include "culse/version.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#if CULSE_HAVE_SQLITE3
#include <sqlite3.h>

static long long ns(void) {
    struct timespec t;
    assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return (long long)t.tv_sec * 1000000000LL + t.tv_nsec;
}

static long long size_of(const char *file) {
    struct stat info;
    return stat(file, &info) ? 0 : (long long)info.st_size;
}

static long long scalar(sqlite3 *db, const char *sql) {
    sqlite3_stmt *s = NULL;
    assert(sqlite3_prepare_v2(db, sql, -1, &s, NULL) == SQLITE_OK);
    assert(sqlite3_step(s) == SQLITE_ROW);
    long long n = sqlite3_column_int64(s, 0);
    sqlite3_finalize(s);
    return n;
}

static int order(const void *a, const void *b) {
    long long x = *(const long long *)a, y = *(const long long *)b;
    return (x > y) - (x < y);
}

static void simulate(unsigned nodes) {
    char dir[] = "/tmp/culse-storage-XXXXXX", path[128], wal[144], shm[144];
    assert(mkdtemp(dir));
    (void)snprintf(path,sizeof(path),"%s/test.db",dir);
    (void)snprintf(wal,sizeof(wal),"%s-wal",path);
    (void)snprintf(shm,sizeof(shm),"%s-shm",path);
    culse_storage_t *db = NULL;
    assert(culse_storage_open(path, &db) == CULSE_OK);
    enum { MINUTES=1440, MAX_NODES=10, RUNS=20 };
    assert(nodes && nodes <= MAX_NODES);
    culse_traffic_ledger_t ledgers[MAX_NODES] = {0};
    culse_metric_row_t rows[MAX_NODES] = {0};
    culse_ping_row_t probes[6*MAX_NODES] = {0};
    long long peak = 0, peak_wal = 0, writes[MINUTES], reads[RUNS];
    const int64_t start = 1799971200LL; /* hour aligned, same seed on each platform */
    for (unsigned m=0; m<MINUTES; ++m) {
        const int64_t t = start + m*60;
        for (unsigned i=0; i<nodes; ++i) {
            culse_metric_row_t *r = &rows[i];
            *r = (culse_metric_row_t){.ts=t,.samples=30,.cpu_permille=(m+i)%840,.mem_pct=47,
                .tcp_conns=56+m%37,.udp_conns=8,.rx_bps=32541,.tx_bps=8642,
                .rx_delta=1952460,.tx_delta=518520};
            (void)snprintf(r->node_id,sizeof(r->node_id),"demo-%02u",i);
            memcpy(ledgers[i].node_id,r->node_id,sizeof(r->node_id));
            ledgers[i].rx_bytes += r->rx_delta;
            ledgers[i].tx_bytes += r->tx_delta;
            for (unsigned j=0; j<6; ++j) {
                culse_ping_row_t *p = &probes[6*i+j];
                *p = (culse_ping_row_t){.target_id=1+j%3, .ts=t+j/3*30, .interval=30,
                    .ok=((m*6+j+i)%199)!=0, .rtt_us=80000+100*i+4200*j+m%20};
                memcpy(p->node_id,r->node_id,sizeof(r->node_id));
            }
        }
        long long before = ns();
        assert(culse_storage_flush_batch(db,rows,nodes,probes,nodes*6,ledgers,nodes) == CULSE_OK);
        writes[m] = ns() - before;
        if ((m+1)%60 == 0) assert(culse_storage_rollup_and_prune(db,t+60) == CULSE_OK);
        long long bytes = size_of(path), log_bytes = size_of(wal);
        if (bytes > peak) peak = bytes;
        if (log_bytes > peak_wal) peak_wal = log_bytes;
    }
    const int64_t end = start+86400;
    for (unsigned r=0; r<RUNS; ++r) {
        long long before = ns();
        for (unsigned id=1; id<=3; ++id) {
            culse_quality_t q;
            assert(culse_storage_quality(db,"demo-00",id,start,end,NULL,0,&q));
            assert(q.complete && q.sent == 2880 && q.answered < q.sent);
        }
        reads[r] = ns() - before;
    }
    qsort(writes, MINUTES, sizeof(*writes), order);
    qsort(reads, RUNS, sizeof(*reads), order);
    sqlite3 *reader = NULL;
    assert(sqlite3_open_v2(path, &reader, SQLITE_OPEN_READONLY, NULL) == SQLITE_OK);
    long long metrics = scalar(reader, "SELECT count(*) FROM metrics_1m");
    long long pings = scalar(reader, "SELECT count(*) FROM ping_1m");
    assert(metrics == MINUTES*nodes && pings == metrics*3);
    long long logical = scalar(reader,"PRAGMA page_count") * scalar(reader,"PRAGMA page_size");
    long long indexes = -1;
    if (sqlite3_compileoption_used("ENABLE_DBSTAT_VTAB"))
        indexes = scalar(reader,"SELECT sum(pgsize) FROM dbstat WHERE name IN "
                                "(SELECT name FROM sqlite_schema WHERE type='index')");
    assert(sqlite3_close(reader) == SQLITE_OK);
    culse_storage_close(db);
    printf("storage 24h nodes=%u metrics_1m=%lld ping_1m=%lld logical_B=%lld db_peak_B=%lld "
           "wal_peak_B=%lld secondary_indexes_B=%lld flush_p95_us=%lld quality_3x24h_p95_us=%lld\n",
           nodes,metrics,pings,logical,peak,peak_wal,indexes,writes[MINUTES*95/100-1]/1000,reads[RUNS*95/100-1]/1000);
    (void)unlink(wal);
    (void)unlink(shm);
    assert(unlink(path) == 0 && rmdir(dir) == 0);
}
#endif

int main(void) {
#if CULSE_HAVE_SQLITE3
    simulate(3);
    simulate(10);
    return 0;
#else
    fputs("storage-baseline requires SQLite\n", stderr);
    return 1;
#endif
}
