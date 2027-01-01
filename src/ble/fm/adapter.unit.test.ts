import { sleep } from '../../utils/utils'
import { IBleInterface } from '../types'
import BleFmAdapter from './adapter'
import BleFitnessMachineDevice from './sensor'
import { IncyclistCapability } from '../../types/index'
describe('BleFmAdapter',()=>{
    describe('isEqual',()=>{

        test('name only equal',()=>{
            const A = new BleFmAdapter({interface:'ble', name:'1', protocol:'fm'})
            const res = A.isEqual({interface:'ble', name:'1', protocol:'fm'})
            expect(res).toBeTruthy()
        }) 
        test('name only not equal',()=>{
            const A = new BleFmAdapter({interface:'ble', name:'1', protocol:'fm'})
            const res = A.isEqual({interface:'ble', name:'2', protocol:'fm'})
            expect(res).toBeFalsy()
        }) 
        test('name and address - one is equal',()=>{
            const A = new BleFmAdapter({interface:'ble', name:'1',address:'1111', protocol:'fm'})
            const res = A.isEqual({interface:'ble', name:'2',address:'1111', protocol:'fm'})
            expect(res).toBeTruthy()
        })

        // FIXES_BACKLOG #14: two wifi devices sharing the same (generic) name must not be treated
        // as equal just because the name matches - once both sides carry an address, it alone decides
        test('same name, different address - not equal (name-only match is no longer sufficient)',()=>{
            const A = new BleFmAdapter({interface:'wifi', name:'Volt',address:'10.0.0.5', protocol:'fm'})
            const res = A.isEqual({interface:'wifi', name:'Volt',address:'10.0.0.9', protocol:'fm'})
            expect(res).toBeFalsy()
        })

        // Regression check: unlike wifi addresses (IPs, which can change e.g. on a DHCP lease
        // renewal), BLE addresses are stable MAC addresses - two different BLE addresses are
        // *always* two different physical devices, never the "same device, address changed" case.
        // This adapter is shared between ble and wifi (see FIXES_BACKLOG #14), so isEqual() must
        // apply the same "address alone decides, once both sides have one" rule to both interfaces -
        // confirmed explicitly here for interface:'ble', not just interface:'wifi' above.
        test('BLE: same name, different address - not equal (a physical BLE device cannot change its MAC address)',()=>{
            const A = new BleFmAdapter({interface:'ble', name:'HRM-Dual',address:'AA:BB:CC:DD:EE:01', protocol:'fm'})
            const res = A.isEqual({interface:'ble', name:'HRM-Dual',address:'AA:BB:CC:DD:EE:02', protocol:'fm'})
            expect(res).toBeFalsy()
        })

        test('id present on both sides is decisive, even if address differs',()=>{
            const A = new BleFmAdapter({interface:'wifi', name:'Volt',address:'10.0.0.5',id:'SN-1', protocol:'fm'})
            const res = A.isEqual({interface:'wifi', name:'Volt',address:'10.0.0.9',id:'SN-1', protocol:'fm'})
            expect(res).toBeTruthy()
        })

        test('different protocol is never equal, regardless of name/address/id',()=>{
            const A = new BleFmAdapter({interface:'wifi', name:'Volt',address:'10.0.0.5', protocol:'fm'})
            const res = A.isEqual({interface:'wifi', name:'Volt',address:'10.0.0.5', protocol:'wahoo'} as any)
            expect(res).toBeFalsy()
        })

    })

    describe('updateSettings (FIXES_BACKLOG #14)',()=>{

        test('a freshly observed address always overwrites a stale persisted one',()=>{
            const A = new BleFmAdapter({interface:'wifi', name:'Volt',address:'10.0.0.5', protocol:'fm'})
            const peripheral: any = { getInfo: jest.fn().mockReturnValue({ id:'10005', address:'10.0.0.9', name:'Volt'}) }

            ;(A as any).updateSettings(peripheral)

            expect(A.getSettings()).toMatchObject({address:'10.0.0.9'})
        })

        test('keeps the existing address when the peripheral reports none',()=>{
            const A = new BleFmAdapter({interface:'wifi', name:'Volt',address:'10.0.0.5', protocol:'fm'})
            const peripheral: any = { getInfo: jest.fn().mockReturnValue({ id:undefined, address:undefined, name:'Volt'}) }

            ;(A as any).updateSettings(peripheral)

            expect(A.getSettings()).toMatchObject({address:'10.0.0.5'})
        })
    })

    describe('start',()=>{

        let sensor  = new BleFitnessMachineDevice(null)
        let ble: Partial<IBleInterface<any>> = {
            once:jest.fn(),
            pauseLogging: jest.fn(),
            resumeLogging: jest.fn(),
            removeListener:jest.fn(),
            connect: jest.fn().mockResolvedValue(true),
            createPeripheralFromSettings: jest.fn(),
            waitForPeripheral: jest.fn().mockResolvedValue({})
        }
       
        sensor.requestControl= jest.fn().mockResolvedValue(true)
        sensor.subscribe= jest.fn().mockResolvedValue(true)
        sensor.setCrr= jest.fn()
        sensor.setCw= jest.fn()
        sensor['_features']= {fitnessMachine:0, targetSettings:0}
        sensor.hasPeripheral= jest.fn().mockReturnValue(true)
        sensor.reset= jest.fn()
        sensor.startSensor= jest.fn().mockReturnValue(true)
        sensor.stopSensor= jest.fn().mockReturnValue(true)
        sensor.setSlope = jest.fn().mockReturnValue(true)
        sensor.setTargetPower = jest.fn().mockResolvedValue(true)
        sensor.startRequest = jest.fn().mockResolvedValue(true)

        let adapter: BleFmAdapter
        let iv

        const setupMocks= (a)=>{
            a.getSensor = jest.fn( ()=> { return sensor})
            a.getBle = jest.fn().mockReturnValue(ble)
            a.requestControlRetryDelay = 10;
            // keep the dedicated RequestControl timeout short in tests (FIXES_BACKLOG #22), so a
            // scenario where control is never granted doesn't leave a real 10s timer running in the
            // background after the test has already finished (the outer/shared pairing timeout used in
            // most of these tests is much shorter and will still win the race where relevant)
            a.requestControlTimeout = 300;
            if (process.env.DEBUG) {
                a.logger = {logEvent:(message)=>console.log( new Date().toISOString(),{...message})}
                sensor.logEvent = a.logger.logEvent
            }
            
        }

        beforeEach( ()=>{
            adapter = new BleFmAdapter({interface:'ble', name:'1',address:'1111', protocol:'fm'})
        })

        afterEach( async ()=>{
            if (iv)
                clearInterval(iv)

            ble.connect = jest.fn().mockResolvedValue(true)
            sensor.requestControl = jest.fn().mockResolvedValue(true)
            await adapter.stop()
        })

        test('normal successfull start',async ()=>{
            
            setupMocks(adapter)
            iv = setInterval( ()=> {
                sensor.emit('data',{power:0})
            },10)
            await adapter.start({timeout:200})
            expect(adapter.started).toBeTruthy()

            // expected calls to sensor
            expect(sensor.startSensor).toHaveBeenCalledWith()
            expect(sensor.setCrr).toHaveBeenCalledWith(0.0036)
            expect(sensor.setCw).toHaveBeenCalledWith(0.35)
            // FIXES_BACKLOG #25: establishControl() now passes its own cancellation signal into
            // requestControl(), so its dedicated timeout can genuinely cancel this in-flight call
            // instead of abandoning it - hence an AbortSignal argument, not a bare call.
            expect(sensor.requestControl).toHaveBeenCalledWith(expect.any(AbortSignal))
            expect(sensor.setSlope).toHaveBeenCalledWith(0)

            // expected calls to interface
            expect(ble.connect).toHaveBeenCalled()
            expect(ble.resumeLogging).not.toHaveBeenCalled()

            jest.clearAllMocks ()

            await adapter.pause()
            expect(ble.pauseLogging).toHaveBeenCalled()

            await adapter.resume()
            expect(ble.resumeLogging).toHaveBeenCalled()
        })

        test('failure: no data',async ()=>{
            setupMocks(adapter)
            await adapter.start({timeout:200})
            expect(adapter.started).toBeFalsy()
            
        })
        test('failure: could not establish control',async ()=>{
            sensor.requestControl= jest.fn()
            setupMocks(adapter)
            iv = setInterval( ()=> {
                sensor.emit('data',{power:0})
            },10)

            await adapter.start({timeout:200})
            expect(adapter.started).toBeFalsy()
        })

        test('stop during start',async ()=>{
            sensor.requestControl= jest.fn()
            setupMocks(adapter)

            const establishControl = jest.spyOn(adapter as any,'establishControl')
            const waitForData = jest.spyOn(adapter as any,'waitForInitialData')
            adapter.start()
            await sleep(100)
            await adapter.stop()

            expect(adapter.started).toBeFalsy()
            expect(waitForData).toHaveBeenCalled()
            // FIXES_BACKLOG #22: checkCapabilities()/initControl() now run *before* waitForInitialData(),
            // so establishControl() is reached (and starts retrying RequestControl) before the stop()
            // call interrupts it - unlike before the reorder, where a stop during the (then-first)
            // data-wait meant establishControl() was never reached at all. It must still resolve
            // gracefully (no throw, no control granted) once stopped, rather than fail pairing.
            expect(establishControl).toHaveBeenCalled()
        })

        // A real ride start (as opposed to pair/check) calls adapter.start() with no
        // startProps.timeout at all. The outer task governing the *whole* start() call (connect
        // through pairing through the data-wait) must still be self-limiting in that case -
        // otherwise a sensor that never even completes the BLE connection hangs 'Starting'
        // forever, since nothing else bounds that phase.
        test('no explicit timeout given (real ride start): the outer start task still times out via the default startup timeout, even when the connection phase itself never settles',async ()=>{
            setupMocks(adapter)
            jest.spyOn(adapter as any,'getDefaultStartupTimeout').mockReturnValue(50)
            ble.connect = jest.fn().mockReturnValue(new Promise(()=>{ /* never resolves - simulates a non-responding sensor */ }))

            const result = await adapter.start()

            expect(result).toBeFalsy()
            expect(adapter.started).toBeFalsy()
        })

        // Confirms the default fallback doesn't interfere with a normal, well-behaved start that
        // completes well within the (default) timeout window when no explicit timeout is given.
        test('no explicit timeout given: a normal successful start still completes normally',async ()=>{
            setupMocks(adapter)
            jest.spyOn(adapter as any,'getDefaultStartupTimeout').mockReturnValue(2000)
            iv = setInterval( ()=> {
                sensor.emit('data',{power:0})
            },10)

            const result = await adapter.start()

            expect(result).toBeTruthy()
            expect(adapter.started).toBeTruthy()
        })

    })

    describe('start - FTMS Control Point handshake (FIXES_BACKLOG #22)',()=>{

        let sensor: BleFitnessMachineDevice
        let ble: Partial<IBleInterface<any>>
        let adapter: BleFmAdapter
        let iv

        const setupMocks = (a) => {
            a.getSensor = jest.fn( ()=> sensor)
            a.getBle = jest.fn().mockReturnValue(ble)
            a.requestControlRetryDelay = 10
        }

        const emitDataContinuously = () => {
            iv = setInterval( ()=> { sensor.emit('data',{power:0}) }, 10)
        }

        beforeEach( ()=>{
            sensor = new BleFitnessMachineDevice(null)
            sensor.subscribe = jest.fn().mockResolvedValue(true)
            sensor.setCrr = jest.fn()
            sensor.setCw = jest.fn()
            sensor.hasPeripheral = jest.fn().mockReturnValue(true)
            sensor.reset = jest.fn()
            sensor.startSensor = jest.fn().mockReturnValue(true)
            sensor.stopSensor = jest.fn().mockReturnValue(true)
            sensor.setSlope = jest.fn().mockReturnValue(true)
            sensor.setTargetPower = jest.fn().mockResolvedValue(true)

            ble = {
                once: jest.fn(),
                pauseLogging: jest.fn(),
                resumeLogging: jest.fn(),
                removeListener: jest.fn(),
                connect: jest.fn().mockResolvedValue(true),
                createPeripheralFromSettings: jest.fn(),
                waitForPeripheral: jest.fn().mockResolvedValue({})
            }

            adapter = new BleFmAdapter({interface:'ble', name:'1', address:'1111', protocol:'fm'})
        })

        afterEach( async ()=>{
            if (iv)
                clearInterval(iv)
            await adapter.stop()
        })

        test('controllable device: RequestControl never granted fails pairing fast, bounded by the dedicated control timeout - not the (much larger) default data-wait timeout',async ()=>{
            sensor['_features'] = {fitnessMachine:0, targetSettings:0}   // no downgrade info -> stays controllable
            sensor.requestControl = jest.fn().mockResolvedValue(false)
            sensor.startRequest = jest.fn().mockResolvedValue(true)
            setupMocks(adapter)
            ;(adapter as any).requestControlTimeout = 100   // dedicated control timeout, kept short for the test
            emitDataContinuously()

            const tsStart = Date.now()
            // no startProps.timeout given -> outer pairing timeout falls back to getDefaultStartupTimeout() (30s);
            // if the failure were still bounded by that (the pre-fix bug), this test would need to wait 30s
            const result = await adapter.start()
            const duration = Date.now() - tsStart

            expect(result).toBe(false)
            expect(adapter.started).toBeFalsy()
            expect(duration).toBeLessThan(2000)

            // must fail fast, before ever attempting the non-fatal StartOrResume handshake or the
            // existing target-setting write
            expect(sensor.startRequest).not.toHaveBeenCalled()
            expect(sensor.setSlope).not.toHaveBeenCalled()
        })

        test('controllable device: RequestControl succeeds but StartOrResume fails - not fatal, pairing proceeds normally',async ()=>{
            sensor['_features'] = {fitnessMachine:0, targetSettings:0}
            sensor.requestControl = jest.fn().mockResolvedValue(true)
            sensor.startRequest = jest.fn().mockRejectedValue(new Error('write failed'))
            setupMocks(adapter)
            emitDataContinuously()

            const result = await adapter.start({timeout:2000})

            expect(result).toBe(true)
            expect(adapter.started).toBeTruthy()
            expect(sensor.requestControl).toHaveBeenCalled()
            expect(sensor.startRequest).toHaveBeenCalled()
        })

        test('downgraded (power-meter-only) device: RequestControl rejected/never granted is only logged, never fails pairing',async ()=>{
            // features explicitly report no settable target -> checkCapabilities() downgrades to Power Meter
            sensor['_features'] = {fitnessMachine:0, targetSettings:0, setPower:false, setSlope:false, setResistance:false}
            sensor.requestControl = jest.fn().mockRejectedValue(new Error('control not permitted'))
            sensor.startRequest = jest.fn()
            setupMocks(adapter)
            emitDataContinuously()

            const result = await adapter.start({timeout:2000})

            expect(result).toBe(true)
            expect(adapter.started).toBeTruthy()
            expect(adapter.hasCapability(IncyclistCapability.Control)).toBeFalsy()  // sanity check: genuinely downgraded

            expect(sensor.requestControl).toHaveBeenCalled()
            // best-effort only: a rejected RequestControl must never block/fail waitForInitialData,
            // and (since RequestControl itself failed) StartOrResume is not attempted either
            expect(sensor.startRequest).not.toHaveBeenCalled()
        })

        test('checkCapabilities() runs before waitForInitialData() in the overall start sequence',async ()=>{
            sensor['_features'] = {fitnessMachine:0, targetSettings:0}
            sensor.requestControl = jest.fn().mockResolvedValue(true)
            sensor.startRequest = jest.fn().mockResolvedValue(true)
            setupMocks(adapter)
            emitDataContinuously()

            const checkCapabilities = jest.spyOn(adapter as any,'checkCapabilities')
            const waitForData = jest.spyOn(adapter as any,'waitForInitialData')

            await adapter.start({timeout:2000})

            expect(checkCapabilities).toHaveBeenCalled()
            expect(waitForData).toHaveBeenCalled()
            expect(checkCapabilities.mock.invocationCallOrder[0]).toBeLessThan(waitForData.mock.invocationCallOrder[0])
        })

    })

    // FIXES_BACKLOG #25: establishControl()'s own dedicated timeout must genuinely cancel the
    // currently in-flight sensor.requestControl() call when it gives up, instead of just stopping
    // its retry loop from iterating again - the in-flight call (and its underlying write) was
    // previously left running in the background, on its own much longer internal timeline, and
    // could outlive the entire adapter generation that spawned it (real-device log evidence: a
    // RequestControl write issued before an establishControl timeout/adapter teardown only reported
    // its own failure a full second after a brand new adapter cycle had already started).
    describe('establishControl() cancels the in-flight requestControl() call on timeout (FIXES_BACKLOG #25)',()=>{

        let sensor: BleFitnessMachineDevice
        let ble: Partial<IBleInterface<any>>
        let adapter: BleFmAdapter
        let iv

        const setupMocks = (a) => {
            a.getSensor = jest.fn( ()=> sensor)
            a.getBle = jest.fn().mockReturnValue(ble)
            a.requestControlRetryDelay = 10
        }

        const emitDataContinuously = () => {
            iv = setInterval( ()=> { sensor.emit('data',{power:0}) }, 10)
        }

        beforeEach( ()=>{
            sensor = new BleFitnessMachineDevice(null)
            sensor.subscribe = jest.fn().mockResolvedValue(true)
            sensor.setCrr = jest.fn()
            sensor.setCw = jest.fn()
            sensor.hasPeripheral = jest.fn().mockReturnValue(true)
            sensor.reset = jest.fn()
            sensor.startSensor = jest.fn().mockReturnValue(true)
            sensor.stopSensor = jest.fn().mockReturnValue(true)
            sensor.setSlope = jest.fn().mockReturnValue(true)
            sensor.setTargetPower = jest.fn().mockResolvedValue(true)

            ble = {
                once: jest.fn(),
                pauseLogging: jest.fn(),
                resumeLogging: jest.fn(),
                removeListener: jest.fn(),
                connect: jest.fn().mockResolvedValue(true),
                createPeripheralFromSettings: jest.fn(),
                waitForPeripheral: jest.fn().mockResolvedValue({})
            }

            adapter = new BleFmAdapter({interface:'ble', name:'1', address:'1111', protocol:'fm'})
        })

        afterEach( async ()=>{
            if (iv)
                clearInterval(iv)
            await adapter.stop()
        })

        test('a still in-flight requestControl() call is genuinely aborted, not abandoned, once the dedicated timeout fires',async ()=>{
            sensor['_features'] = {fitnessMachine:0, targetSettings:0}   // stays controllable

            let capturedSignal: AbortSignal|undefined
            let abortObserved = false

            // simulates a write that is genuinely stuck waiting for a GATT response that never
            // arrives (e.g. a contended device that never answers RequestControl) - it only ever
            // settles if/when it is told to abort, exactly like the real write()/writeFtmsMessage()
            // chain now behaves (FIXES_BACKLOG #25)
            sensor.requestControl = jest.fn().mockImplementation((signal?:AbortSignal) => {
                capturedSignal = signal
                return new Promise<boolean>( resolve => {
                    signal?.addEventListener('abort', () => {
                        abortObserved = true
                        resolve(false)
                    }, {once:true})
                })
            })
            sensor.startRequest = jest.fn().mockResolvedValue(true)
            setupMocks(adapter)
            ;(adapter as any).requestControlTimeout = 50   // dedicated control timeout, kept short for the test
            emitDataContinuously()

            const result = await adapter.start({timeout:2000})

            expect(result).toBe(false)
            expect(adapter.started).toBeFalsy()

            // the in-flight call must have genuinely been told to stop - not just left running
            expect(capturedSignal).toBeInstanceOf(AbortSignal)
            expect(capturedSignal!.aborted).toBe(true)
            expect(abortObserved).toBe(true)
        })

        test('the retry loop does not issue a further requestControl() call once the dedicated timeout has fired',async ()=>{
            sensor['_features'] = {fitnessMachine:0, targetSettings:0}

            sensor.requestControl = jest.fn().mockImplementation((signal?:AbortSignal) => {
                return new Promise<boolean>( resolve => {
                    signal?.addEventListener('abort', () => resolve(false), {once:true})
                })
            })
            sensor.startRequest = jest.fn().mockResolvedValue(true)
            setupMocks(adapter)
            ;(adapter as any).requestControlTimeout = 50
            ;(adapter as any).requestControlRetryDelay = 10
            emitDataContinuously()

            await adapter.start({timeout:2000})

            const callsAtGiveUp = (sensor.requestControl as any).mock.calls.length
            expect(callsAtGiveUp).toBeGreaterThan(0)

            // let plenty more time pass than the retry delay would need for another iteration -
            // no further call should ever happen once establishControl() has given up
            await sleep(100)
            expect((sensor.requestControl as any).mock.calls.length).toBe(callsAtGiveUp)
        })

    })

    // FIXES_BACKLOG #23: BleAdapter.start()/stop() must genuinely serialize concurrent calls on the
    // same adapter instance - real-device validation against a controllable FTMS trainer ("Volt")
    // showed the entire checkCapabilities()/establishControl()/requestControl() sequence firing
    // twice, ~4ms apart, producing two concurrent RequestControl BLE writes that collided at the
    // GATT layer.
    describe('sendUpdate / isReconnecting - while the trainer sensor reconnects',()=>{
        let adapter: any
        let sensor: any
        let zwiftPlay: any

        beforeEach( ()=>{
            adapter = new BleFmAdapter({interface:'ble', name:'JUSTO 2', address:'1111', protocol:'fm'})
            sensor = {
                isReconnectBusy: jest.fn().mockReturnValue(true),
                isReady: jest.fn().mockReturnValue(false),
                setSlope: jest.fn().mockRejectedValue(new Error('not connected')),
                setTargetPower: jest.fn().mockRejectedValue(new Error('not connected')),
            }
            zwiftPlay = {
                setIncline: jest.fn().mockResolvedValue(undefined),
                setGearRatio: jest.fn().mockResolvedValue(2.5),
                initHubService: jest.fn().mockResolvedValue(true),
                resetHubState: jest.fn(),
            }
            adapter.device = sensor
            adapter.zwiftPlay = zwiftPlay
            adapter.started = true
            adapter.stopped = false
            adapter.capabilities = [IncyclistCapability.Power, IncyclistCapability.Control]
            adapter.logEvent = jest.fn()
            adapter.getCyclingMode = jest.fn().mockReturnValue({
                buildUpdate: jest.fn().mockReturnValue({slope:1, gearRatio:2.5, isHub:true}),
                confirmed: jest.fn(),
                getName: jest.fn().mockReturnValue('SIM'),
            })
        })

        test('isReconnecting() reports the reconnect state of the sensor',()=>{
            expect(adapter.isReconnecting()).toBe(true)
            sensor.isReconnectBusy.mockReturnValue(false)
            expect(adapter.isReconnecting()).toBe(false)
        })

        test('isReconnecting() is false without a sensor',()=>{
            adapter.device = undefined
            expect(adapter.isReconnecting()).toBe(false)
        })

        test('hub gear/incline writes are skipped, without initializing the hub and without logging an error',async ()=>{
            await adapter.sendUpdate({slope:1})

            expect(zwiftPlay.setIncline).not.toHaveBeenCalled()
            expect(zwiftPlay.setGearRatio).not.toHaveBeenCalled()
            expect(zwiftPlay.initHubService).not.toHaveBeenCalled()
            expect(adapter.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({message:'error'}))
            expect(adapter.logEvent).toHaveBeenCalledWith(expect.objectContaining({message:'send bike update skipped', reason:'reconnect in progress'}))
        })

        test('writes are sent again once the reconnect has completed',async ()=>{
            sensor.isReconnectBusy.mockReturnValue(false)
            adapter.isHubInitialized = true

            await adapter.sendUpdate({slope:1})

            expect(zwiftPlay.setIncline).toHaveBeenCalledWith(1)
            expect(zwiftPlay.setGearRatio).toHaveBeenCalledWith(2.5)
        })
    })

    describe('restart - resets virtual shifting hub state',()=>{

        test('clears the zwift play hub state and hub-initialized flag before the base restart runs',async ()=>{
            const adapter = new BleFmAdapter({interface:'ble', name:'1', address:'1111', protocol:'fm'})
            const resetHubState = jest.fn()
            ;(adapter as any).zwiftPlay = { resetHubState }
            ;(adapter as any).isHubInitialized = true

            const baseRestart = jest.spyOn(Object.getPrototypeOf(BleFmAdapter.prototype),'restart')
                .mockImplementation( async ()=> {
                    expect(resetHubState).toHaveBeenCalled()
                    expect((adapter as any).isHubInitialized).toBe(false)
                    return true
                })

            const res = await adapter.restart(0)

            expect(res).toBe(true)
            expect(baseRestart).toHaveBeenCalledWith(0)
            baseRestart.mockRestore()
        })

        test('restart without any virtual shifting still delegates to the base restart',async ()=>{
            const adapter = new BleFmAdapter({interface:'ble', name:'1', address:'1111', protocol:'fm'})

            const baseRestart = jest.spyOn(Object.getPrototypeOf(BleFmAdapter.prototype),'restart')
                .mockResolvedValue(false)

            expect(await adapter.restart()).toBe(false)
            expect(baseRestart).toHaveBeenCalledTimes(1)
            baseRestart.mockRestore()
        })
    })

    describe('start/stop concurrency (FIXES_BACKLOG #23)',()=>{

        let sensor: BleFitnessMachineDevice
        let ble: Partial<IBleInterface<any>>
        let adapter: BleFmAdapter
        let iv

        const setupMocks = (a) => {
            a.getSensor = jest.fn( ()=> sensor)
            a.getBle = jest.fn().mockReturnValue(ble)
            a.requestControlRetryDelay = 10
        }

        const emitDataContinuously = () => {
            iv = setInterval( ()=> { sensor.emit('data',{power:0}) }, 10)
        }

        beforeEach( ()=>{
            sensor = new BleFitnessMachineDevice(null)
            sensor['_features'] = {fitnessMachine:0, targetSettings:0}
            sensor.subscribe = jest.fn().mockResolvedValue(true)
            sensor.setCrr = jest.fn()
            sensor.setCw = jest.fn()
            sensor.hasPeripheral = jest.fn().mockReturnValue(true)
            sensor.reset = jest.fn()
            sensor.startSensor = jest.fn().mockReturnValue(true)
            sensor.stopSensor = jest.fn().mockReturnValue(true)
            sensor.setSlope = jest.fn().mockReturnValue(true)
            sensor.setTargetPower = jest.fn().mockResolvedValue(true)
            sensor.requestControl = jest.fn().mockResolvedValue(true)
            sensor.startRequest = jest.fn().mockResolvedValue(true)

            ble = {
                once: jest.fn(),
                pauseLogging: jest.fn(),
                resumeLogging: jest.fn(),
                removeListener: jest.fn(),
                connect: jest.fn().mockResolvedValue(true),
                createPeripheralFromSettings: jest.fn(),
                waitForPeripheral: jest.fn().mockResolvedValue({})
            }

            adapter = new BleFmAdapter({interface:'ble', name:'1', address:'1111', protocol:'fm'})
        })

        afterEach( async ()=>{
            if (iv)
                clearInterval(iv)
            await adapter.stop()
        })

        test('overlapping start() calls converge on one result - no duplicate startAdapter()/GATT work',async ()=>{
            setupMocks(adapter)
            emitDataContinuously()

            const p1 = adapter.start({timeout:2000})
            const p2 = adapter.start({timeout:2000})

            const [r1,r2] = await Promise.all([p1,p2])

            expect(r1).toBe(true)
            expect(r2).toBe(true)
            // the second start() must have converged onto the first's in-flight run, rather than
            // launching its own duplicate startAdapter() - so every GATT-level operation below
            // must only have happened once
            expect(ble.connect).toHaveBeenCalledTimes(1)
            expect(sensor.startSensor).toHaveBeenCalledTimes(1)
            expect(sensor.requestControl).toHaveBeenCalledTimes(1)
        })

        test('start() called while a stop() is in flight waits for the REAL completion of that stop (not just an internal flag flip) before proceeding',async ()=>{
            setupMocks(adapter)
            emitDataContinuously()

            let resolveConnect: (v:boolean)=>void
            const connectDeferred = new Promise<boolean>( resolve => { resolveConnect = resolve })
            let connectCallCount = 0
            ble.connect = jest.fn().mockImplementation( ()=> {
                connectCallCount++
                return connectCallCount===1 ? connectDeferred : Promise.resolve(true)
            })

            // p1 gets stuck mid-flight, awaiting connect() - simulates a still in-flight GATT
            // operation (e.g. an already-dispatched RequestControl write awaiting its response)
            const p1 = adapter.start({timeout:5000})
            await sleep(20)
            expect(connectCallCount).toBe(1)

            // stop() while p1 is still genuinely running underneath
            const stopPromise = adapter.stop()
            await sleep(20)

            // InteruptableTask's internal isRunning flag has already flipped to false by now (it
            // does so synchronously) - but the real work (still awaiting connectDeferred) has not
            // finished. A second start() must wait for stop()'s genuine completion, not this flag.
            const p2 = adapter.start({timeout:5000})
            await sleep(30)

            expect(connectCallCount).toBe(1)   // p2 must NOT have proceeded to a fresh connect() yet

            // let the first run's connect() (and the whole chain depending on it) finally settle
            resolveConnect(true)

            await stopPromise
            await Promise.all([p1,p2])

            expect(connectCallCount).toBeGreaterThanOrEqual(2)   // p2 eventually did proceed
        })

        test('concurrent stop() calls dedupe - teardown logic only runs once',async ()=>{
            setupMocks(adapter)
            emitDataContinuously()

            await adapter.start({timeout:2000})
            expect(adapter.started).toBeTruthy()

            const s1 = adapter.stop()
            const s2 = adapter.stop()

            const [r1,r2] = await Promise.all([s1,s2])

            expect(r1).toBe(r2)
            expect(sensor.reset).toHaveBeenCalledTimes(1)
        })

        test('stop() interrupts a still-pending waitForPeripheral() instead of being stuck behind its own, much longer, timeout',async ()=>{
            setupMocks(adapter)
            emitDataContinuously()
            sensor.hasPeripheral = jest.fn().mockReturnValue(false)

            // the interface's own wait never settles on its own (e.g. the device isn't reachable
            // yet) - only cancelWait() (called via the task's onCancel hook) can unstick it, the
            // same way the real DirectConnectInterface's cancelWait() settles its own pending wait
            let rejectWait: (err:Error)=>void
            ble.waitForPeripheral = jest.fn().mockReturnValue(new Promise( (_,reject) => { rejectWait = reject }))
            ble.cancelWait = jest.fn( ()=> rejectWait(new Error('cancelled')))

            const p1 = adapter.start({timeout:5000})
            await sleep(20)
            expect(ble.waitForPeripheral).toHaveBeenCalled()

            const stopPromise = adapter.stop()
            await sleep(20)

            expect(ble.cancelWait).toHaveBeenCalledWith(adapter['settings'])

            // stop() must not actually be waiting on the real 5+ minute lifetime of that wait -
            // this only passes because something settles the underlying promise; with no cancelWait
            // wired up, this would still be pending and the test would time out
            await stopPromise
            await p1.catch(()=>{})
        })

        test('stop() does not wait forever if a pending wait cannot be interrupted at all',async ()=>{
            setupMocks(adapter)
            emitDataContinuously()
            sensor.hasPeripheral = jest.fn().mockReturnValue(false)
            adapter['getStopWaitBound'] = jest.fn().mockReturnValue(50)

            // no cancelWait on this interface (e.g. plain BLE, which has no comparable internal
            // wait today) and the wait itself never settles - runStop()'s bound is the only thing
            // that can still unstick stop() here
            ble.waitForPeripheral = jest.fn().mockReturnValue(new Promise(()=>{}))

            const p1 = adapter.start({timeout:5000})
            await sleep(20)
            expect(ble.waitForPeripheral).toHaveBeenCalled()

            await adapter.stop() // must return (bound by getStopWaitBound()), not hang

            p1.catch(()=>{})
        })

    })

    describe('unsupported cycling mode (INC-66)',()=>{
        let adapter: any
        let sensor: any

        const setFeatures = (features:any) => { sensor.features = features }

        beforeEach( ()=>{
            sensor = {
                features: undefined,
                getSupportedSports: jest.fn().mockReturnValue(['cycling']),
                getFitnessMachineFeatures: jest.fn(),
                setSlope: jest.fn().mockResolvedValue(true),
                setTargetPower: jest.fn().mockResolvedValue(true),
                setTargetResistanceLevel: jest.fn().mockResolvedValue(true),
                isReady: jest.fn().mockReturnValue(true),
                isReconnectBusy: jest.fn().mockReturnValue(false),
                supportsVirtualShifting: jest.fn().mockReturnValue(false),
                supportsVirtualShiftingViaFC82: jest.fn().mockReturnValue(false),
            }
            adapter = new BleFmAdapter({interface:'ble', name:'Bike', address:'1111', protocol:'fm'})
            adapter.getSensor = jest.fn().mockReturnValue(sensor)
            adapter.device = sensor
            adapter.logEvent = jest.fn()
        })

        test('power and cadence are kept if the device does not report whether it supports them',async ()=>{
            setFeatures({fitnessMachine:0,targetSettings:0,power:undefined,cadence:undefined,heartrate:true,setPower:false,setSlope:false,setResistance:false})
            await adapter.checkCapabilities()
            expect([...adapter.getCapabilities()].sort()).toEqual(['cadence','heartrate','power','speed'])
        })

        test('before features are known, SIM mode is kept',()=>{
            adapter.setCyclingMode('Smart Trainer')
            expect(adapter.getCyclingMode().getName()).toBe('Smart Trainer')
            expect(adapter.isModeSupported('Smart Trainer')).toBe(true)
        })

        test('after features are known, SIM mode is replaced by the default mode and the replacement is reported',async ()=>{
            adapter.setCyclingMode('Smart Trainer')
            const onReplaced = jest.fn()
            adapter.on('mode-replaced', onReplaced)

            setFeatures({fitnessMachine:0,targetSettings:0,setPower:false,setSlope:false,setResistance:true})
            await adapter.checkCapabilities()

            expect(adapter.getCyclingMode().getName()).toBe('Resistance')
            expect(onReplaced).toHaveBeenCalledWith({requestedMode:'Smart Trainer', newMode:'Resistance'})
            expect(adapter.logEvent).toHaveBeenCalledWith(expect.objectContaining({
                message:'cycling mode not supported', requestedMode:'Smart Trainer', newMode:'Resistance', 
                setSlope:false, setPower:false, setResistance:true, device:'Bike'}))
        })

        test('a supported mode is not replaced',async ()=>{
            adapter.setCyclingMode('Smart Trainer')
            const onReplaced = jest.fn()
            adapter.on('mode-replaced', onReplaced)

            setFeatures({fitnessMachine:0,targetSettings:0,setPower:true,setSlope:true,setResistance:true})
            await adapter.checkCapabilities()

            expect(adapter.getCyclingMode().getName()).toBe('Smart Trainer')
            expect(onReplaced).not.toHaveBeenCalled()
        })

        test('createOrGetMode() does not keep an unsupported current mode once features are known',()=>{
            adapter.setCyclingMode('Smart Trainer')
            setFeatures({fitnessMachine:0,targetSettings:0,setPower:false,setSlope:false,setResistance:true})

            adapter.setCyclingMode('Smart Trainer')
            expect(adapter.getCyclingMode().getName()).toBe('Resistance')
        })

        test('auto resistance defaults to on for devices that can not set the slope',async ()=>{
            setFeatures({fitnessMachine:0,targetSettings:0,setPower:false,setSlope:false,setResistance:true})
            await adapter.checkCapabilities()
            expect(adapter.getCyclingMode().isAutoResistance()).toBe(true)
        })

        test('auto resistance defaults to off for devices that can set the slope',async ()=>{
            setFeatures({fitnessMachine:0,targetSettings:0,setPower:true,setSlope:true,setResistance:true})
            await adapter.checkCapabilities()
            adapter.setCyclingMode('Resistance')
            expect(adapter.getCyclingMode().isAutoResistance()).toBe(false)
        })

        test('sendUpdate() never sends the slope if setSlope is not supported, and logs it once',async ()=>{
            setFeatures({fitnessMachine:0,targetSettings:0,setPower:true,setSlope:false,setResistance:false})
            adapter.getCyclingMode = jest.fn().mockReturnValue({
                buildUpdate: jest.fn().mockReturnValue({slope:2, targetPower:100}),
                confirmed: jest.fn(),
                getName: jest.fn().mockReturnValue('Smart Trainer'),
            })

            const res = await adapter.sendUpdate({slope:2},true)
            await adapter.sendUpdate({slope:3},true)

            expect(sensor.setSlope).not.toHaveBeenCalled()
            expect(sensor.setTargetPower).toHaveBeenCalledWith(100)
            expect(res).toEqual({targetPower:100})
            const skipped = adapter.logEvent.mock.calls.filter( c=>c[0].message==='setSlope skipped')
            expect(skipped).toHaveLength(1)
            expect(skipped[0][0]).toMatchObject({reason:'not supported', device:'Bike'})
        })

        test('sendUpdate() sends the slope if setSlope is supported',async ()=>{
            setFeatures({fitnessMachine:0,targetSettings:0,setPower:true,setSlope:true,setResistance:false})
            adapter.getCyclingMode = jest.fn().mockReturnValue({
                buildUpdate: jest.fn().mockReturnValue({slope:2}),
                confirmed: jest.fn(),
                getName: jest.fn().mockReturnValue('Smart Trainer'),
            })
            await adapter.sendUpdate({slope:2},true)
            expect(sensor.setSlope).toHaveBeenCalledWith(2)
        })

        test('failed resistance updates are counted in the auto resistance summary',async ()=>{
            setFeatures({fitnessMachine:0,targetSettings:0,setPower:false,setSlope:false,setResistance:true})
            await adapter.checkCapabilities()
            const mode = adapter.getCyclingMode()
            const spy = jest.spyOn(mode,'registerFailedUpdate')
            sensor.setTargetResistanceLevel.mockResolvedValue(false)

            await adapter.sendUpdate({targetResistance:20},true)
            expect(spy).toHaveBeenCalled()
        })
    })
})
