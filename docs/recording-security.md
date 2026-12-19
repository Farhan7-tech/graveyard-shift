# Recording security (OBS)

Facts inspected on 2026-12-17.

## Findings

- OBS Studio 32.1.2, obs-websocket 5.7.3.
- Password authentication is on.
- TCP port 4455 listens on all interfaces (`::`). OBS offers no loopback-only setting in its settings dialog.
- The PC's Wi-Fi profile is **Public**.
- An existing inbound allow rule for OBS applies to Public networks.

**Risk:** other devices on the same network can reach the WebSocket password prompt. They cannot control OBS without the password, but the prompt is exposed.

## Recommended (owner only, as administrator)

- Add an inbound **block** rule for TCP 4455, or disable the WebSocket server whenever not recording.
- Keep password authentication on.
- Never share the OBS config folder (it holds the WebSocket password).

**No firewall change was made.** Nothing in this repository changes firewall rules.

## What the recorder captures

- One OBS **browser source** showing a local page at `127.0.0.1`.
- No desktop, no window capture, no audio.
- Page content passes through a sanitizer before display.
- A separate OBS profile is used for recording.
- The WebSocket password is read at run time and is never stored or printed.
