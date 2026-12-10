#!/usr/bin/env bash
# Makes a GitHub-hosted Ubuntu 26.04 runner look like a newly provisioned server before
# deploy/auto-install.sh is tried on it: the database, web servers and Node.js toolchain that the runner
# image ships are removed, and the checked-out commit is cloned into a root-owned directory, which is what
# the installation guide tells an operator to do.
#
#   native-install-prepare.sh <portal-host> <alias-host> [without-universe]
#
# "without-universe" also switches off Ubuntu's "universe" package component, as minimal server images do.
set -euo pipefail
[[ $EUID == 0 && ($# == 2 || ($# == 3 && $3 == without-universe)) ]] ||
    { echo 'usage: sudo native-install-prepare.sh <portal-host> <alias-host> [without-universe]' >&2; exit 64; }
[[ ${GITHUB_ACTIONS:-} == true ]] || { echo 'this script removes software; it only runs on a CI runner' >&2; exit 1; }
readonly source_dir=${GITHUB_WORKSPACE:?} target=/opt/readypackets-src
export DEBIAN_FRONTEND=noninteractive

systemctl stop mysql.service nginx.service apache2.service 2>/dev/null || true
mapfile -t packages < <(dpkg-query --show --showformat='${Package}\n' |
    grep -E '^(mysql-|libmysqlclient|nginx|libnginx|apache2|certbot|python3-certbot|python3-acme|ffmpeg$)' || true)
if ((${#packages[@]})); then apt-get purge --yes --quiet "${packages[@]}"; fi
apt-get autoremove --purge --yes --quiet
rm -rf /etc/mysql /var/lib/mysql /var/lib/mysql-files /var/lib/mysql-keyring /var/log/mysql \
    /etc/nginx /var/log/nginx /var/www/html /etc/apache2 /etc/letsencrypt
rm -f /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg
hash -r
for tool in mysql mysqld nginx apache2 certbot; do
    if command -v "$tool" >/dev/null; then echo "still present after the clean-up: $tool" >&2; exit 1; fi
done
[[ ! -x /usr/bin/ffmpeg ]] || { echo 'packaged ffmpeg is still present after the clean-up' >&2; exit 1; }
# A listener on a port the portal needs fails the job. One case gets its own message and exit code (75): some
# GitHub-hosted runners run their own "outbound-proxy" on a loopback address other than 127.0.0.1 (seen on
# 127.0.0.2:443). That runner can't be used for this job; a re-run gets another runner. deploy/auto-install.sh
# keeps refusing such a host, so nothing is tolerated here: the job still fails, only the message differs.
mapfile -t busy < <(ss -Hltnp | awk '$4 ~ /:(80|443|3306|5000)$/')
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

if [[ ${3:-} == without-universe ]]; then
    sources=/etc/apt/sources.list.d/ubuntu.sources
    grep -Eq '^Components:.* universe' "$sources" || { echo "unexpected package sources layout in $sources" >&2; cat "$sources" >&2; exit 1; }
    sed -i -E '/^Components:/ s/ (universe|multiverse)//g' "$sources"
    apt-get update --quiet
    if [[ -n $(apt-cache policy certbot | awk '$1 == "Candidate:" && $2 != "(none)" { print $2 }') ]]; then
        echo 'certbot is still installable although universe was switched off' >&2; exit 1
    fi
    echo 'Prepared without the universe component.'
fi

# The test names resolve to this machine, as a DNS record would on a real server.
printf '127.0.0.1 %s %s\n' "$1" "$2" >> /etc/hosts

# The runner image leaves /opt writable by everyone, with a default ACL that makes new files writable by
# everyone too; a server has a plain root-owned /opt, and the installer insists on that.
getfacl --absolute-names /opt 2>/dev/null || true
if command -v setfacl >/dev/null; then setfacl --remove-all --remove-default /opt; fi
chown root:root /opt
chmod 0755 /opt
rm -rf -- "$target"
umask 022
git -c safe.directory="$source_dir" clone --quiet --no-hardlinks "$source_dir" "$target"
git -C "$target" -c advice.detachedHead=false checkout --quiet --detach "$(git -c safe.directory="$source_dir" -C "$source_dir" rev-parse HEAD)"
chown -R root:root "$target"
stat -c 'clone: %U:%G %A %n' /opt "$target" "$target/deploy/auto-install.sh"
printf 'Prepared: %s, %s, commit %s\n' "$(. /etc/os-release; echo "$PRETTY_NAME")" "$(uname -m)" "$(git -C "$target" rev-parse HEAD)"
free -m | sed -n '1,3p'
df -h / | tail -1
