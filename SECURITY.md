# Security policy

Security fixes target the latest published release and the `master` branch.

Use [Report a vulnerability](https://github.com/DejavuMoe/culse/security/advisories/new) to privately report issues in `culse-hub`, `culse-agent`, or `web/`. Include the affected version or commit, impact, and steps to reproduce. Redact credentials and private telemetry.

The maintainer aims to acknowledge reports within seven days and will coordinate fixes and disclosure through the advisory.

## Self-hosted extensions

- Bind the Hub to loopback, enforce the public route allowlist at the proxy, and keep the administrator interface behind SSH. The proxy must replace forwarding headers and protect WebSocket upgrades. Never log Authorization, request or response bodies, or cookies.
- A registration code is a bearer credential until used, revoked or expired. Use the separate prompt on shared terminals. Hashes bind the downloaded assets to the trusted build. They cannot protect a compromised Hub, build pipeline, browser, TLS terminator or destination host. Disable the affected Agent and investigate unexpected first connections before issuing fresh credentials.
- The Hub stores the authenticator seed in its private credentials file and recovery codes as digests. Restrict filesystem access and keep encrypted backups separate from the database. Restoring an older credential file can reset replay state. Replace recovery codes and rotate any affected credentials after recovery.
- Two-factor authentication is optional and applies to the administrator, not to machine credentials. It does not replace a strong password, session protection or the network boundary. Keep clocks synchronized. Use the [setup and recovery instructions](README.md#administrator-two-factor-authentication) before enabling it.
- Reverify sensitive actions over a trusted channel. The five-minute window is per session. Device labels and the browser marker do not authenticate anyone. A revoked session cannot be used to finish an in-progress backup. Check the session list and revoke access after losing a device. Treat the short security history as an operational aid, not a tamper-proof audit log.
- Paired Hub artifacts carry both Agent executables. Validate their source run, commit and checksums independently. A substituted installer or a compromised trusted origin can still compromise a machine. Existing Agent upgrades are manual on the target host and require no new credential. There is no inbound command channel.
- Check standalone database exports with `scripts/check_backup.py` before an isolated restore. Keep the corresponding configuration and credentials in separate protected storage. An archive operation invalidates node credentials but retains historical data. Review old copies before restoring them.
- After enabling optional security notifications, destination operators can see security event metadata. Keep the existing channels private. The node-list address toggle reduces accidental exposure on screen only. Treat the whole authenticated browser session as sensitive.
