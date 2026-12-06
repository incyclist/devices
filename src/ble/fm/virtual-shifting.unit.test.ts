import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import BleFmAdapter from './adapter'
import BleTacxAdapter from '../tacx/adapter'
import SmartTrainerCyclingMode from '../../modes/antble-smarttrainer'
import { BleInterface } from '../base/interface'
import { useFeatureToggle } from '../../features'

const PLAY_SERVICE = '00000001-19ca-4651-86e5-fa29dcdd09d1'
const SYNC_RX = '00000003-19ca-4651-86e5-fa29dcdd09d1'
// as discovered on a Tacx Neo 2T
const TACX_SERVICES = ['1818', '6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E', '180A', 'FC82']

const peripheral = (services:string[], characteristics:string[] = []) => ({
    getDiscoveredServices: () => services,
    getKnownCharacteristics: () => characteristics,
    getInfo: () => ({ name: 'Tacx Neo 2T 18607' })
})

const createAdapter = (services:string[], characteristics:string[] = [], Adapter:typeof BleFmAdapter = BleTacxAdapter) => {
    const adapter:any = new Adapter({ interface: 'ble', protocol: 'tacx', name: 'Tacx Neo 2T 18607', address: '1' })
    adapter.device.peripheral = peripheral(services, characteristics)
    return adapter
}

describe('virtual shifting via the FC82 service', () => {

    beforeEach(() => {
        useFeatureToggle().add('VirtualShifting')
    })

    afterEach(() => {
        useFeatureToggle().remove('VirtualShiftingFC82')
        useFeatureToggle().remove('VirtualShifting')
        vi.restoreAllMocks()
    })

    describe('supportsVirtualShifting', () => {

        test('FC82 is ignored without the feature toggle', () => {
            const adapter = createAdapter(TACX_SERVICES, [SYNC_RX])

            expect(adapter.supportsVirtualShifting()).toBe(false)
        })

        test('FC82 with the command characteristic is supported', () => {
            useFeatureToggle().add('VirtualShiftingFC82')
            const adapter = createAdapter(TACX_SERVICES, [SYNC_RX])

            expect(adapter.supportsVirtualShifting()).toBe(true)
        })

        test('FC82 is trusted while no characteristics are known', () => {
            useFeatureToggle().add('VirtualShiftingFC82')

            expect(createAdapter(TACX_SERVICES).supportsVirtualShifting()).toBe(true)
        })

        test('FC82 without the command characteristic is not supported', () => {
            useFeatureToggle().add('VirtualShiftingFC82')
            const adapter = createAdapter(TACX_SERVICES, ['2a63'])

            expect(adapter.supportsVirtualShifting()).toBe(false)
        })

        test('the command characteristic without a Zwift service is not supported', () => {
            useFeatureToggle().add('VirtualShiftingFC82')

            expect(createAdapter(['1818'], [SYNC_RX]).supportsVirtualShifting()).toBe(false)
        })

        test('also applies to FTMS trainers', () => {
            useFeatureToggle().add('VirtualShiftingFC82')
            const adapter = createAdapter(['1826', 'fc82'], [SYNC_RX], BleFmAdapter)

            expect(adapter.supportsVirtualShifting()).toBe(true)
        })

        test.each([false, true])('the Zwift Play service is supported independent of the toggle (toggle: %s)', (enabled) => {
            if (enabled)
                useFeatureToggle().add('VirtualShiftingFC82')
            const adapter = createAdapter([PLAY_SERVICE])

            expect(adapter.supportsVirtualShifting()).toBe(true)
        })
    })

    describe('cycling mode settings', () => {

        const getVirtshift = (adapter:any) => {
            const mode = new SmartTrainerCyclingMode(adapter)
            mode.resetConfig()
            return mode.getConfig().properties.find(p => p.key === 'virtshift') as any
        }
        const optionKeys = (property:any) => property.options.map((o:any) => o.key ?? o)

        test('FC82 offers the SmartTrainer option with the Mixed default', () => {
            useFeatureToggle().add('VirtualShiftingFC82')
            const property = getVirtshift(createAdapter(TACX_SERVICES, [SYNC_RX]))

            expect(optionKeys(property)).toContain('SmartTrainer')
            expect(property.default).toBe('Mixed')
        })

        test('without the feature toggle the SmartTrainer option is not offered', () => {
            const property = getVirtshift(createAdapter(TACX_SERVICES, [SYNC_RX]))

            expect(optionKeys(property)).not.toContain('SmartTrainer')
            expect(property.default).toBe('Disabled')
        })

        test('the Zwift Play service offers the same settings', () => {
            const property = getVirtshift(createAdapter([PLAY_SERVICE]))

            expect(optionKeys(property)).toContain('SmartTrainer')
            expect(property.default).toBe('Mixed')
        })
    })

    describe('trainer does not apply the hub commands', () => {

        test('virtual shifting is not supported any more and a saved SmartTrainer choice falls back to app only', () => {
            useFeatureToggle().add('VirtualShiftingFC82')
            const adapter = createAdapter(TACX_SERVICES, [SYNC_RX])
            const mode:any = new SmartTrainerCyclingMode(adapter)
            mode.getSetting = vi.fn().mockReturnValue('SmartTrainer')
            expect(mode.getVirtualShiftMode()).toBe('Adapter')

            adapter.onHubNotApplied({ field:'gearRatiox10000', sent:10000 })

            expect(adapter.supportsVirtualShifting()).toBe(false)
            expect(mode.getVirtualShiftMode()).toBe('Simulated')
        })
    })

    describe('services announced to the BLE binding', () => {

        const announced = () => {
            const iface:any = Object.create(BleInterface.prototype)
            iface.expectedServices = ['0x1818']
            return { services: iface.getServicesToAnnounce(), expected: iface.expectedServices }
        }

        test('FC82 is not announced without the feature toggle', () => {
            expect(announced().services).toEqual(['0x1818'])
        })

        test('FC82 is announced with the feature toggle, without changing the expected services', () => {
            useFeatureToggle().add('VirtualShiftingFC82')
            const { services, expected } = announced()

            expect(services).toEqual(['0x1818', 'fc82'])
            expect(expected).toEqual(['0x1818'])
        })
    })
})
