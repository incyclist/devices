import { HeartRateMeasurement, isMeasurementStale, MEASUREMENT_STALE_TIMEOUT, parseHeartRate } from './measurement.js'

const M = (str:string) => Buffer.from(str,'hex')

describe('Heart Rate Measurement',()=>{

    describe('parseHeartRate',()=>{
        test.each([
            ['8 bit value', '0048', 72],
            ['8 bit value with RR interval', '10480004', 72],
            ['16 bit value', '012c01', 300],
            ['single byte without flags', '48', 72],
        ])('%s',(_name, data, expected)=>{
            expect(parseHeartRate(M(data))).toBe(expected)
        })

        test('no data',()=>{
            expect(parseHeartRate(M(''))).toBeUndefined()
        })

        test('shorter than announced',()=>{
            expect(()=>parseHeartRate(M('0148'))).toThrow()
        })
    })

    describe('HeartRateMeasurement',()=>{
        test('returns heart rate and raw data',()=>{
            expect(new HeartRateMeasurement().parse(M('0048'))).toEqual({heartrate:72, raw:'2a37:0048'})
        })

        test('keeps the last value on malformed and empty data',()=>{
            const m = new HeartRateMeasurement()
            m.parse(M('0048'))
            expect(m.parse(M('0148')).heartrate).toBe(72)
            expect(m.parse(M('')).heartrate).toBe(72)
        })

        test('reset',()=>{
            const m = new HeartRateMeasurement()
            m.parse(M('0048'))
            m.reset()
            expect(m.getValue()).toBeUndefined()
        })
    })

    describe('isMeasurementStale',()=>{
        afterEach( ()=>{ jest.useRealTimers() })

        test('never received',()=>{
            expect(isMeasurementStale(undefined)).toBe(true)
        })

        test('by age',()=>{
            jest.useFakeTimers()
            const ts = Date.now()
            jest.advanceTimersByTime(MEASUREMENT_STALE_TIMEOUT)
            expect(isMeasurementStale(ts)).toBe(false)
            jest.advanceTimersByTime(1)
            expect(isMeasurementStale(ts)).toBe(true)
        })
    })
})
