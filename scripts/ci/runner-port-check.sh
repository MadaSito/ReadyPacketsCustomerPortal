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
set -euo pipefail
(($#)) || { echo 'usage: sudo runner-port-check.sh <port>...' >&2; exit 64; }
for port in "$@"; do
    [[ $port =~ ^[1-9][0-9]{0,4}$ ]] || { echo "not a port number: $port" >&2; exit 64; }
done
ports=$(IFS='|'; echo "$*")

mapfile -t busy < <(ss -Hltnp | awk -v ports="$ports" '$4 ~ ":(" ports ")$"')
if ((${#busy[@]})); then
    runner_owned=true
    for line in "${busy[@]}"; do
        read -r _ _ _ local_address _ process <<<"$line"
        address=${local_address%:*}
        if [[ $address =~ ^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ && $address != 127.0.0.1 &&
            ${process:-} =~ ^users:\(\(\"outbound-proxy\",pid=[0-9]+,fd=[0-9]+\)\)$ ]]; then
            continue
        fi
        runner_owned=false
    done
    if $runner_owned; then
        for line in "${busy[@]}"; do
            read -r _ _ _ local_address _ <<<"$line"
            echo "runner not usable: a runner-owned process (outbound-proxy) listens on $local_address; re-run this job" >&2
        done
        ss -Hltnp >&2
        exit 75
    fi
    echo 'a port the portal needs is still in use:' >&2
    ss -Hltnp >&2
    exit 1
fi
