import { BleZwiftPlaySensor } from './sensor'
import { ZwiftPlayAdapter } from './adapter'
import { BleAdapterFactory } from '../../factories/adapter-factory'
import { MockLogger } from '../../../../test/logger'

/*
 * Every button of a Zwift Ride. The messages marked "captured" were recorded from a real handlebar (firmware 1.2.0),
 * once connected to the left half (which delivers both sides) and once to the right half alone.
 * A button is a bit of the button map, a cleared bit means "pressed". The paddles report analog values only.
 */

// what is sent while nothing is pressed
const RELEASED_LEFT  = '2308ffffffff0f1a04080010001a04080110001a04080210001a0408031000'
const RELEASED_RIGHT = '2308ffffffff0f1a04080010001a0408011001'

// [button, key reported, captured message]
const LEFT_HALF_LEFT_SIDE = [
    ['left arrow',       'left',          '2308feffffff0f1a04080010001a04080110071a04080210001a0408031000'],
    ['up arrow',         'up',            '2308fdffffff0f1a04080010001a04080110001a04080210001a0408031000'],
    ['right arrow',      'right',         '2308fbffffff0f1a04080010001a04080110011a04080210001a0408031000'],
    ['down arrow',       'down',          '2308f7ffffff0f1a04080010001a040801100d1a04080210001a0408031000'],
    ['left shifter up',   'l-shift-up',   '2308fffdffff0f1a04080010001a04080110001a04080210001a0408031000'],
    ['left shifter down', 'l-shift-down', '2308fffbffff0f1a04080010001a04080110001a04080210001a0408031000'],
]

const LEFT_HALF_RIGHT_SIDE = [
    ['A',                  'a',            '2308efffffff0f1a04080010001a04080110001a04080210001a0408031000'],
    ['B',                  'b',            '2308dfffffff0f1a04080010011a04080110001a04080210001a0408031000'],
    ['Y',                  'y',            '2308bfffffff0f1a04080010051a04080110001a04080210001a0408031000'],
    ['Z',                  'z',            '2308fffeffff0f1a04080010031a04080110001a04080210001a0408031000'],
    ['right shifter up',   'r-shift-up',   '2308ffdfffff0f1a04080010111a04080110001a04080210001a0408031000'],
    ['right shifter down', 'r-shift-down', '2308ffbfffff0f1a04080010071a04080110001a04080210001a0408031000'],
    ['right power button', 'r-power-up',   '2308fffffeff0f1a04080010001a04080110001a04080210001a0408031000'],
]

const RIGHT_HALF = [
    ['A',                  'a',            '2308efffffff0f1a04080010001a0408011000'],
    ['B',                  'b',            '2308dfffffff0f1a04080010001a0408011000'],
    ['Y',                  'y',            '2308bfffffff0f1a04080010001a0408011000'],
    ['Z',                  'z',            '2308fffeffff0f1a04080010001a0408011000'],
    ['right shifter up',   'r-shift-up',   '2308ffdfffff0f1a04080010001a0408011000'],
    ['right shifter down', 'r-shift-down', '2308ffbfffff0f1a04080010001a0408011000'],
]

// not captured: built from the bit the library assigns to the button
const NOT_CAPTURED = [
    ['left power button', 'l-power-up', '2308fff7ffff0f'],
    ['bit 0x0800',        'l-power',    '2308ffefffff0f'],
    ['bit 0x8000',        'r-power',    '2308fffffdff0f'],
]

const PADDLES = [
    ['left paddle pushed',   '2308ffffffff0f1a05080010b4011a04080110001a04080210001a0408031000'],
    ['left paddle pulled',   '2308ffffffff0f1a05080010c7011a04080110001a04080210001a0408031000'],
    ['right paddle pushed',  '2308ffffffff0f1a04080010211a05080110c8011a04080210001a0408031000'],
    ['right paddle pulled',  '2308ffffffff0f1a05080010a9011a05080110c7011a04080210001a0408031000'],
    ['both paddles',         '2308ffffffff0f1a05080010c7011a05080110c7011a04080210001a0408031000'],
]

const msg = (hex:string) => Buffer.from(hex,'hex')

const peripheral = (address:string='L1') => ({
    getInfo: ()=>({name:'Zwift Ride', address}),
    getManufacturerData: ():any=>undefined,
    isConnected: ()=>false,
    disconnect: ()=>Promise.resolve(true),
    removeAllListeners: ()=>{},
})

describe('Zwift Ride buttons', () => {

    const createSensor = () => {
        const sensor:any = new BleZwiftPlaySensor(peripheral() as any, { logger: MockLogger })
        sensor.logEvent = jest.fn()
        const keys:string[] = []
        sensor.on('key-pressed', (e:any)=> keys.push(e.key))
        return {sensor, keys}
    }

    describe.each([
        ['left half, left side',  LEFT_HALF_LEFT_SIDE,  RELEASED_LEFT],
        ['left half, right side', LEFT_HALF_RIGHT_SIDE, RELEASED_LEFT],
        ['right half alone',      RIGHT_HALF,           RELEASED_RIGHT],
        ['not captured',          NOT_CAPTURED,         RELEASED_LEFT],
    ])('%s', (_name, buttons, released) => {

        test.each(buttons)('%s is reported once as %s', (_button, key, pressed) => {
            const {sensor, keys} = createSensor()

            sensor.onMeasurement(msg(pressed))
            expect(keys).toEqual([])        // reported on release
            sensor.onMeasurement(msg(released))
            sensor.onMeasurement(msg(released))

            expect(keys).toEqual([key])
        })

        test.each(buttons)('%s held over several messages is reported once', (_button, key, pressed) => {
            const {sensor, keys} = createSensor()

            sensor.onMeasurement(msg(pressed))
            sensor.onMeasurement(msg(pressed))
            sensor.onMeasurement(msg(pressed))
            sensor.onMeasurement(msg(released))

            expect(keys).toEqual([key])
        })
    })

    test('every button of the button map is covered', () => {
        const covered = [...LEFT_HALF_LEFT_SIDE, ...LEFT_HALF_RIGHT_SIDE, ...NOT_CAPTURED].map( b=>b[1])
        expect(new Set(covered).size).toBe(16)
    })

    test.each(PADDLES)('%s reports no key (paddles are not supported)', (_paddle, pressed) => {
        const {sensor, keys} = createSensor()

        sensor.onMeasurement(msg(pressed))
        sensor.onMeasurement(msg(RELEASED_LEFT))

        expect(keys).toEqual([])
    })

    describe('through the adapter of a controller with two halves', () => {
        const MEASUREMENT = '00000002-19ca-4651-86e5-fa29dcdd09d1'
        const halves = { left: {address:'L1'}, right: {address:'R1'} }
        const LEFT_KEYS = LEFT_HALF_LEFT_SIDE.map( b=>b[1])
        const RIGHT_KEYS = LEFT_HALF_RIGHT_SIDE.map( b=>b[1])
        const ALL_KEYS = [...LEFT_KEYS, ...RIGHT_KEYS]

        // the links to both halves: notifications reach everyone who subscribed and did not disconnect
        let visible:Set<string>
        let subscriptions:Array<{address:string, characteristics:string[], callback:any, active:boolean}>
        let waits:Map<string,(p:any)=>void>
        let disconnected:string[]

        const link = (address:string) => {
            let connected = false
            const own:Array<{active:boolean}> = []
            return {
                ...peripheral(address),
                connect: async ()=> { connected = true; return true },
                isConnected: ()=>connected,
                onDisconnect: ()=>{},
                write: async ()=>Buffer.from([]),
                subscribeSelected: async (characteristics:string[], callback:any) => {
                    // like BlePeripheral: what is subscribed already is not subscribed again
                    if (own.some( s=> s.active))
                        return true
                    const subscription = {address, characteristics, callback, active:true}
                    own.push(subscription)
                    subscriptions.push(subscription)
                    return true
                },
                disconnect: async ()=> { connected = false; own.forEach( s=> {s.active=false}); disconnected.push(address); return true },
            }
        }
        const active = (address:string) => subscriptions.filter( s=> s.active && s.address===address)
        const notify = (address:string, hex:string) => 
            active(address).forEach( s=> s.callback(MEASUREMENT, msg(hex)))
        const appear = (address:string) => { visible.add(address); waits.get(address)?.(link(address)) }

        beforeEach( ()=>{
            visible = new Set(['L1','R1'])
            subscriptions = []
            waits = new Map()
            disconnected = []
            const find = (s:any) => visible.has(s.address) ? link(s.address) : null
            jest.spyOn(ZwiftPlayAdapter.prototype as any, 'getBle').mockReturnValue({
                createPeripheralFromSettings: find,
                waitForPeripheral: (s:any)=> {
                    const found = find(s)
                    return found ? Promise.resolve(found) : new Promise( done=> waits.set(s.address, done))
                },
                cancelWait: jest.fn(),
                removeAllListeners: jest.fn(),
            })
            jest.spyOn(ZwiftPlayAdapter.prototype as any, 'getLeftPreferenceTimeout').mockReturnValue(1)
            jest.spyOn(ZwiftPlayAdapter.prototype as any, 'getOtherHalfTimeout').mockReturnValue(50)
            jest.spyOn(BleZwiftPlaySensor.prototype as any, 'logEvent').mockImplementation( ()=>{})
        })
        afterEach( ()=>{ jest.restoreAllMocks() })

        const createAdapter = (settings:object={halves}) => {
            const adapter:any = new ZwiftPlayAdapter({interface:'ble', protocol:'zwift-play', name:'Zwift Ride', address:'L1', ...settings} as any)
            adapter.logEvent = jest.fn()
            const keys:string[] = []
            adapter.on('key-pressed', (_settings:any, e:any)=> keys.push(e.key))
            return {adapter, keys}
        }

        const startAdapter = async (settings?:object) => {
            const result = createAdapter(settings)
            await result.adapter.startSensor()
            await result.adapter.partnerPromise
            return result
        }

        const press = (buttons:string[][], send:(pressed:string, released:string)=>void) =>
            buttons.forEach( ([,,pressed])=> send(pressed, RELEASED_LEFT))

        const from = (address:string) => (pressed:string, released:string) => { 
            notify(address, pressed)
            notify(address, released) 
        }

        // the right buttons arrive from both halves, one copy shortly after the other
        const fromBoth = (first:string, second:string) => (pressed:string, released:string) => {
            notify(first, pressed); notify(second, pressed)
            notify(first, released); notify(second, released)
        }

        const ALL = [...LEFT_HALF_LEFT_SIDE, ...LEFT_HALF_RIGHT_SIDE]

        test('only the left half there: all keys', async () => {
            visible = new Set(['L1'])
            const {keys} = await startAdapter()

            press(ALL, from('L1'))

            expect(keys).toEqual(ALL_KEYS)
        })

        test('only the right half there: the right keys', async () => {
            visible = new Set(['R1'])
            const {keys} = await startAdapter()

            press(LEFT_HALF_RIGHT_SIDE, from('R1'))

            expect(keys).toEqual(RIGHT_KEYS)
        })

        test('both halves are connected and subscribed once', async () => {
            await startAdapter()

            expect(active('L1')).toHaveLength(1)
            expect(active('R1')).toHaveLength(1)
        })

        test.each([['L1','R1'],['R1','L1']])('both halves report a right button, %s first: reported once', async (first, second) => {
            const {keys} = await startAdapter()

            press(LEFT_HALF_LEFT_SIDE, from('L1'))
            press(LEFT_HALF_RIGHT_SIDE, fromBoth(first, second))

            expect(keys).toEqual(ALL_KEYS)
        })

        test.each(['L1','R1'])('both connected, only %s delivers the right buttons: reported once', async (address) => {
            const {keys} = await startAdapter()

            press(LEFT_HALF_LEFT_SIDE, from('L1'))
            press(LEFT_HALF_RIGHT_SIDE, from(address))

            expect(keys).toEqual(ALL_KEYS)
        })

        test('repeated presses of one button all count, with and without copies', async () => {
            const {keys} = await startAdapter()
            const shift = LEFT_HALF_RIGHT_SIDE[4]

            press([shift,shift,shift], from('L1'))
            press([shift,shift,shift], fromBoth('L1','R1'))
            // the copies arrive late: both presses of one half first, then both of the other one
            press([shift,shift], from('R1'))
            press([shift,shift], from('L1'))

            expect(keys).toHaveLength(8)
        })

        test('the same button pressed on the other half later counts again', async () => {
            const {keys} = await startAdapter()
            const button = LEFT_HALF_RIGHT_SIDE[0]
            const now = Date.now()

            press([button], from('L1'))
            jest.spyOn(Date,'now').mockReturnValue(now+1000)
            press([button], from('R1'))

            expect(keys).toEqual(['a','a'])
        })

        test.each([2,3])('started %s times: still one subscription per half', async (starts) => {
            const {adapter, keys} = createAdapter()
            for (let i=0; i<starts; i++) {
                await adapter.startSensor()
                await adapter.partnerPromise
            }

            press(ALL, from('L1'))

            expect(keys).toEqual(ALL_KEYS)
            expect(active('L1')).toHaveLength(1)
            expect(active('R1')).toHaveLength(1)
        })

        test('overlapping starts: every button arrives exactly once', async () => {
            const {adapter, keys} = createAdapter()

            await Promise.all([adapter.startSensor(), adapter.startSensor()])
            await adapter.partnerPromise
            press(ALL, from('L1'))

            expect(keys).toEqual(ALL_KEYS)
            expect(active('R1')).toHaveLength(1)
        })

        test('the second half which appears shortly after the start is added', async () => {
            visible = new Set(['R1'])
            const {adapter, keys} = createAdapter()
            await adapter.startSensor()

            appear('L1')
            await adapter.partnerPromise
            press(LEFT_HALF_LEFT_SIDE, from('L1'))
            press(LEFT_HALF_RIGHT_SIDE, from('R1'))

            expect(keys).toEqual(ALL_KEYS)
            expect(disconnected).toEqual([])
        })

        test('a half found long after the start is added on request, the first one stays connected', async () => {
            visible = new Set(['R1'])
            const {adapter, keys} = await startAdapter()
            expect(active('L1')).toHaveLength(0)

            visible.add('L1')
            adapter.isStarted = ()=>true
            await adapter.usePreferredHalf()
            press(LEFT_HALF_LEFT_SIDE, from('L1'))
            press(LEFT_HALF_RIGHT_SIDE, fromBoth('L1','R1'))

            expect(keys).toEqual(ALL_KEYS)
            expect(disconnected).toEqual([])
        })

        test('a half which becomes known after the start is added on request', async () => {
            const {adapter, keys} = await startAdapter({address:'R1', side:'right'})
            expect(active('L1')).toHaveLength(0)

            adapter.settings = {...adapter.settings, address:'L1', halves}
            adapter.isStarted = ()=>true
            await adapter.usePreferredHalf()
            press(ALL, from('L1'))

            expect(keys).toEqual(ALL_KEYS)
            expect(active('R1')).toHaveLength(1)
            expect(disconnected).toEqual([])
        })

        test('a restart connects both halves again, each once', async () => {
            const {adapter, keys} = await startAdapter()
            adapter.start = jest.fn( async ()=> adapter.startSensor())
            adapter.stop = jest.fn().mockResolvedValue(true)

            await adapter.restart()
            await adapter.partnerPromise
            press(ALL, from('L1'))

            expect(disconnected).toContain('R1')
            expect(keys).toEqual(ALL_KEYS)
            expect(active('L1')).toHaveLength(1)
            expect(active('R1')).toHaveLength(1)
        })

        test('an interface disconnect releases both halves', async () => {
            const {adapter} = await startAdapter()

            await adapter.onDisconnectDone()

            expect(disconnected.sort()).toEqual(['L1','R1'])
        })

        test('a second half which appears after the release is not connected', async () => {
            visible = new Set(['L1'])
            const {adapter} = createAdapter()
            await adapter.startSensor()

            await adapter.onDisconnectDone()
            appear('R1')
            await new Promise( done=> setTimeout(done, 100))

            expect(active('R1')).toHaveLength(0)
        })

        test('a second half which fails to subscribe is released, the first one keeps working', async () => {
            visible = new Set(['L1'])
            const {adapter, keys} = createAdapter()
            await adapter.startSensor()
            const broken = {...link('R1'), subscribeSelected: async ()=>{ throw new Error('boom') }}

            waits.get('R1')(broken)
            await adapter.partnerPromise
            press(LEFT_HALF_LEFT_SIDE, from('L1'))

            expect(disconnected).toEqual(['R1'])
            expect(keys).toEqual(LEFT_KEYS)
        })

        describe('looking after a missing half', () => {
            // every half sends a heartbeat while its buttons are subscribed
            const heartbeat = (address:string) => notify(address, '19')
            const later = (ms:number) => { const now = Date.now(); jest.spyOn(Date,'now').mockReturnValue(now+ms) }
            const settle = async (adapter:any) => { await adapter.partnerPromise }
            const started = async (settings?:object) => {
                const result = await startAdapter(settings)
                result.adapter.started = true
                result.adapter.stopped = false
                return result
            }
            // the link is gone and the sensor does not get it back
            const drop = async (sensor:any) => { 
                await sensor.getPeripheral().disconnect() 
            }

            test('a half which is switched on later is connected by the next heartbeat, 30 s after the last attempt', async () => {
                visible = new Set(['L1'])
                const {adapter, keys} = await started()
                visible.add('R1')

                heartbeat('L1')
                await settle(adapter)
                expect(active('R1')).toHaveLength(0)

                later(31000)
                heartbeat('L1')
                await settle(adapter)
                press(LEFT_HALF_RIGHT_SIDE, from('R1'))

                expect(keys).toEqual(RIGHT_KEYS)
            })

            test('nothing is tried while the controller is not started', async () => {
                visible = new Set(['L1'])
                const {adapter} = await startAdapter()
                visible.add('R1')

                later(31000)
                heartbeat('L1')
                await settle(adapter)

                expect(active('R1')).toHaveLength(0)
            })

            test('a lost second half is connected again', async () => {
                const {adapter, keys} = await started()
                await drop(adapter.partner)

                later(31000)
                heartbeat('L1')
                await settle(adapter)
                press(LEFT_HALF_RIGHT_SIDE, from('R1'))

                expect(active('R1')).toHaveLength(1)
                expect(keys).toEqual(RIGHT_KEYS)
            })

            test('a lost first half is replaced by the second one and connected again', async () => {
                const {adapter, keys} = await started()
                await drop(adapter.device)

                later(31000)
                heartbeat('R1')
                await settle(adapter)
                press(LEFT_HALF_LEFT_SIDE, from('L1'))
                press(LEFT_HALF_RIGHT_SIDE, fromBoth('L1','R1'))

                expect(keys).toEqual(ALL_KEYS)
                expect(active('L1')).toHaveLength(1)
                expect(active('R1')).toHaveLength(1)
            })

            test('a half which was sending and falls silent is connected again', async () => {
                const {adapter} = await started()
                heartbeat('R1')

                later(31000)
                heartbeat('L1')
                await settle(adapter)

                expect(disconnected).toEqual(['R1'])
                expect(active('R1')).toHaveLength(1)
            })

            test('a connected half which never sent anything is left alone', async () => {
                const {adapter} = await started()

                later(31000)
                heartbeat('L1')
                await settle(adapter)

                expect(disconnected).toEqual([])
            })

            test('a half which does not finish connecting is given up', async () => {
                visible = new Set(['L1'])
                jest.spyOn(ZwiftPlayAdapter.prototype as any, 'getHalfConnectTimeout').mockReturnValue(20)
                const {adapter} = createAdapter()
                await adapter.startSensor()

                waits.get('R1')({...link('R1'), connect: ()=> new Promise( ()=>{})})
                await settle(adapter)

                expect(adapter.partner).toBeUndefined()
                expect(adapter.partnerPromise).toBeUndefined()
                expect(adapter.logEvent).toHaveBeenCalledWith(expect.objectContaining({message:'controller half not connected', reason:'Timeout'}))
            })

            test('a half which stays away is logged once', async () => {
                visible = new Set(['L1'])
                const {adapter} = await started()
                let now = Date.now()

                for (let i=0; i<3; i++) {
                    now += 31000
                    jest.spyOn(Date,'now').mockReturnValue(now)
                    heartbeat('L1')
                    await settle(adapter)
                }

                const logs = adapter.logEvent.mock.calls.filter( (c:any[])=> c[0].message==='controller half not connected')
                expect(logs).toHaveLength(1)
            })
        })

        describe('partner hint', () => {
            const single = {address:'L1'}

            test('the possible other half is connected like a second half', async () => {
                const {adapter, keys} = createAdapter(single)
                adapter.setPartnerHint({address:'R1'})

                await adapter.startSensor()
                await adapter.partnerPromise
                press(LEFT_HALF_LEFT_SIDE, from('L1'))
                press(LEFT_HALF_RIGHT_SIDE, fromBoth('L1','R1'))

                expect(keys).toEqual(ALL_KEYS)
                expect(adapter.getSettings()).toEqual(expect.objectContaining({address:'L1'}))
                expect(adapter.getSettings().halves).toBeUndefined()
                expect(adapter.isEqual({...adapter.getSettings(), address:'R1'})).toBe(false)
            })

            test('it is used if the own half is not there, without changing the settings', async () => {
                visible = new Set(['R1'])
                const {adapter, keys} = createAdapter(single)
                adapter.setPartnerHint({address:'R1'})

                await adapter.startSensor()
                press(LEFT_HALF_RIGHT_SIDE, from('R1'))

                expect(keys).toEqual(RIGHT_KEYS)
                expect(adapter.getSettings().address).toBe('L1')
            })

            test('a hint given to a started controller is used on request', async () => {
                const {adapter} = await startAdapter(single)
                adapter.isStarted = ()=>true

                adapter.setPartnerHint({address:'R1'})
                await adapter.usePreferredHalf()

                expect(active('R1')).toHaveLength(1)
            })

            test('removing the hint releases the half', async () => {
                const {adapter} = createAdapter(single)
                adapter.setPartnerHint({address:'R1'})
                await adapter.startSensor()
                await adapter.partnerPromise
                adapter.isStarted = ()=>true

                adapter.setPartnerHint(undefined)
                await adapter.usePreferredHalf()

                expect(disconnected).toEqual(['R1'])
                expect(active('L1')).toHaveLength(1)
            })

            test('removing the hint restarts a controller which was connected to that half', async () => {
                visible = new Set(['R1'])
                const {adapter} = createAdapter(single)
                adapter.setPartnerHint({address:'R1'})
                await adapter.startSensor()
                adapter.isStarted = ()=>true
                adapter.restart = jest.fn().mockResolvedValue(true)

                adapter.setPartnerHint(undefined)
                await adapter.usePreferredHalf()

                expect(adapter.restart).toHaveBeenCalled()
            })

            test('release() closes both connections', async () => {
                const {adapter} = createAdapter(single)
                adapter.setPartnerHint({address:'R1'})
                await adapter.startSensor()
                await adapter.partnerPromise

                await adapter.release()

                expect(disconnected.sort()).toEqual(['L1','R1'])
            })
        })

        test('the side a half reports is forwarded with its settings', async () => {
            const {adapter} = await startAdapter()
            const reported = jest.fn()
            adapter.on('twin-side', reported)

            adapter.partner.emit('twin-side', {address:'R1', side:'right'})

            expect(reported).toHaveBeenCalledWith({interface:'ble', protocol:'zwift-play', name:'Zwift Ride', address:'R1', id:undefined, side:'right'})
        })

        test('a half which another controller is connected to is not connected twice', async () => {
            const {adapter:other} = createAdapter({address:'R1'})
            await other.startSensor()
            jest.spyOn(BleAdapterFactory.getInstance('ble'),'getAllInstances').mockReturnValue([other])

            const {adapter} = await startAdapter()

            expect(adapter.partner).toBeUndefined()
            expect(active('R1')).toHaveLength(1)
        })

        test('taking over the second half as the first one does not subscribe it twice', async () => {
            const {adapter, keys} = await startAdapter()

            adapter.updateSensor(link('R1'))
            await adapter.startSensor()
            await adapter.partnerPromise
            press(LEFT_HALF_RIGHT_SIDE, from('R1'))

            expect(keys).toEqual(RIGHT_KEYS)
            expect(active('R1')).toHaveLength(1)
            expect(active('L1')).toHaveLength(1)
        })
    })
})
