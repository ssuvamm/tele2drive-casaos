#!/usr/bin/env bash
# Removes Tele2Drive from the server. Your files stay in Telegram.
# Keeps settings and keys unless called with --purge. Files still waiting to be uploaded are lost with --purge.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
cd "$(dirname "$(readlink -f "$0")")/.."
systemctl disable -q --now tele2drive-drive.timer || true
tele2drive-drive remove || true
docker compose down
rm -f /etc/systemd/system/tele2drive-drive.{service,timer} /usr/local/sbin/tele2drive-drive /etc/systemd/system/rclone.service.d/tele2drive.conf
rmdir /etc/systemd/system/rclone.service.d 2>/dev/null || true
if [ "${1:-}" = --purge ]; then
  for m in /tmp/rclone/vfs/tele2drive /tmp/rclone/vfsMeta/tele2drive /var/lib/tele2drive/cache; do
    u=$(systemd-escape -p --suffix=mount "$m"); systemctl disable -q --now "$u" || true
    if mountpoint -q "$m"; then echo "$m is still mounted, stopping here" >&2; exit 1; fi
    rm -f "/etc/systemd/system/$u"
  done
  rm -rf /var/lib/tele2drive /etc/tele2drive /DATA/AppData/tele2drive/data
fi
systemctl daemon-reload
echo "Removed."
