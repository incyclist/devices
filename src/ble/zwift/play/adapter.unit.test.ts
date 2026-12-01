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
            const peripheral = (address:string) => ({getInfo:()=>({address, name:'Zwift Ride'})})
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
            [['AA:11','BB:22'], 'Zwift Ride AA11 (L+R)'],
            [['AA:11'],         'Zwift Ride AA11 (L)'],
            [['BB:22'],         'Zwift Ride AA11 (R)'],
            [[],                'Zwift Ride AA11 (L+R)'],
        ])('visible %s is named %s', (visible, expected) => {
            const {adapter} = createAdapter(twin(), visible)
            expect(adapter.getName()).toBe(expected)
        })

        test('a single half is named with its side', () => {
            const {adapter} = createAdapter({...base, address:'BB:22', side:'right'})
            expect(adapter.getUniqueName()).toBe('Zwift Ride BB22 (R)')
        })

        test('a controller without a side keeps its name', () => {
            const {adapter} = createAdapter({...base, address:'BB:22'})
            expect(adapter.getName()).toBe('Zwift Ride BB22')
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
            ['BB:22', ['AA:11','BB:22'], true,  1],
            ['AA:11', ['AA:11','BB:22'], true,  0],
            ['BB:22', ['BB:22'],         true,  0],
            ['BB:22', ['AA:11','BB:22'], false, 0],
        ])('connected to %s, visible %s, started %s: restarts %s times', async (current, visible, started, restarts) => {
            const {adapter} = createAdapter(twin(), visible)
            adapter.getSensor = ()=>({getPeripheral:()=>({getInfo:()=>({address:current})})})
            adapter.isStarted = ()=>started
            adapter.stop = jest.fn().mockResolvedValue(true)
            adapter.start = jest.fn().mockResolvedValue(true)

            await adapter.usePreferredHalf()

            expect(adapter.start).toHaveBeenCalledTimes(restarts)
        })
    })
})
