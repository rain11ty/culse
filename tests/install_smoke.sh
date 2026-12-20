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
    is-active|is-enabled) test -e /tmp/started ;;
    restart) touch /tmp/started; if [ -e /tmp/fail ]; then rm /tmp/fail; exit 1; fi ;;
esac
STUB
for name in rc-service rc-update; do
    printf '#!/bin/sh\necho "$*" >> /tmp/ops\n' > "/tmp/bin/$name"
done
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
test -z "$(find /var/tmp -name 'culse-install.*' -print)"
echo "PASS installer preflight, IPv6, permissions, token inputs, rollback, symlinks and both init systems"
CONTAINER
