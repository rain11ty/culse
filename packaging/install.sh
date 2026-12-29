#!/bin/sh
# Culse Linux installer. Run as root, with a pinned download or a trusted local build.
set +x
set -eu
umask 077
export LC_ALL=C

ROLE=agent INIT_SYS=auto HUB_URL='' TOKEN='' TOKEN_MODE='' TOKEN_FILE=''
JOIN_PROMPT=0
LISTEN=127.0.0.1:28080 BINARY_SRC='' VERSION=v0.2.0 EXPECTED=''
INSTALL_DIR=/usr/local/bin
# Filled only by the trusted web build and pinned by the installer digest.
BUNDLE_AMD64=''
BUNDLE_ARM64=''
die() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
    cat <<EOF
Usage: $0 [--role agent|hub] [--init auto|systemd|openrc]
  --hub URL               Agent connection, wss://host/ws/agent or ws://localhost:port/ws/agent
  --token-prompt          Read a token interactively with terminal echo disabled
  --token-file PATH       Read a token from a private file
  --token-stdin           Read a token from standard input (when using a script file)
  --enroll-stdin          Redeem a single-use grant with the bundled, pinned Agent
  --enroll-prompt         Prompt for a single-use grant without terminal echo
  --upgrade-agent         Only replace the existing active binary, retain credentials and service
  --listen ADDR:PORT      New hub address, default 127.0.0.1:28080, IPv6 example [::1]:28080
  --binary PATH           Trusted local executable instead of an upstream download
  --version TAG           Exact upstream release, default v0.2.0
  --sha256 HEX            Trusted binary digest, required for other releases
EOF
}
token_mode() {
    [ -z "$TOKEN_MODE" ] || die "Select exactly one token source"
    TOKEN_MODE=$1
}
while [ "$#" -gt 0 ]; do
    case "$1" in
        --help|-h) usage; exit 0 ;;
        --enroll-prompt) token_mode --enroll-stdin; JOIN_PROMPT=1; shift; continue ;;
        --token-stdin|--token-prompt|--enroll-stdin|--upgrade-agent) token_mode "$1"; shift; continue ;;
        --role|--init|--hub|--listen|--binary|--version|--sha256|--token|--token-file)
            [ "$#" -ge 2 ] || die "Missing option value" ;;
        *) die "Unknown option. Run with --help." ;;
    esac
    case "$1" in
        --role) ROLE=$2 ;;
        --init) INIT_SYS=$2 ;;
        --hub) HUB_URL=$2 ;;
        --listen) LISTEN=$2 ;;
        --version) VERSION=$2 ;;
        --binary) BINARY_SRC=$2 ;;
        --sha256) EXPECTED=$2 ;;
        --token-file) token_mode "$1"; TOKEN_FILE=$2 ;;
        --token)
            echo "Warning: --token exposes credentials in history and process listings. Use --token-prompt." >&2
            token_mode "$1"; TOKEN=$2 ;;
    esac
    shift 2
done
case "$ROLE" in agent|hub) ;; *) die "Invalid --role" ;; esac
case "$INIT_SYS" in
    auto) if [ -d /run/systemd/system ]; then INIT_SYS=systemd; else INIT_SYS=openrc; fi ;;
    systemd|openrc) ;;
    *) die "Invalid --init" ;;
esac
case "$VERSION" in ''|.|..|latest|*[!A-Za-z0-9._-]*) die "Specify an exact release tag" ;; esac
case "$EXPECTED" in *[!0-9a-fA-F]*) die "Invalid --sha256" ;; esac
[ -z "$EXPECTED" ] || [ "${#EXPECTED}" -eq 64 ] || die "Invalid --sha256 length"
if [ "$ROLE" = agent ]; then
    [ -n "$TOKEN_MODE" ] || die "Select --enroll-stdin, --enroll-prompt, --token-prompt, --token-stdin or --token-file"
    case "$HUB_URL" in
        wss://?*|ws://127.0.0.1[:/]*|ws://localhost[:/]*|ws://\[::1\][:/]*) ;;
        *) die "Use --hub wss://host/ws/agent (plain ws is limited to loopback)" ;;
    esac
    case "$HUB_URL" in *[!A-Za-z0-9._~:/%+=,\[\]-]*) die "Invalid --hub" ;; esac
else
    [ -z "$TOKEN_MODE" ] || die "Tokens are only used with --role agent"
fi
LISTEN_ADDR=${LISTEN%:*}
LISTEN_PORT=${LISTEN##*:}
case "$LISTEN_PORT" in ''|*[!0-9]*) die "Invalid --listen port" ;; esac
[ "$LISTEN_ADDR" != "$LISTEN" ] && [ "${#LISTEN_PORT}" -le 5 ] &&
    [ "$LISTEN_PORT" -ge 1 ] && [ "$LISTEN_PORT" -le 65535 ] || die "Invalid --listen"
case "$LISTEN_ADDR" in
    \[*:*\]) LISTEN_ADDR=${LISTEN_ADDR#\[}; LISTEN_ADDR=${LISTEN_ADDR%\]} ;;
    *:*) die "Enclose IPv6 addresses in brackets" ;;
esac
printf '%s\n' "$LISTEN_ADDR" | awk '
    /:/ {
        if (/[^0-9a-fA-F:]/ || /:::/ || /^:[^:]/ || /[^:]:$/) exit 1
        n=split($0, a, ":"); used=0
        for (i=1;i<=n;i++) if (length(a[i])) { if (length(a[i])>4) exit 1; used++ }
        gaps=gsub(/::/, "", $0)
        exit !((gaps==1 && used<8) || (gaps==0 && used==8))
    }
    {
        if (split($0,a,"[.]")!=4) exit 1
        for (i=1;i<=4;i++) if (a[i]!~/^[0-9]+$/ || a[i]~/^0[0-9]/ || a[i]+0>255) exit 1
    }
' || die "Invalid IP literal in --listen"
[ "$(id -u)" -eq 0 ] || die "Run as root"
if [ "$INIT_SYS" = systemd ]; then
    command -v systemctl >/dev/null || die "Missing systemctl"
    SERVICE=/etc/systemd/system/culse-$ROLE.service
else
    command -v rc-service >/dev/null || die "Missing rc-service"
    command -v rc-update >/dev/null || die "Missing rc-update"
    SERVICE=/etc/init.d/culse-$ROLE
fi
case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "Unsupported architecture" ;; esac

BIN_NAME=culse-$ROLE
if [ "$TOKEN_MODE" = --enroll-stdin ] || [ "$TOKEN_MODE" = --upgrade-agent ]; then
    [ -z "$BINARY_SRC$EXPECTED" ] && [ "$VERSION" = v0.2.0 ] || die "Cannot override the bundled Agent"
    case "$HUB_URL" in wss://?*/ws/agent) ;; *) die "Enrollment requires a secure Hub address" ;; esac
    authority=${HUB_URL#wss://}
    authority=${authority%/ws/agent}
    case "$authority" in ''|*[!A-Za-z0-9.:\[\]-]*) die "Invalid enrollment host" ;; esac
    ORIGIN=https://$authority
    case "$ARCH" in amd64) EXPECTED=$BUNDLE_AMD64 ;; arm64) EXPECTED=$BUNDLE_ARM64 ;; esac
    case "$EXPECTED" in ''|*[!0-9a-f]*) die "No verified Agent bundled for $ARCH" ;; esac
    [ "${#EXPECTED}" -eq 64 ] || die "Invalid bundled digest"
fi
TARGET_BIN=$INSTALL_DIR/$BIN_NAME
if [ "$ROLE" = agent ]; then ACCOUNT=culse-agent; else ACCOUNT=culse; fi
ETC=/etc/$ACCOUNT
safe_file() {
    if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then die "Unsafe destination $1"; fi
}
service_active() {
    if [ "$INIT_SYS" = systemd ]; then systemctl is-active --quiet "$BIN_NAME"
    else rc-service "$BIN_NAME" status >/dev/null 2>&1; fi
}
restart_checked() {
    if [ "$INIT_SYS" = systemd ]; then systemctl restart "$BIN_NAME" || return 1
    else rc-service "$BIN_NAME" restart || return 1; fi
    # Both service managers can return before a broken process exits.
    sleep 2 || return 1
    service_active
}
check_upgrade() {
    # Manual, binary-only update. Never source the environment or read the token.
    [ ! -L "$ETC" ] && [ ! -L "$INSTALL_DIR" ] || die "Refusing a symlinked directory"
    safe_file "$SERVICE"
    safe_file "$TARGET_BIN"
    safe_file "$ETC/agent.env"
    safe_file "$ETC/agent.token"
    [ -f "$SERVICE" ] && [ -x "$TARGET_BIN" ] || die "Expected a packaged Agent"
    [ -s "$ETC/agent.token" ] && [ -f "$ETC/agent.env" ] || die "Missing Agent configuration"
    for path in "$ETC/agent.env" "$SERVICE"; do
        mode=$(stat -c %a "$path") || die "Cannot check Agent configuration"
        [ "$(stat -c %u "$path")" = 0 ] && [ "$((0$mode & 022))" -eq 0 ] ||
            die "Expected root-owned Agent configuration without group or public write access"
    done
    uid=$(id -u "$ACCOUNT" 2>/dev/null) || die "Missing Agent account"
    [ "$uid" -gt 0 ] || die "Service account must be unprivileged"
    # A configured endpoint may differ from the web origin. Refuse implicit migration.
    printf 'CULSE_HUB=%s\n' "$HUB_URL" > "$WORK/expected"
    cmp -s "$WORK/expected" "$ETC/agent.env" || die "Different Hub or custom environment; upgrade manually"
    # OpenRC status can execute the service script. Check ownership and mode first.
    service_active || die "Expected an active packaged Agent"
}
WORK=$(mktemp -d /var/tmp/culse-install.XXXXXXXX)
TTY_STATE='' TMP='' ACTIVATING=0 WAS_ACTIVE=0 WAS_ENABLED=0 REDEEMED=0
# $WORK is private. Record only paths chosen here, never strings supplied by the user.
: > "$WORK/changes"
cleanup() {
    status=$?
    trap - EXIT HUP INT TERM
    set +e
    if [ -n "$TTY_STATE" ]; then stty "$TTY_STATE" </dev/tty; fi
    if [ -n "$TMP" ]; then rm -f -- "$TMP"; fi
    if [ "$status" -ne 0 ] && [ "$REDEEMED" = 1 ]; then
        echo "Code already redeemed. Local rollback cannot restore the old Hub token. Request a new command." >&2
    fi
    if [ "$status" -ne 0 ] && [ -s "$WORK/changes" ]; then
        echo "Installation failed. Restoring previous files." >&2
        if [ "$ACTIVATING" = 1 ]; then
            if [ "$INIT_SYS" = systemd ]; then
                systemctl stop "$BIN_NAME"
                if [ "$TOKEN_MODE" != --upgrade-agent ] && [ "$WAS_ENABLED" = 0 ]; then systemctl disable "$BIN_NAME"; fi
            else
                rc-service "$BIN_NAME" stop
                if [ "$TOKEN_MODE" != --upgrade-agent ] && [ "$WAS_ENABLED" = 0 ]; then rc-update del "$BIN_NAME" default; fi
            fi
        fi
        restored=1
        while IFS=' ' read -r key dest; do
            if [ -f "$WORK/$key.old" ]; then
                if ! TMP=$(mktemp "$dest.rollback.XXXXXXXX") ||
                   ! cp -p "$WORK/$key.old" "$TMP" || ! mv -f "$TMP" "$dest"; then
                    if [ -n "$TMP" ]; then rm -f -- "$TMP"; fi
                    restored=0
                fi
            else
                rm -f -- "$dest" || restored=0
            fi
        done < "$WORK/changes"
        if [ "$TOKEN_MODE" != --upgrade-agent ] && [ "$INIT_SYS" = systemd ]; then
            systemctl daemon-reload || restored=0
        fi
        if [ "$WAS_ACTIVE" = 1 ] && [ "$restored" = 1 ]; then
            restart_checked || restored=0
        fi
        if [ "$restored" != 1 ]; then echo "Check rollback files in $WORK" >&2; exit 1; fi
    fi
    rm -rf -- "$WORK"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ "$TOKEN_MODE" = --upgrade-agent ]; then
    check_upgrade
    if printf '%s  %s\n' "$EXPECTED" "$TARGET_BIN" | sha256sum -c - >/dev/null 2>&1; then
        echo "Agent already up to date."
        exit 0
    fi
fi

if [ "$TOKEN_MODE" = --enroll-stdin ]; then
    unset JOIN_CODE
    if [ "$JOIN_PROMPT" = 1 ]; then
        TTY_STATE=$(stty -g </dev/tty) || die "Enrollment requires an interactive terminal"
        stty -echo </dev/tty || die "Unable to disable terminal echo"
        printf 'Registration code: ' >/dev/tty
        IFS= read -r JOIN_CODE </dev/tty || die "Missing enrollment code"
        stty "$TTY_STATE" </dev/tty
        TTY_STATE=''
        printf '\n' >/dev/tty
    else
        IFS= read -r JOIN_CODE || die "Missing enrollment code"
    fi
    case "$JOIN_CODE" in culse_join_*) ;; *) die "Invalid enrollment code" ;; esac
    case "${JOIN_CODE#culse_join_}" in *[!0-9a-f]*) die "Invalid enrollment code" ;; esac
    [ "${#JOIN_CODE}" -eq 75 ] || die "Invalid enrollment code length"
fi
if [ "$TOKEN_MODE" = --enroll-stdin ] || [ "$TOKEN_MODE" = --upgrade-agent ]; then
    # Never follow redirects. The downloaded file must also match the digest
    # built into this exact installer, even if a public asset cache is stale.
    status=$(curl -q --proto '=https' --tlsv1.2 --compressed -sS --connect-timeout 10 \
        --max-time 120 --max-filesize 4194304 --output "$WORK/bin" --write-out '%{http_code}' \
        "$ORIGIN/assets/culse-agent-linux-$ARCH-$EXPECTED.bin") || die "Agent download failed"
    [ "$status" = 200 ] || die "Agent unavailable (HTTP $status)"
elif [ -n "$BINARY_SRC" ]; then
    [ -f "$BINARY_SRC" ] && [ ! -L "$BINARY_SRC" ] || die "Invalid local binary"
    cp -- "$BINARY_SRC" "$WORK/bin"
else
    # These hashes are part of the reviewed script, independent of any download-time manifest.
    if [ -z "$EXPECTED" ]; then
        case "$VERSION:$BIN_NAME-linux-$ARCH" in
            v0.2.0:culse-agent-linux-amd64) EXPECTED=060e91e7cef84925de7b6de202f66c1c1010cfb50d8c3fb46ffc0f38779934cc ;;
            v0.2.0:culse-agent-linux-arm64) EXPECTED=e90042828284c15f58a9123dbbe144456bbff045d62de1558f4c5145a815970f ;;
            v0.2.0:culse-hub-linux-amd64) EXPECTED=8b138b9bddf60a0248bff0a7a12fc1cbb1cc9b6c042fbb56914b3734e22222d0 ;;
            v0.2.0:culse-hub-linux-arm64) EXPECTED=e9608f88508d7e51290331d2f738427685e790739cf29405aa83e21c395c3aad ;;
            *) die "This release requires a trusted --sha256" ;;
        esac
    fi
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 15 --max-time 180 \
        -fsSL "https://github.com/DejavuMoe/culse/releases/download/$VERSION/$BIN_NAME-linux-$ARCH" -o "$WORK/bin"
fi
if [ -n "$EXPECTED" ]; then
    printf '%s  %s\n' "$EXPECTED" "$WORK/bin" | sha256sum -c - || die "Binary checksum mismatch"
fi
chmod 0700 "$WORK/bin"
"$WORK/bin" --version 2>&1 | grep -q "^$BIN_NAME " || die "Binary does not match --role"

if [ "$ROLE" = agent ] && [ "$TOKEN_MODE" != --enroll-stdin ] && [ "$TOKEN_MODE" != --upgrade-agent ]; then
    case "$TOKEN_MODE" in
        --token-file)
            [ -f "$TOKEN_FILE" ] && [ ! -L "$TOKEN_FILE" ] || die "Invalid token file"
            [ "$(wc -l < "$TOKEN_FILE")" -le 1 ] || die "Expected a single token"
            TOKEN=$(cat -- "$TOKEN_FILE") ;;
        --token-stdin) IFS= read -r TOKEN || [ -n "$TOKEN" ] || die "No token supplied" ;;
        --token-prompt)
            TTY_STATE=$(stty -g </dev/tty) || die "Use --token-file without a terminal"
            printf 'Agent token: ' >/dev/tty
            stty -echo </dev/tty
            IFS= read -r TOKEN </dev/tty
            stty "$TTY_STATE" </dev/tty
            TTY_STATE=''
            printf '\n' >/dev/tty ;;
    esac
    case "$TOKEN" in ''|*[!A-Za-z0-9._~+/=-]*) die "Invalid agent token" ;; esac
    [ "${#TOKEN}" -lt 256 ] || die "Token too long"
    printf '%s\n' "$TOKEN" > "$WORK/token"
    unset TOKEN
    printf 'CULSE_HUB=%s\n' "$HUB_URL" > "$WORK/env"
fi

# Stage each replacement in the destination directory, on the same filesystem.
publish() {
    key=$1 dest=$2 owner=$3 mode=$4
    safe_file "$dest"
    if [ -f "$dest" ]; then cp -p "$dest" "$WORK/$key.old"; fi
    TMP=$(mktemp "$dest.new.XXXXXXXX")
    cat "$WORK/$key" > "$TMP"
    chown "$owner" "$TMP"
    chmod "$mode" "$TMP"
    printf '%s %s\n' "$key" "$dest" >> "$WORK/changes"
    mv -f "$TMP" "$dest"
    TMP=''
}
if [ "$TOKEN_MODE" = --upgrade-agent ]; then
    # Service state and files may have changed during the download.
    check_upgrade
    WAS_ACTIVE=1
    if cmp -s "$WORK/bin" "$TARGET_BIN"; then echo "Agent already up to date."; exit 0; fi
    publish bin "$TARGET_BIN" root:root 0755
    ACTIVATING=1
    restart_checked
    echo "Agent updated. Verify the next report in the Hub."
    exit 0
fi
safe_file "$SERVICE"
safe_file "$TARGET_BIN"
service_active && WAS_ACTIVE=1
if [ "$INIT_SYS" = systemd ]; then
    systemctl is-enabled --quiet "$BIN_NAME" 2>/dev/null && WAS_ENABLED=1
else
    [ ! -e "/etc/runlevels/default/$BIN_NAME" ] || WAS_ENABLED=1
fi
if [ "$TOKEN_MODE" = --enroll-stdin ] && [ "$WAS_ACTIVE" = 1 ]; then
    die "An Agent is running. Stop it before reinstalling."
fi
[ ! -L "$ETC" ] && [ ! -L "$INSTALL_DIR" ] || die "Refusing a symlinked directory"
if ! id "$ACCOUNT" >/dev/null 2>&1; then
    if command -v useradd >/dev/null 2>&1; then
        useradd --system --user-group --no-create-home --shell /sbin/nologin "$ACCOUNT"
    else
        addgroup -S "$ACCOUNT"
        adduser -S -D -H -s /sbin/nologin -G "$ACCOUNT" "$ACCOUNT"
    fi
fi
[ "$(id -u "$ACCOUNT")" != 0 ] || die "Service account must be unprivileged"
if [ ! -d "$INSTALL_DIR" ]; then mkdir -p "$INSTALL_DIR"; chmod 0755 "$INSTALL_DIR"; fi
mkdir -p "$ETC"
chown "root:$ACCOUNT" "$ETC"
chmod 0750 "$ETC"
if [ "$ROLE" = agent ]; then
    if [ "$TOKEN_MODE" = --enroll-stdin ]; then
        safe_file "$ETC/agent.token"
        safe_file "$ETC/agent.env"
        printf 'CULSE_HUB=%s\n' "$HUB_URL" > "$WORK/env"
        # The secret header arrives via stdin. Never retry a single-use POST,
        # follow a redirect or print its response (including error responses).
        status=$(printf 'Authorization: Bearer %s\n' "$JOIN_CODE" |
            curl -q --proto '=https' --tlsv1.2 -sS --connect-timeout 10 --max-time 30 \
                --max-filesize 1024 --header @- --data '' --output "$WORK/token" \
                --write-out '%{http_code}' "$ORIGIN/api/agent/enroll") ||
            die "Enrollment interrupted. Request a new command."
        unset JOIN_CODE
        case "$status" in
            200) REDEEMED=1 ;;
            401) die "Code expired, used or revoked. Request a new command." ;;
            429) die "Enrollment rate limited. Try again later." ;;
            *) die "Enrollment failed (HTTP $status). Check the HTTPS proxy and request a new command." ;;
        esac
        if [ "$(wc -c < "$WORK/token")" -ne 73 ] ||
            ! grep -Eq '^culse_tk_[0-9a-f]{64}$' "$WORK/token"; then
            die "Invalid enrollment response. Request a new command."
        fi
        printf '\n' >>"$WORK/token"
    fi
    publish token "$ETC/agent.token" root:culse-agent 0640
    publish env "$ETC/agent.env" root:culse-agent 0640
else
    [ ! -L /var/lib/culse ] && [ ! -L "$ETC/private" ] || die "Refusing a symlinked data directory"
    mkdir -p /var/lib/culse "$ETC/private"
    chown culse:culse /var/lib/culse "$ETC/private"
    chmod 0700 /var/lib/culse "$ETC/private"
    safe_file "$ETC/culse.ini"
    if [ ! -f "$ETC/culse.ini" ]; then
        [ ! -e "$ETC/secrets.ini" ] || die "Restore the existing culse.ini before upgrading"
        cat > "$WORK/config" <<INIEOF
[hub]
listen_addr = $LISTEN_ADDR
listen_port = $LISTEN_PORT
sqlite_path = /var/lib/culse/culse.db
secrets_file = /etc/culse/private/secrets.ini
INIEOF
        publish config "$ETC/culse.ini" root:culse 0640
    else
        echo "Keeping existing culse.ini and listen address."
        if grep -Eq '^[[:space:]]*secrets_file[[:space:]]*=[[:space:]]*/etc/culse/secrets\.ini[[:space:]]*$' "$ETC/culse.ini"; then
            safe_file "$ETC/secrets.ini"
            [ -f "$ETC/secrets.ini" ] && [ ! -e "$ETC/private/secrets.ini" ] ||
                die "Check the legacy and private credential files before upgrading"
            cp "$ETC/secrets.ini" "$WORK/secret"
            publish secret "$ETC/private/secrets.ini" culse:culse 0600
            sed 's|^\([[:space:]]*secrets_file[[:space:]]*=[[:space:]]*\)/etc/culse/secrets\.ini[[:space:]]*$|\1/etc/culse/private/secrets.ini|' \
                "$ETC/culse.ini" > "$WORK/config"
            publish config "$ETC/culse.ini" root:culse 0640
            echo "Legacy secrets.ini retained. Securely archive it after verifying the upgrade."
        elif ! grep -Eq '^[[:space:]]*secrets_file[[:space:]]*=[[:space:]]*/etc/culse/private/secrets\.ini[[:space:]]*$' "$ETC/culse.ini"; then
            die "Custom secrets_file path. Upgrade the binary and service policy manually."
        fi
    fi
fi

UNIT=$WORK/service
SVC=$WORK/service
if [ "$INIT_SYS" = systemd ]; then
    if [ "$ROLE" = agent ]; then
        cat > "$UNIT" <<'EOF'
[Unit]
Description=culse monitoring agent (outbound telemetry only)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=culse-agent
Group=culse-agent
EnvironmentFile=-/etc/culse-agent/agent.env
ExecStart=/usr/local/bin/culse-agent --hub ${CULSE_HUB} --token-file /etc/culse-agent/agent.token
Restart=on-failure
RestartSec=3s

# Hardening (zero write paths, no inbound ports, LXC-safe)
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
MemoryDenyWriteExecute=true
SystemCallFilter=~@mount @reboot @module @swap @raw-io
LockPersonality=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native
UMask=0077
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
MemoryMax=32M

[Install]
WantedBy=multi-user.target
EOF
    else
        cat > "$UNIT" <<'EOF'
[Unit]
Description=culse monitoring hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=culse
Group=culse
ExecStart=/usr/local/bin/culse-hub -c /etc/culse/culse.ini
Restart=on-failure
RestartSec=3s

# Hardening (LXC-safe: avoids DynamicUser)
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
MemoryDenyWriteExecute=true
SystemCallFilter=~@mount @reboot @module @swap @raw-io
LockPersonality=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native
UMask=0077
# No capabilities: a listen port below 1024 needs AmbientCapabilities=CAP_NET_BIND_SERVICE here
# (and the same in CapabilityBoundingSet), or keep the hub on a high port behind a proxy.
CapabilityBoundingSet=
ReadWritePaths=/var/lib/culse /etc/culse/private
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF
    fi
else
    if [ "$ROLE" = agent ]; then
        cat > "$SVC" <<'EOF'
#!/sbin/openrc-run

name="culse-agent"
description="culse monitoring agent (outbound telemetry only)"
command="/usr/local/bin/culse-agent"
command_user="culse-agent:culse-agent"
pidfile="/run/${RC_SVCNAME}.pid"

# This script runs as root, so agent.env is read as data and never sourced.
culse_hub="$(sed -n 's/^CULSE_HUB=//p' /etc/culse-agent/agent.env 2>/dev/null | head -n 1)"
case "$culse_hub" in
    ws://?*|wss://?*) ;;
    *) culse_hub="" ;;
esac
case "$culse_hub" in
    *[!A-Za-z0-9._~:/%+=,\[\]-]*) culse_hub="" ;;
esac

command_args="--hub ${culse_hub} --token-file /etc/culse-agent/agent.token"

if command -v supervise-daemon >/dev/null 2>&1; then
    supervisor="supervise-daemon"
    respawn_delay=5
else
    command_background="yes"
fi

depend() {
    need net
    after firewall
}

start_pre() {
    if [ -z "$culse_hub" ]; then
        eerror "CULSE_HUB in /etc/culse-agent/agent.env is missing or not a plain ws:// or wss:// URL"
        return 1
    fi
}
EOF
    else
        cat > "$SVC" <<'EOF'
#!/sbin/openrc-run

name="culse-hub"
description="culse monitoring hub"
command="/usr/local/bin/culse-hub"
command_args="-c /etc/culse/culse.ini"
command_user="culse:culse"
pidfile="/run/${RC_SVCNAME}.pid"
# The hub logs to stderr, and the first start prints the generated admin password there, so the
# log is private to the service. OpenRC does not rotate it: add a logrotate rule with
# copytruncate for /var/log/culse-hub.log on long-lived hosts.
output_log="/var/log/culse-hub.log"
error_log="/var/log/culse-hub.log"

if command -v supervise-daemon >/dev/null 2>&1; then
    supervisor="supervise-daemon"
    respawn_delay=5
else
    command_background="yes"
fi

depend() {
    need net
    after firewall
}

start_pre() {
    checkpath --file --owner culse:culse --mode 0600 /var/log/culse-hub.log
}
EOF
    fi
fi
publish bin "$TARGET_BIN" root:root 0755
if [ "$INIT_SYS" = systemd ]; then
    publish service "$SERVICE" root:root 0644
else
    publish service "$SERVICE" root:root 0755
    if [ "$ROLE" = hub ] && [ -d /etc/logrotate.d ] && [ ! -e /etc/logrotate.d/culse-hub ]; then
        cat > "$WORK/rotation" <<'ROTATE'
/var/log/culse-hub.log {
    weekly
    rotate 4
    compress
    copytruncate
    missingok
    notifempty
}
ROTATE
        publish rotation /etc/logrotate.d/culse-hub root:root 0644
    fi
fi
ACTIVATING=1
if [ "$INIT_SYS" = systemd ]; then
    systemctl daemon-reload
    systemctl enable "$BIN_NAME"
else
    rc-update add "$BIN_NAME" default
fi
restart_checked
echo "Installed and restarted $BIN_NAME via $INIT_SYS."
if [ "$ROLE" = hub ]; then
    echo "The first sign-in password for admin appears once in the private service log. Change it after sign-in."
fi
