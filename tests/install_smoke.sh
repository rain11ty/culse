#!/bin/sh
# Exercise the installer only inside a disposable container. Service managers are stubbed.
set -eu
IMAGE=${CULSE_TEST_IMAGE:-alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e}
docker run --rm -i --network none -v "$PWD/packaging/install.sh:/installer.sh:ro" "$IMAGE" sh -eu <<'CONTAINER'
mkdir -p /etc/systemd/system /etc/init.d /var/tmp /usr/local/bin /tmp/bin
export PATH=/tmp/bin:$PATH
cat >/tmp/bin/systemctl <<'STUB'
#!/bin/sh
echo "$1" >> /tmp/ops
case "$1" in
    is-active) test -e /tmp/started ;;
    is-enabled) test -e /tmp/started && test ! -e /tmp/disabled ;;
    stop) rm -f /tmp/started ;;
    restart)
        touch /tmp/started
        if [ -e /tmp/fail ]; then rm /tmp/fail; exit 1; fi
        if [ -e /tmp/crash ]; then mv /tmp/crash /tmp/unstable; fi ;;
esac
STUB
cat >/tmp/bin/rc-service <<'STUB'
#!/bin/sh
case "$2" in status) exec systemctl is-active ;; *) exec systemctl "$2" ;; esac
STUB
printf '#!/bin/sh\necho "$*" >> /tmp/ops\n' > /tmp/bin/rc-update
# Advance past the instant at which a just-started process exits.
cat >/tmp/bin/sleep <<'STUB'
#!/bin/sh
test "$1" -ge 2 || exit 1
if [ -e /tmp/unstable ]; then rm -f /tmp/started /tmp/unstable; fi
STUB
for role in agent hub; do
    printf '#!/bin/sh\necho "culse-%s test"\n' "$role" > "/tmp/bin/$role"
done
chmod 755 /tmp/bin/*
reject() { if sh /installer.sh "$@" >/dev/null 2>&1; then echo 'Unexpected installer success' >&2; exit 1; fi; }
reject --role hub --init invalid --binary /tmp/bin/hub
reject --role hub --init systemd --listen '[:::]:100' --binary /tmp/bin/hub
reject --role hub --init systemd --sha256 bad --binary /tmp/bin/hub
reject --role hub --init systemd --sha256 "$(printf '%064d' 0)" --binary /tmp/bin/hub
test ! -e /etc/culse
test ! -e /tmp/ops
sh /installer.sh --role hub --init systemd --listen '[::]:28080' --binary /tmp/bin/hub
test "$(stat -c '%a:%U' /etc/culse)" = '750:root'
test "$(stat -c '%a:%U' /etc/culse/private)" = '700:culse'
grep -qx 'listen_addr = ::' /etc/culse/culse.ini
grep -qx restart /tmp/ops
# Enrollment downloads a pinned binary before redeeming, without putting
# either bearer on curl's command line. No network or real credentials.
digest=$(sha256sum /tmp/bin/agent | cut -d ' ' -f 1)
sed "s/^BUNDLE_AMD64=.*/BUNDLE_AMD64='$digest'/;s/^BUNDLE_ARM64=.*/BUNDLE_ARM64='$digest'/" /installer.sh >/joined.sh
cat >/tmp/bin/curl <<'CURL'
#!/bin/sh
set -eu
test "$1" = -q
case "$*" in *culse_join_*|*culse_tk_*|*--location*|*--insecure*|*--retry*) exit 2 ;; esac
out='' mode='' hdr=''
while [ "$#" -gt 0 ]; do
    case "$1" in
        --output) out=$2; shift ;;
        --header) hdr=$2; shift ;;
        https://probe.invalid/assets/culse-agent-linux-*.bin) mode=asset ;;
        https://probe.invalid/api/agent/enroll) mode=issue ;;
    esac
    shift
done
test -n "$out"
case "$mode" in
    asset)
        echo hit >>/tmp/downloads
        cp /tmp/bin/agent "$out"
        if [ -e /tmp/tamper ]; then echo 'modified' >>"$out"; fi ;;
    issue)
        test "$hdr" = '@-'
        IFS= read -r line
        test "$line" = "Authorization: Bearer culse_join_$(printf '%064d' 7)"
        echo hit >>/tmp/exchanges
        if [ -e /tmp/redirect ]; then printf 307; exit 0; fi
        if [ -e /tmp/denied ]; then printf 401; exit 0; fi
        if [ -e /tmp/bad ]; then printf 'not a token' >"$out"
        else printf 'culse_tk_%064d' 8 >"$out"; fi ;;
    *) exit 2 ;;
esac
printf 200
CURL
chmod 755 /tmp/bin/curl
join_node() {
    printf 'culse_join_%064d\n' 7 | sh /joined.sh --init systemd --hub wss://probe.invalid/ws/agent --enroll-stdin > /tmp/join.log 2>&1
}
rm -f /tmp/started
# Interactive enrollment must fail closed when there is no controlling terminal.
if sh /joined.sh --init systemd --hub wss://probe.invalid/ws/agent --enroll-prompt </dev/null >/tmp/no-tty.log 2>&1; then exit 1; fi
test ! -e /tmp/exchanges
grep -q 'interactive terminal' /tmp/no-tty.log
touch /tmp/tamper
if join_node; then exit 1; fi
test ! -e /tmp/exchanges
rm /tmp/tamper
for guard in redirect denied bad; do
    touch /tmp/"$guard"
    if join_node; then exit 1; fi
    test ! -e /etc/culse-agent/agent.token
    rm /tmp/"$guard"
done
join_node
test "$(wc -l </tmp/exchanges)" -eq 4
test "$(cat /etc/culse-agent/agent.token)" = "culse_tk_$(printf '%064d' 8)"
test "$(stat -c '%a:%U:%G' /etc/culse-agent/agent.token)" = '640:root:culse-agent'
if grep -Eq 'culse_join_|culse_tk_' /tmp/join.log /tmp/ops /etc/culse-agent/agent.env; then exit 1; fi
if join_node; then exit 1; fi
test "$(wc -l </tmp/exchanges)" -eq 4
# An upgrade never redeems a code, rewrites a service, or changes credentials.
upgrade() { sh /joined.sh --init "${1:-systemd}" --role agent --hub wss://probe.invalid/ws/agent --upgrade-agent; }
crash_after_restart() {
    : >/tmp/ops
    touch /tmp/crash /tmp/disabled
    if upgrade "$1" >/tmp/upgrade.log 2>&1; then echo "Missed early $1 exit" >&2; exit 1; fi
    grep -q 'Restoring previous files' /tmp/upgrade.log
    cmp /tmp/original-agent /usr/local/bin/culse-agent
    test -e /tmp/started
    test "$(grep -cx restart /tmp/ops)" -eq 2
    if grep -Eq '^(daemon-reload|disable|enable|del|add)' /tmp/ops; then exit 1; fi
    rm /tmp/disabled
}
sha256sum /etc/culse-agent/agent.token /etc/culse-agent/agent.env /etc/systemd/system/culse-agent.service > /tmp/before.sha
echo '# old' >> /usr/local/bin/culse-agent
cp /usr/local/bin/culse-agent /tmp/original-agent
crash_after_restart systemd
: >/tmp/downloads
: >/tmp/ops
if sh /joined.sh --init systemd --hub wss://other.invalid/ws/agent --upgrade-agent >/dev/null 2>&1; then exit 1; fi
for config in /etc/culse-agent/agent.env /etc/systemd/system/culse-agent.service; do
    mode=$(stat -c %a "$config")
    for unsafe in g+w o+w; do
        chmod "$unsafe" "$config"
        if upgrade >/dev/null 2>&1; then exit 1; fi
        chmod "$mode" "$config"
    done
done
test ! -s /tmp/ops
rm /tmp/started
if upgrade >/dev/null 2>&1; then exit 1; fi
touch /tmp/started
test ! -s /tmp/downloads
touch /tmp/tamper
if upgrade >/dev/null 2>&1; then exit 1; fi
rm /tmp/tamper
cmp /tmp/original-agent /usr/local/bin/culse-agent
touch /tmp/fail
if upgrade >/dev/null 2>&1; then exit 1; fi
cmp /tmp/original-agent /usr/local/bin/culse-agent
upgrade
cmp /tmp/bin/agent /usr/local/bin/culse-agent
: >/tmp/ops
: >/tmp/downloads
upgrade | grep -q 'already up to date'
test ! -s /tmp/downloads
if grep -qx restart /tmp/ops; then exit 1; fi
sha256sum -c /tmp/before.sha
test "$(wc -l </tmp/exchanges)" -eq 4
echo "PASS manual binary-only upgrade and rollback without credential changes"
# If activation fails after redemption the old file is restored locally.
# The Hub can never be asked to resurrect or replay a spent code.
rm /tmp/started
printf 'before-reinstall\n' >/etc/culse-agent/agent.token
touch /tmp/fail
if join_node; then exit 1; fi
test "$(wc -l </tmp/exchanges)" -eq 5
grep -qx 'before-reinstall' /etc/culse-agent/agent.token
grep -q 'already redeemed' /tmp/join.log
if grep -Eq 'culse_join_|culse_tk_' /tmp/join.log; then exit 1; fi
echo "PASS pinned enrollment, redirect denial, private token and active-service protection"
printf 'first-test\n' | sh /installer.sh --hub wss://probe.invalid/ws/agent --token-stdin --init systemd --binary /tmp/bin/agent
test "$(stat -c '%a:%U:%G' /etc/culse-agent/agent.token)" = '640:root:culse-agent'
grep -qx 'first-test' /etc/culse-agent/agent.token
printf 'next-test\n' >/tmp/token
chmod 600 /tmp/token
echo '# next release' >> /tmp/bin/agent
touch /tmp/fail
reject --hub wss://next.invalid/ws/agent --token-file /tmp/token --init systemd --binary /tmp/bin/agent
grep -qx first-test /etc/culse-agent/agent.token
grep -qx 'CULSE_HUB=wss://probe.invalid/ws/agent' /etc/culse-agent/agent.env
if grep -q 'next release' /usr/local/bin/culse-agent; then exit 1; fi
mv /etc/culse-agent/agent.token /tmp/protected
ln -s /tmp/protected /etc/culse-agent/agent.token
reject --hub wss://probe.invalid/ws/agent --token-file /tmp/token --init systemd --binary /tmp/bin/agent
grep -qx first-test /tmp/protected
rm /etc/culse-agent/agent.token
sh /installer.sh --hub wss://next.invalid/ws/agent --token-file /tmp/token --init openrc --binary /tmp/bin/agent
grep -qx next-test /etc/culse-agent/agent.token
test -x /etc/init.d/culse-agent
printf 'CULSE_HUB=wss://probe.invalid/ws/agent\n' >/etc/culse-agent/agent.env
cp /usr/local/bin/culse-agent /tmp/original-agent
sed -i '/^# next release$/d' /tmp/bin/agent
crash_after_restart openrc
grep -qx next-test /etc/culse-agent/agent.token
test -z "$(find /usr/local/bin /etc -name '*.rollback.*' -print)"
test -z "$(find /var/tmp -name 'culse-install.*' -print)"
# A failed restore keeps the private backup, never a stray staging file.
cat >/tmp/bin/mv <<'STUB'
#!/bin/sh
case "$*" in *.rollback.*) exit 1 ;; esac
exec /bin/mv "$@"
STUB
chmod 755 /tmp/bin/mv
touch /tmp/fail
if upgrade openrc >/tmp/rollback.log 2>&1; then exit 1; fi
grep -q 'Check rollback files' /tmp/rollback.log
cmp /tmp/original-agent /var/tmp/culse-install.*/bin.old
test -z "$(find /usr/local/bin /etc -name '*.rollback.*' -print)"
echo "PASS installer preflight, IPv6, permissions, token inputs, rollback, symlinks and both init systems"
CONTAINER
