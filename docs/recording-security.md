# Recording security (OBS)

Use a dedicated OBS profile for the demo. Keep workstation details, network settings and diagnostic screenshots in private notes.

## Before recording

- Disable the OBS WebSocket server when automation is unnecessary.
- If the recorder needs it, keep authentication enabled and restrict inbound connections to the intended client. A local browser source alone does not restrict WebSocket access.
- Check the active network and firewall rules on the recording host. Stop if access is broader than intended.
- Keep credentials and OBS configuration files outside the repository.

## What the recorder captures

- One OBS **browser source** showing a local page at `127.0.0.1`.
- No desktop, no window capture, no audio.
- Page content passes through a sanitizer before display.
- A separate OBS profile is used for recording.
- The WebSocket password is read at run time and is never stored or printed.

## Before sharing

Review the exported video at full resolution, including transitions and terminal output. Check for credentials, account details, personal paths and private hostnames. Share only the reviewed export. Keep raw captures and the OBS profile private.
