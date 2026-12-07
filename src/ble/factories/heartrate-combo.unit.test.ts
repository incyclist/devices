import '../index.js'
import { BleAdapterFactory } from './adapter-factory.js'
import { TACX_FE_C_BLE } from '../tacx/consts.js'

const base = (s:string) => `0000${s}-0000-1000-8000-00805f9b34fb`

const HR = base('180d')
const CP = base('1818')
const CSC = base('1816')
const FTMS = base('1826')
const BATTERY = base('180f')

describe('protocol detection of devices offering heart rate and other services',()=>{

    test.each([
        ['power meter with heart rate (SMB04)', [BATTERY, CP, HR, '00000001-1306-8ce3-4c24-74af9b6ac63f'], 'cp'],
        ['power meter with heart rate, other order', [HR, CP], 'cp'],
        ['cadence sensor with heart rate', [HR, CSC], 'csc'],
        ['power meter with cadence sensor', [CSC, CP], 'cp'],
        ['power meter, cadence sensor and heart rate', [HR, CSC, CP], 'cp'],
        ['heart rate only', [HR, BATTERY], 'hr'],
        ['FTMS trainer', [FTMS, CP, CSC, HR], 'fm'],
        ['Tacx trainer', [TACX_FE_C_BLE, CP, HR], 'tacx'],
    ])('%s',(_name, services, expected)=>{
        expect(BleAdapterFactory.getInstance('ble').getProtocol(services)).toBe(expected)
        expect(BleAdapterFactory.getInstance('wifi').getProtocol(services)).toBe(expected)
    })
})
