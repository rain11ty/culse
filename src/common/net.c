#include "culse/net.h"
#include "culse/version.h"

#include <arpa/inet.h>
#include <errno.h>
#include <limits.h>
#include <netdb.h>
#include <pthread.h>
#include <stdatomic.h>
#include <time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/types.h>
#include <unistd.h>

#if CULSE_HAVE_MBEDTLS
#include <mbedtls/build_info.h>
#if !defined(MBEDTLS_VERSION_MAJOR) || MBEDTLS_VERSION_MAJOR < 4
#error "culse requires mbedTLS >= 4.0 (PSA)"
#endif
#include <mbedtls/net_sockets.h>
#include <mbedtls/ssl.h>
#include <mbedtls/x509_crt.h>
#include <psa/crypto.h>
#endif

typedef enum {
    CONN_TLS_PLAIN = 0,
    CONN_TLS_INIT,
    CONN_TLS_HANDSHAKING,
    CONN_TLS_ESTABLISHED
} conn_tls_state_t;

struct culse_conn {
    int              fd;
    uint32_t         timeout_ms;
    uint64_t         deadline_ms;
    uint64_t         operation_ms;
    conn_tls_state_t tls_state;
#if CULSE_HAVE_MBEDTLS
    bool                bio_would_block;
    mbedtls_ssl_context ssl;
    mbedtls_ssl_config  conf;
    mbedtls_x509_crt    cacert;
#endif
};

bool culse_ipv4_is_public(const struct in_addr *a) {
    if (a == NULL) return false;
    uint32_t h = ntohl(a->s_addr);
    uint8_t b0 = (uint8_t)(h >> 24U), b1 = (uint8_t)(h >> 16U);
    if (b0 == 0U || b0 == 10U || b0 == 127U || b0 >= 224U) return false;
    if (b0 == 100U && (b1 & 0xC0U) == 64U) return false;   /* CGNAT 100.64/10 */
    if (b0 == 169U && b1 == 254U) return false;
    if (b0 == 172U && (b1 & 0xF0U) == 16U) return false;
    if (b0 == 192U && b1 == 168U) return false;
    if ((h & 0xFFFFFF00U) == 0xC0000000U || (h & 0xFFFFFF00U) == 0xC0586300U ||
        (h & 0xFFFE0000U) == 0xC6120000U || (h & 0xFFFFFF00U) == 0xC6336400U ||
        (h & 0xFFFFFF00U) == 0xCB007100U) return false;
    if ((h & 0xFFFFFF00U) == 0xC0000200U) return false;    /* 192.0.2/24 documentation */
    return true;
}

bool culse_ipv4_str_is_public(const char *ip) {
    if (ip == NULL || ip[0] == '\0') return false;
    struct in_addr a4;
    if (inet_pton(AF_INET, ip, &a4) != 1) return false;
    return culse_ipv4_is_public(&a4);
}

bool culse_ipv6_is_public(const struct in6_addr *a) {
    if (a == NULL) return false;
    if ((a->s6_addr[0] & 0xE0U) != 0x20U) return false;    /* global unicast 2000::/3 only */
    if (a->s6_addr[0] == 0x20U &&
        (a->s6_addr[1] == 0x02U ||  /* 6to4 */
         (a->s6_addr[1] == 0x01U && a->s6_addr[2] < 2U))) return false; /* special-use /23 */
    if (a->s6_addr[0] == 0x3fU && a->s6_addr[1] == 0xffU && a->s6_addr[2] < 0x10U) return false; /* documentation /20 */
    if (a->s6_addr[0] == 0x20U && a->s6_addr[1] == 0x01U &&
        a->s6_addr[2] == 0x0DU && a->s6_addr[3] == 0xB8U) return false; /* 2001:db8::/32 */
    return true;
}

bool culse_public_address(const struct addrinfo *ai) {
    if (!ai || !ai->ai_addr) return false;
    if (ai->ai_family == AF_INET) {
        const struct sockaddr_in *v4 = (const struct sockaddr_in *)ai->ai_addr;
#ifdef CULSE_TEST_LOOPBACK
        if (ntohl(v4->sin_addr.s_addr) == INADDR_LOOPBACK) return true;
#endif
        return culse_ipv4_is_public(&v4->sin_addr);
    }
    if (ai->ai_family != AF_INET6) return false;
    const struct sockaddr_in6 *v6 = (const struct sockaddr_in6 *)ai->ai_addr;
    return culse_ipv6_is_public(&v6->sin6_addr);
}

bool culse_public_host(const char *host) {
    if (host == NULL || !*host) return false;
#ifdef CULSE_TEST_LOOPBACK
    if (strcmp(host, "127.0.0.1") == 0) return true;
#endif
    struct in_addr v4;
    struct in6_addr v6;
    if (inet_pton(AF_INET, host, &v4) == 1) return culse_ipv4_is_public(&v4);
    if (inet_pton(AF_INET6, host, &v6) == 1) return culse_ipv6_is_public(&v6);
    if (strspn(host, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-") != strlen(host) ||
        !strcasecmp(host, "localhost") || !strcasecmp(host, "localhost.")) return false;
    return true; /* Hostnames are checked on the actual resolved socket address below. */
}

/* RFC 6052 section 3.1. Only the standard /96 mapping can be unambiguously
 * decoded here. Do not grant the exception to generic fetches or webhooks. */
static bool ping_nat64_public(const struct in6_addr *addr) {
    static const uint8_t prefix[12] = {0x00, 0x64, 0xff, 0x9b};
    if (memcmp(addr->s6_addr, prefix, sizeof(prefix)) != 0) return false;
    struct in_addr v4;
    memcpy(&v4, addr->s6_addr + sizeof(prefix), sizeof(v4));
    return culse_ipv4_is_public(&v4);
}

bool culse_ping_address(const struct addrinfo *ai) {
    if (culse_public_address(ai)) return true;
    if (!ai || ai->ai_family != AF_INET6 || !ai->ai_addr ||
        ai->ai_addrlen < sizeof(struct sockaddr_in6)) return false;
    return ping_nat64_public(&((const struct sockaddr_in6 *)ai->ai_addr)->sin6_addr);
}

bool culse_ping_host(const char *host) {
    struct in6_addr addr;
    return culse_public_host(host) || (host && inet_pton(AF_INET6, host, &addr) == 1 && ping_nat64_public(&addr));
}

bool culse_https_endpoint(const char *host, bool tls) {
#ifdef CULSE_TEST_LOOPBACK
    if (host && strcmp(host, "127.0.0.1") == 0) return true;
#endif
    return tls && culse_public_host(host);
}

static void begin_operation(culse_conn_t *c) {
    c->operation_ms = culse_now_mono_ms() + c->timeout_ms;
    if (c->deadline_ms && c->deadline_ms < c->operation_ms) c->operation_ms = c->deadline_ms;
}

/* Bound a complete operation, including all addresses, partial writes and TLS control records. */
static bool set_remaining_timeout(culse_conn_t *c) {
    uint64_t now = culse_now_mono_ms();
    if (now >= c->operation_ms) { errno = ETIMEDOUT; return false; }
    uint64_t ms = c->operation_ms - now;
    struct timeval tv = { .tv_sec = (time_t)(ms / 1000U), .tv_usec = (suseconds_t)((ms % 1000U) * 1000U) };
    return setsockopt(c->fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) == 0 &&
           setsockopt(c->fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) == 0;
}

/* getaddrinfo has no portable cancellation. The caller has a monotonic deadline,
 * and at most four abandoned lookups can occupy resolver threads. No borrowed pointers. */
typedef struct {
    char host[256], service[8];
    struct addrinfo hints, *result;
    pthread_mutex_t lock;
    pthread_cond_t ready;
    bool done, abandoned;
} lookup_t;

static atomic_uint active_lookups;

static void free_lookup(lookup_t *q) {
    if (q->result) freeaddrinfo(q->result);
    pthread_cond_destroy(&q->ready);
    pthread_mutex_destroy(&q->lock);
    free(q);
}

static void *lookup_worker(void *arg) {
    lookup_t *q = arg;
    struct addrinfo *res = NULL;
    int rc = getaddrinfo(q->host, q->service, &q->hints, &res);
    pthread_mutex_lock(&q->lock);
    if (rc == 0) q->result = res;
    q->done = true;
    bool abandoned = q->abandoned;
    pthread_cond_signal(&q->ready);
    pthread_mutex_unlock(&q->lock);
    if (abandoned) free_lookup(q);
    atomic_fetch_sub(&active_lookups, 1U);
    return NULL;
}

static struct addrinfo *resolve_tcp(const char *host, uint16_t port, int family, uint64_t deadline_ms,
                                    culse_dns_priority_t dns) {
    if (!host || !*host || strlen(host) >= 256U || !port) { errno = EINVAL; return NULL; }
    if (culse_now_mono_ms() >= deadline_ms) { errno = ETIMEDOUT; return NULL; }
    struct addrinfo hints = { .ai_family = family, .ai_socktype = SOCK_STREAM, .ai_flags = AI_NUMERICSERV };
    char service[8];
    (void)snprintf(service, sizeof(service), "%u", port);
    struct in_addr v4;
    struct in6_addr v6;
    if (inet_pton(AF_INET, host, &v4) == 1 || inet_pton(AF_INET6, host, &v6) == 1) {
        struct addrinfo *res = NULL;
        hints.ai_flags |= AI_NUMERICHOST;
        return getaddrinfo(host, service, &hints, &res) == 0 ? res : NULL;
    }
    lookup_t *q = calloc(1, sizeof(*q));
    if (!q) return NULL;
    q->hints = hints;
    culse_strlcpy(q->host, sizeof(q->host), host);
    culse_strlcpy(q->service, sizeof(q->service), service);
    if (pthread_mutex_init(&q->lock, NULL)) { free(q); return NULL; }
    pthread_condattr_t ca;
    bool ready = false;
    if (!pthread_condattr_init(&ca)) {
        ready = !pthread_condattr_setclock(&ca, CLOCK_MONOTONIC) && !pthread_cond_init(&q->ready, &ca);
        pthread_condattr_destroy(&ca);
    }
    if (!ready) { pthread_mutex_destroy(&q->lock); free(q); return NULL; }
    pthread_attr_t attr;
    pthread_t thread;
    bool started = false;
    /* Keep the fourth slot for Hub reconnects or a Telegram delivery. */
    unsigned limit = dns == CULSE_DNS_PRIORITY ? 4U : 3U;
    unsigned count = atomic_load(&active_lookups);
    do {
        if (count >= limit) { free_lookup(q); errno = EAGAIN; return NULL; }
    } while (!atomic_compare_exchange_weak(&active_lookups, &count, count + 1U));
    if (!pthread_attr_init(&attr)) {
        started = !pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED) &&
                  !pthread_attr_setstacksize(&attr, 256U * 1024U) &&
                  !pthread_create(&thread, &attr, lookup_worker, q);
        pthread_attr_destroy(&attr);
    }
    if (!started) {
        atomic_fetch_sub(&active_lookups, 1U);
        free_lookup(q);
        errno = EAGAIN;
        return NULL;
    }
    struct timespec until = { .tv_sec = (time_t)(deadline_ms / 1000U),
                              .tv_nsec = (long)((deadline_ms % 1000U) * 1000000U) };
    pthread_mutex_lock(&q->lock);
    while (!q->done && pthread_cond_timedwait(&q->ready, &q->lock, &until) == 0) {}
    if (!q->done) {
        q->abandoned = true;
        pthread_mutex_unlock(&q->lock);
        errno = ETIMEDOUT;
        return NULL;
    }
    struct addrinfo *result = q->result;
    q->result = NULL;
    pthread_mutex_unlock(&q->lock);
    free_lookup(q);
    if (!result) errno = EHOSTUNREACH;
    return result;
}

struct addrinfo *culse_resolve_tcp(const char *host, uint16_t port, int family, uint64_t deadline_ms) {
#ifdef CULSE_TEST_LOOPBACK
    /* Deterministic resolver failure without using DNS, even on wildcard networks. */
    if (host && !strcmp(host, "unresolved.invalid")) { errno = EHOSTUNREACH; return NULL; }
#endif
    return resolve_tcp(host, port, family, deadline_ms, CULSE_DNS_NORMAL);
}

static int tcp_connect_plain(culse_conn_t *c, const char *host, uint16_t port, int family,
                             bool public_only, culse_dns_priority_t dns) {
    struct addrinfo *res = resolve_tcp(host, port, family, c->operation_ms, dns);
    if (!res) return -1;
    for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
        if (culse_now_mono_ms() >= c->operation_ms) { errno = ETIMEDOUT; break; }
        if (public_only && !culse_public_address(ai)) continue;
        c->fd = socket(ai->ai_family, ai->ai_socktype | SOCK_CLOEXEC, ai->ai_protocol);
        if (c->fd < 0) continue;
        if (set_remaining_timeout(c) && connect(c->fd, ai->ai_addr, ai->ai_addrlen) == 0) break;
        close(c->fd);
        c->fd = -1;
    }
    freeaddrinfo(res);
    return c->fd;
}

#if CULSE_HAVE_MBEDTLS
static pthread_mutex_t g_psa_init_mu = PTHREAD_MUTEX_INITIALIZER;
static bool g_psa_ready = false;

static bool ensure_psa_crypto_init(void) {
    pthread_mutex_lock(&g_psa_init_mu);
    if (!g_psa_ready && psa_crypto_init() == PSA_SUCCESS) {
        g_psa_ready = true;
    }
    bool ok = g_psa_ready;
    pthread_mutex_unlock(&g_psa_init_mu);
    return ok;
}

static bool load_system_ca_bundle(mbedtls_x509_crt *cacert) {
    static const char *const ca_paths[] = {
        "/etc/ssl/certs/ca-certificates.crt", /* Debian, Ubuntu, Alpine */
        "/etc/ssl/cert.pem",                  /* Alpine / BSD fallback */
        "/etc/pki/tls/certs/ca-bundle.crt"    /* RHEL / Fedora */
    };
    for (size_t i = 0; i < sizeof(ca_paths) / sizeof(ca_paths[0]); i++) {
        if (access(ca_paths[i], R_OK) == 0 &&
            mbedtls_x509_crt_parse_file(cacert, ca_paths[i]) == 0) {
            return true;
        }
        mbedtls_x509_crt_free(cacert);
        mbedtls_x509_crt_init(cacert);
    }
    return false;
}

static int tls_bio_send(void *ctx, const unsigned char *buf, size_t len) {
    culse_conn_t *c = ctx;
    if (c == NULL || c->fd < 0) return MBEDTLS_ERR_NET_INVALID_CONTEXT;
    size_t chunk = (len > (size_t)INT_MAX) ? (size_t)INT_MAX : len;
    ssize_t n;
    do {
        if (!set_remaining_timeout(c)) return MBEDTLS_ERR_NET_SEND_FAILED;
        n = send(c->fd, buf, chunk, MSG_NOSIGNAL);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            c->bio_would_block = true;
            return MBEDTLS_ERR_SSL_WANT_WRITE;
        }
        if (errno == EPIPE || errno == ECONNRESET) {
            return MBEDTLS_ERR_NET_CONN_RESET;
        }
        return MBEDTLS_ERR_NET_SEND_FAILED;
    }
    return (int)n;
}

static int tls_bio_recv(void *ctx, unsigned char *buf, size_t len) {
    culse_conn_t *c = ctx;
    if (c == NULL || c->fd < 0) return MBEDTLS_ERR_NET_INVALID_CONTEXT;
    size_t chunk = (len > (size_t)INT_MAX) ? (size_t)INT_MAX : len;
    ssize_t n;
    do {
        if (!set_remaining_timeout(c)) return MBEDTLS_ERR_NET_RECV_FAILED;
        n = recv(c->fd, buf, chunk, 0);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            c->bio_would_block = true;
            return MBEDTLS_ERR_SSL_WANT_READ;
        }
        if (errno == EPIPE || errno == ECONNRESET) {
            return MBEDTLS_ERR_NET_CONN_RESET;
        }
        return MBEDTLS_ERR_NET_RECV_FAILED;
    }
    return (int)n;
}
#endif

static culse_err_t connect_impl(const char *host, uint16_t port, bool use_tls, uint32_t timeout_ms,
                                int family, bool public_only, uint64_t deadline_ms,
                                culse_dns_priority_t dns, culse_conn_t **out_conn) {
    if (host == NULL || port == 0U || out_conn == NULL) {
        return CULSE_ERR_INVAL;
    }
    *out_conn = NULL;
    if (public_only && !culse_https_endpoint(host, use_tls)) return CULSE_ERR_INVAL;

#if !CULSE_HAVE_MBEDTLS
    if (use_tls) {
        return CULSE_ERR_UNSUPPORTED;
    }
#endif

    culse_conn_t *c = calloc(1U, sizeof(*c));
    if (c == NULL) return CULSE_ERR_NOMEM;
    c->fd = -1;
    c->tls_state = CONN_TLS_PLAIN;
    c->timeout_ms = timeout_ms ? timeout_ms : 10000U;
    c->deadline_ms = deadline_ms;
    begin_operation(c);

#if CULSE_HAVE_MBEDTLS
    if (!use_tls) {
#endif
        if (tcp_connect_plain(c, host, port, family, public_only, dns) < 0) {
            free(c);
            return CULSE_ERR_IO;
        }
        *out_conn = c;
        return CULSE_OK;
#if CULSE_HAVE_MBEDTLS
    }
    if (!ensure_psa_crypto_init()) {
        free(c);
        return CULSE_ERR_IO;
    }
    c->tls_state = CONN_TLS_INIT;
    mbedtls_ssl_init(&c->ssl);
    mbedtls_ssl_config_init(&c->conf);
    mbedtls_x509_crt_init(&c->cacert);

    if (!load_system_ca_bundle(&c->cacert)) {
        culse_conn_close(c);
        return CULSE_ERR_IO;
    }

    int fd = tcp_connect_plain(c, host, port, family, public_only, dns);
    if (fd < 0) {
        culse_conn_close(c);
        return CULSE_ERR_IO;
    }
    c->fd = fd;

    if (mbedtls_ssl_config_defaults(&c->conf, MBEDTLS_SSL_IS_CLIENT,
                                    MBEDTLS_SSL_TRANSPORT_STREAM,
                                    MBEDTLS_SSL_PRESET_DEFAULT) != 0) {
        culse_conn_close(c);
        return CULSE_ERR_IO;
    }
    mbedtls_ssl_conf_authmode(&c->conf, MBEDTLS_SSL_VERIFY_REQUIRED);
    mbedtls_ssl_conf_ca_chain(&c->conf, &c->cacert, NULL);

    if (mbedtls_ssl_setup(&c->ssl, &c->conf) != 0 ||
        mbedtls_ssl_set_hostname(&c->ssl, host) != 0) {
        culse_conn_close(c);
        return CULSE_ERR_IO;
    }
    mbedtls_ssl_set_bio(&c->ssl, c, tls_bio_send, tls_bio_recv, NULL);

    c->tls_state = CONN_TLS_HANDSHAKING;
    int ret;
    unsigned hs_steps = 0U;
    for (;;) {
        c->bio_would_block = false;
        ret = mbedtls_ssl_handshake(&c->ssl);
        if (ret == 0) break;
        if (ret == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET ||
            ((ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE) &&
             !c->bio_would_block)) {
            if (++hs_steps <= 64U) continue;
        }
        bool timed_out = culse_now_mono_ms() >= c->operation_ms;
        bool io_error = timed_out || c->bio_would_block;
        culse_conn_close(c);
        if (timed_out) errno = ETIMEDOUT;
        return io_error ? CULSE_ERR_IO : CULSE_ERR_AUTH;
    }
    if (mbedtls_ssl_get_verify_result(&c->ssl) != 0U) {
        culse_conn_close(c);
        return CULSE_ERR_AUTH;
    }

    /* Peer verified; release parsed system CA chain (~350-500 KiB RSS) immediately. */
    mbedtls_ssl_conf_ca_chain(&c->conf, NULL, NULL);
    mbedtls_x509_crt_free(&c->cacert);

    c->tls_state = CONN_TLS_ESTABLISHED;
    *out_conn = c;
    return CULSE_OK;
#endif
}

culse_err_t culse_conn_connect_family(const char *host, uint16_t port, bool use_tls,
                                      uint32_t timeout_ms, int family, culse_conn_t **out_conn) {
    return connect_impl(host, port, use_tls, timeout_ms, family, false, 0U, CULSE_DNS_PRIORITY, out_conn);
}

culse_err_t culse_conn_connect_public(const char *host, uint16_t port, bool use_tls,
                                      uint32_t timeout_ms, uint64_t deadline_ms,
                                      culse_dns_priority_t dns, culse_conn_t **out_conn) {
    return connect_impl(host, port, use_tls, timeout_ms, AF_UNSPEC, true, deadline_ms, dns, out_conn);
}

culse_err_t culse_conn_connect(const char *host, uint16_t port,
                               bool use_tls, uint32_t timeout_ms,
                               culse_conn_t **out_conn) {
    return culse_conn_connect_family(host, port, use_tls, timeout_ms, AF_UNSPEC, out_conn);
}

ssize_t culse_conn_read(culse_conn_t *conn, uint8_t *buf, size_t len) {
    if (conn == NULL || buf == NULL || len == 0U) return -1;
    begin_operation(conn);
#if CULSE_HAVE_MBEDTLS
    if (conn->tls_state == CONN_TLS_ESTABLISHED) {
        int r;
        unsigned ctrl_records = 0U;
        for (;;) {
            conn->bio_would_block = false;
            r = mbedtls_ssl_read(&conn->ssl, buf, len);
            if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET ||
                ((r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) &&
                 !conn->bio_would_block)) {
                if (++ctrl_records <= 32U) continue;
                errno = EIO;
                return -1;
            }
            break;
        }
        if (r == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY) return 0;
        if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) {
            errno = EAGAIN;
            return -1;
        }
        if (r < 0) {
            errno = culse_now_mono_ms() >= conn->operation_ms ? ETIMEDOUT : EIO;
            return -1;
        }
        return (ssize_t)r;
    }
#endif
    ssize_t n;
    do {
        if (!set_remaining_timeout(conn)) return -1;
        n = recv(conn->fd, buf, len, 0);
    } while (n < 0 && errno == EINTR);
    return n;
}

size_t culse_conn_pending(const culse_conn_t *conn) {
    if (conn == NULL) return 0U;
#if CULSE_HAVE_MBEDTLS
    if (conn->tls_state == CONN_TLS_ESTABLISHED) {
        return mbedtls_ssl_get_bytes_avail(&conn->ssl);
    }
#endif
    return 0U;
}

culse_err_t culse_conn_write_all(culse_conn_t *conn, const uint8_t *buf, size_t len) {
    if (conn == NULL || (buf == NULL && len > 0U)) return CULSE_ERR_INVAL;
    begin_operation(conn);
#if CULSE_HAVE_MBEDTLS
    unsigned ctrl_records = 0U;
#endif
    size_t off = 0;
    while (off < len) {
#if CULSE_HAVE_MBEDTLS
        if (conn->tls_state == CONN_TLS_ESTABLISHED) {
            conn->bio_would_block = false;
            int w = mbedtls_ssl_write(&conn->ssl, buf + off, len - off);
            if (w == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET ||
                ((w == MBEDTLS_ERR_SSL_WANT_READ || w == MBEDTLS_ERR_SSL_WANT_WRITE) &&
                 !conn->bio_would_block)) {
                if (++ctrl_records > 32U || culse_now_mono_ms() >= conn->operation_ms) return CULSE_ERR_IO;
                continue;
            }
            if (w <= 0) return CULSE_ERR_IO;
            ctrl_records = 0U;
            off += (size_t)w;
            continue;
        }
#endif
        if (!set_remaining_timeout(conn)) return CULSE_ERR_IO;
        ssize_t n = send(conn->fd, buf + off, len - off, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return CULSE_ERR_IO;
        off += (size_t)n;
    }
    return CULSE_OK;
}

int culse_conn_fd(const culse_conn_t *conn) {
    return conn ? conn->fd : -1;
}

void culse_conn_close(culse_conn_t *conn) {
    if (conn == NULL) return;
#if CULSE_HAVE_MBEDTLS
    if (conn->tls_state != CONN_TLS_PLAIN) {
        if (conn->tls_state == CONN_TLS_ESTABLISHED && conn->fd >= 0) {
            (void)mbedtls_ssl_close_notify(&conn->ssl);
        }
        mbedtls_x509_crt_free(&conn->cacert);
        mbedtls_ssl_free(&conn->ssl);
        mbedtls_ssl_config_free(&conn->conf);
        conn->tls_state = CONN_TLS_PLAIN;
    }
#endif
    if (conn->fd >= 0) {
        close(conn->fd);
        conn->fd = -1;
    }
    free(conn);
}
