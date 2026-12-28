# Tele2Drive for CasaOS

Shows a private Telegram channel as a drive in CasaOS Files, usable by other apps on the server.
Unofficial. Based on [Xerife TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco) by Xerife Tech,
[Tele2Drive](https://github.com/dimzfrantic/Tele2Drive) by dimzfrantic and
[Tele2DriveFN](https://github.com/gdjbdg5467/Tele2DriveFN) by gdjbdg5467. Not affiliated with Telegram.

> Keep a second copy of anything important. Telegram is not a backup service and can close accounts.

## How it works

```
CasaOS Files, Jellyfin, ... -> /mnt/tele2drive -> CasaOS's rclone service -> 127.0.0.1:8978 (container) -> Telegram
```

The container needs no privileges. CasaOS's own rclone service mounts the drive, the way it mounts Google Drive.

## Install (needs CasaOS on Linux, amd64 or arm64)

```bash
sudo git clone https://github.com/ssuvamm/tele2drive-casaos /DATA/AppData/tele2drive/app
sudo bash /DATA/AppData/tele2drive/app/host/install.sh
```

The setup page only listens on the server itself. Open it through a tunnel, then go to <http://localhost:8978>:

```bash
ssh -N -L 8978:127.0.0.1:8978 user@server
```

Choose a page password, enter your `api_id` and `api_hash` from <https://my.telegram.org/apps>, and scan the QR code.
The drive appears under Location in CasaOS Files within a minute. To update, run `git pull` in that folder and `install.sh` again.

## Using the drive in other apps

Mount the parent folder with `rslave`, so that the app keeps seeing the drive after it was remounted:

```yaml
services:
  jellyfin:
    environment: { PUID: 1000, PGID: 1000 }
    volumes:
      - /mnt:/mnt:rslave
```

The files are then in `/mnt/tele2drive`. They belong to user 1000. Do not put databases or app settings on the drive.

## Good to know

- **Telegram slows down uploads of accounts without Premium.** The allowance is not published. During one large copy the
  speed fell from about 6 MB/s to 32 KB/s after roughly 100 GB. The drive waits as Telegram asks and carries on by
  itself; reading still worked. The log then says `Telegram is limiting the upload speed`.
- Copies go to a 20 GB cache volume first and are uploaded about 30 seconds after a file is closed. Until then the
  file exists only on the server. A copy that does not fit in the cache fails with an error; copy big sets in batches.
- **Eject** in CasaOS removes the drive until you run `sudo tele2drive-drive add`.
- Deleting a file on the drive deletes it from the channel. There is no recycle bin.
- Files over 1.9 GB are split into parts. The file list is backed up to the channel every 5 minutes, and restored
  when you sign in on a new server.
- With encryption on, enter the encryption password on the page after every restart of the container. Uploads wait
  until then. File names are not hidden: they are in the file list stored in the channel.

## Security

- The page and API need the password; WebDAV needs a random 256-bit token that is never sent to the browser.
- Listens on 127.0.0.1 only, refuses unknown host names and cross-site requests, slows down password guessing.
- The Telegram session and app key are encrypted on disk with `/etc/tele2drive/container/secret.key`. That protects
  copies of the data folder, not against someone with root on the server.
- The container runs as user 1000, read-only, without capabilities.
- The Telegram library (`telegram` 2.26) is no longer maintained, and `npm audit` lists problems in its HTML parser,
  which this app does not use. Moving to its successor `teleproto` is planned.

## Commands

| | |
|---|---|
| `sudo tele2drive-drive status` | is the drive registered and mounted, is Telegram connected |
| `sudo tele2drive-drive add` / `remove` | bring the drive back / take it away |
| `sudo docker logs tele2drive` | log |
| `sudo bash host/uninstall.sh [--purge]` | uninstall |
| `cd server && npm ci --omit=optional --ignore-scripts`, copy `shims/*` to `server/node_modules/`, then `node --test test/*.test.js` | run the tests |

## Credits and license

Created by Xerife Tech; this is a modified, unofficial version. [NOTICE.md](NOTICE.md) lists the authors and what was
changed. The terms of the original program apply: [LICENCA.txt](LICENCA.txt), in English [LICENSE](LICENSE). Free to use,
not for sale. How it works inside: [docs/DESIGN.md](docs/DESIGN.md).
