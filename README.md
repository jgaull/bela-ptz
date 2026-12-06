# bela-ptz

DJI Osmo Pocket 3 PTZ control via USB mouse. Runs as a systemd service on the belabox.

## Controls

| Click       | Action                                |
|-------------|---------------------------------------|
| Left click  | Toggle camera between FORWARD / BACKWARD (180°) |
| Right click | Re-center current mode (pan target + tilt 0) |

Override mouse device: `MOUSE_DEV=/dev/input/eventX node serve.js`

## Install

```bash
npm install
sudo node install.js
```

## Logs

```bash
journalctl -u bela-ptz -f
```

## Debugging flips that don't happen

`ptz-log.jsonl` (next to `serve.js`, rotated at 20MB) records the camera position every second while
streaming, plus every press and what the camera did in the 5 seconds after it. To list the presses and verdicts:

```bash
grep -hE '"type":"(press|resend|result|ignored)"' ptz-log.jsonl | tail -40
```

| Verdict | Meaning |
|---|---|
| `OK` | Camera ended up at the target |
| `NO_FLIP_BAD_READING` | The press reading put the camera on the opposite side from the last poll, so the "flip" went where it already was |
| `REVERSED_MID_MOVE` | Pressed again while still swinging, so it turned back; not evidence of a bad reading |
| `CAMERA_DID_NOT_MOVE` | Command accepted, but the camera stayed put |
| `STOPPED_SHORT` | Camera moved but didn't reach the target |
| `SUPERSEDED` | Another press arrived within 5 seconds |
| `ERROR` | The read or the command failed; see `error` |
| `UNKNOWN_NO_READING` | Position couldn't be read back afterwards |

`resend` lines mean the camera accepted a move but stayed still, so the same command was sent again (every 0.2s, up to 15 times).
`ignored` lines are presses dropped by the debounce or because the previous press was still running.
`PTZ_POLL_MS=0` turns the background polling off.
