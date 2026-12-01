#!/usr/bin/env python3
"""BLE peripherals for testing - see README.md.

Trainer / HRM that behaves like a healthy device until it "stalls":

  python3 simulate.py [--profile ftms|hr] [--name NAME] [--hci N]
                      [--stall-after SECONDS] [--stall-mode silent|data-only|cp-only|disconnect]

  Commands while running (type + Enter): stall | resume | status | quit

Zwift Click controllers, buttons are pressed with single keystrokes ("?" shows them):

  python3 simulate.py --profile click --left-hci N [--right-hci M] [--right-mode keys|silent] [--lock-after SECONDS]
  python3 simulate.py --profile click --v1 --hci N

Uses BlueZ (bluetoothd must be running); no root needed if your user may use the Bluetooth D-Bus API.
"""
import argparse
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sim.click import LOCAL_NAME, RIGHT_MODES   # noqa: E402
from sim.click_ble import run_click        # noqa: E402
from sim.lock import acquire_lock          # noqa: E402
from sim.models import FtmsTrainerModel, HeartRateModel   # noqa: E402
from sim.stall import MODES, PendingWrites, StallController   # noqa: E402

NOTIFY_INTERVAL_MS = 1000
DEFAULT_STALL_REPLY_DELAY = 3.0

# writes that are not answered while the device is stalled, see PendingWrites (set up in run())
pending_writes = PendingWrites(DEFAULT_STALL_REPLY_DELAY)


def log(*args):
    print(time.strftime('%H:%M:%S'), *args, flush=True)


def parse_args(argv=None):
    p = argparse.ArgumentParser(description='BLE trainer / HRM / Zwift Click simulator')
    p.add_argument('--profile', choices=['ftms', 'hr', 'click'], default='ftms')
    p.add_argument('--name')
    p.add_argument('--hci', type=int, default=0)
    p.add_argument('--stall-after', type=float, dest='stall_after', help='seconds after a central connected')
    p.add_argument('--stall-mode', choices=MODES, default='silent', dest='stall_mode')
    p.add_argument('--not-discoverable', action='store_true', dest='not_discoverable',
                   help='do not advertise the "LE General Discoverable" flag (BlueZ default)')
    p.add_argument('--stall-reply-delay', type=float, default=DEFAULT_STALL_REPLY_DELAY, dest='stall_reply_delay',
                   help='a control point write during a stall is answered with an error after this many seconds '
                        '(default 3). It is never left to BlueZ to time out: that crashed bluetoothd 5.85')
    p.add_argument('--adv-interval', type=int, default=100, dest='adv_interval',
                   help='advertising interval in ms (default 100, like a real trainer). 0 = BlueZ default')
    click = p.add_argument_group('profile click')
    click.add_argument('--left-hci', type=int, dest='left_hci', help='adapter of the left pod of a Click v2')
    click.add_argument('--right-hci', type=int, dest='right_hci', help='adapter of the right pod of a Click v2')
    click.add_argument('--right-mode', choices=RIGHT_MODES, default='keys', dest='right_mode',
                       help='right pod: sends its own buttons (default), or is "silent" after the handshake')
    click.add_argument('--v1', action='store_true', help='first generation Click on the adapter given with --hci')
    click.add_argument('--lock-after', type=float, dest='lock_after',
                       help='stop sending buttons this long after a central connected')
    args = p.parse_args(argv)
    if args.profile == 'click':
        v2 = [hci for hci in (args.left_hci, args.right_hci) if hci is not None]
        if args.v1 and v2:
            p.error('--v1 uses --hci, not --left-hci / --right-hci')
        if not args.v1 and not v2:
            p.error('profile click expects --left-hci and/or --right-hci, or --v1')
        if len(v2) != len(set(v2)):
            p.error('each pod needs its own adapter')
        if args.lock_after is not None and args.lock_after < 0:
            p.error('--lock-after expects a number of seconds')
        args.name = args.name or LOCAL_NAME
    if args.stall_after is not None and args.stall_after < 0:
        p.error('--stall-after expects a number of seconds')
    args.name = args.name or ('Stall Trainer SIM' if args.profile == 'ftms' else 'Stall HRM SIM')
    return args


def build_ftms(bus, stall):
    from sim.bluez import Characteristic, Service, StalledError
    from gi.repository import GLib

    model = FtmsTrainerModel()
    service = Service(bus, 0, '1826')
    feature = Characteristic(bus, 0, '2acc', ['read'], service, on_read=FtmsTrainerModel.feature_buffer)
    bike = Characteristic(bus, 1, '2ad2', ['notify'], service,
                          on_notify=lambda on: log('bike data:', 'subscribed' if on else 'unsubscribed'))
    status = Characteristic(bus, 3, '2ada', ['notify'], service)

    def on_cp_write(data, reply, fail):
        if stall.blocks_control_point():
            # not answered for a while: the central's write stays pending, like on a hung GATT stack. It is
            # answered with an error later (and when the stall ends or the link is lost), see PendingWrites
            log(f'control point write {data.hex()}: STALLED, answering with an error in {pending_writes.delay_s:g} s')
            pending_writes.add(lambda: fail(StalledError('the simulated device is stalled')))
            return
        reply()
        response = model.handle_control_point(data)
        log(f'control point write {data.hex()} -> {response.hex()}')
        GLib.timeout_add(30, lambda: (cp.push(response), False)[1])

    cp = Characteristic(bus, 2, '2ad9', ['write', 'indicate'], service, on_write=on_cp_write,
                        on_notify=lambda on: log('control point:', 'subscribed' if on else 'unsubscribed'))
    for c in (feature, bike, cp, status):
        service.add_characteristic(c)

    def tick():
        if not stall.blocks_data():
            bike.push(model.bike_data())

    return service, '1826', tick


def build_hr(bus, stall):
    from sim.bluez import Characteristic, Service

    model = HeartRateModel()
    service = Service(bus, 0, '180d')
    hr = Characteristic(bus, 0, '2a37', ['notify'], service,
                        on_notify=lambda on: log('heart rate:', 'subscribed' if on else 'unsubscribed'))
    service.add_characteristic(hr)

    def tick():
        if not stall.blocks_data():
            hr.push(model.measurement())

    return service, '180d', tick


def main(argv=None):
    args = parse_args(argv)
    if args.profile == 'click':
        run_click(args)
        return
    try:
        lock = acquire_lock(args.hci)
    except RuntimeError as err:
        sys.exit(str(err))

    try:
        run(args, lock)
    finally:
        lock.release()


def run(args, lock):
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib
    from sim.bluez import (ADAPTER_IFACE, AGENT_MANAGER_IFACE, BLUEZ, DBUS_PROP_IFACE, DEVICE_IFACE,
                           GATT_MANAGER_IFACE, LE_ADV_MANAGER_IFACE, Advertisement, Application, PairingAgent)

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    loop = GLib.MainLoop()
    try:
        bus = dbus.SystemBus()
        adapter_path = f'/org/bluez/hci{args.hci}'
        adapter = bus.get_object(BLUEZ, adapter_path)
        props = dbus.Interface(adapter, DBUS_PROP_IFACE)
        if not props.Get(ADAPTER_IFACE, 'Powered'):
            props.Set(ADAPTER_IFACE, 'Powered', dbus.Boolean(True))
    except dbus.DBusException as err:
        lock.release()
        sys.exit(f'cannot use Bluetooth adapter hci{args.hci} via BlueZ: {err.get_dbus_message()}\n'
                 'Is bluetoothd running (systemctl status bluetooth) and does the adapter exist (ls /sys/class/bluetooth)?\n'
                 'Another program that uses the adapter directly (e.g. a bleno/noble process) must be stopped first.')

    connected = set()
    pending_writes.delay_s = args.stall_reply_delay
    pending_writes.schedule = lambda delay, callback: GLib.timeout_add(int(delay * 1000), lambda: (callback(), False)[1])

    def disconnect_all():
        log('stall: dropping the connection')
        for path in list(connected):
            dbus.Interface(bus.get_object(BLUEZ, path), DEVICE_IFACE).Disconnect(
                reply_handler=lambda: None, error_handler=lambda e: log('disconnect failed:', e))

    stall = StallController(args.stall_mode, args.stall_after, on_disconnect=disconnect_all)
    build = build_ftms if args.profile == 'ftms' else build_hr
    service, uuid, tick = build(bus, stall)
    app = Application(bus)
    app.add_service(service)
    advertisement = Advertisement(bus, args.name, [uuid], args.adv_interval or None, not args.not_discoverable)

    def set_connected(path, is_connected):
        path = str(path)
        if not path.startswith(adapter_path + '/dev_'):
            return
        if is_connected and path not in connected:
            connected.add(path)
            log('connected:', path.rsplit('/', 1)[-1])
            stall.start()
        elif not is_connected and path in connected:
            connected.discard(path)
            pending_writes.flush()
            log('disconnected:', path.rsplit('/', 1)[-1])

    def on_props_changed(interface, changed, _invalidated, path=None):
        if interface == DEVICE_IFACE and 'Connected' in changed:
            set_connected(path, bool(changed['Connected']))

    # BlueZ announces the device object of a central that connects for the first time with InterfacesAdded
    # (including Connected=true), not with a property change
    def on_interfaces_added(path, interfaces):
        if DEVICE_IFACE in interfaces:
            set_connected(path, bool(interfaces[DEVICE_IFACE].get('Connected', False)))

    bus.add_signal_receiver(on_props_changed, dbus_interface=DBUS_PROP_IFACE, signal_name='PropertiesChanged',
                            path_keyword='path')
    bus.add_signal_receiver(on_interfaces_added, dbus_interface='org.freedesktop.DBus.ObjectManager',
                            signal_name='InterfacesAdded')

    # accept pairing requests of a central (without an agent BlueZ rejects them and the link drops). It is only
    # registered, not made the default: an agent of the desktop session keeps priority if there is one
    agent = PairingAgent(bus, adapter_path, on_event=lambda what, device, *rest: log(what, device.rsplit('/', 1)[-1]))
    agent_manager = dbus.Interface(bus.get_object(BLUEZ, '/org/bluez'), AGENT_MANAGER_IFACE)
    try:
        agent_manager.RegisterAgent(agent.path, PairingAgent.CAPABILITY)
        log('pairing agent registered')
    except dbus.DBusException as err:
        log('could not register a pairing agent (pairing requests will be rejected):', err.get_dbus_message())

    def registered(what):
        return lambda *a: log(what, 'registered')

    def failed(what):
        def handler(err):
            log(f'{what} registration failed: {err}')
            loop.quit()
        return handler

    dbus.Interface(adapter, GATT_MANAGER_IFACE).RegisterApplication(
        app.path, {}, reply_handler=registered('GATT application'), error_handler=failed('GATT application'))
    def register_advertisement():
        def on_error(err):
            if advertisement.interval_ms or advertisement.discoverable:
                # older BlueZ / controllers may not support these properties: advertise with the defaults
                log(f'advertisement registration failed ({err}), retrying with the BlueZ defaults')
                advertisement.interval_ms = None
                advertisement.discoverable = False
                register_advertisement()
            else:
                failed('advertisement')(err)

        interval = (f', every {advertisement.interval_ms} ms' if advertisement.interval_ms else '') \
            + (', discoverable' if advertisement.discoverable else '')
        dbus.Interface(adapter, LE_ADV_MANAGER_IFACE).RegisterAdvertisement(
            advertisement.path, {}, reply_handler=lambda: log(f"advertising as '{args.name}' ({args.profile}{interval})"),
            error_handler=on_error)

    register_advertisement()

    def on_interval():
        was = stall.stalled
        stall.tick()
        if stall.stalled and not was:
            log(f'STALL started (mode {stall.mode})')
        tick()
        return True

    GLib.timeout_add(NOTIFY_INTERVAL_MS, on_interval)

    def on_stdin(fd, condition):
        line = sys.stdin.readline().strip()
        if condition & GLib.IO_HUP and not line:
            return False
        if line == 'stall':
            stall.stall()
            log(f'STALL started (mode {stall.mode})')
        elif line == 'resume':
            stall.resume()
            pending_writes.flush()
            log('stall ended')
        elif line == 'status':
            log(f'stalled={stall.stalled} mode={stall.mode}')
        elif line == 'quit':
            loop.quit()
        elif line:
            log('commands: stall | resume | status | quit')
        return True

    GLib.io_add_watch(sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP, on_stdin)
    try:
        from gi.repository import GLibUnix
        signal_add = GLibUnix.signal_add
    except ImportError:    # older PyGObject
        signal_add = GLib.unix_signal_add
    signal_add(GLib.PRIORITY_DEFAULT, 2, loop.quit)    # SIGINT
    signal_add(GLib.PRIORITY_DEFAULT, 15, loop.quit)   # SIGTERM

    try:
        loop.run()
    finally:
        for call in (lambda: agent_manager.UnregisterAgent(agent.path),
                     lambda: dbus.Interface(adapter, LE_ADV_MANAGER_IFACE).UnregisterAdvertisement(advertisement.path),
                     lambda: dbus.Interface(adapter, GATT_MANAGER_IFACE).UnregisterApplication(app.path)):
            try:
                call()
            except dbus.DBusException:
                pass
        lock.release()


if __name__ == '__main__':
    main()
