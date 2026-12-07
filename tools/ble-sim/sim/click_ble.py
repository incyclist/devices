"""Runs the simulated Click pods on BlueZ: one adapter per pod, one process, one console."""
import os
import sys
import termios
import time
import tty

from sim.click import (CHAR_COMMAND, CHAR_MEASUREMENT, CHAR_RESPONSE, ZWIFT_COMPANY_ID, ClickPod)
from sim.click_control import ClickController, PodLink
from sim.keys import HELP, KeyDecoder, parse_line
from sim.lock import acquire_lock

ANSWER_DELAY_MS = 30
TICK_MS = 1000


def log(*args):
    print(time.strftime('%H:%M:%S'), *args, flush=True)


def adapters(args) -> dict:
    """@return {pod kind: adapter number}"""
    if args.v1:
        return {'v1': args.hci}
    selected = {'left': args.left_hci, 'right': args.right_hci}
    return {kind: hci for kind, hci in selected.items() if hci is not None}


def run_click(args):
    pods = adapters(args)
    locks = []
    try:
        for hci in pods.values():
            locks.append(acquire_lock(hci))
        _run(args, pods)
    except RuntimeError as err:
        sys.exit(str(err))
    finally:
        for lock in locks:
            lock.release()


def _run(args, selected):
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib
    from sim.bluez import (ADAPTER_IFACE, AGENT_MANAGER_IFACE, BASE, BLUEZ, DBUS_PROP_IFACE, DEVICE_IFACE,
                           GATT_MANAGER_IFACE, LE_ADV_MANAGER_IFACE, Advertisement, Application, Characteristic,
                           PairingAgent, Service)

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    loop = GLib.MainLoop()
    bus = dbus.SystemBus()
    cleanup = []
    links = {}
    adapter_paths = {}    # adapter path -> pod kind

    def after(delay_ms, callback):
        GLib.timeout_add(int(delay_ms), lambda: (callback(), False)[1])

    def setup_pod(kind, hci):
        pod = ClickPod(kind, right_mode=args.right_mode, lock_after=args.lock_after)
        adapter_path = f'/org/bluez/hci{hci}'
        adapter = bus.get_object(BLUEZ, adapter_path)
        props = dbus.Interface(adapter, DBUS_PROP_IFACE)
        try:
            if not props.Get(ADAPTER_IFACE, 'Powered'):
                props.Set(ADAPTER_IFACE, 'Powered', dbus.Boolean(True))
            # A central reads the GAP device name after connecting and may replace the advertised name with it.
            # BlueZ takes that name from the adapter alias, so the alias is changed while the simulator runs
            name, alias = str(props.Get(ADAPTER_IFACE, 'Name')), str(props.Get(ADAPTER_IFACE, 'Alias'))
            props.Set(ADAPTER_IFACE, 'Alias', dbus.String(args.name))
        except dbus.DBusException as err:
            raise RuntimeError(f'cannot use Bluetooth adapter hci{hci} via BlueZ: {err.get_dbus_message()}\n'
                               'Is bluetoothd running and does the adapter exist (ls /sys/class/bluetooth)?')
        # an empty alias resets it to the default
        restore = '' if alias in (name, args.name) else alias
        cleanup.append(lambda: props.Set(ADAPTER_IFACE, 'Alias', dbus.String(restore)))

        root = f'{BASE}/{kind}'
        app = Application(bus, root)
        service = Service(bus, 0, pod.service_uuid, root)

        def on_write(data, reply, fail):
            reply()
            answer, text = pod.handle_write(data)
            log(f'{kind} pod: {text}')
            if answer:
                after(ANSWER_DELAY_MS, lambda: response.push(answer))

        def subscription(what):
            return lambda on: log(f'{kind} pod: {what} {"subscribed" if on else "unsubscribed"}')

        measurement = Characteristic(bus, 0, CHAR_MEASUREMENT, ['notify'], service,
                                     on_notify=subscription('buttons'))
        command = Characteristic(bus, 1, CHAR_COMMAND, ['write-without-response'], service, on_write=on_write)
        response = Characteristic(bus, 2, CHAR_RESPONSE, ['read', 'indicate'], service, on_read=lambda: b'',
                                  on_notify=subscription('responses'))
        for characteristic in (measurement, command, response):
            service.add_characteristic(characteristic)
        app.add_service(service)

        advertisement = Advertisement(bus, args.name, [pod.service_uuid], args.adv_interval or None,
                                      not args.not_discoverable, path=f'{root}/advertisement',
                                      manufacturer_data={ZWIFT_COMPANY_ID: pod.manufacturer_data()})

        def failed(what):
            def handler(err):
                log(f'{kind} pod: {what} registration failed: {err}')
                loop.quit()
            return handler

        gatt = dbus.Interface(adapter, GATT_MANAGER_IFACE)
        gatt.RegisterApplication(app.path, {}, reply_handler=lambda: None,
                                 error_handler=failed('GATT application'))
        cleanup.append(lambda: gatt.UnregisterApplication(app.path))

        advertising = dbus.Interface(adapter, LE_ADV_MANAGER_IFACE)

        def register_advertisement():
            def on_error(err):
                if advertisement.interval_ms or advertisement.discoverable:
                    log(f'{kind} pod: advertisement failed ({err}), retrying with the BlueZ defaults')
                    advertisement.interval_ms = None
                    advertisement.discoverable = False
                    register_advertisement()
                else:
                    failed('advertisement')(err)

            data = ZWIFT_COMPANY_ID.to_bytes(2, 'little') + pod.manufacturer_data()
            advertising.RegisterAdvertisement(
                advertisement.path, {}, error_handler=on_error,
                reply_handler=lambda: log(f"{kind} pod: advertising on hci{hci} as '{args.name}', "
                                          f'manufacturer data {data.hex()}'))

        register_advertisement()
        cleanup.append(lambda: advertising.UnregisterAdvertisement(advertisement.path))

        links[kind] = PodLink(pod, measurement.push, lambda: measurement.notifying)
        adapter_paths[adapter_path] = kind

    connected = set()

    def set_connected(path, is_connected):
        path = str(path)
        kind = adapter_paths.get(path.rsplit('/', 1)[0])
        if not kind or '/dev_' not in path:
            return
        if is_connected and path not in connected:
            connected.add(path)
            links[kind].pod.connected()
            log(f'{kind} pod: connected')
        elif not is_connected and path in connected:
            connected.discard(path)
            links[kind].pod.disconnected()
            log(f'{kind} pod: disconnected')

    def on_props_changed(interface, changed, _invalidated, path=None):
        if interface == DEVICE_IFACE and 'Connected' in changed:
            set_connected(path, bool(changed['Connected']))

    def on_interfaces_added(path, interfaces):
        if DEVICE_IFACE in interfaces:
            set_connected(path, bool(interfaces[DEVICE_IFACE].get('Connected', False)))

    terminal = None
    try:
        bus.add_signal_receiver(on_props_changed, dbus_interface=DBUS_PROP_IFACE,
                                signal_name='PropertiesChanged', path_keyword='path')
        bus.add_signal_receiver(on_interfaces_added, dbus_interface='org.freedesktop.DBus.ObjectManager',
                                signal_name='InterfacesAdded')
        for kind, hci in selected.items():
            setup_pod(kind, hci)

        # accept pairing requests of a central (without an agent BlueZ rejects them and the link drops)
        agent = PairingAgent(bus, list(adapter_paths),
                             on_event=lambda what, device, *rest: log(what, device.rsplit('/', 1)[-1]))
        agent_manager = dbus.Interface(bus.get_object(BLUEZ, '/org/bluez'), AGENT_MANAGER_IFACE)
        try:
            agent_manager.RegisterAgent(agent.path, PairingAgent.CAPABILITY)
            cleanup.append(lambda: agent_manager.UnregisterAgent(agent.path))
        except dbus.DBusException as err:
            log('could not register a pairing agent:', err.get_dbus_message())

        controller = ClickController(links, lambda delay, cb: after(delay * 1000, cb), log)

        def on_tick():
            controller.tick()
            return True

        GLib.timeout_add(TICK_MS, on_tick)

        fd = sys.stdin.fileno()
        decoder = KeyDecoder()
        buffered = ['']
        if os.isatty(fd):
            terminal = termios.tcgetattr(fd)
            tty.setcbreak(fd)    # single keystrokes, Ctrl-C keeps working
            log(HELP)

        def actions(text):
            if terminal is not None:
                return decoder.feed(text)
            *lines, buffered[0] = (buffered[0] + text).split('\n')
            return [action for action in map(parse_line, lines) if action]

        def on_stdin(_fd, _condition):
            data = os.read(fd, 256)
            if not data:    # input closed: do not stay behind as an orphan
                loop.quit()
                return False
            for action in actions(data.decode('utf-8', errors='replace')):
                if not controller.handle(action):
                    loop.quit()
                    return False
            return True

        GLib.io_add_watch(fd, GLib.IO_IN | GLib.IO_HUP, on_stdin)
        try:
            from gi.repository import GLibUnix
            signal_add = GLibUnix.signal_add
        except ImportError:    # older PyGObject
            signal_add = GLib.unix_signal_add
        for signum in (1, 2, 15):    # SIGHUP (terminal or SSH session closed), SIGINT, SIGTERM
            signal_add(GLib.PRIORITY_DEFAULT, signum, loop.quit)

        loop.run()
    finally:
        if terminal is not None:
            try:
                termios.tcsetattr(sys.stdin.fileno(), termios.TCSADRAIN, terminal)
            except termios.error:
                pass    # the terminal is gone
        for call in reversed(cleanup):
            try:
                call()
            except dbus.DBusException:
                pass
