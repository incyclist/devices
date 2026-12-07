/**
 * Offers the emulated services as a Bluetooth LE peripheral (Linux only, via BlueZ D-Bus),
 * for apps that cannot connect via Direct Connect
 */
import dbus from 'dbus-next'
import { Service } from './emulator/services/service.js'

const { Interface, ACCESS_READ } = dbus.interface
const { Variant } = dbus

const BLUEZ = 'org.bluez'
const APP_PATH = '/com/incyclist/simulator'
const ADVERTISEMENT_PATH = '/com/incyclist/advertisement'

// properties that differ from the Direct Connect definition, because a real trainer announces them like this via BLE
const BLE_PROPERTIES: Record<string, string[]> = {
    '00002ad9-0000-1000-8000-00805f9b34fb': ['write', 'indicate'],
    '00000003-19ca-4651-86e5-fa29dcdd09d1': ['write-without-response', 'write'],
    '00000004-19ca-4651-86e5-fa29dcdd09d1': ['indicate']
}

const toUuid128 = (uuid: string): string => {
    const value = uuid.toLowerCase().replace(/^0x/, '')
    return value.length === 4 ? `0000${value}-0000-1000-8000-00805f9b34fb` : value
}

const toFlag = (property: string): string => property.toLowerCase() === 'writewithoutresponse' ? 'write-without-response' : property.toLowerCase()

const log = (...args) => console.log(new Date().toISOString(), 'BLE', ...args)

class GattService extends Interface {
    constructor(protected uuid: string) {
        super('org.bluez.GattService1')
    }
    readonly Primary = true
    get UUID() { return this.uuid }
}

GattService.configureMembers({
    properties: {
        UUID: { signature: 's', access: ACCESS_READ },
        Primary: { signature: 'b', access: ACCESS_READ }
    }
})

class GattCharacteristic extends Interface {

    protected value: Buffer = Buffer.alloc(0)
    protected onNotification: (data: Buffer) => void

    constructor(protected uuid: string, protected servicePath: string, protected flags: string[], protected characteristic) {
        super('org.bluez.GattCharacteristic1')
    }

    get UUID() { return this.uuid }
    get Service() { return this.servicePath }
    get Flags() { return this.flags }
    get Value() { return this.value }

    ReadValue(): Buffer {
        const value = Buffer.from(this.characteristic.value ?? [])
        log('read', this.uuid, value.toString('hex'))
        return value
    }

    WriteValue(data: Buffer) {
        const message = Buffer.from(data)
        log('write', this.uuid, message.toString('hex'))

        try {
            this.characteristic.write(message, 0, false, (_success: boolean, response?: Buffer) => {
                // the response has to be sent after the write itself has been acknowledged
                if (response)
                    setImmediate(() => this.send(response))
            })
        }
        catch (err) {
            log('write not processed', this.uuid, err.message)
        }
    }

    StartNotify() {
        if (this.onNotification)
            return
        log('subscribe', this.uuid)
        this.onNotification = (data: Buffer) => this.send(data)
        this.characteristic.subscribe(this.onNotification)
    }

    StopNotify() {
        if (!this.onNotification)
            return
        log('unsubscribe', this.uuid)
        this.characteristic.unsubscribe(this.onNotification)
        delete this.onNotification
    }

    /** called by BlueZ when the client has acknowledged an indication */
    Confirm() {
        // nothing to do
    }

    protected send(data: Buffer) {
        if (!this.onNotification)
            return
        this.value = Buffer.from(data)
        Interface.emitPropertiesChanged(this, { Value: this.value }, [])
    }
}

GattCharacteristic.configureMembers({
    properties: {
        UUID: { signature: 's', access: ACCESS_READ },
        Service: { signature: 'o', access: ACCESS_READ },
        Flags: { signature: 'as', access: ACCESS_READ },
        Value: { signature: 'ay', access: ACCESS_READ }
    },
    methods: {
        ReadValue: { inSignature: 'a{sv}', outSignature: 'ay' },
        WriteValue: { inSignature: 'aya{sv}', outSignature: '' },
        StartNotify: { inSignature: '', outSignature: '' },
        StopNotify: { inSignature: '', outSignature: '' },
        Confirm: { inSignature: '', outSignature: '' }
    }
})

type ManagedObjects = Record<string, Record<string, Record<string, unknown>>>

/** BlueZ asks for this list to find the services and characteristics of an application */
class ObjectManager extends Interface {
    constructor(protected objects: ManagedObjects) {
        super('org.freedesktop.DBus.ObjectManager')
    }

    GetManagedObjects() {
        return this.objects
    }
}

ObjectManager.configureMembers({
    methods: {
        GetManagedObjects: { inSignature: '', outSignature: 'a{oa{sa{sv}}}' }
    }
})

class Advertisement extends Interface {
    constructor(protected name: string, protected uuids: string[]) {
        super('org.bluez.LEAdvertisement1')
    }
    readonly Type = 'peripheral'
    readonly Discoverable = true
    get LocalName() { return this.name }
    get ServiceUUIDs() { return this.uuids }

    Release() {
        // happens when the adapter is removed or reset: nothing is on air anymore
        log('advertisement released by the Bluetooth service, please restart the simulator')
        process.exit(1)
    }
}

Advertisement.configureMembers({
    properties: {
        Type: { signature: 's', access: ACCESS_READ },
        LocalName: { signature: 's', access: ACCESS_READ },
        ServiceUUIDs: { signature: 'as', access: ACCESS_READ },
        Discoverable: { signature: 'b', access: ACCESS_READ }
    },
    methods: {
        Release: { inSignature: '', outSignature: '' }
    }
})

/** the number of the adapter is not fixed: it changes when the controller is reset */
const findAdapter = async (bus: dbus.MessageBus): Promise<string> => {
    const root = await bus.getProxyObject(BLUEZ, '/')
    const objects = await root.getInterface('org.freedesktop.DBus.ObjectManager').GetManagedObjects()
    const path = Object.keys(objects).find(p => objects[p]['org.bluez.GattManager1'])
    if (!path)
        throw new Error('no Bluetooth adapter with peripheral support found')
    return path
}

export const startBle = async (name: string, services: Service[], advertised: string[]) => {
    const bus = dbus.systemBus()

    const objects: ManagedObjects = {}

    services.forEach((service, i) => {
        const servicePath = `${APP_PATH}/service${i}`
        const serviceUuid = toUuid128(service.uuid)
        bus.export(servicePath, new GattService(serviceUuid))
        objects[servicePath] = { 'org.bluez.GattService1': {
            UUID: new Variant('s', serviceUuid),
            Primary: new Variant('b', true)
        } }

        service.characteristics.forEach((characteristic, j) => {
            const path = `${servicePath}/char${j}`
            const uuid = toUuid128(characteristic.uuid)
            const flags = BLE_PROPERTIES[uuid] ?? characteristic.properties.map(toFlag)
            bus.export(path, new GattCharacteristic(uuid, servicePath, flags, characteristic))
            objects[path] = { 'org.bluez.GattCharacteristic1': {
                UUID: new Variant('s', uuid),
                Service: new Variant('o', servicePath),
                Flags: new Variant('as', flags)
            } }
        })
    })
    bus.export(APP_PATH, new ObjectManager(objects))
    bus.export(ADVERTISEMENT_PATH, new Advertisement(name, advertised.map(toUuid128)))

    const adapter = await findAdapter(bus)
    const bluez = await bus.getProxyObject(BLUEZ, adapter)
    await bluez.getInterface('org.bluez.GattManager1').RegisterApplication(APP_PATH, {})
    await bluez.getInterface('org.bluez.LEAdvertisingManager1').RegisterAdvertisement(ADVERTISEMENT_PATH, {})

    log('advertising', name, advertised.join(','), 'on', adapter)
}
