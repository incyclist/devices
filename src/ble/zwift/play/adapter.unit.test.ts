import { ZwiftPlayAdapter } from './adapter'

describe('ZwiftPlayAdapter', () => {

    const settings = () => ({ interface: 'ble', name: 'Zwift Click D7D0', protocol: 'zwift-play', address: 'aa:bb:cc:dd:ee:ff' }) as any

    describe('startSensor', () => {
        const run = async (error: Error) => {
            const adapter: any = new ZwiftPlayAdapter(settings())
            const base = Object.getPrototypeOf(ZwiftPlayAdapter.prototype)
            const spy = jest.spyOn(base, 'startSensor').mockRejectedValue(error)
            const logEvent = jest.spyOn(adapter, 'logEvent').mockImplementation(() => { })
            const result = await adapter.startSensor()
            spy.mockRestore()
            return { result, logs: logEvent.mock.calls.map(c => c[0] as any) }
        }

        test.each(['peripheral wait cancelled', 'peripheral not found'])('%s is not logged as an error', async (message) => {
            const { result, logs } = await run(new Error(message))
            expect(result).toBe(false)
            expect(logs).toHaveLength(1)
            expect(logs[0]).toMatchObject({ message: 'start result: not found', reason: message })
            expect(logs[0].error).toBeUndefined()
        })

        test('any other failure is still logged as an error', async () => {
            const { result, logs } = await run(new Error('boom'))
            expect(result).toBe(false)
            expect(logs[0]).toMatchObject({ message: 'error', fn: 'startSensor', error: 'boom' })
        })
    })

    describe('controller with two halves', () => {
        const left = {address:'AA:11', id:'AA:11'}
        const right = {address:'BB:22', id:'BB:22'}
        const base = {interface:'ble', name:'Zwift Ride', protocol:'zwift-play'}
        const twin = () => ({...base, address:left.address, id:left.id, halves:{left, right}}) as any

        const createAdapter = (settings:any, visible:string[]=[]) => {
            const found = new Set(visible)
            const waits = new Map<string,(p:any)=>void>()
            const peripheral = (address:string) => ({getInfo:()=>({address, name:'Zwift Ride'}), isConnected:()=>false})
            const ble = {
                createPeripheralFromSettings: jest.fn( (s:any)=> found.has(s.address) ? peripheral(s.address) : null),
                waitForPeripheral: jest.fn( (s:any)=> found.has(s.address) ? Promise.resolve(peripheral(s.address)) :
                    new Promise( done=> waits.set(s.address, done))),
                cancelWait: jest.fn(),
            }
            const getBle = jest.spyOn(ZwiftPlayAdapter.prototype as any, 'getBle').mockReturnValue(ble)
            const adapter:any = new ZwiftPlayAdapter(settings)
            adapter.logEvent = jest.fn()
            adapter.updateSensor = jest.fn()
            adapter.getLeftPreferenceTimeout = ()=>1000
            const appear = (address:string) => { found.add(address); waits.get(address)?.(peripheral(address)) }
            const usedAddress = ()=> adapter.updateSensor.mock.calls.at(-1)?.[0].getInfo().address
            return {adapter, ble, appear, usedAddress, getBle}
        }

        afterEach( ()=>{ jest.restoreAllMocks(); jest.useRealTimers() })

        test.each([
            [['AA:11','BB:22']],
            [['AA:11']],
            [['BB:22']],
            [[]],
        ])('the name does not depend on the halves which are visible (%s)', (visible) => {
            const {adapter} = createAdapter(twin(), visible)
            expect(adapter.getName()).toBe('Zwift Ride AA11')
        })

        test('a single half is named after its address only', () => {
            const {adapter} = createAdapter({...base, address:'BB:22', side:'right'})
            expect(adapter.getUniqueName()).toBe('Zwift Ride BB22')
        })

        test('a controller without a side keeps its name', () => {
            const {adapter} = createAdapter({...base, address:'BB:22'})
            expect(adapter.getName()).toBe('Zwift Ride BB22')
        })

        describe('twin connection state', () => {
            // a sensor which is connected to the given address
            const sensor = (address:string, props:any={}) => ({
                isConnected: ()=>true, isReconnectBusy: ()=>false, on: jest.fn(), off: jest.fn(),
                getPeripheral: ()=>({getInfo:()=>({address})}), ...props
            })
            const states = (adapter:any) => adapter.getTwinState().halves.map( (h:any) => `${h.side}:${h.state}`)

            test('is not available for a controller which is not known to have two halves', () => {
                const {adapter} = createAdapter({...base, address:'BB:22'})
                expect(adapter.getTwinState()).toBeUndefined()
            })

            test.each([
                [[],                  ['left:not-found','right:not-found']],
                [['AA:11'],           ['left:found','right:not-found']],
                [['AA:11','BB:22'],   ['left:found','right:found']],
            ])('halves which are not connected: visible %s', (visible, expected) => {
                const {adapter} = createAdapter(twin(), visible)
                expect(states(adapter)).toEqual(expected)
            })

            test('lists the address of each half', () => {
                const {adapter} = createAdapter(twin())
                expect(adapter.getTwinState().halves.map( (h:any)=>h.address)).toEqual(['AA:11','BB:22'])
            })

            test('both halves connected', () => {
                const {adapter} = createAdapter(twin())
                adapter.device = sensor('AA:11')
                adapter.partner = sensor('BB:22')
                expect(states(adapter)).toEqual(['left:connected','right:connected'])
            })

            test('the first half is connected and the second one is found', () => {
                const {adapter} = createAdapter(twin(), ['BB:22'])
                adapter.device = sensor('AA:11')
                expect(states(adapter)).toEqual(['left:connected','right:found'])
            })

            test('the first half is connected and the second one is being connected', () => {
                const {adapter} = createAdapter(twin(), ['BB:22'])
                adapter.device = sensor('AA:11')
                adapter.partnerPromise = new Promise(()=>{})
                expect(states(adapter)).toEqual(['left:connected','right:connecting'])
            })

            test('a half which reconnects by itself is connecting', () => {
                const {adapter} = createAdapter(twin(), ['BB:22'])
                adapter.device = sensor('AA:11', {isConnected: ()=>false, isReconnectBusy: ()=>true})
                expect(states(adapter)).toEqual(['left:connecting','right:found'])
            })

            test('a half which was connected and has lost its link is found again', () => {
                const {adapter} = createAdapter(twin(), ['AA:11'])
                adapter.device = sensor('AA:11', {isConnected: ()=>false})
                adapter.partner = sensor('BB:22')
                expect(states(adapter)).toEqual(['left:found','right:connected'])
            })

            test('a half which has sent heartbeats and then went silent is connecting', () => {
                jest.useFakeTimers()
                const {adapter} = createAdapter(twin())
                adapter.device = sensor('AA:11')
                adapter.partner = sensor('BB:22')
                adapter.lastHeartbeats.set(adapter.partner, Date.now())
                jest.advanceTimersByTime(31000)
                adapter.lastHeartbeats.set(adapter.device, Date.now())

                expect(states(adapter)).toEqual(['left:connected','right:connecting'])
            })

            test('a half which has never sent anything stays connected', () => {
                jest.useFakeTimers()
                const {adapter} = createAdapter(twin())
                adapter.device = sensor('AA:11')
                adapter.partner = sensor('BB:22')
                jest.advanceTimersByTime(60000)
                expect(states(adapter)).toEqual(['left:connected','right:connected'])
            })

            describe('health of a half which does not send heartbeats', () => {
                const setup = () => {
                    jest.useFakeTimers()
                    const {adapter} = createAdapter(twin())
                    adapter.device = sensor('AA:11', {probe: jest.fn().mockResolvedValue(true)})
                    adapter.partner = sensor('BB:22', {probe: jest.fn().mockResolvedValue(true)})
                    adapter.isStarted = ()=>true
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    return adapter
                }

                test('stays connected while it is idle', () => {
                    const adapter = setup()
                    jest.advanceTimersByTime(10*60000)
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    expect(adapter.isLost(adapter.partner)).toBe(false)
                })

                test('is asked when it has shown no sign of life, and stays connected if it answers', async () => {
                    const adapter = setup()
                    jest.advanceTimersByTime(61000)
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    await adapter.probeHalves()

                    expect(adapter.partner.probe).toHaveBeenCalledTimes(1)
                    expect(adapter.isLost(adapter.partner)).toBe(false)
                    // answered just now
                    await adapter.probeHalves()
                    expect(adapter.partner.probe).toHaveBeenCalledTimes(1)
                })

                test('a half which sends heartbeats is not asked', async () => {
                    const adapter = setup()
                    jest.advanceTimersByTime(61000)
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    await adapter.probeHalves()
                    expect(adapter.device.probe).not.toHaveBeenCalled()
                })

                test('is lost after two requests without an answer', async () => {
                    const adapter = setup()
                    adapter.partner.probe.mockResolvedValue(false)
                    adapter.connectOtherHalf = jest.fn()

                    jest.advanceTimersByTime(61000)
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    await adapter.probeHalves()
                    expect(adapter.isLost(adapter.partner)).toBe(false)
                    expect(adapter.connectOtherHalf).not.toHaveBeenCalled()

                    jest.advanceTimersByTime(61000)
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    await adapter.probeHalves()
                    expect(adapter.isLost(adapter.partner)).toBe(true)
                    expect(adapter.connectOtherHalf).toHaveBeenCalledTimes(1)
                })

                test('a button press clears the failed requests', async () => {
                    const adapter = setup()
                    adapter.partner.probe.mockResolvedValue(false)
                    jest.advanceTimersByTime(61000)
                    adapter.lastHeartbeats.set(adapter.device, Date.now())
                    await adapter.probeHalves()
                    expect(adapter.probeFailures.get(adapter.partner)).toBe(1)

                    adapter.markAlive(adapter.partner)
                    expect(adapter.probeFailures.get(adapter.partner)).toBeUndefined()
                })

                test('is lost when it is not connected', () => {
                    const adapter = setup()
                    adapter.partner = sensor('BB:22', {isConnected: ()=>false})
                    expect(adapter.isLost(adapter.partner)).toBe(true)
                })
            })

            test('the start of the first half is connecting', () => {
                const {adapter} = createAdapter(twin(), ['AA:11'])
                adapter.isStarting = ()=>true
                expect(states(adapter)).toEqual(['left:connecting','right:not-found'])
            })

            test('a single half with a hint for the other one', () => {
                const {adapter} = createAdapter({...base, address:'BB:22', side:'right'}, ['AA:11'])
                adapter.setPartnerHint({address:'AA:11'})
                expect(states(adapter)).toEqual(['left:found','right:not-found'])
            })

            test('a single half without a hint lists only itself', () => {
                const {adapter} = createAdapter({...base, address:'BB:22', side:'right'}, ['BB:22'])
                expect(states(adapter)).toEqual(['right:found'])
            })

            test('a change is announced once', () => {
                const {adapter} = createAdapter(twin(), ['AA:11'])
                const listener = jest.fn()
                adapter.on('twin-state', listener)

                adapter.updateTwinState()
                adapter.updateTwinState()
                adapter.device = sensor('AA:11')
                adapter.updateTwinState()

                expect(listener).toHaveBeenCalledTimes(2)
                expect(listener.mock.calls[1][0].halves[0].state).toBe('connected')
            })

            test('the loss of a link is announced', () => {
                const {adapter} = createAdapter(twin(), ['AA:11'])
                const connected = sensor('AA:11')
                adapter.device = connected
                adapter.updateTwinState()
                const listener = jest.fn()
                adapter.on('twin-state', listener)

                connected.isConnected = ()=>false
                adapter.onHalfDisconnected()

                expect(listener).toHaveBeenCalledTimes(1)
                expect(listener.mock.calls[0][0].halves[0].state).toBe('found')
            })
        })

        test('is the same device as either of its halves', () => {
            const {adapter} = createAdapter(twin())
            expect(adapter.isEqual({...base, address:'AA:11'})).toBe(true)
            expect(adapter.isEqual({...base, address:'BB:22', side:'right'})).toBe(true)
            expect(adapter.isEqual({...base, address:'CC:33'})).toBe(false)
            expect(adapter.isEqual({...base, name:'Zwift Click', address:'BB:22'})).toBe(false)
        })

        test('connects to the left half at once if it is there', async () => {
            const {adapter, usedAddress, ble} = createAdapter(twin(), ['AA:11','BB:22'])
            await adapter.waitForPeripheral()
            expect(usedAddress()).toBe('AA:11')
            expect(ble.cancelWait).toHaveBeenCalledTimes(2)
        })

        test('prefers the left half which appears shortly after the right one', async () => {
            jest.useFakeTimers()
            const {adapter, appear, usedAddress} = createAdapter(twin(), ['BB:22'])
            const waiting = adapter.waitForPeripheral()

            await jest.advanceTimersByTimeAsync(500)
            appear('AA:11')
            await waiting

            expect(usedAddress()).toBe('AA:11')
        })

        test('takes the right half if the left one does not appear', async () => {
            jest.useFakeTimers()
            const {adapter, usedAddress} = createAdapter(twin(), ['BB:22'])
            const waiting = adapter.waitForPeripheral()

            await jest.advanceTimersByTimeAsync(1000)
            await waiting

            expect(usedAddress()).toBe('BB:22')
        })

        test('keeps its address when connected to the other half', () => {
            const {adapter} = createAdapter(twin())
            adapter.updateSettings({getInfo:()=>({address:'BB:22'})})
            expect(adapter.getSettings().address).toBe('AA:11')
        })

        test.each([
            ['the start is in progress', true,  true],
            ['not started',              false, false],
        ])('the second half is not added while %s', async (_name, started, starting) => {
            const {adapter} = createAdapter(twin(), ['AA:11','BB:22'])
            adapter.isStarted = ()=>started
            adapter.isStarting = ()=>starting
            adapter.connectOtherHalf = jest.fn()

            await adapter.usePreferredHalf()

            expect(adapter.connectOtherHalf).not.toHaveBeenCalled()
        })
    })
})
