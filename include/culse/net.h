#ifndef CULSE_NET_H
#define CULSE_NET_H

#include "culse/common.h"

#include <netdb.h>
#include <netinet/in.h>
#include <sys/types.h>

typedef struct culse_conn culse_conn_t;

/* Public unicast address classifiers (shared by Hub and Agent) */
bool culse_ipv4_is_public(const struct in_addr *a);
bool culse_ipv4_str_is_public(const char *ip);
bool culse_ipv6_is_public(const struct in6_addr *a);

/*
 * Open an outbound TCP (use_tls=false) or mbedTLS TLS (use_tls=true) connection.
 * timeout_ms applies to connect and socket read/write timeouts.
 * When use_tls=true, verifies server certificate chain against system CA bundle + SNI.
 */
culse_err_t culse_conn_connect(const char *host, uint16_t port,
                               bool use_tls, uint32_t timeout_ms,
                               culse_conn_t **out_conn);

/* Same as culse_conn_connect, restricted to an address family (AF_UNSPEC / AF_INET / AF_INET6). */
culse_err_t culse_conn_connect_family(const char *host, uint16_t port,
                                      bool use_tls, uint32_t timeout_ms,
                                      int family, culse_conn_t **out_conn);

/* Hub-only administrator supplied endpoints. Never relax the Agent's separate LAN path. */
bool culse_public_host(const char *host);
bool culse_public_address(const struct addrinfo *ai);
/* TCPing alone also accepts a well-known NAT64 mapping of a public IPv4. */
bool culse_ping_address(const struct addrinfo *ai);
bool culse_ping_host(const char *host);
typedef enum { CULSE_DNS_NORMAL, CULSE_DNS_PRIORITY } culse_dns_priority_t;
struct addrinfo *culse_resolve_tcp(const char *host, uint16_t port, int family, uint64_t deadline_ms);
bool culse_https_endpoint(const char *host, bool tls);
culse_err_t culse_conn_connect_public(const char *host, uint16_t port, bool use_tls,
                                      uint32_t timeout_ms, uint64_t deadline_ms,
                                      culse_dns_priority_t dns, culse_conn_t **out_conn);

ssize_t culse_conn_read(culse_conn_t *conn, uint8_t *buf, size_t len);
culse_err_t culse_conn_write_all(culse_conn_t *conn, const uint8_t *buf, size_t len);
size_t culse_conn_pending(const culse_conn_t *conn);
int culse_conn_fd(const culse_conn_t *conn);
void culse_conn_close(culse_conn_t *conn);

#endif /* CULSE_NET_H */
