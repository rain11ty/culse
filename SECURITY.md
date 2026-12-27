# Security policy

Security fixes target the latest published release and the `master` branch.

Use [Report a vulnerability](https://github.com/DejavuMoe/culse/security/advisories/new) to privately report issues in `culse-hub`, `culse-agent`, or `web/`. Include the affected version or commit, impact, and steps to reproduce. Redact credentials and private telemetry.

The maintainer aims to acknowledge reports within seven days and will coordinate fixes and disclosure through the advisory.

## Self-hosted extensions

- Bind the Hub to loopback, enforce the public route allowlist at the proxy, and keep the administrator interface behind SSH. The proxy must replace forwarding headers and protect WebSocket upgrades. Never log Authorization, request or response bodies, or cookies.
- A registration code is a bearer credential until used, revoked or expired. Use the separate prompt on shared terminals. Hashes bind the downloaded assets to the trusted build. They cannot protect a compromised Hub, build pipeline, browser, TLS terminator or destination host. Disable the affected Agent and investigate unexpected first connections before issuing fresh credentials.
- The Hub stores the authenticator seed in its private credentials file and recovery codes as digests. Restrict filesystem access and keep encrypted backups separate from the database. Restoring an older credential file can reset replay state. Replace recovery codes and rotate any affected credentials after recovery.
- Two-factor authentication is optional and applies to the administrator, not to machine credentials. It does not replace a strong password, session protection or the network boundary. Keep clocks synchronized. Use the [setup and recovery instructions](README.md#administrator-two-factor-authentication) before enabling it.
