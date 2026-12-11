#!/usr/bin/env bash
# Increment 20 (R22, R24): checks, on an installed runner, the settings a build step really runs with.
#   1. The memory and warning helpers give the expected results for fixed memory and swap sizes.
#   2. Normal case: a build step runs with the lower priority (nice 10, OOM score adjustment 800, CPU and
#      I/O weight 20, best-effort I/O class 7) and, read back from systemd, with every sandbox setting.
#   3. Fallback case: when this systemd refuses a priority setting, the one-line notice is printed, the
#      build step still runs with every sandbox setting and without the priority settings, and a failing
#      build step still fails.
# The I/O weight is read back from systemd only: whether the kernel applies it depends on the I/O scheduler.
set -euo pipefail
set +x
[[ $EUID == 0 && $# == 0 ]] || { printf 'usage: sudo build-unit-probe.sh\n' >&2; exit 64; }
deploy_src=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../deploy" && pwd)
# shellcheck source=deploy/lib.sh
source "$deploy_src/lib.sh"
set +x

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
expect() { [[ $2 == "$3" ]] || fail "$1: expected [$3], got [$2]"; printf 'ok: %s\n' "$1"; }

printf '==> memory helpers (fixed numbers)\n'
build_priority_compute 4000000 0
expect 'priority settings without swap' "${build_priority_props[*]}" \
    '--property=Nice=10 --property=CPUWeight=20 --property=IOWeight=20 --property=IOSchedulingClass=best-effort --property=IOSchedulingPriority=7 --property=OOMScoreAdjust=800'
build_priority_compute 4000000 2097152
expect 'memory settings with swap' "${build_priority_props[*]: -2}" \
    '--property=MemoryHigh=3290431488 --property=MemoryMax=5706350592'
build_priority_compute 1000000 2097152
expect 'soft limit never below 768 MB' "${build_priority_props[-2]}" '--property=MemoryHigh=805306368'
build_priority_compute 2000000 102400
expect 'hard limit never below the memory' "${build_priority_props[-1]}" '--property=MemoryMax=2047868928'
expect 'no warning with enough memory' "$(build_memory_warning 2000000 1000000)" ''
expect 'warning without swap' "$(build_memory_warning 1900000 0)" \
    'ReadyPackets: Low memory and no swap: building now can slow the portal and interrupt background jobs. Start maintenance first, or add swap (see UPGRADE.md).'
expect 'warning with little swap' "$(build_memory_warning 1000000 1000000)" \
    'ReadyPackets: Low memory: building now can slow the portal and interrupt background jobs. Start maintenance first (see UPGRADE.md).'

work=$(mktemp -d /var/cache/readypackets-build/ci-probe.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
chown readypackets-build:readypackets-build "$work"
cd "$work"
sandbox='CapabilityBoundingSet=
Group=readypackets-build
InaccessiblePaths=/etc/readypackets
KillMode=control-group
NoNewPrivileges=yes
PrivateDevices=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths='"$work"' /var/cache/readypackets-build
UMask=0022
User=readypackets-build'

# probe <unit> <output file>: runs a build step that reports its own priority, and reads its unit settings
# from systemd while it runs.
probe() {
    local unit=$1 out=$2 pid i
    build_unit=$unit
    build_as_user /bin/sh -c 'cat /proc/self/oom_score_adj; nice; sleep 6' >"$out" &
    pid=$!
    for ((i = 0; i < 50; i++)); do
        [[ $(systemctl is-active "$unit.service" 2>/dev/null) == active ]] && break
        sleep 0.1
    done
    systemctl show "$unit.service" -p User,Group,UMask,NoNewPrivileges,ProtectSystem,ProtectHome,PrivateTmp,PrivateDevices,CapabilityBoundingSet,KillMode,InaccessiblePaths,ReadWritePaths |
        sort >"$out.sandbox"
    systemctl show "$unit.service" -p Nice,CPUWeight,IOWeight,IOSchedulingClass,IOSchedulingPriority,OOMScoreAdjust,MemoryHigh,MemoryMax \
        >"$out.priority"
    if [[ -r /sys/fs/cgroup/system.slice/$unit.service/cpu.weight ]]; then
        cat "/sys/fs/cgroup/system.slice/$unit.service/cpu.weight" >"$out.cpu"
    fi
    wait "$pid" || fail "the probe build step failed ($unit)"
    build_unit=''
}
prop() { sed -n "s/^$1=//p" "$2"; }

printf '==> normal case\n'
build_priority=unset build_priority_props=()
expect 'preflight notice' "$(build_priority_prepare)" ''
build_priority_prepare
expect 'priority state' "$build_priority" on
probe rp-ci-build-probe "$work/normal"
expect 'OOM score adjustment' "$(sed -n 1p "$work/normal")" 800
expect 'nice level' "$(sed -n 2p "$work/normal")" 10
expect 'sandbox settings' "$(cat "$work/normal.sandbox")" "$sandbox"
expect 'Nice' "$(prop Nice "$work/normal.priority")" 10
expect 'CPUWeight' "$(prop CPUWeight "$work/normal.priority")" 20
expect 'IOWeight' "$(prop IOWeight "$work/normal.priority")" 20
case $(prop IOSchedulingClass "$work/normal.priority") in
    2 | best-effort) printf 'ok: IOSchedulingClass\n' ;;
    *) fail "IOSchedulingClass: $(prop IOSchedulingClass "$work/normal.priority")" ;;
esac
expect 'IOSchedulingPriority' "$(prop IOSchedulingPriority "$work/normal.priority")" 7
expect 'OOMScoreAdjust' "$(prop OOMScoreAdjust "$work/normal.priority")" 800
if (($(meminfo_kb SwapTotal) > 0)); then
    expect 'MemoryHigh (swap on)' "--property=MemoryHigh=$(prop MemoryHigh "$work/normal.priority")" "${build_priority_props[-2]}"
    expect 'MemoryMax (swap on)' "--property=MemoryMax=$(prop MemoryMax "$work/normal.priority")" "${build_priority_props[-1]}"
else
    expect 'MemoryMax (no swap)' "$(prop MemoryMax "$work/normal.priority")" infinity
fi
if [[ -e $work/normal.cpu ]]; then expect 'cgroup cpu.weight' "$(cat "$work/normal.cpu")" 20; else printf 'skip: cgroup cpu.weight not exposed\n'; fi
if build_as_user /bin/false; then fail 'a failing build step succeeded (normal case)'; fi
printf 'ok: a failing build step fails (normal case)\n'

printf '==> fallback case (this systemd refuses one priority setting)\n'
build_priority=unset build_priority_props=()
build_priority_compute "$(meminfo_kb MemTotal)" "$(meminfo_kb SwapTotal)"
build_priority_props+=(--property=NoSuchSetting=1)
expect 'fallback notice' "$(build_priority_prepare)" 'ReadyPackets: build priority settings not supported here; building without them'
build_priority_prepare >/dev/null
expect 'priority state' "$build_priority" off
probe rp-ci-build-probe-fallback "$work/fallback"
[[ $(sed -n 1p "$work/fallback") != 800 ]] || fail 'fallback kept the OOM score adjustment'
[[ $(sed -n 2p "$work/fallback") != 10 ]] || fail 'fallback kept the nice level'
expect 'sandbox settings (fallback)' "$(cat "$work/fallback.sandbox")" "$sandbox"
[[ $(prop CPUWeight "$work/fallback.priority") != 20 ]] || fail 'fallback kept the CPU weight'
[[ $(prop IOWeight "$work/fallback.priority") != 20 ]] || fail 'fallback kept the I/O weight'
[[ $(prop OOMScoreAdjust "$work/fallback.priority") != 800 ]] || fail 'fallback kept OOMScoreAdjust'
printf 'ok: no priority settings on the fallback unit\n'
expect 'MemoryMax (fallback)' "$(prop MemoryMax "$work/fallback.priority")" infinity
if build_as_user /bin/false; then fail 'a failing build step succeeded (fallback case)'; fi
printf 'ok: a failing build step fails (fallback case)\n'
printf 'build-unit probe passed\n'
