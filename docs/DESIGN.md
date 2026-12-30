# Design notes

## Parts

| Path | Role |
|---|---|
| `server/server.js` | setup page API, sign-in, index backup, imports, WebDAV entry point |
| `server/lib/telegram.js` | Telegram connection, upload and download in pieces |
| `server/lib/webdav.js` | WebDAV server used by rclone |
| `server/lib/index-store.js` | file list: path -> Telegram messages |
| `server/lib/auth.js` | page password, sessions, encryption of secrets on disk |
| `server/lib/crypto.js` | optional file encryption (AES-256-CTR per file, key wrapped with scrypt + AES-256-GCM) |
| `ui/` | setup page |
| `host/tele2drive-drive` | registers and mounts the drive through CasaOS's rclone socket |
| `host/install.sh`, `host/uninstall.sh` | installation |
| `shims/` | plain JS stand-ins for two native websocket helpers |

## Why CasaOS's rclone

CasaOS lists every mount of its rclone service in the Files sidebar. Registering a WebDAV remote there gives a real
drive entry, including Eject, without giving the container mount rights. The remote has no `mount_point` field on
purpose: CasaOS would otherwise mount it at boot with its own options, before Telegram is connected.

A systemd timer runs `tele2drive-drive check` every 30 seconds. It mounts the drive when it is registered, not mounted,
and Telegram is connected. Eject deletes the registration, so the timer leaves it alone.

While unmounted, `/mnt/tele2drive` is immutable (`chattr +i`), so apps get an error instead of filling the server's disk.

## Telegram's speed limit

Telegram answers `FLOOD_PREMIUM_WAIT_N` when an account uploads faster than it allows. All uploads share one queue
(`Pace`): one such answer pauses the whole queue for the full time and halves the number of pieces sent at once.
Pausing only the refused piece is not enough, because the others are refused too and each refused piece is sent in vain.

A waiting upload must not outlive its client. Files up to 8 MB are read completely first, so a closed connection is
noticed; a new upload of the same path ends the old one. At most six uploads run at once, one while Telegram limits
the speed. Others get `503`, and rclone keeps the file in its cache and tries again.

Telegram forgets uploaded pieces after a while and then refuses the finished file (`FILE_PART_1_MISSING`). Measured at
32 KB/s: uploads of up to 43.9 minutes were accepted, one of about 45 was not. `PartSizer` therefore picks the size of
each Telegram message so that it takes about 20 minutes at the last measured speed: 1.9 GB when it is fast, 32 MB at
the least. An upload that will not make it in 40 minutes is ended after 5, and the next attempt uses smaller parts.

rclone waits 5 minutes for an answer, counted from the last byte it hands over. Up to 15 MB were seen waiting in network
buffers at that moment, which take about 8 minutes at 32 KB/s, so larger files failed at their end and started again.
Interim `102` replies do not reset that timer. The installer therefore sets `RCLONE_TIMEOUT=1h` for CasaOS's rclone
service (`rclone.service.d/tele2drive.conf`). This applies to every cloud drive in CasaOS. rclone is restarted for it
only when no other drive is mounted and nothing is being uploaded; otherwise it applies from its next restart.

## Cache

Writes go to rclone's cache and are uploaded 30 seconds after the file is closed. rclone cannot evict files that are
not uploaded yet, so its size limit alone does not protect the disk. The cache therefore is a 20 GB sparse image,
mounted at the two places rclone uses for this remote. Pending uploads survive restarts and are resumed.

CasaOS starts rclone without `HOME`, so the cache is in `/tmp/rclone`. `/tmp` is emptied at boot after normal mounts,
so these two mounts are ordered after `systemd-tmpfiles-setup`.

## Data safety rules

- The index is written to a new file, synced and renamed; the previous version stays as `.bak`.
- The index is on disk before replaced Telegram messages are deleted.
- The app is not "ready" until the index matches the signed-in account's channel. Nothing is backed up before that.
- Only messages uploaded by this app are ever deleted, and only when no file uses them any more.

## Tests

`test/server.test.js` runs the real server against a simulated Telegram, including kills and lost connections.
`test/telegram.test.js` runs the real transfer code against a stand-in connection.
