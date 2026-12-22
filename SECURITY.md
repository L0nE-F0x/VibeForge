# Security

Report a vulnerability privately: on GitHub, open **Security → Advisories → [Report a vulnerability](https://github.com/L0nE-F0x/VibeForge/security/advisories/new)**. Please don't open a public issue for it.

In scope:

- **The phone page's server** on `127.0.0.1:4737`: its pairing code (and, with **Pairing codes expire after 5 minutes** on, a code past its time still pairing), its API, anything it lets a phone do to a terminal, and its Remote Screen WebSocket bridge (`/api/screen/ws`, its own switch, single-use tickets, private `0700` `wayvnc` UNIX socket, Read-only Phone Mode, a removed phone's session ending, and stopping while locked when **Pause Phone access while locked** is on).
- **The Android widget** (`android-widget/`, published as `widget.apk`): how it keeps its pairing key, which addresses it sends it to, and which app it opens the phone page in.
- **Workspace sync** (Settings → Sync): the private Syncthing VibeForge runs on port 22737 once sync is on, how machines are paired, what a paired machine can make this one do, and how the bundled Syncthing is fetched and checked. A flaw in Syncthing itself goes to [Syncthing](https://syncthing.net/security/); tell us too, so the pinned version moves.
- **The control socket** that `vibeforge tell`, `inbox`, `task`, `apply` and `--voice` use, and its **Full** / **Voice only** / **Off** setting.
- **The update path**: the release check, the installer behind `vibe-forge.net/install`, and the in-app Update.
- **The window**: what a web page in the browser dock, a run's output or a file on disk can make the app do.
- **Settings → Security & privacy**: App Lock (getting past the lock, or reaching workspaces through the app while it's locked), Step-Up Auth (making one of the changes it guards without the passcode), Emergency Lockdown leaving a door open, Privacy / Streamer Mode showing what it masks, secret scrubbing missing a secret in saved run logs or diagnostics, the audit log and its file permissions, Protected paths letting Viby, a routine or a copy's setup reach a protected file, Strict Offline letting VibeForge itself reach the network, and secrets sealed with the system keyring (`keyring.json`, or the owner-only fallback).

Out of scope: what a coding CLI does with its own shell (allowed folders and Protected paths are a policy, not a sandbox), someone who already has your user account (App Lock guards VibeForge, not your files), and bugs in the CLIs themselves.

You'll get a first answer within a week. Fixes go into the next release, with credit in the changelog unless you'd rather not.
