import { BleZwiftPlaySensor } from './sensor'
import { HubRidingData, RideKeyPadStatus, TrainerResponse } from '../../../proto/zwift_hub'
import { MockLogger } from '../../../../test/logger'

const buildTrainerResponseMessage = () => {
    const text = Buffer.from('a reasonably long trainer response text field, used so a split lands inside it')
    const bytes = TrainerResponse.toBinary({ unknown: 5, content: { text } })
    return Buffer.from(bytes)
}

describe('BleZwiftPlaySensor', () => {

    describe('onMeasurement - trainer response reassembly', () => {
        let sensor: any

        beforeEach(() => {
            sensor = new BleZwiftPlaySensor({} as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
        })

        afterEach(() => {
            jest.useRealTimers()
        })

        test('single-packet message decodes as before', () => {
            const message = buildTrainerResponseMessage()
            const raw = Buffer.concat([Buffer.from([0x2A]), message])

            const onTrainerResponse = jest.fn()
            sensor.on('hub-trainer-response', onTrainerResponse)

            sensor.onMeasurement(raw)

            expect(onTrainerResponse).toHaveBeenCalledTimes(1)
            expect(sensor.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Error' }))
        })

        test('a message split across 2 BLE notifications reassembles and decodes correctly', () => {
            const message = buildTrainerResponseMessage()
            const splitAt = message.length - 5 // land the split inside the text field's payload

            const fragment1 = Buffer.concat([Buffer.from([0x2A]), message.subarray(0, splitAt)])
            const fragment2 = message.subarray(splitAt) // pure continuation, no type byte

            const onTrainerResponse = jest.fn()
            sensor.on('hub-trainer-response', onTrainerResponse)

            sensor.onMeasurement(fragment1)
            expect(onTrainerResponse).not.toHaveBeenCalled()

            sensor.onMeasurement(fragment2)

            expect(onTrainerResponse).toHaveBeenCalledTimes(1)
            expect(sensor.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Error' }))
        })

        test('a permanently truncated fragment is dropped and logged exactly once', () => {
            jest.useFakeTimers()

            const message = buildTrainerResponseMessage()
            const fragment1 = Buffer.concat([Buffer.from([0x2A]), message.subarray(0, message.length - 5)])

            sensor.onMeasurement(fragment1)
            expect(sensor.logEvent).not.toHaveBeenCalled()

            jest.advanceTimersByTime(BleZwiftPlaySensor.MEASUREMENT_REASSEMBLY_TIMEOUT + 10)

            expect(sensor.logEvent).toHaveBeenCalledTimes(1)
            expect(sensor.logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'error', fn: 'onMeasurement' }))

            // a further, unrelated truncation later in the session must not log again
            sensor.onMeasurement(fragment1)
            jest.advanceTimersByTime(BleZwiftPlaySensor.MEASUREMENT_REASSEMBLY_TIMEOUT + 10)
            expect(sensor.logEvent).toHaveBeenCalledTimes(1)
        })
    })

    describe('resetHubState - peripheral reconnect invalidates hub pairing', () => {
        let sensor: any

        beforeEach(() => {
            const peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockResolvedValue(Buffer.from([])),
                disconnect: jest.fn().mockResolvedValue(true),
                onDisconnect: jest.fn(),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            sensor = new BleZwiftPlaySensor(peripheral, { logger: MockLogger })
            sensor.isHubServiceActive = true
            sensor.isHubServicePaired = true
            sensor.isHubServiceSubscribed = true
            sensor.isHubPairConfirmed = true
        })

        test('clears all cached hub pairing state so the next command re-runs the handshake', () => {
            sensor.resetHubState()

            expect(sensor.isHubServiceActive).toBe(false)
            expect(sensor.isHubServicePaired).toBe(false)
            expect(sensor.isHubServiceSubscribed).toBe(false)
            expect(sensor.isHubPairConfirmed).toBe(false)
        })
    })

    describe('setSimulationData - write racing a concurrent stopSensor()', () => {
        let sensor: any
        let peripheral: any
        let logEvent: any

        beforeEach(() => {
            logEvent = jest.fn()
            peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockResolvedValue(Buffer.from([])),
                disconnect: jest.fn().mockResolvedValue(true),
                onDisconnect: jest.fn(),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            sensor = new BleZwiftPlaySensor(peripheral, { logger: MockLogger })
            sensor.logger = { logEvent }
            sensor.isHubServiceActive = true
            sensor.isHubPairConfirmed = true
        })

        test('a write that fails because a stop was already requested logs a warning, not an error', async () => {
            await sensor.stopSensor() // flips stopRequested synchronously, same as a pairing-group abort would

            // the peripheral has now actually disconnected - a command queued before the abort
            // reaches write() only after this point, exactly like the production race
            peripheral.isConnected.mockReturnValue(false)

            await sensor.setSimulationData({ inclineX100: 5 })

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setSimulationData' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })

        test('a write that fails because the link is gone logs a warning, not an error', async () => {
            peripheral.isConnected.mockReturnValue(false) // an unexpected disconnect, not a deliberate stop

            await sensor.setSimulationData({ inclineX100: 5 })

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setSimulationData' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })

        test('a write that fails for another reason still logs an error', async () => {
            peripheral.write.mockRejectedValue(new Error('gatt stalled'))

            await sensor.setSimulationData({ inclineX100: 5 })

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'error', fn: 'setSimulationData', error: 'gatt stalled' }))
        })

        test('a write that fails while a reconnect from a known disconnect is already in flight logs a warning, not an error', async () => {
            peripheral.isConnected.mockReturnValue(false)
            sensor.reconnectPromise = new Promise(() => { /* never resolves within the test */ })

            await sensor.setSimulationData({ inclineX100: 5 })

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setSimulationData' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })
    })

    describe('setGearRatio - write racing a concurrent stopSensor() or in-flight reconnect', () => {
        let sensor: any
        let peripheral: any
        let logEvent: any

        beforeEach(() => {
            logEvent = jest.fn()
            peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockResolvedValue(Buffer.from([])),
                disconnect: jest.fn().mockResolvedValue(true),
                onDisconnect: jest.fn(),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            sensor = new BleZwiftPlaySensor(peripheral, { logger: MockLogger })
            sensor.logger = { logEvent }
            sensor.isHubServiceActive = true
            sensor.isHubPairConfirmed = true
        })

        test('a write that fails because a stop was already requested logs a warning, not an error', async () => {
            await sensor.stopSensor()
            peripheral.isConnected.mockReturnValue(false)

            await sensor.setGearRatio(2.5)

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setGearRatio' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })

        test('a write that fails while a reconnect from a known disconnect is already in flight logs a warning, not an error', async () => {
            peripheral.isConnected.mockReturnValue(false)
            sensor.reconnectPromise = new Promise(() => { /* never resolves within the test */ })

            await sensor.setGearRatio(2.5)

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setGearRatio' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })

        test('a write that fails because the link is gone logs a warning, not an error', async () => {
            peripheral.isConnected.mockReturnValue(false)

            await sensor.setGearRatio(2.5)

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setGearRatio' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })

        test('a write that fails for another reason still logs an error', async () => {
            peripheral.write.mockRejectedValue(new Error('gatt stalled'))

            await sensor.setGearRatio(2.5)

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'error', fn: 'setGearRatio', error: 'gatt stalled' }))
        })
    })

    describe('setGearRatio - what is sent to the trainer', () => {
        let sensor: any
        let sent: any[]

        beforeEach(() => {
            const peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockResolvedValue(Buffer.from([])),
                onDisconnect: jest.fn(),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            sensor = new BleZwiftPlaySensor(peripheral as any, { logger: MockLogger })
            sensor.logger = { logEvent: jest.fn() }
            sensor.isHubServiceActive = true
            sensor.isHubPairConfirmed = true
            sent = []
            sensor.sendHubCommand = jest.fn().mockImplementation(async (c: any) => { sent.push(c) })
            sensor.requestDataUpdate = jest.fn().mockResolvedValue(undefined)
        })

        test('weights are sent once, on their own, before the first gear ratio', async () => {
            await sensor.setGearRatio(2.4)

            expect(sent).toEqual([
                { physical: { bikeWeightx100: 1000, riderWeightx100: 7500 } },
                { physical: { gearRatioX10000: 24000 } },
            ])
        })

        test('later gear changes carry the gear ratio only, even if the trainer reports other weights', async () => {
            await sensor.setGearRatio(2.4)
            sensor.prevHubSettings = { bikeWeightx100: 992, riderWeightx100: 0, gearRatiox10000: 24000 }
            sent.length = 0

            await sensor.setGearRatio(2.82)

            expect(sent).toEqual([{ physical: { gearRatioX10000: 28200 } }])
        })

        test('weights are sent again after the hub state was reset', async () => {
            await sensor.setGearRatio(2.4)
            sensor.setInitialState()
            sensor.isHubServiceActive = true
            sensor.isHubPairConfirmed = true
            sent.length = 0

            await sensor.setGearRatio(2.4)

            expect(sent[0]).toEqual({ physical: { bikeWeightx100: 1000, riderWeightx100: 7500 } })
        })
    })

    describe('reconnectSensor - re-pairing after the link was re-established', () => {
        let sensor: any
        let baseReconnect: any

        beforeEach(() => {
            jest.useFakeTimers()
            const peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockResolvedValue(Buffer.from([])),
                disconnect: jest.fn().mockResolvedValue(true),
                onDisconnect: jest.fn(),
                getInfo: jest.fn().mockReturnValue({ name: 'Zwift Click', address: '1234' }),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            sensor = new BleZwiftPlaySensor(peripheral as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
            baseReconnect = jest.spyOn(Object.getPrototypeOf(BleZwiftPlaySensor.prototype), 'reconnectSensor')
                .mockResolvedValue(true)
        })

        afterEach(() => {
            baseReconnect.mockRestore()
            jest.useRealTimers()
        })

        test('awaits pair() before reporting the reconnect result', async () => {
            let resolvePair: (v: boolean) => void
            sensor.pair = jest.fn().mockReturnValue(new Promise<boolean>(done => { resolvePair = done }))

            let result: boolean | undefined
            sensor.reconnectSensor().then((r: boolean) => { result = r })
            await jest.advanceTimersByTimeAsync(10)

            expect(sensor.pair).toHaveBeenCalledTimes(1)
            expect(result).toBeUndefined()
            expect(sensor.isReconnectBusy()).toBe(true)

            resolvePair(true)
            await jest.advanceTimersByTimeAsync(10)

            expect(result).toBe(true)
            expect(sensor.isReconnectBusy()).toBe(false)
        })

        test('retries a failed pair()', async () => {
            sensor.pair = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true)

            let result: boolean | undefined
            sensor.reconnectSensor().then((r: boolean) => { result = r })
            await jest.advanceTimersByTimeAsync(5000)

            expect(sensor.pair).toHaveBeenCalledTimes(2)
            expect(result).toBe(true)
        })

        test('reports a reconnect as failed if pairing keeps failing', async () => {
            sensor.pair = jest.fn().mockResolvedValue(false)

            let result: boolean | undefined
            sensor.reconnectSensor().then((r: boolean) => { result = r })
            await jest.advanceTimersByTimeAsync(10000)

            expect(result).toBe(false)
            expect(sensor.logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'reconnect sensor pairing failed' }))
        })

        test('does not try to pair if the link could not be re-established', async () => {
            baseReconnect.mockResolvedValue(false)
            sensor.pair = jest.fn().mockResolvedValue(true)

            const result = await sensor.reconnectSensor()

            expect(result).toBe(false)
            expect(sensor.pair).not.toHaveBeenCalled()
        })
    })

    describe('Zwift Hub - writes while the trainer sensor (owner of the shared peripheral) reconnects', () => {
        let sensor: any
        let owner: any
        let peripheral: any
        let logEvent: any

        beforeEach(() => {
            logEvent = jest.fn()
            peripheral = {
                isConnected: jest.fn().mockReturnValue(false),
                write: jest.fn().mockRejectedValue(new Error('not connected')),
                subscribeSelected: jest.fn().mockResolvedValue(true),
                disconnect: jest.fn().mockResolvedValue(true),
                onDisconnect: jest.fn(),
                getInfo: jest.fn().mockReturnValue({ name: 'JUSTO 2', address: '1234' }),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            owner = {
                getPeripheral: () => peripheral,
                startSensor: jest.fn(),
                isReconnectBusy: jest.fn().mockReturnValue(true),
                getReconnectCount: jest.fn().mockReturnValue(1),
            }
            sensor = new BleZwiftPlaySensor(owner, { logger: MockLogger, isTrainer: true })
            sensor.logger = { logEvent }
            sensor.logEvent = jest.fn()
        })

        test('reports the reconnect of the owner as its own', () => {
            expect(sensor.isReconnectBusy()).toBe(true)
            owner.isReconnectBusy.mockReturnValue(false)
            expect(sensor.isReconnectBusy()).toBe(false)
        })

        test('setGearRatio is skipped: no discovery/subscribe, no write, logged as warning not error', async () => {
            await sensor.setGearRatio(2.5)

            expect(peripheral.subscribeSelected).not.toHaveBeenCalled()
            expect(peripheral.write).not.toHaveBeenCalled()
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
            expect(sensor.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setGearRatio', reason: 'reconnect in progress' }))
        })

        test('setSimulationData is skipped: no discovery/subscribe, no write, logged as warning not error', async () => {
            await sensor.setIncline(2)

            expect(peripheral.subscribeSelected).not.toHaveBeenCalled()
            expect(peripheral.write).not.toHaveBeenCalled()
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
            expect(sensor.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setSimulationData', reason: 'reconnect in progress' }))
        })

        test('a write that fails during the owner reconnect (race) is logged as warning', async () => {
            owner.isReconnectBusy.mockReturnValueOnce(false).mockReturnValue(true)
            sensor.isHubServiceActive = true
            sensor.isHubPairConfirmed = true
            owner.getReconnectCount.mockReturnValue(0)
            sensor.ownerReconnectCount = 0

            await sensor.setGearRatio(2.5)

            expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'warning', fn: 'setGearRatio' }))
            expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'error' }))
        })

        test('hub state from before a reconnect of the owner is discarded, so the hub is re-initialized on the next write', async () => {
            owner.isReconnectBusy.mockReturnValue(false)
            owner.getReconnectCount.mockReturnValue(0)
            sensor.ownerReconnectCount = 0
            sensor.isHubServiceActive = true
            sensor.isHubServicePaired = true
            sensor.isHubServiceSubscribed = true
            sensor.isHubPairConfirmed = true

            // owner reconnected in the meantime
            owner.getReconnectCount.mockReturnValue(1)
            peripheral.isConnected.mockReturnValue(true)
            peripheral.write.mockResolvedValue(Buffer.from([]))
            sensor.initHubService = jest.fn().mockResolvedValue(false)

            await sensor.setGearRatio(2.5)

            expect(sensor.initHubService).toHaveBeenCalled()
            expect(sensor.isHubServicePaired).toBe(false)
        })
    })

    describe('initHubService - link lost during the init', () => {
        let sensor: any
        let peripheral: any

        beforeEach(() => {
            peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockRejectedValue(new Error('not connected')),
                subscribeSelected: jest.fn().mockResolvedValue(true),
                onDisconnect: jest.fn(),
                getInfo: jest.fn().mockReturnValue({ name: 'JUSTO 2', address: '1234' }),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            const owner = { getPeripheral: () => peripheral, isReconnectBusy: jest.fn().mockReturnValue(false), getReconnectCount: jest.fn().mockReturnValue(0) }
            sensor = new BleZwiftPlaySensor(owner as any, { logger: MockLogger, isTrainer: true })
            sensor.logEvent = jest.fn()
            sensor.subscribe = jest.fn().mockImplementation(async () => { peripheral.isConnected.mockReturnValue(false); return false })
            sensor.pair = jest.fn()
        })

        test('does not pair when the link is lost after subscribing', async () => {
            const res = await sensor.initHubService(false)

            expect(res).toBe(false)
            expect(sensor.pair).not.toHaveBeenCalled()
            expect(peripheral.write).not.toHaveBeenCalled()
            expect(sensor.logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'could not init hub service', reason: 'not connected' }))
        })
    })

    describe('onRidingData - undecodable message', () => {
        test('the payload is logged', () => {
            const sensor: any = new BleZwiftPlaySensor({} as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()

            sensor.onRidingData(Buffer.from([0x7c, 0x01]))   // unknown field with end-group wire type: not a valid message

            expect(sensor.logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'Error', fn: 'onRidingData', payload: '7c01' }))
        })
    })

    describe('onDeviceInformation - reply without payload', () => {
        test('an empty settings reply is ignored: no error, known settings are kept', () => {
            const sensor: any = new BleZwiftPlaySensor({} as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
            sensor.prevHubSettings = { inclineX100: 5 }

            sensor.onDeviceInformation(Buffer.from([0x08, 0x80, 0x04]))   // message type 512, no payload

            expect(sensor.logEvent).not.toHaveBeenCalled()
            expect(sensor.prevHubSettings).toEqual({ inclineX100: 5 })
        })

        test('an undecodable message is logged with the function it belongs to', () => {
            const sensor: any = new BleZwiftPlaySensor({} as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()

            sensor.onDeviceInformation(Buffer.from([0x7c, 0x01]))

            expect(sensor.logEvent).toHaveBeenCalledWith(expect.objectContaining({ message: 'Error', fn: 'onDeviceInformation', payload: '7c01' }))
        })
    })

    describe('onRidingData - logging', () => {
        let sensor: any
        let logEvent: jest.Mock
        const frame = (power:number) => Buffer.from(HubRidingData.toBinary({ power, cadence: 90, speedX100: 3000, hR: 0 } as any))

        beforeEach(() => {
            jest.useFakeTimers()
            sensor = new BleZwiftPlaySensor({} as any, { logger: MockLogger })
            logEvent = jest.fn()
            sensor.logEvent = logEvent
        })
        afterEach(() => { jest.useRealTimers() })

        const logged = () => logEvent.mock.calls.filter( c => c[0].message==='riding data received').length

        test('logs the first message', () => {
            sensor.onRidingData(frame(200))
            expect(logged()).toBe(1)
        })

        test('skips a message with the same content as the previous one, if that is less than a second old', () => {
            sensor.onRidingData(frame(200))
            jest.advanceTimersByTime(500)
            sensor.onRidingData(frame(200))
            expect(logged()).toBe(1)
        })

        test('logs a message with changed content', () => {
            sensor.onRidingData(frame(200))
            jest.advanceTimersByTime(100)
            sensor.onRidingData(frame(201))
            expect(logged()).toBe(2)
        })

        test('logs a message with the same content once the previous log is a second old', () => {
            sensor.onRidingData(frame(200))
            jest.advanceTimersByTime(1000)
            sensor.onRidingData(frame(200))
            expect(logged()).toBe(2)
        })

        test('still emits the data for every message', () => {
            const onData = jest.fn()
            sensor.on('hub-riding-data', onData)
            sensor.onRidingData(frame(200))
            sensor.onRidingData(frame(200))
            expect(onData).toHaveBeenCalledTimes(2)
        })
    })

    describe('Zwift Hub - trainer does not apply the commands', () => {
        let sensor: any
        let notApplied: jest.Mock

        beforeEach(() => {
            const owner = { getPeripheral: () => ({}), isReconnectBusy: () => false, getReconnectCount: () => 0 }
            sensor = new BleZwiftPlaySensor(owner as any, { logger: MockLogger, isTrainer: true })
            sensor.logEvent = jest.fn()
            sensor.isHubServiceActive = true
            sensor.isHubPairConfirmed = true
            sensor.sendHubCommand = jest.fn()
            sensor.requestDataUpdate = jest.fn()
            notApplied = jest.fn()
            sensor.on('hub-not-applied', notApplied)
        })

        const send = async (gearRatios: number[]) => {
            for (const g of gearRatios)
                await sensor.setGearRatio(g)
        }
        const report = (settings: any, times = 1) => {
            for (let i = 0; i < times; i++)
                sensor.checkHubReport(settings)
        }

        test('reports "not applied" if the trainer keeps reporting 0 after three different values were sent', async () => {
            await send([1.0, 1.5, 2.0])

            report({ gearRatiox10000: 0, inclineX100: 0 }, 3)

            expect(notApplied).toHaveBeenCalledTimes(1)
            expect(sensor.isHubNotApplied()).toBe(true)
        })

        test('reports only once', async () => {
            await send([1.0, 1.5, 2.0])
            report({ gearRatiox10000: 0 }, 6)
            expect(notApplied).toHaveBeenCalledTimes(1)
        })

        test('does not report before three different values were sent', async () => {
            await send([1.0, 1.5])
            report({ gearRatiox10000: 0 }, 5)
            expect(sensor.isHubNotApplied()).toBe(false)
        })

        test('does not report before three reports came back', async () => {
            await send([1.0, 1.5, 2.0])
            report({ gearRatiox10000: 0 }, 2)
            expect(sensor.isHubNotApplied()).toBe(false)
        })

        test('does not report if the trainer does not report at all', async () => {
            await send([1.0, 1.5, 2.0, 2.5, 3.0])
            expect(sensor.isHubNotApplied()).toBe(false)
        })

        test('does not report if any report was not 0', async () => {
            await send([1.0, 1.5, 2.0])
            report({ gearRatiox10000: 0 }, 2)
            report({ gearRatiox10000: 12345 })
            report({ gearRatiox10000: 0 }, 5)
            expect(sensor.isHubNotApplied()).toBe(false)
        })

        test('a frozen value other than 0 or values that lag behind the commands are not a reason', async () => {
            await send([1.0, 1.5, 2.0, 2.5])
            report({ gearRatiox10000: 10000 }, 6)
            report({ gearRatiox10000: 15000 }, 6)
            expect(sensor.isHubNotApplied()).toBe(false)
        })

        test('reports sent before the first command are not counted', async () => {
            report({ gearRatiox10000: 0 }, 5)
            await send([1.0, 1.5, 2.0])
            expect(sensor.isHubNotApplied()).toBe(false)
        })

        test('sends no more hub commands once reported', async () => {
            await send([1.0, 1.5, 2.0])
            report({ gearRatiox10000: 0 }, 3)
            sensor.sendHubCommand.mockClear()

            await sensor.setGearRatio(3.0)

            expect(sensor.sendHubCommand).not.toHaveBeenCalled()
        })
    })

    describe('Zwift Click v2', () => {
        const createSensor = (manufacturerData:string) => {
            const peripheral = { getManufacturerData: ()=>manufacturerData, getInfo: ()=>({name:'Zwift Click', address:'a'}) }
            const sensor:any = new BleZwiftPlaySensor(peripheral as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
            return sensor
        }

        test.each([
            ['4a090a41db', 'click-v2-right'],
            ['4a090b41db', 'click-v2-left'],
            ['4a0909', 'click'],
            ['4a0907', 'ride-right'],
            ['4a0908', 'ride-left'],
            ['4a0902', 'right'],
            ['4a0903', 'left'],
        ])('manufacturer data %s is detected as %s', (data, expected) => {
            expect(createSensor(data).getDeviceType()).toBe(expected)
        })

        test('pairing sends the 8 byte RideOn start command', async () => {
            const sensor = createSensor('4a090a41db')
            sensor.write = jest.fn().mockResolvedValue(Buffer.from([]))

            await sensor.pair()

            expect(sensor.write).toHaveBeenCalledWith(expect.anything(), Buffer.concat([Buffer.from('RideOn'), Buffer.from([0x02,0x03])]), {withoutResponse:true})
        })

        test.each([
            ['4a090a41db', 0x1000, 'up'],      // right "+"
            ['4a090b41db', 0x0100, 'down'],    // left "-"
            ['4a090b41db', 0x0020, 'b'],       // left B (relayed from the right side) keeps its name
            ['4a0907',     0x1000, 'r-shift-up'], // Zwift Ride keeps its key names
            ['4a0907',     0x0020, 'b'],
        ])('%s: button bit %s is reported as %s', (data, bit, expected) => {
            // no getDeviceType()/pair() before the first key: the type must still be resolved
            const sensor = createSensor(data)
            const onKey = jest.fn()
            sensor.on('key-pressed', onKey)

            const released = 0xFFFF // bit set = button released
            const keyPad = (buttonMap:number) => Buffer.concat([Buffer.from([0x23]), Buffer.from(RideKeyPadStatus.toBinary({buttonMap, analogButtons:[]}))])
            sensor.onMeasurement(keyPad(released & ~bit))
            sensor.onMeasurement(keyPad(released))

            expect(onKey).toHaveBeenCalledWith(expect.objectContaining({key: expected}))
        })
    })

    describe('Zwift Ride - incomplete and invalid keypad messages', () => {
        const released = 0xFFFFFFFF // bit set = button released
        const analogButtons = [0,1,2,3].map( location => ({location, analogValue:0}))
        // cut off after 20 bytes, as received with the default MTU
        const keyPad = (buttonMap:number, size=20) =>
            Buffer.concat([Buffer.from([0x23]), Buffer.from(RideKeyPadStatus.toBinary({buttonMap:buttonMap>>>0, analogButtons}))]).subarray(0,size)

        let sensor:any
        let keys:string[]
        const errors = () => sensor.logEvent.mock.calls.map( (c:any[])=>c[0]).filter( (e:any)=>e.fn==='onRideKeyPadStatus')

        beforeEach( () => {
            const peripheral = { getManufacturerData: ()=>'4a0908', getInfo: ()=>({name:'Zwift Ride', address:'a'}) }
            sensor = new BleZwiftPlaySensor(peripheral as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
            keys = []
            sensor.on('key-pressed', (e:any) => keys.push(e.key))
        })

        test('the buttons of a cut off message are still reported', () => {
            sensor.onMeasurement(keyPad(released & ~0x0100))
            sensor.onMeasurement(keyPad(released))
            sensor.onMeasurement(keyPad(released & ~0x1000))
            sensor.onMeasurement(keyPad(released))

            expect(keys).toEqual(['l-shift-up','r-shift-up'])
        })

        test('an error is logged once per connection, with the payload in hex', () => {
            const message = keyPad(released)
            sensor.onMeasurement(message)
            sensor.onMeasurement(message)

            expect(errors()).toHaveLength(1)
            expect(errors()[0]).toMatchObject({error:'message truncated', payload:message.subarray(1).toString('hex')})

            sensor.resetHubState()
            sensor.onMeasurement(message)
            expect(errors()).toHaveLength(2)
        })

        test('a message cut off within the button field is ignored', () => {
            sensor.onMeasurement(keyPad(released, 4))

            expect(keys).toEqual([])
            expect(errors()).toHaveLength(1)
        })

        test('a message without button field does not press any button', () => {
            sensor.onMeasurement(Buffer.from([0x23, 0x1a, 0x04, 0x08, 0x00, 0x10, 0x00]))
            sensor.onMeasurement(keyPad(released))

            expect(keys).toEqual([])
        })

        test('is not appended to an incomplete message of another type', () => {
            sensor.onMeasurement(Buffer.from([0x2a, 0x08, 0x03, 0x12, 0x10]))
            sensor.onMeasurement(keyPad(released & ~0x0100, 244))
            sensor.onMeasurement(keyPad(released, 244))

            expect(keys).toEqual(['l-shift-up'])
        })
    })

    describe('Zwift Click v2 without manufacturer data', () => {
        const createSensor = (name:string='Zwift Click', manufacturerData?:string) => {
            const peripheral = { getManufacturerData: ()=>manufacturerData, getInfo: ()=>({name, address:'a'}) }
            const sensor:any = new BleZwiftPlaySensor(peripheral as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
            return sensor
        }

        const released = 0xFFFF // bit set = button released
        const keyPad = (buttonMap:number) => Buffer.concat([Buffer.from([0x23]), Buffer.from(RideKeyPadStatus.toBinary({buttonMap, analogButtons:[]}))])
        const press = (sensor:any, bit:number):string[] => {
            const keys:string[] = []
            const onKey = (e:any) => keys.push(e.key)
            sensor.on('key-pressed', onKey)
            sensor.onMeasurement(keyPad(released & ~bit))
            sensor.onMeasurement(keyPad(released))
            sensor.off('key-pressed', onKey)
            return keys
        }
        const fallbackLogs = (sensor:any) =>
            sensor.logEvent.mock.calls.filter( (c:any[])=> c[0].message==='Zwift Click v2 assumed, no manufacturer data')

        test.each([
            [0x1000, 'up'],             // right "+"
            [0x0100, 'down'],           // left "-"
            [0x2000, 'r-shift-down'],
            [0x0020, 'b'],
            [0x0002, 'up'],             // d-pad
        ])('button bit %s of a Zwift Click is reported as %s', (bit, expected) => {
            expect(press(createSensor(), bit)).toEqual([expected])
        })

        test('a Zwift Ride keeps its key names', () => {
            const sensor = createSensor('Zwift Ride')
            expect(press(sensor, 0x1000)).toEqual(['r-shift-up'])
            expect(press(sensor, 0x0100)).toEqual(['l-shift-up'])
        })

        test('manufacturer data wins: a Click identified as v1 is not remapped', () => {
            const sensor = createSensor('Zwift Click', '4a090941db')
            expect(press(sensor, 0x0100)).toEqual(['l-shift-up'])
            expect(fallbackLogs(sensor)).toHaveLength(0)
        })

        test('the keys of a first generation Click are unchanged', () => {
            const sensor = createSensor()
            const onKey = jest.fn()
            sensor.on('key-pressed', onKey)

            // type 0x37, field 1 "+", field 2 "-", 0 = pressed
            sensor.onMeasurement(Buffer.from([0x37, 0x08, 0x01, 0x10, 0x00]))
            sensor.onMeasurement(Buffer.from([0x37, 0x08, 0x01, 0x10, 0x01]))

            expect(onKey).toHaveBeenCalledWith(expect.objectContaining({key: 'down'}))
            expect(fallbackLogs(sensor)).toHaveLength(0)
        })

        test('pairing still sends the plain RideOn after the fallback was applied', async () => {
            const sensor = createSensor()
            sensor.write = jest.fn().mockResolvedValue(Buffer.from([]))
            press(sensor, 0x0100)

            await sensor.pair()

            expect(sensor.write).toHaveBeenCalledWith(expect.anything(), Buffer.from('RideOn'), {withoutResponse:true})
        })

        test('the fallback is logged once per connection', () => {
            const sensor = createSensor()
            press(sensor, 0x0100)
            press(sensor, 0x1000)
            expect(fallbackLogs(sensor)).toHaveLength(1)

            sensor.resetHubState()
            press(sensor, 0x1000)
            expect(fallbackLogs(sensor)).toHaveLength(2)
        })
    })

    describe('controller information', () => {
        const createSensor = (props:{isTrainer?:boolean}={}) => {
            const peripheral = { getManufacturerData: ():any=>undefined, getInfo: ()=>({name:'Zwift Ride', address:'a'}) }
            const sensor:any = new BleZwiftPlaySensor(peripheral as any, { logger: MockLogger })
            sensor.logEvent = jest.fn()
            sensor.write = jest.fn().mockResolvedValue(Buffer.from([]))
            if (props.isTrainer)
                sensor.isFM = true
            return sensor
        }
        const rideOn = Buffer.from('RideOn')
        // reply of a left Ride half to the information request (serial number replaced)
        const reply = Buffer.from('3c080012310a2f0881041204000002011a0a5a776966742052696465320f30382d4141424243434444454546463a03422e3048015008', 'hex')
        const logs = (sensor:any, message:string) => sensor.logEvent.mock.calls.map( (c:any[])=>c[0]).filter( (e:any)=> e.message===message)

        test('is requested once the controller confirmed the pairing', () => {
            const sensor = createSensor()

            sensor.onResponse(rideOn)
            sensor.onResponse(rideOn)

            expect(sensor.write).toHaveBeenCalledTimes(1)
            expect(sensor.write).toHaveBeenCalledWith('00000003-19ca-4651-86e5-fa29dcdd09d1', Buffer.from([0x00,0x08,0x00]), {withoutResponse:true})
        })

        test('is requested again after a reconnect', () => {
            const sensor = createSensor()
            sensor.onResponse(rideOn)

            sensor.resetHubState()
            sensor.onResponse(rideOn)

            expect(sensor.write).toHaveBeenCalledTimes(2)
        })

        test('is not requested from a trainer', () => {
            const sensor = createSensor({isTrainer:true})
            sensor.onResponse(rideOn)
            expect(sensor.write).not.toHaveBeenCalled()
        })

        test('the reply is logged with the reported type', () => {
            const sensor = createSensor()

            sensor.onResponse(reply)

            expect(logs(sensor,'controller info')).toEqual([expect.objectContaining({name:'Zwift Ride', reportedType:8, serialPrefix:'08', hwVersion:'B.0'})])
        })

        test('the side is reported as twin-side', () => {
            const sensor = createSensor()
            const reported = jest.fn()
            sensor.on('twin-side', reported)

            sensor.onResponse(reply)

            expect(reported).toHaveBeenCalledWith({address:'a', id:undefined, side:'left'})
        })

        test('a trainer does not report a side', () => {
            const sensor = createSensor({isTrainer:true})
            const reported = jest.fn()
            sensor.on('twin-side', reported)

            sensor.onResponse(reply)

            expect(reported).not.toHaveBeenCalled()
        })

        const requestingSensor = () => {
            const sensor = createSensor()
            sensor.startSensor = jest.fn().mockResolvedValue(true)
            sensor.isConnected = ()=>true
            sensor.peripheral.subscribeSelected = jest.fn().mockResolvedValue(true)
            sensor.pair = jest.fn( async ()=>{ sensor.onResponse(rideOn); sensor.onResponse(reply); return true })
            return sensor
        }

        test('requestSide() connects, asks and returns the reported side', async () => {
            await expect(requestingSensor().requestSide()).resolves.toBe('left')
        })

        // the right half stops sending its buttons once it is told to stop notifying them
        test('requestSide() subscribes the replies only, never the buttons', async () => {
            const sensor = requestingSensor()

            await sensor.requestSide()

            expect(sensor.peripheral.subscribeSelected).toHaveBeenCalledTimes(1)
            expect(sensor.peripheral.subscribeSelected).toHaveBeenCalledWith(
                ['00000004-19ca-4651-86e5-fa29dcdd09d1'], expect.any(Function))
        })

        test('requestSide() returns nothing if the controller cannot be reached', async () => {
            const sensor = createSensor()
            sensor.startSensor = jest.fn().mockResolvedValue(false)

            await expect(sensor.requestSide()).resolves.toBeUndefined()
        })

        test('a failing request is only logged', async () => {
            const sensor = createSensor()
            sensor.write = jest.fn().mockRejectedValue(new Error('not connected'))

            sensor.onResponse(rideOn)
            await new Promise( done => setTimeout(done,0) )

            expect(logs(sensor,'warning')).toEqual([expect.objectContaining({fn:'requestControllerInfo', error:'not connected'})])
        })
    })

    describe('probe', () => {
        let sensor: any
        let peripheral: any

        beforeEach(() => {
            jest.useFakeTimers()
            peripheral = {
                isConnected: jest.fn().mockReturnValue(true),
                write: jest.fn().mockResolvedValue(Buffer.from([])),
                onDisconnect: jest.fn(),
                getInterface: jest.fn().mockReturnValue({ isLoggingPaused: jest.fn().mockReturnValue(false) }),
            }
            sensor = new BleZwiftPlaySensor(peripheral, { logger: MockLogger })
            sensor.logger = { logEvent: jest.fn() }
        })
        afterEach(() => { jest.useRealTimers() })

        test('asks for the device information and succeeds if the half answers', async () => {
            const result = sensor.probe()
            await Promise.resolve()
            sensor.emit('hub-device-info', {})
            expect(await result).toBe(true)
            expect(peripheral.write).toHaveBeenCalledTimes(1)
            expect(sensor.listenerCount('hub-device-info')).toBe(0)
        })

        test('fails if there is no answer in time', async () => {
            const result = sensor.probe(5000)
            await jest.advanceTimersByTimeAsync(5001)
            expect(await result).toBe(false)
            expect(sensor.listenerCount('hub-device-info')).toBe(0)
        })

        test('fails if the request cannot be written', async () => {
            peripheral.write.mockRejectedValue(new Error('not connected'))
            expect(await sensor.probe()).toBe(false)
            expect(sensor.listenerCount('hub-device-info')).toBe(0)
        })

        test('fails without writing if the half is not connected', async () => {
            peripheral.isConnected.mockReturnValue(false)
            expect(await sensor.probe()).toBe(false)
            expect(peripheral.write).not.toHaveBeenCalled()
        })
    })
})
