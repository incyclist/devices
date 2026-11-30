import '../index.js'
import { BleCyclingSpeedCadenceDevice } from './sensor.js'
import { BleCSCAdapter } from './adapter.js'
import { MEASUREMENT_STALE_TIMEOUT } from '../characteristics/hr/measurement.js'
import { IncyclistCapability } from '../../types/index.js'

const { HeartRate, Cadence, Speed } = IncyclistCapability
const M = (str:string) => Buffer.from(str,'hex')

// flags: crank revolution data present, revolutions, crank event time
const crank = (revs:string, time:string) => M(`02${revs}${time}`)
const HR_72 = M('0048')

const peripheral = (services:string[]) => ({
    getDiscoveredServices: () => services,
    getInfo: () => ({}),
}) as any

describe('Speed and Cadence with heart rate',()=>{

    afterEach( ()=>{ jest.useRealTimers() })

    describe('sensor',()=>{
        const setup = () => {
            const sensor:any = new BleCyclingSpeedCadenceDevice(null)
            sensor.logEvent = jest.fn()
            const onData = jest.fn()
            sensor.on('data', onData)
            const last = () => onData.mock.calls.at(-1)[0]
            return {sensor, onData, last}
        }

        test('subscribes to cadence and heart rate',()=>{
            const {sensor} = setup()
            expect(sensor.getRequiredCharacteristics()).toEqual(['2a5b','2a37'])
        })

        test('every record contains cadence and heart rate',()=>{
            const {sensor, last} = setup()
            sensor.onData('2a5b', crank('0100','0004'))
            sensor.onData('2a5b', crank('0200','0008'))

            sensor.onData('2a37', HR_72)
            expect(last()).toMatchObject({cadence:60, heartrate:72, raw:'2a37:0048'})

            sensor.onData('2a5b', crank('0300','000c'))
            expect(last()).toMatchObject({cadence:60, heartrate:72})
        })

        test('outdated cadence is reported as 0',()=>{
            jest.useFakeTimers()
            const {sensor, last} = setup()
            sensor.onData('2a5b', crank('0100','0004'))
            sensor.onData('2a5b', crank('0200','0008'))

            jest.advanceTimersByTime(MEASUREMENT_STALE_TIMEOUT+1)
            sensor.onData('2a37', HR_72)
            expect(last()).toMatchObject({cadence:0, heartrate:72})
        })

        test('an invalid speed is not passed on with the heart rate',()=>{
            const {sensor, last} = setup()
            sensor.tsMeasurement = Date.now()
            sensor.data = {speed:-5}
            sensor.onData('2a37', HR_72)
            expect(last()).toMatchObject({speed:0, heartrate:72})
        })

        test('reset clears the heart rate',()=>{
            const {sensor, last} = setup()
            sensor.onData('2a37', HR_72)
            sensor.reset()
            sensor.onData('2a5b', crank('0100','0004'))
            expect(last().heartrate).toBeUndefined()
        })
    })

    describe('adapter',()=>{
        const setup = (services:string[], features?:Buffer) => {
            const a:any = new BleCSCAdapter({interface:'ble', protocol:'csc', name:'CSC', address:'11:22:33:44:55:66'})
            a.updateSensor(peripheral(services))
            a.getSensor().read = features ? jest.fn().mockResolvedValue(features) : jest.fn().mockRejectedValue(new Error('read failed'))
            a.getSensor().logEvent = jest.fn()
            a.logEvent = jest.fn()
            const onDeviceInfo = jest.fn()
            a.on('device-info', onDeviceInfo)
            return {a, onDeviceInfo}
        }

        test('adds the heart rate capability to the supported capabilities',async ()=>{
            const {a, onDeviceInfo} = setup(['1816','180D'], Buffer.from([0x02,0x00]))
            await a.checkCapabilities()
            await a.checkCapabilities()
            expect(a.getCapabilities()).toEqual([Cadence, HeartRate])
            expect(onDeviceInfo).toHaveBeenCalledTimes(1)
        })

        test('adds the heart rate capability if the features cannot be read',async ()=>{
            const {a, onDeviceInfo} = setup(['1816','180D'])
            await a.checkCapabilities()
            expect(a.getCapabilities()).toEqual([Speed, Cadence, HeartRate])
            expect(onDeviceInfo).toHaveBeenCalledTimes(1)
        })

        test('the heart rate capability is known while the features are still being read',async ()=>{
            const {a} = setup(['1816','180D'])
            a.getSensor().read = jest.fn( ()=> new Promise( ()=>{} ))
            a.checkCapabilities()
            expect(a.hasCapability(HeartRate)).toBe(true)
        })

        test('does not add the capability to other devices',async ()=>{
            const {a} = setup(['1816','180D'])
            await a.checkCapabilities()
            const {a:other} = setup(['1816'])
            await other.checkCapabilities()
            expect(other.getCapabilities()).toEqual([Speed, Cadence])
        })

        test('emits cadence and heart rate',async ()=>{
            const {a} = setup(['1816','180D'])
            await a.checkCapabilities()
            const emitData = jest.spyOn(a,'emitData')
            a.onDeviceData({cadence:90, speed:20, heartrate:72})
            expect(emitData).toHaveBeenCalledWith(expect.objectContaining({cadence:90, heartrate:72}))
        })

        test('emits heart rate while standing still',async ()=>{
            const {a} = setup(['1816','180D'])
            await a.checkCapabilities()
            const emitData = jest.spyOn(a,'emitData')
            a.onDeviceData({cadence:0, speed:0, heartrate:72})
            expect(emitData).toHaveBeenCalledWith(expect.objectContaining({speed:0, heartrate:72}))
        })
    })
})
