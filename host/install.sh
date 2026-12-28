#!/usr/bin/env bash
# Installs Tele2Drive on a CasaOS server. Safe to run again (also the way to update).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
cd "$(dirname "$(readlink -f "$0")")/.."
for c in docker jq curl openssl mkfs.ext4 chattr; do command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 1; }; done
[ -S /var/run/rclone/rclone.sock ] || { echo "CasaOS's rclone service is not running" >&2; exit 1; }
umask 077

# Secrets: readable by root and the container's user only.
install -d -m 0700 /etc/tele2drive
install -d -m 0500 -o 1000 -g 1000 /etc/tele2drive/container
for f in secret.key webdav.token; do
  p=/etc/tele2drive/container/$f
  if [ ! -s "$p" ]; then openssl rand -hex 32 > "$p"; fi
  chown 1000:1000 "$p"; chmod 0400 "$p"
done
install -d -m 0755 /DATA/AppData/tele2drive
install -d -m 0700 -o 1000 -g 1000 /DATA/AppData/tele2drive/data

# Upload cache on its own volume, so that a huge copy cannot fill the server's disk.
install -d -m 0700 /var/lib/tele2drive /var/lib/tele2drive/cache
IMG=/var/lib/tele2drive/cache.img
if [ ! -e "$IMG" ]; then
  truncate -s "${T2D_CACHE_SIZE:-20G}" "$IMG.new"
  mkfs.ext4 -q -m 0 -E lazy_itable_init=1,lazy_journal_init=1 "$IMG.new"
  mv "$IMG.new" "$IMG"
fi
# CasaOS's rclone runs without HOME, so its cache is under /tmp/rclone unless configured otherwise.
RCACHE=${T2D_RCLONE_CACHE:-/tmp/rclone}
unit() { systemd-escape -p --suffix=mount "$1"; }
C=/var/lib/tele2drive/cache
printf '[Unit]\nDescription=Tele2Drive upload cache volume\n[Mount]\nWhat=%s\nWhere=%s\nType=ext4\nOptions=loop,discard,noatime,nosuid,nodev,noexec\n[Install]\nWantedBy=multi-user.target\n' "$IMG" "$C" > "/etc/systemd/system/$(unit $C)"
binds=()
for d in vfs vfsMeta; do
  w="$RCACHE/$d/tele2drive"; u=$(unit "$w"); binds+=("$u")
  printf '[Unit]\nDescription=Tele2Drive cache for rclone (%s)\n# /tmp is emptied at boot by systemd-tmpfiles-setup, which runs after normal mounts: mount later than that.\nDefaultDependencies=no\nConflicts=umount.target\nBefore=umount.target\nRequires=%s\nAfter=%s systemd-tmpfiles-setup.service\n[Mount]\nWhat=%s\nWhere=%s\nType=none\nOptions=bind\n[Install]\nWantedBy=multi-user.target\n' "$d" "$(unit $C)" "$(unit $C)" "$C/$d" "$w" > "/etc/systemd/system/$u"
done
chmod 0644 /etc/systemd/system/*tele2drive*.mount
systemctl daemon-reload
systemctl enable -q --now "$(unit $C)"
install -d -m 0700 "$C/vfs" "$C/vfsMeta"
systemctl enable -q --now "${binds[@]}"

install -m 0755 host/tele2drive-drive /usr/local/sbin/tele2drive-drive
install -m 0644 host/tele2drive-drive.service host/tele2drive-drive.timer /etc/systemd/system/
systemctl daemon-reload

docker compose up -d --build --wait
tele2drive-drive patience
tele2drive-drive add
systemctl enable -q --now tele2drive-drive.timer
echo "Installed. Open the setup page through an SSH tunnel: http://localhost:8978"
