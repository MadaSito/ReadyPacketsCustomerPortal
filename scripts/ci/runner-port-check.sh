#!/usr/bin/env bash
# Fails a CI job when a port the portal needs is already in use on the runner.
#
#   sudo runner-port-check.sh <port>...
#
# A listener on any of the given ports fails the job. One case gets its own message and exit code (75): some
# GitHub-hosted runners run their own "outbound-proxy" on a loopback address other than 127.0.0.1 (seen on
# 127.0.0.2:443). That runner can't be used for this job; a re-run gets another runner. The installers
# (deploy/auto-install.sh, deploy/docker/install-vps.sh) keep refusing such a host, so nothing is tolerated here:
# the job still fails, only the message differs. Any other listener exits 1. In both cases the listeners and
# their owning processes are printed. Run as root so that ss can name the owning process.
#
# L-CI4 (a measurement plus a bounded wait): the listener table is printed on success too. When, and only when,
# every busy listener is that runner-owned outbound-proxy on port 443, the same check runs again every
# WAIT_INTERVAL seconds, at most WAIT_ATTEMPTS times (3 minutes), printing each attempt; if the proxy still holds
# the port after that, the job exits 75 exactly as before. Any other listener refuses at once, as before.
set -euo pipefail
(($#)) || { echo 'usage: sudo runner-port-check.sh <port>...' >&2; exit 64; }
for port in "$@"; do
    [[ $port =~ ^[1-9][0-9]{0,4}$ ]] || { echo "not a port number: $port" >&2; exit 64; }
done
ports=$(IFS='|'; echo "$*")

readonly WAIT_INTERVAL=10 WAIT_ATTEMPTS=18

# Sets busy (listeners on the given ports), runner_owned (every one is the runner's own outbound-proxy on a
# loopback address other than 127.0.0.1) and proxy_on_443 (runner_owned and every one is on port 443).
check_ports() {
    mapfile -t busy < <(ss -Hltnp | awk -v ports="$ports" '$4 ~ ":(" ports ")$"')
    runner_owned=true
    proxy_on_443=true
    local line local_address process address
    for line in "${busy[@]}"; do
        read -r _ _ _ local_address _ process <<<"$line"
        address=${local_address%:*}
        if [[ $address =~ ^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ && $address != 127.0.0.1 &&
            ${process:-} =~ ^users:\(\(\"outbound-proxy\",pid=[0-9]+,fd=[0-9]+\)\)$ ]]; then
            [[ ${local_address##*:} == 443 ]] || proxy_on_443=false
            continue
        fi
        runner_owned=false
        proxy_on_443=false
    done
}

attempt=0
while :; do
    check_ports
    if ((${#busy[@]} == 0)); then
        echo "ports free: $*; listeners on the runner (ss -Hltnp):"
        ss -Hltnp
        exit 0
    fi
    if ! $runner_owned; then
        echo 'a port the portal needs is still in use:' >&2
        ss -Hltnp >&2
        exit 1
    fi
    if $proxy_on_443 && ((attempt < WAIT_ATTEMPTS)); then
        attempt=$((attempt + 1))
        echo "waiting for the runner's own outbound-proxy to release port 443 (attempt $attempt of $WAIT_ATTEMPTS, next check in ${WAIT_INTERVAL} s):" >&2
        ss -Hltnp >&2
        sleep "$WAIT_INTERVAL"
        continue
    fi
    for line in "${busy[@]}"; do
        read -r _ _ _ local_address _ <<<"$line"
        echo "runner not usable: a runner-owned process (outbound-proxy) listens on $local_address; re-run this job" >&2
    done
    ss -Hltnp >&2
    exit 75
done
