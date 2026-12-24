#!/usr/bin/env bash
# Knowledge attachment rows whose file is absent from storage, with the INSTALLED release (no upgrade needed;
# the portal may be running or stopped). See docs/operations/BACKUP_AND_RESTORE.md section 2a.
#   sudo bash deploy/knowledge-orphans.sh            dry run: lists the rows, changes nothing
#   sudo bash deploy/knowledge-orphans.sh --apply    asks for "REMOVE <count>" on the terminal, then removes them
#   sudo bash deploy/knowledge-orphans.sh --apply --assert-storage-mounted
#       LAST RESORT (section 2a): asserts that the storage directory is the mounted storage volume when no older
#       witness file exists; prints the mount and asks for a second typed phrase.
set -euo pipefail
set +x
export PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
[[ $EUID == 0 ]] || { printf '%s\n' 'ReadyPackets: run as root from the reviewed native deployment checkout.' >&2; exit 1; }
deploy_src=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
# shellcheck source=deploy/lib.sh
source "$deploy_src/lib.sh"
if [[ $# == 0 ]]; then
    lock_deploy
    [[ -f "$base/current/dist/ops/knowledge-orphans.js" ]] || die 'the installed release has no knowledge-orphans tool'
    ops_run --pipe "$node" dist/ops/knowledge-orphans.js </dev/null
elif [[ ($# == 1 && $1 == --apply) || ($# == 2 && $1 == --apply && $2 == --assert-storage-mounted) ]]; then
    [[ -r /dev/tty && -w /dev/tty ]] || die 'the apply step needs an interactive terminal for the typed confirmation'
    lock_deploy
    [[ -f "$base/current/dist/ops/knowledge-orphans.js" ]] || die 'the installed release has no knowledge-orphans tool'
    ops_run --pty "$node" dist/ops/knowledge-orphans.js "$@" </dev/tty
else
    printf '%s\n' 'Usage: sudo bash deploy/knowledge-orphans.sh [--apply [--assert-storage-mounted]]' >&2
    exit 64
fi
