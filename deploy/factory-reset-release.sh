#!/usr/bin/env bash
# Release a started factory reset that cannot be continued from the portal (increment 25, contract A4), using the
# active release's host-only tool dist/ops/factory-reset-release.js. It runs as the service account in the same
# sandbox and with the same credentials as the web service, on this private terminal only. The tool shows the open
# run and asks for the portal host and the word ABANDON. It never turns maintenance off and never deletes, restores
# or starts anything.
#
#   sudo bash deploy/factory-reset-release.sh
#
# Exit codes are the tool's: 0 released, 1 refused or failed, 64 usage or confirmation, 78 configuration.
set -euo pipefail
set +x
export PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
[[ $EUID == 0 ]] || { printf '%s\n' 'ReadyPackets: run as root from the reviewed native deployment checkout.' >&2; exit 1; }
deploy_src=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
# shellcheck source=deploy/lib.sh
source "$deploy_src/lib.sh"
if (($#)); then
    printf '%s\n' 'Usage: sudo bash deploy/factory-reset-release.sh' >&2
    exit 64
fi
[[ -t 0 && -t 1 && -t 2 ]] ||
    { printf '%s\n' 'ReadyPackets: releasing a factory reset requires a private interactive terminal; do not pipe input or redirect output.' >&2; exit 64; }
[[ -L "$base/current" ]] || die 'no active installation was found'
lock_deploy
ops_run --pty "$node" dist/ops/factory-reset-release.js
