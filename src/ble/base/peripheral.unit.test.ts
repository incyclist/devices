import { EventEmitter } from 'events'
import { BlePeripheral } from './peripheral'
import { beautifyUUID } from '../utils'
import { BleCharacteristic, BleProperty } from '../types'

// Minimal noble-style characteristic mock - a plain EventEmitter, matching
// `BleRawCharacteristic extends BleCharacteristic, EventEmitter` (src/ble/types.ts).
class MockChar extends EventEmitter implements BleCharacteristic {
    uuid: string
    properties: BleProperty[] = ['write', 'notify']
    name?: string

    constructor(uuid: string) {
        super()
        this.uuid = uuid
    }

    subscribe(callback: (err: Error | undefined) => void): void {
        callback(undefined)
    }
    unsubscribe(callback: (err: Error | undefined) => void): void {
        callback(undefined)
    }
    read(callback: (err: Error | undefined, data: Buffer) => void): void {
        callback(undefined, Buffer.from([]))
    }
    write(_data: Buffer, _withoutResponse: boolean, callback?: (err: Error | undefined) => void): void {
        callback?.(undefined)
    }
}

const CP = '2AD9'   // FTMS Control Point - the shared characteristic at the centre of FIXES_BACKLOG #25

// FTMS UUIDs at the centre of FIXES_BACKLOG #26 - a rower advertises the Fitness Machine Service
// (1826) but, if it just powered back on, its GATT server may not have finished registering it yet.
const FTMS = '1826'
const ROWER_DATA = '2AD1'
const CONTROL_POINT = '2AD9'
const FM_STATUS = '2ADA'

const CSP_MEASUREMENT = '2A63'   // Cycling Power Measurement - at the centre of the NEO Bike Plus regression

// Minimal noble-style raw peripheral mock - a plain EventEmitter, matching
// `BleRawPeripheral extends EventEmitter` (src/ble/types.ts). `discovered` drives what
// discoverServicesAsync()/discoverSomeServicesAndCharacteristicsAsync() report back, independent of
// what the peripheral advertised (captured separately in the announcement passed to BlePeripheral).
class MockRawPeripheral extends EventEmitter {
    id: string
    address: string
    services: any[] = []
    advertisement: any = {}
    state = 'connected'
    discovered: Array<{ uuid: string }> = []

    constructor(id = 'p1', address = 'AA:BB:CC:DD:EE:FF') {
        super()
        this.id = id
        this.address = address
    }

    async connectAsync(): Promise<void> {}
    async disconnectAsync(): Promise<void> {}
    disconnect(cb: (err?: Error) => void): Promise<void> {
        cb()
        return Promise.resolve()
    }
    async discoverServicesAsync(_serviceUUIDs: string[]) {
        return this.discovered
    }
    async discoverSomeServicesAndCharacteristicsAsync(_serviceUUIDs: string[], _characteristicUUIDs: string[]) {
        return { services: this.discovered, characteristics: [] }
    }
}

describe('BlePeripheral', () => {

    // On a stalled BLE stack (observed: WebBLE on Linux) unsubscribe/disconnect never settle. disconnect()
    // used to hang forever and leave `disconnecting` set, which made every later write() return an empty
    // buffer, so the device could never recover.
    describe('disconnect on a stalled BLE stack', () => {

        const setup = () => {
            const raw = new MockRawPeripheral()
            const announcement: any = { peripheral: raw, serviceUUIDs: [] }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}
            p.ble = { unregisterConnected: vi.fn() }

            const c = new MockChar(CP)
            // stopNotifications never answers
            c.unsubscribe = () => {}
            p.characteristics = { [beautifyUUID(CP)]: c }
            p.subscribed = [{ uuid: beautifyUUID(CP), callback: () => {} }]

            return { p, raw }
        }

        beforeEach(() => { vi.useFakeTimers() })
        afterEach(() => { vi.useRealTimers() })

        test('does not wait forever for unsubscribe, and always resets the disconnecting flag', async () => {
            const { p } = setup()

            const promise = p.disconnect()
            await vi.advanceTimersByTimeAsync(10000)

            await expect(promise).resolves.toBe(true)
            expect(p.disconnecting).toBe(false)
            expect(p.isConnected()).toBe(false)
        })

        test('does not wait forever for disconnectAsync', async () => {
            const { p, raw } = setup()
            p.subscribed = []
            raw.disconnectAsync = () => new Promise<void>(() => {})

            const promise = p.disconnect()
            await vi.advanceTimersByTimeAsync(10000)

            await expect(promise).resolves.toBe(true)
            expect(p.disconnecting).toBe(false)
        })

        test('resets the disconnecting flag when a step throws', async () => {
            const { p } = setup()
            p.subscribed = []
            p.ble.unregisterConnected = () => { throw new Error('boom') }

            await expect(p.disconnect()).rejects.toThrow('boom')
            expect(p.disconnecting).toBe(false)
        })
    })

    describe('characteristics verification after a reconnect', () => {

        const FTMS_DATA = '2AD2'
        const DEVICE_NAME = '2A00'

        class DiscoveryPeripheral extends MockRawPeripheral {
            chars: string[] = []
            async discoverSomeServicesAndCharacteristicsAsync(_s: string[], _c: string[]) {
                return { services: this.discovered, characteristics: this.chars.map( uuid => new MockChar(uuid)) }
            }
        }

        const setup = () => {
            const raw = new DiscoveryPeripheral()
            const announcement: any = { peripheral: raw, serviceUUIDs: [] }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}
            p.ble = { unregisterConnected: vi.fn() }
            return { p, raw }
        }

        test('reports nothing missing when the same characteristics are exposed again', async () => {
            const { p, raw } = setup()
            raw.chars = [FTMS_DATA, DEVICE_NAME]
            await p.discoverAllCharacteristics()
            await p.disconnect(true)
            p.connected = true

            const res = await p.verifyCharacteristics()

            expect(res).toEqual({ missing: [], missingUsed: [] })
        })

        test('reports a characteristic that is no longer exposed, and whether it had been used', async () => {
            const { p, raw } = setup()
            raw.chars = [FTMS_DATA, DEVICE_NAME]
            await p.discoverAllCharacteristics()
            await p.read(FTMS_DATA)
            await p.disconnect(true)
            p.connected = true

            raw.chars = [DEVICE_NAME]
            const res = await p.verifyCharacteristics()

            expect(res).toEqual({ missing: [beautifyUUID(FTMS_DATA)], missingUsed: [beautifyUUID(FTMS_DATA)] })
        })

        test('a missing characteristic that was never used is not reported as used', async () => {
            const { p, raw } = setup()
            raw.chars = [FTMS_DATA, DEVICE_NAME]
            await p.discoverAllCharacteristics()
            await p.read(FTMS_DATA)
            await p.disconnect(true)
            p.connected = true

            raw.chars = [FTMS_DATA]
            const res = await p.verifyCharacteristics()

            expect(res).toEqual({ missing: [beautifyUUID(DEVICE_NAME)], missingUsed: [] })
        })

        test('subscribe and write mark a characteristic as used', async () => {
            const { p, raw } = setup()
            raw.chars = [FTMS_DATA, CP, DEVICE_NAME]
            await p.discoverAllCharacteristics()
            await p.subscribe(FTMS_DATA, () => {})
            await p.write(CP, Buffer.from([0]), { withoutResponse: true })
            await p.disconnect(true)
            p.connected = true

            raw.chars = [DEVICE_NAME]
            const res = await p.verifyCharacteristics()

            expect(res.missingUsed.sort()).toEqual([beautifyUUID(CP), beautifyUUID(FTMS_DATA)].sort())
        })

        test('runs a discovery first if none has completed on the new connection', async () => {
            const { p, raw } = setup()
            raw.chars = [FTMS_DATA]
            await p.discoverAllCharacteristics()
            await p.disconnect(true)
            p.connected = true
            raw.chars = []

            const res = await p.verifyCharacteristics()

            expect(res.missing).toEqual([beautifyUUID(FTMS_DATA)])
        })

        test('nothing is reported while not connected', async () => {
            const { p } = setup()
            p.connected = false
            await expect(p.verifyCharacteristics()).resolves.toEqual({ missing: [], missingUsed: [] })
        })

        test('releaseLink sends a disconnect and ignores errors', async () => {
            const { p, raw } = setup()
            raw.disconnectAsync = vi.fn().mockRejectedValue(new Error('not connected'))

            await expect(p.releaseLink()).resolves.toBeUndefined()
            expect(raw.disconnectAsync).toHaveBeenCalledTimes(1)
        })

        test('releaseLink falls back to the callback based disconnect if disconnectAsync is not supported', async () => {
            const { p, raw } = setup()
            ;(raw as any).disconnectAsync = undefined
            const disconnect = vi.fn( (cb: () => void) => { cb(); return Promise.resolve() })
            raw.disconnect = disconnect as any

            await expect(p.releaseLink()).resolves.toBeUndefined()
            expect(disconnect).toHaveBeenCalledTimes(1)
        })

        test('releaseLink does not wait forever for a stalled stack', async () => {
            vi.useFakeTimers()
            try {
                const { p, raw } = setup()
                raw.disconnectAsync = () => new Promise<void>(() => {})

                const promise = p.releaseLink()
                await vi.advanceTimersByTimeAsync(5000)

                await expect(promise).resolves.toBeUndefined()
            }
            finally {
                vi.useRealTimers()
            }
        })
    })

    describe('write (FIXES_BACKLOG #25)', () => {

        const setup = () => {
            const announcement: any = { peripheral: { id: 'p1', address: 'AA:BB:CC:DD:EE:FF' }, serviceUUIDs: [] }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}

            const c = new MockChar(CP)
            p.characteristics = { [beautifyUUID(CP)]: c }
            p.subscribe = vi.fn().mockResolvedValue(true)

            return { p, c }
        }

        test('a successful write resolves with the response and removes its own listener', async () => {
            const { p, c } = setup()

            const promise = p.write(CP, Buffer.from([0x00]))
            // give the subscribe().then(write) chain a tick to attach the listener
            await Promise.resolve()
            await Promise.resolve()

            expect(c.listenerCount('data')).toBe(1)

            const response = Buffer.from([0x80, 0x00, 0x01])
            c.emit('data', response)

            await expect(promise).resolves.toEqual(response)
            expect(c.listenerCount('data')).toBe(0)
        })

        test('a write-callback error rejects the promise and removes its own listener', async () => {
            const { p, c } = setup()

            c.write = (_data: Buffer, _withoutResponse: boolean, callback?: (err: Error | undefined) => void) => {
                callback?.(new Error('gatt write failed'))
            }

            const promise = p.write(CP, Buffer.from([0x00]))

            await expect(promise).rejects.toThrow('gatt write failed')
            expect(c.listenerCount('data')).toBe(0)
        })

        test('a failing subscribe rejects the write without sending any data', async () => {
            const { p, c } = setup()
            p.subscribe = vi.fn().mockRejectedValue(new Error('subscribe failed'))
            c.write = vi.fn()

            await expect(p.write(CP, Buffer.from([0x00]))).rejects.toThrow('subscribe failed')
            expect(c.write).not.toHaveBeenCalled()
            expect(c.listenerCount('data')).toBe(0)
        })

        test('an abandoned/timed-out write (aborted via signal) does not leave a dangling listener', async () => {
            const { p, c } = setup()

            const controller = new AbortController()
            const promise = p.write(CP, Buffer.from([0x00]), { timeout: 5000, signal: controller.signal })
            await Promise.resolve()
            await Promise.resolve()

            expect(c.listenerCount('data')).toBe(1)

            controller.abort()

            await expect(promise).rejects.toThrow('aborted')
            expect(c.listenerCount('data')).toBe(0)
        })

        test('aborting an already-settled write is a harmless no-op (idempotent settle)', async () => {
            const { p, c } = setup()

            const controller = new AbortController()
            const promise = p.write(CP, Buffer.from([0x00]), { signal: controller.signal })
            await Promise.resolve()
            await Promise.resolve()

            const response = Buffer.from([0x80, 0x00, 0x01])
            c.emit('data', response)
            await expect(promise).resolves.toEqual(response)

            // aborting after the fact must not throw or double-settle
            expect(() => controller.abort()).not.toThrow()
        })

        // FIXES_BACKLOG #25 - the critical regression test: the old implementation cleaned up via
        // `c.removeAllListeners('data')`, called *inside* the listener itself - so an abandoned write
        // that is later cancelled/settled would wipe out every listener on the shared characteristic,
        // including a concurrent, still-legitimately-pending write's own listener. The fix removes
        // only the calling write's own specific listener reference, so a later, unrelated write on the
        // same (reused) characteristic is completely unaffected by an earlier one being abandoned.
        test('an earlier abandoned write does not steal or discard a later, unrelated write\'s real response', async () => {
            const { p, c } = setup()

            // attempt A: issued first, then abandoned (its owning caller gave up and cancelled it) -
            // mirrors establishControl()'s dedicated timeout cancelling an in-flight requestControl()
            const controllerA = new AbortController()
            const writeA = p.write(CP, Buffer.from([0x00]), { timeout: 5000, signal: controllerA.signal })
            await Promise.resolve()
            await Promise.resolve()

            // attempt B: a second, later write on the very same characteristic object - e.g. a fresh
            // pairing generation's own RequestControl retry, while A's is still (about to be) abandoned
            const writeB = p.write(CP, Buffer.from([0x00]))
            await Promise.resolve()
            await Promise.resolve()

            // both writes are genuinely concurrent at this point - two listeners on the one shared `c`
            expect(c.listenerCount('data')).toBe(2)

            // A gives up (its dedicated timeout fires) - this must remove *only* A's own listener
            controllerA.abort()
            await expect(writeA).rejects.toThrow('aborted')
            expect(c.listenerCount('data')).toBe(1)

            // the real response now arrives - meant for B, the only genuinely outstanding request
            const realResponse = Buffer.from([0x80, 0x00, 0x01])
            c.emit('data', realResponse)

            // B must resolve with the real response - not be silently discarded by A's cleanup
            await expect(writeB).resolves.toEqual(realResponse)
            expect(c.listenerCount('data')).toBe(0)
        })

    })

    describe('checkAnnouncedServices - comparison mechanism (FIXES_BACKLOG #26)', () => {
        // Direct unit tests of the announced-vs-discovered comparison itself, independent of the
        // device whitelist gate covered separately below - these prove isSameServiceFamily() and the
        // getSupportedServices() filter behave correctly whenever the check does run.

        const setupPeripheral = (announcedServices: string[]) => {
            const announcement: any = { peripheral: { id: 'p1', address: 'AA:BB:CC:DD:EE:FF' }, serviceUUIDs: announcedServices, advertisement: {} }
            const p: any = new BlePeripheral(announcement)
            p.logEvent = () => {}
            return p
        }

        test('a discovered service list missing an advertised service is incomplete', () => {
            const p = setupPeripheral([FTMS])   // advertised FTMS, but discovery came back without it
            expect(p.checkAnnouncedServices([])).toBe(false)
        })

        test('a discovered service list that also contains unrelated/extra services is still incomplete when the advertised one is missing', () => {
            const p = setupPeripheral([FTMS])
            expect(p.checkAnnouncedServices(['180A'])).toBe(false)   // some other, unrelated service was found - still no FTMS
        })

        test('a discovered service list matching the advertisement is complete', () => {
            const p = setupPeripheral([FTMS])
            expect(p.checkAnnouncedServices([FTMS])).toBe(true)
        })

        test('no announced services (advertisement-less) is always complete', () => {
            // some devices (e.g. older Tacx) don't advertise their service UUIDs at all - nothing to
            // verify discovery against, so this must never be treated as a mismatch
            const p = setupPeripheral([])
            expect(p.checkAnnouncedServices([FTMS])).toBe(true)
        })

        // Regression repro: TICKR FIT F401 (HRM) production log, 2026-08-10. Advertises a custom/vendor
        // 128-bit UUID (A0260001-0A7D-4AB3-97FA-F1500F9FEB8B) alongside the standard HR/Battery/
        // DeviceInfo services; GATT discovery reports a *different* custom UUID
        // (A026EE01-0A7D-4AB3-97FA-F1500F9FEB8B) for what is presumably the same vendor service. Both
        // UUIDs share the identical last-96-bit vendor base (0A7D-4AB3-97FA-F1500F9FEB8B) and only
        // differ in the first 32 bits (0001 vs EE01) - the classic vendor "UUID family" pattern
        // (one private base UUID, many assigned-number services minted from it, mirroring how the
        // Bluetooth SIG itself defines 16-bit UUIDs against the shared Bluetooth Base UUID).
        // isSameServiceFamily() recognizes them as the same family.
        test('a same-family (last-96-bits-matching) custom/vendor service UUID is not treated as a mismatch (TICKR FIT)', () => {
            const p = setupPeripheral(['180D', '180F', '180A', 'A0260001-0A7D-4AB3-97FA-F1500F9FEB8B'])
            const discovered = [
                '180D', '180F',
                '6E400001-B5A3-F393-E0A9-E50E24DCCA91', '45121540-51F2-406E-927A-3E1E183412E0',
                '180A', 'A026EE01-0A7D-4AB3-97FA-F1500F9FEB8B',
            ]
            expect(p.checkAnnouncedServices(discovered)).toBe(true)
        })

        // Regression repro: Garmin HRM Pro+ production log, 2026-08-09. Advertises
        // 6A4E3E10-667B-11E3-949A-0800200C9A66; GATT discovery reports
        // 6A4E2401-667B-11E3-949A-0800200C9A66 - again, identical last-96-bit base
        // (667B-11E3-949A-0800200C9A66), differing only in the assigned-number prefix (3E10 vs 2401).
        // Also exercises two services (1800 Generic Access, 1801 Generic Attribute) that appear in
        // discovery but were never announced at all - correctly ignored, since the check only ever
        // requires announced -> discovered, never the reverse.
        test('a same-family (last-96-bits-matching) custom/vendor service UUID is not treated as a mismatch (HRM Pro+)', () => {
            const p = setupPeripheral(['180D', '1814', '6A4E3E10-667B-11E3-949A-0800200C9A66'])
            const discovered = ['1800', '1801', '6A4E2401-667B-11E3-949A-0800200C9A66', '180A', '180F', '180D', '1814']
            expect(p.checkAnnouncedServices(discovered)).toBe(true)
        })

        // Two genuinely different custom UUIDs (different vendor base, not just a different
        // assigned-number prefix within the same base) must still be treated as a real mismatch -
        // isSameServiceFamily() must not become "any two 128-bit UUIDs are equivalent". The custom
        // UUID is explicitly declared "expected" here (via a mocked getSupportedServices()) so this
        // test isolates the "different base" scenario from the "not expected, ignore it" filtering
        // exercised by the NEO Bike Plus / PM5 tests below.
        test('an expected custom/vendor service UUID with a genuinely different base is a real mismatch', () => {
            const CUSTOM = 'A0260001-0A7D-4AB3-97FA-F1500F9FEB8B'
            const p = setupPeripheral(['180D', CUSTOM])
            p.ble = { getSupportedServices: () => ['180d', CUSTOM] }

            expect(p.checkAnnouncedServices(['180D', 'DEADBEEF-1111-2222-3333-444455556666'])).toBe(false)
        })

        // Regression repro: Tacx NEO Bike Plus production log, 2026-08-05. Announces [1818, 1826, 1000]
        // - a bare, standalone "1000" alongside the two real standard services. No implemented sensor
        // type declares "1000" as one of its services (not a registered SIG service number in any GATT
        // range we recognize, and none of our sensor implementations reference it) - most likely a
        // firmware/advertising-packet-size shorthand or scan-library artifact for the FE031000-...
        // custom service also visible in discovery, but either way it's irrelevant: nothing we
        // implement needs it. getSupportedServices() filtering drops it before the completeness check
        // even runs, so the two real, genuinely-present services are all that's required.
        test('an announced service no implemented sensor cares about is ignored even when missing from discovery (NEO Bike Plus)', () => {
            const p = setupPeripheral(['1818', '1826', '1000'])
            const discovered = [
                '1800', '1801', '180A', '1816', '1818', '1826', 'FE59',
                'FE031000-17D0-470A-8798-4AD3E1C1F35B', 'FE03A000-17D0-470A-8798-4AD3E1C1F35B',
            ]
            expect(p.checkAnnouncedServices(discovered)).toBe(true)
        })

    })

    describe('service completeness check applicability - device whitelist (FIXES_BACKLOG #26)', () => {
        // FIXES_BACKLOG #26 was originally built around one specific device (a rower, MRK-R15-D829)
        // that advertises a service before its GATT server has finished registering it. Production
        // logs since then turned up several other devices whose announced/discovered mismatch has a
        // completely different cause (vendor UUID family drift, unrelated vendor service fragments) -
        // none of them the registration race the check exists to catch. Rather than keep chasing every
        // vendor's BLE quirks, the whole check now only runs for device names specifically confirmed to
        // exhibit the real registration race; everything else is skipped unconditionally.

        const setup = (name: string, announcedServices: string[], discoveredServices: string[]) => {
            const raw = new MockRawPeripheral()
            raw.discovered = discoveredServices.map(uuid => ({ uuid }))

            const announcement: any = { peripheral: raw, serviceUUIDs: announcedServices, advertisement: { localName: name } }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}

            // pre-populate characteristics so subscribeSelected() skips discoverAllCharacteristics()
            // and has real notify-capable characteristics available to (attempt to) subscribe to
            const chars = [ROWER_DATA, CONTROL_POINT, FM_STATUS].map(uuid => new MockChar(uuid))
            p.characteristics = Object.fromEntries(chars.map(c => [beautifyUUID(c.uuid), c]))

            return { p, raw, chars }
        }

        test('a whitelisted device (MRK-R15) with a genuinely missing announced service fails the connection attempt instead of subscribing', async () => {
            const { p } = setup('MRK-R15-D829', [FTMS], [])   // advertised FTMS, but discovery came back without it

            const subscribeSpy = vi.spyOn(p, 'subscribe')

            const result = await p.subscribeSelected([ROWER_DATA, CONTROL_POINT, FM_STATUS], () => {})

            expect(result).toBe(false)
            expect(subscribeSpy).not.toHaveBeenCalled()

            // the peripheral must be torn down, not left half-subscribed, so the next connection
            // attempt performs a genuinely fresh discovery rather than reusing this incomplete result
            expect(p.isConnected()).toBe(false)
        })

        test('a whitelisted device (MRK-R15) with a matching discovery proceeds to subscribe as today', async () => {
            const { p } = setup('MRK-R15-D829', [FTMS], [FTMS])

            const subscribeSpy = vi.spyOn(p, 'subscribe').mockResolvedValue(true)

            const result = await p.subscribeSelected([ROWER_DATA, CONTROL_POINT, FM_STATUS], () => {})

            expect(result).toBe(true)
            expect(subscribeSpy).toHaveBeenCalledTimes(3)
            expect(p.isConnected()).toBe(true)
        })

        // The exact same announced/discovered mismatch that fails for a whitelisted device above must
        // never fail for a device we haven't confirmed the registration race on - the check must not
        // even run.
        test('a non-whitelisted device with the identical missing-service scenario is never disconnected', async () => {
            const { p } = setup('Some Other Rower', [FTMS], [])

            const subscribeSpy = vi.spyOn(p, 'subscribe').mockResolvedValue(true)

            const result = await p.subscribeSelected([ROWER_DATA, CONTROL_POINT, FM_STATUS], () => {})

            expect(result).toBe(true)
            expect(subscribeSpy).toHaveBeenCalledTimes(3)
            expect(p.isConnected()).toBe(true)
        })

        // Regression repro: Concept2 PM5 production log, 2026-08-07 (version 0.0.41, mobile). Announces
        // [1816, 1818, 1826, CE060000-43E5-11E4-916C-0800200C9A66]; discovery reports the three standard
        // services correctly plus four *different* CE06xxxx characteristics/services (CE060010/20/30/40)
        // under what's presumably Concept2's own documented "C2 Rowing" custom service family - the
        // announced CE060000 itself never reappears verbatim. The device never connected in production
        // and the user confirmed this was not a transient registration race (discovery never changed) -
        // this device was never confirmed to exhibit the real late-registration behavior, so it must
        // never be disconnected over this mismatch regardless of how the comparison mechanism itself
        // would score it.
        test('a non-whitelisted device is never disconnected regardless of the mismatch shape (Concept2 PM5 regression)', async () => {
            const HR_MEASUREMENT = '2A37'
            const announced = ['1816', '1818', '1826', 'CE060000-43E5-11E4-916C-0800200C9A66']
            const discovered = [
                '1800', '1801',
                'CE060020-43E5-11E4-916C-0800200C9A66', 'CE060010-43E5-11E4-916C-0800200C9A66',
                'CE060030-43E5-11E4-916C-0800200C9A66', 'CE060040-43E5-11E4-916C-0800200C9A66',
                '1826', '1818', '1816',
            ]

            const raw = new MockRawPeripheral()
            raw.discovered = discovered.map(uuid => ({ uuid }))
            const announcement: any = { peripheral: raw, serviceUUIDs: announced, advertisement: { localName: 'PM5 431996521' } }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}
            p.characteristics = { [beautifyUUID(HR_MEASUREMENT)]: new MockChar(HR_MEASUREMENT) }

            const subscribeSpy = vi.spyOn(p, 'subscribe').mockResolvedValue(true)

            const result = await p.subscribeSelected([HR_MEASUREMENT], () => {})

            expect(result).toBe(true)
            expect(subscribeSpy).toHaveBeenCalledTimes(1)
            expect(p.isConnected()).toBe(true)
        })

        test('a device with no name at all is never disconnected (isServiceCompletenessCheckApplicable requires a name to match against)', async () => {
            const raw = new MockRawPeripheral()
            ;(raw as any).id = undefined
            raw.discovered = []

            const announcement: any = { peripheral: raw, serviceUUIDs: [FTMS], advertisement: {} }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}
            p.characteristics = { [beautifyUUID(ROWER_DATA)]: new MockChar(ROWER_DATA) }

            const subscribeSpy = vi.spyOn(p, 'subscribe').mockResolvedValue(true)

            const result = await p.subscribeSelected([ROWER_DATA], () => {})

            expect(result).toBe(true)
            expect(subscribeSpy).toHaveBeenCalledTimes(1)
        })

    })

    describe('discoverAllCharacteristics - post-connect retry with backoff', () => {

        const IBD = '2AD2'

        const setup = () => {
            const announcement: any = { peripheral: { id: 'p1', address: 'AA:BB:CC:DD:EE:FF' }, serviceUUIDs: [] }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}

            const peripheral = {
                id: 'p1',
                address: 'AA:BB:CC:DD:EE:FF',
                discoverSomeServicesAndCharacteristicsAsync: vi.fn(),
            }
            p.getPeripheral = () => peripheral

            return { p, peripheral }
        }

        beforeEach(() => { vi.useFakeTimers() })
        afterEach(() => { vi.useRealTimers() })

        test('retries an empty discovery right after connect until the vendor characteristics appear', async () => {
            const { p, peripheral } = setup()
            const ibd = new MockChar(IBD)

            p.awaitingPostConnectDiscovery = true
            peripheral.discoverSomeServicesAndCharacteristicsAsync
                .mockResolvedValueOnce({ services: [], characteristics: [] })
                .mockResolvedValueOnce({ services: [], characteristics: [] })
                .mockResolvedValueOnce({ services: [], characteristics: [ibd] })

            const promise = p.discoverAllCharacteristics()
            await vi.runAllTimersAsync()
            const found = await promise

            expect(found).toEqual([IBD])
            expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(3)
            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.awaitingPostConnectDiscovery).toBe(false)
        })

        test('gives up after the bounded attempts and clears the post-connect flag', async () => {
            const { p, peripheral } = setup()

            p.awaitingPostConnectDiscovery = true
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValue({ services: [], characteristics: [] })

            const promise = p.discoverAllCharacteristics()
            await vi.runAllTimersAsync()
            const found = await promise

            expect(found).toEqual([])
            expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(4)
            expect(p.awaitingPostConnectDiscovery).toBe(false)

            // a later discovery is a single attempt again - no lingering retry loop
            await p.discoverAllCharacteristics()
            expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(5)
        })

        test('does not retry an empty discovery when not awaiting post-connect discovery', async () => {
            const { p, peripheral } = setup()

            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValue({ services: [], characteristics: [] })

            const found = await p.discoverAllCharacteristics()

            expect(found).toEqual([])
            expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(1)
        })

        test('a non-empty discovery right after connect is accepted immediately', async () => {
            const { p, peripheral } = setup()
            const ibd = new MockChar(IBD)

            p.awaitingPostConnectDiscovery = true
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })

            const found = await p.discoverAllCharacteristics()

            expect(found).toEqual([IBD])
            expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(1)
            expect(p.awaitingPostConnectDiscovery).toBe(false)
        })
    })

    describe('discoverAllCharacteristics/discoverSomeCharacteristics cache invalidation (FIXES_BACKLOG #30)', () => {

        const IBD = '2AD2'   // FTMS Indoor Bike Data
        const FMS = '2ADA'   // FTMS FM Status
        const CP2 = '2AD9'   // FTMS Control Point - never found in any round in the real repro

        const setup = () => {
            const announcement: any = { peripheral: { id: 'p1', address: 'AA:BB:CC:DD:EE:FF' }, serviceUUIDs: [] }
            const p: any = new BlePeripheral(announcement)
            p.connected = true
            p.logEvent = () => {}

            const peripheral = {
                id: 'p1',
                address: 'AA:BB:CC:DD:EE:FF',
                discoverSomeServicesAndCharacteristicsAsync: vi.fn(),
            }
            p.getPeripheral = () => peripheral

            return { p, peripheral }
        }

        test('discoverAllCharacteristics: a characteristic present in an earlier round and absent from a later one is dropped from the cache', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)
            const fms = new MockChar(FMS)

            // round 1: both found, get cached
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd, fms] })
            await p.discoverAllCharacteristics()
            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.getRawCharacteristic(FMS)).toBe(fms)

            // round 2, same live connection: only IBD reconfirmed, FMS is no longer returned
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })
            await p.discoverAllCharacteristics()

            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.getRawCharacteristic(FMS)).toBeUndefined()
        })

        test('discoverAllCharacteristics: a characteristic that stays present across rounds is unaffected', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)

            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })
            await p.discoverAllCharacteristics()

            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })
            await p.discoverAllCharacteristics()

            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
        })

        test('discoverAllCharacteristics: a first-ever discovery still populates the cache normally', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)
            const fms = new MockChar(FMS)
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd, fms] })

            expect(p.getRawCharacteristic(IBD)).toBeUndefined()

            const found = await p.discoverAllCharacteristics()

            expect(found).toEqual([IBD, FMS])
            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.getRawCharacteristic(FMS)).toBe(fms)
        })

        test('discoverAllCharacteristics: reproduces the real repro - a characteristic never found in any round (Control Point) stays absent, while a reconfirmed-then-dropped one (FM Status) is removed', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)
            const fms = new MockChar(FMS)

            // round 1: empty
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [] })
            await p.discoverAllCharacteristics()

            // round 2: real characteristics found and cached, CP2 still absent
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd, fms] })
            await p.discoverAllCharacteristics()
            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.getRawCharacteristic(FMS)).toBe(fms)

            // round 3 (lazily triggered by write() looking for CP2): empty again
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [] })
            await p.discoverAllCharacteristics()

            expect(p.getRawCharacteristic(IBD)).toBeUndefined()
            expect(p.getRawCharacteristic(FMS)).toBeUndefined()
            expect(p.getRawCharacteristic(CP2)).toBeUndefined()
        })

        test('discoverSomeCharacteristics: a requested characteristic absent from a fresh targeted discovery is dropped from the cache', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)
            const fms = new MockChar(FMS)

            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd, fms] })
            await p.discoverSomeCharacteristics([IBD, FMS])
            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.getRawCharacteristic(FMS)).toBe(fms)

            // same connection, later targeted re-discovery of the same two UUIDs: FMS no longer found
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })
            await p.discoverSomeCharacteristics([IBD, FMS])

            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
            expect(p.getRawCharacteristic(FMS)).toBeUndefined()
        })

        test('discoverSomeCharacteristics: a characteristic that stays present across rounds is unaffected', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)

            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })
            await p.discoverSomeCharacteristics([IBD])

            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })
            await p.discoverSomeCharacteristics([IBD])

            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
        })

        test('discoverSomeCharacteristics: a first-ever discovery still populates the cache normally', async () => {
            const { p, peripheral } = setup()

            const ibd = new MockChar(IBD)
            peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({ services: [], characteristics: [ibd] })

            expect(p.getRawCharacteristic(IBD)).toBeUndefined()

            const found = await p.discoverSomeCharacteristics([IBD])

            expect(found).toEqual([IBD])
            expect(p.getRawCharacteristic(IBD)).toBe(ibd)
        })

    })

})
