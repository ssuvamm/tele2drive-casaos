# Credits and changes

**Created by Xerife Tech.** This is an unofficial, modified version. It is not the original program and is not endorsed
by any of the people below.

| Work | Author | What comes from it |
|---|---|---|
| [Xerife TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco) | Xerife Tech | the original program: Telegram as a drive, index format, streaming upload, encryption design |
| [Tele2Drive](https://github.com/dimzfrantic/Tele2Drive) | dimzfrantic | English version; this repository is a fork of it |
| [Tele2DriveFN](https://github.com/gdjbdg5467/Tele2DriveFN) | gdjbdg5467 | server version without Electron, WebDAV and Docker groundwork |
| [Tele2Drive, linux-macos](https://github.com/cprite/Tele2Drive) | cprite | the idea of replacing a connection that stopped answering |

The terms in [LICENCA.txt](LICENCA.txt) (Portuguese, authoritative) and [LICENSE](LICENSE) (English) apply. In short:
free to use, no selling or bundling into paid packages, and no passing off a modified version as the original.
This is not an OSI open source licence.

Bundled at build time under their own licences: `telegram` (GramJS, MIT), `qrcode` (MIT), `big-integer` (Unlicense).

## What this version changes

- Runs on CasaOS and appears under Location in Files, mounted by CasaOS's own rclone service. The container needs no
  FUSE, no root and no capabilities.
- Password-protected setup page. In Tele2DriveFN the page handed the WebDAV token to every visitor.
- Telegram session and app key encrypted on disk.
- File list: restored on first sign-in instead of being overwritten by an empty backup; damaged files are set aside;
  one list per Telegram account; three backups kept in the channel.
- Refuses to move a folder into itself or over its parent, which used to drop its files.
- Uploads are refused while encryption is locked (they used to go out unencrypted), and a second encryption key can no
  longer replace the first.
- An upload counts as done only when Telegram reports the full size.
- Unanswered requests time out and are sent again; closed connections stay closed.
- File dates are kept.
- Upload cache on its own volume with a fixed size.
