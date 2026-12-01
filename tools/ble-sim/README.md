# ble-sim

BLE peripherals for testing Incyclist without the real hardware:

| Profile | Simulates |
|---|---|
| `ftms`, `hr` | an FTMS trainer or heart rate strap that [stalls](#trainer--heart-rate-strap-that-stalls) on demand |
| `click` | [Zwift Click controllers](#zwift-click), v2 (both pods) or first generation |

It uses **BlueZ's own GATT/advertising API over D-Bus** (python3, `dbus-python`, `gi`), so it works like a real
peripheral and needs no extra installs on a normal Linux desktop. Native Linux only: WSL has no Bluetooth adapter.

`bluetoothd` must be running. **Nothing else may use the adapter directly** (a bleno/noble process on the same
adapter breaks advertising). A lock file (`/tmp/ble-stall-sim-hci<N>.lock`) stops a second simulator from starting
on the same adapter. The adapter the simulator uses should not be the one the app under test uses.

## Zwift Click

```bash
python3 simulate.py --profile click --left-hci 1 --right-hci 0   # Click v2, both pods
python3 simulate.py --profile click --left-hci 1                 # Click v2, left pod only
python3 simulate.py --profile click --v1 --hci 1                 # first generation Click
```

One process runs all pods and takes the key presses. Each pod needs its own adapter.

| Option | Meaning |
|---|---|
| `--left-hci <n>`, `--right-hci <n>` | adapters of the two pods of a Click v2 |
| `--right-mode keys\|silent` | right pod: sends its own buttons (default, observed on a Zwift Ride), or nothing after the handshake (observed on one Click v2) |
| `--v1` | first generation Click on the adapter given with `--hci` |
| `--lock-after <s>` | stop sending buttons this long after a central connected, the link stays up |

### Keys

A single keystroke presses a button. A terminal reports no key release, so the simulator releases the button itself.

| Keyboard | Button |
|---|---|
| arrow keys | left pod d-pad |
| `-` | left pod "−" |
| `+` | right pod "+" |
| `a` `b` `y` `z` | right pod action buttons |
| `h`, then a button key | long press (1.5 s) |
| `l` | lock / unlock the pod |
| `s` `?` `q` | status, help, quit |

The left pod sends the buttons of both sides, the right pod only its own (as observed on a Zwift Ride). A button is
sent by every connected pod which has it. A first generation Click only has `+` and `-`.

Over SSH use `ssh -t`, so the keystrokes arrive. Without a terminal (a pipe) the simulator takes text lines instead,
e.g. `+`, `up`, `hold -`, `lock`, `quit`, and quits when the input is closed.

### What it simulates

| Part | Behaviour |
|---|---|
| Advertisement | name `Zwift Click`, service `FC82` (v1: `00000001-19ca-…`), manufacturer data of company `0x094A` with device type `0x0B` left, `0x0A` right, `0x09` v1 |
| Characteristics | `00000002` notify (buttons, keep alive), `00000003` write without response, `00000004` read + indicate |
| Handshake | answers `RideOn` and logs the bytes appended to it |
| Heartbeat | every 5 s after the handshake |
| Information request | `00 08 00` is answered on `00000004` with name, serial number and device type |

The adapter's alias is set to `Zwift Click` while the simulator runs, because a central may replace the advertised
name with the GAP device name. It is restored on exit (after a `kill -9`: `bluetoothctl system-alias <old name>`).

This reproduces what is known about the controllers. It cannot show how a real Click behaves beyond that.

## Trainer / heart rate strap that stalls

A trainer or strap that behaves like a healthy device until it **stalls**: the link stays up, but it stops sending
notifications and stops answering writes. This is what Incyclist saw on Linux/WebBLE (desktop issue 236): data
freezes, every control point write fails, and the app never recovers.

### Run

```bash
python3 simulate.py --hci 1 --stall-after 60                 # FTMS trainer, stalls 60 s after a central connected
python3 simulate.py --hci 1 --profile hr --name "HRM SIM"    # heart rate strap
python3 simulate.py --hci 1 --stall-mode cp-only             # data keeps flowing, control point hangs
```

| Option | Meaning |
|---|---|
| `--profile ftms\|hr` | FTMS trainer (Indoor Bike Data, Control Point, Feature) or Heart Rate service. Default `ftms` |
| `--name <name>` | advertised name |
| `--hci <n>` | adapter (`ls /sys/class/bluetooth`). Default 0 |
| `--stall-after <s>` | stall automatically this long after a central connected. Without it: only on command |
| `--stall-mode` | `silent` (default): no notifications, control point never answered. `data-only`, `cp-only`, or `disconnect` (drop the link, for comparison) |

Commands while running (type + Enter): `stall`, `resume`, `status`, `quit`.

While stalled in `silent`/`cp-only`, a control point write gets no answer: the simulator never completes the D-Bus
call, so BlueZ eventually times the ATT request out (about 25 s), and the central's write stays pending until then.

### Reproducing the freeze from desktop issue 236

1. `python3 simulate.py --hci 1 --stall-after 90`
2. Start Incyclist (dev build with the fixes) on another machine or adapter, pair "Stall Trainer SIM", start a ride.
3. After 90 s the simulator stalls. With the fixes: the device turns amber after 10 s, the restart is bounded
   (`restart adapter timeout` after 45 s, device turns red), and `resume` lets the app reconnect.
   Without them: amber forever, every write fails with "beyond buffer length".

### Limits

It cannot reproduce the trigger seen in the field (a GATT connect to an unrelated, unresponsive device such as
earbuds, while a ride is running). Keep a real BR/EDR audio device in range that is powered but not connectable, and
ride on WebBLE with and without the ride-time scan pause.

## Tests

```bash
python3 -m unittest discover -s tests -t .     # protocol, key, stall and lock logic, no Bluetooth needed
node e2e/central.js --sim-hci 1 --central-hci 0   # trainer only; needs a second adapter and the noble install of the devices repo
```

## Other programs' GATT services (PipeWire's BLE-MIDI server)

This applies to **both machines**: the one running the simulator, and a Linux machine running the app under test.
BlueZ on the simulator's side also reads the services of the central, so a BLE-MIDI server there drops the link too
("MIDI I/O: Failed to read initial request" in the Bluetooth log of the simulator's machine).

BlueZ serves **all** GATT applications registered on the adapter, not just the simulator's. A recent PipeWire /
WirePlumber (`bluez-midi.lua`) registers a *BLE-MIDI* service (`03b80e5a-ede8-4b33-a751-6ce34ec4c700`) whose
characteristic needs encryption. A BlueZ central that sees that service reads the MIDI characteristic, gets
"Insufficient Encryption", starts pairing, and drops the link when the pairing fails (seen with the Incyclist desktop
app on a Linux laptop: the link ended about a second after every connect, "Authentication Failure" in `btmon`).
Check what your adapter serves with `gatttool -i hciN -b <address> --primary`: only `1800`, `1801`, `180a` and the
simulator's service (`1826` / `180d`) should be listed.

To remove the MIDI service on the machine that runs the simulator, put this into
`~/.config/wireplumber/wireplumber.conf.d/90-no-ble-midi-server.conf` and run `systemctl --user restart wireplumber`
(audio is interrupted for a moment):

```
monitor.bluez-midi.servers = [ ]
```
