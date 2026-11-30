import '../index.js'
import BleCyclingPowerDevice from './sensor.js'
import PwrAdapter from './adapter.js'
import { MEASUREMENT_STALE_TIMEOUT } from '../characteristics/hr/measurement.js'
import { IncyclistCapability } from '../../types/index.js'

const { HeartRate, Power, Cadence, Speed } = IncyclistCapability
const M = (str:string) => Buffer.from(str,'hex')

// flags: crank revolution data present, power 150W, revolutions, crank event time
const power = (revs:string, time:string) => M(`20009600${revs}${time}`)
const HR_72 = M('0048')

const peripheral = (services:string[]) => ({
    getDiscoveredServices: () => services,
    getInfo: () => ({}),
}) as any

describe('Cycling Power with heart rate',()=>{

    afterEach( ()=>{ jest.useRealTimers() })

    describe('sensor',()=>{
        const setup = () => {
            const sensor:any = new BleCyclingPowerDevice(null)
            sensor.logEvent = jest.fn()
            const onData = jest.fn()
            sensor.on('data', onData)
            const last = () => onData.mock.calls.at(-1)[0]
            return {sensor, last}
        }

        test('subscribes to power and heart rate',()=>{
            const {sensor} = setup()
            expect(sensor.getRequiredCharacteristics()).toEqual(['2a63','2a37'])
        })

        test('every record contains power and heart rate',()=>{
            const {sensor, last} = setup()
            sensor.onData('2a63', power('0100','0004'))
            expect(last()).not.toHaveProperty('heartrate')

            sensor.onData('2a37', HR_72)
            expect(last()).toMatchObject({instantaneousPower:150, heartrate:72, raw:'2a37:0048'})

            sensor.onData('2a63', power('0200','0008'))
            expect(last()).toMatchObject({instantaneousPower:150, rpm:60, heartrate:72})
        })

        test('heart rate before the first power value',()=>{
            const {sensor, last} = setup()
            sensor.onData('2a37', HR_72)
            expect(last().heartrate).toBe(72)
            expect(last().instantaneousPower).toBeUndefined()
            expect(last().rpm).toBeUndefined()
        })

        test('outdated power and cadence are reported as 0',()=>{
            jest.useFakeTimers()
            const {sensor, last} = setup()
            sensor.onData('2a63', power('0100','0004'))
            sensor.onData('2a63', power('0200','0008'))

            jest.advanceTimersByTime(MEASUREMENT_STALE_TIMEOUT+1)
            sensor.onData('2a37', HR_72)
            expect(last()).toMatchObject({instantaneousPower:0, rpm:0, heartrate:72})

            sensor.onData('2a63', power('0300','000c'))
            expect(last()).toMatchObject({instantaneousPower:150, heartrate:72})
        })

        test('reset clears the heart rate',()=>{
            const {sensor, last} = setup()
            sensor.onData('2a37', HR_72)
            sensor.reset()
            sensor.onData('2a63', power('0100','0004'))
            expect(last()).not.toHaveProperty('heartrate')
        })
    })

    describe('adapter',()=>{
        const setup = (services:string[]) => {
            const a:any = new PwrAdapter({interface:'ble', protocol:'cp', name:'SMB04', address:'3c:ab:72:bb:4c:0a'})
            a.updateSensor(peripheral(services))
            a.logEvent = jest.fn()
            const onDeviceInfo = jest.fn()
            a.on('device-info', onDeviceInfo)
            return {a, onDeviceInfo}
        }

        test('adds the heart rate capability once if the device offers the service',async ()=>{
            const {a, onDeviceInfo} = setup(['1818','180D'])
            await a.checkCapabilities()
            await a.checkCapabilities()
            expect(a.getCapabilities()).toEqual([Power, Cadence, Speed, HeartRate])
            expect(onDeviceInfo).toHaveBeenCalledTimes(1)
        })

        test('no heart rate service',async ()=>{
            const {a, onDeviceInfo} = setup(['1818'])
            await a.checkCapabilities()
            expect(a.getCapabilities()).toEqual([Power, Cadence, Speed])
            expect(onDeviceInfo).not.toHaveBeenCalled()
        })

        test('keeps the capability if a later service discovery is incomplete',async ()=>{
            const {a} = setup(['1818','180D'])
            await a.checkCapabilities()
            a.updateSensor(peripheral(['1818']))
            await a.checkCapabilities()
            expect(a.hasCapability(HeartRate)).toBe(true)
        })

        test('emits power and heart rate',async ()=>{
            const {a} = setup(['1818','180D'])
            await a.checkCapabilities()
            const emitData = jest.spyOn(a,'emitData')
            a.onDeviceData({instantaneousPower:150, rpm:90, time:10, heartrate:72})
            expect(emitData).toHaveBeenCalledWith(expect.objectContaining({power:150, cadence:90, heartrate:72}))
        })

        test('emits no heart rate without the capability',()=>{
            const {a} = setup(['1818'])
            const emitData = jest.spyOn(a,'emitData')
            a.onDeviceData({instantaneousPower:150, rpm:90, time:10})
            expect(emitData.mock.calls[0][0]).not.toHaveProperty('heartrate')
        })
    })
})
