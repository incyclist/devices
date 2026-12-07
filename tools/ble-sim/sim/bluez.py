"""Thin layer over BlueZ's D-Bus API: a GATT application plus an LE advertisement (dbus-python + GLib)."""
import dbus
import dbus.exceptions
import dbus.service

BLUEZ = 'org.bluez'
GATT_MANAGER_IFACE = 'org.bluez.GattManager1'
LE_ADV_MANAGER_IFACE = 'org.bluez.LEAdvertisingManager1'
DBUS_OM_IFACE = 'org.freedesktop.DBus.ObjectManager'
DBUS_PROP_IFACE = 'org.freedesktop.DBus.Properties'
GATT_SERVICE_IFACE = 'org.bluez.GattService1'
GATT_CHRC_IFACE = 'org.bluez.GattCharacteristic1'
LE_ADV_IFACE = 'org.bluez.LEAdvertisement1'
DEVICE_IFACE = 'org.bluez.Device1'
AGENT_MANAGER_IFACE = 'org.bluez.AgentManager1'
AGENT_IFACE = 'org.bluez.Agent1'
ADAPTER_IFACE = 'org.bluez.Adapter1'
BASE = '/org/incyclist/sim'


def full_uuid(short: str) -> str:
    return f'0000{short.lower()}-0000-1000-8000-00805f9b34fb' if len(short) == 4 else short.lower()


def to_bytes_array(data: bytes):
    return dbus.Array([dbus.Byte(b) for b in data], signature='y')


class NotSupported(dbus.exceptions.DBusException):
    _dbus_error_name = 'org.bluez.Error.NotSupported'


class StalledError(dbus.exceptions.DBusException):
    """The answer to a write the stalled simulator did not process."""
    _dbus_error_name = 'org.bluez.Error.Failed'


class Application(dbus.service.Object):
    def __init__(self, bus, path='/'):
        self.path = path
        self.services = []
        super().__init__(bus, self.path)

    def add_service(self, service):
        self.services.append(service)

    @dbus.service.method(DBUS_OM_IFACE, out_signature='a{oa{sa{sv}}}')
    def GetManagedObjects(self):
        response = {}
        for service in self.services:
            response[dbus.ObjectPath(service.path)] = service.get_properties()
            for chrc in service.characteristics:
                response[dbus.ObjectPath(chrc.path)] = chrc.get_properties()
        return response


class Service(dbus.service.Object):
    def __init__(self, bus, index, uuid, base=BASE):
        self.path = f'{base}/service{index}'
        self.uuid = full_uuid(uuid)
        self.characteristics = []
        super().__init__(bus, self.path)

    def add_characteristic(self, chrc):
        self.characteristics.append(chrc)

    def get_properties(self):
        return {GATT_SERVICE_IFACE: {
            'UUID': self.uuid,
            'Primary': dbus.Boolean(True),
            'Characteristics': dbus.Array([dbus.ObjectPath(c.path) for c in self.characteristics], signature='o'),
        }}

    @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return self.get_properties()[interface]


class Characteristic(dbus.service.Object):
    """
    @param on_read    () -> bytes
    @param on_write   (data: bytes, reply: callable, fail: callable) -> None. The handler decides when (or whether)
                      it answers: never calling `reply` leaves the ATT write unanswered, which is how a hung GATT
                      stack looks to the central.
    @param on_notify  (notifying: bool) -> None, called when a central (un)subscribes
    """

    def __init__(self, bus, index, uuid, flags, service, on_read=None, on_write=None, on_notify=None):
        self.path = f'{service.path}/char{index}'
        self.uuid = full_uuid(uuid)
        self.flags = flags
        self.service = service
        self.on_read = on_read
        self.on_write = on_write
        self.on_notify = on_notify
        self.notifying = False
        super().__init__(bus, self.path)

    def get_properties(self):
        return {GATT_CHRC_IFACE: {
            'Service': dbus.ObjectPath(self.service.path),
            'UUID': self.uuid,
            'Flags': dbus.Array(self.flags, signature='s'),
        }}

    @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return self.get_properties()[interface]

    @dbus.service.method(GATT_CHRC_IFACE, in_signature='a{sv}', out_signature='ay')
    def ReadValue(self, options):
        if not self.on_read:
            raise NotSupported()
        return to_bytes_array(self.on_read())

    @dbus.service.method(GATT_CHRC_IFACE, in_signature='aya{sv}', out_signature='',
                         async_callbacks=('reply_handler', 'error_handler'))
    def WriteValue(self, value, options, reply_handler, error_handler):
        if not self.on_write:
            return error_handler(NotSupported())
        self.on_write(bytes(value), reply_handler, error_handler)

    @dbus.service.method(GATT_CHRC_IFACE)
    def StartNotify(self):
        self.notifying = True
        if self.on_notify:
            self.on_notify(True)

    @dbus.service.method(GATT_CHRC_IFACE)
    def StopNotify(self):
        self.notifying = False
        if self.on_notify:
            self.on_notify(False)

    @dbus.service.signal(DBUS_PROP_IFACE, signature='sa{sv}as')
    def PropertiesChanged(self, interface, changed, invalidated):
        pass

    def push(self, data: bytes):
        """Sends a notification / indication (BlueZ picks which one from the characteristic's flags)."""
        if self.notifying:
            self.PropertiesChanged(GATT_CHRC_IFACE, {'Value': to_bytes_array(data)}, [])


class Advertisement(dbus.service.Object):
    """
    @param interval_ms advertising interval. BlueZ' default is slow (observed: one advertisement every ~2.5 s),
                       so a scanner with a low duty cycle (a laptop) needs many seconds to notice the device.
                       Real trainers advertise every 20-100 ms. None = BlueZ default.
    """
    def __init__(self, bus, local_name, service_uuids, interval_ms=None, discoverable=True, path=None,
                 manufacturer_data=None):
        self.path = path or f'{BASE}/advertisement0'
        self.manufacturer_data = manufacturer_data or {}
        self.local_name = local_name
        self.service_uuids = [full_uuid(u) for u in service_uuids]
        self.interval_ms = interval_ms
        self.discoverable = discoverable
        super().__init__(bus, self.path)

    def get_properties(self):
        props = {
            'Type': 'peripheral',
            'ServiceUUIDs': dbus.Array(self.service_uuids, signature='s'),
            'LocalName': dbus.String(self.local_name),
        }
        if self.manufacturer_data:
            props['ManufacturerData'] = dbus.Dictionary(
                {dbus.UInt16(company): to_bytes_array(data) for company, data in self.manufacturer_data.items()},
                signature='qv')
        if self.interval_ms:
            props['MinInterval'] = dbus.UInt32(self.interval_ms)
            props['MaxInterval'] = dbus.UInt32(self.interval_ms)
        if self.discoverable:
            # real trainers advertise "LE General Discoverable" (flags 0x06). A BlueZ advertisement is connectable
            # but not discoverable by default, which some scanners (BlueZ-based ones among them) treat differently
            props['Discoverable'] = dbus.Boolean(True)
            props['DiscoverableTimeout'] = dbus.UInt16(0)    # no timeout
        return {LE_ADV_IFACE: props}

    @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return self.get_properties()[interface]

    @dbus.service.method(LE_ADV_IFACE, in_signature='', out_signature='')
    def Release(self):
        pass


class Rejected(dbus.exceptions.DBusException):
    _dbus_error_name = 'org.bluez.Error.Rejected'


class PairingAgent(dbus.service.Object):
    """
    Accepts every pairing request of a device on the simulator's adapters ("just works", capability
    NoInputNoOutput). Requests for devices of other adapters are rejected: BlueZ agents are system wide, the
    simulator must not answer for e.g. a keyboard or headset that is paired with another adapter of this machine.

    A central may start pairing right after it connected (the Incyclist desktop does). Without an agent BlueZ
    rejects it ("No agent available"), and the link is dropped about a second after it was made.
    """
    PATH = f'{BASE}/agent'
    CAPABILITY = 'NoInputNoOutput'

    def __init__(self, bus, adapter_paths, on_event=None):
        self.path = self.PATH
        self.adapter_paths = [adapter_paths] if isinstance(adapter_paths, str) else list(adapter_paths)
        self.on_event = on_event or (lambda *a: None)
        super().__init__(bus, self.path)

    def _check(self, device):
        if not any(str(device).startswith(path + '/') for path in self.adapter_paths):
            raise Rejected('not a device of the simulator adapter')

    @dbus.service.method(AGENT_IFACE, in_signature='', out_signature='')
    def Release(self):
        pass

    @dbus.service.method(AGENT_IFACE, in_signature='os', out_signature='')
    def AuthorizeService(self, device, uuid):
        self._check(device)
        self.on_event('authorize service', str(device), str(uuid))

    @dbus.service.method(AGENT_IFACE, in_signature='o', out_signature='s')
    def RequestPinCode(self, device):
        self._check(device)
        self.on_event('pin code requested', str(device))
        return '0000'

    @dbus.service.method(AGENT_IFACE, in_signature='o', out_signature='u')
    def RequestPasskey(self, device):
        self._check(device)
        self.on_event('passkey requested', str(device))
        return dbus.UInt32(0)

    @dbus.service.method(AGENT_IFACE, in_signature='ouq', out_signature='')
    def DisplayPasskey(self, device, passkey, entered):
        pass

    @dbus.service.method(AGENT_IFACE, in_signature='os', out_signature='')
    def DisplayPinCode(self, device, pincode):
        pass

    @dbus.service.method(AGENT_IFACE, in_signature='ou', out_signature='')
    def RequestConfirmation(self, device, passkey):
        self._check(device)
        self.on_event('pairing confirmed', str(device))

    @dbus.service.method(AGENT_IFACE, in_signature='o', out_signature='')
    def RequestAuthorization(self, device):
        self._check(device)
        self.on_event('pairing authorized', str(device))

    @dbus.service.method(AGENT_IFACE, in_signature='', out_signature='')
    def Cancel(self):
        pass
