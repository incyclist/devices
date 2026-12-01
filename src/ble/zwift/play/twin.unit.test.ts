import { getAddresses, getSideFromDeviceInfo, getSideFromManufacturerData, getSideOfAddress, isZwiftTwinModel } from './twin'

describe('Zwift twin controllers', () => {
    test.each(['Zwift Click','Zwift Ride'])('%s can have two halves', name => {
        expect(isZwiftTwinModel(name)).toBe(true)
    })

    test.each(['Zwift Play','Zwift Hub',undefined])('%s cannot', name => {
        expect(isZwiftTwinModel(name)).toBe(false)
    })

    test.each([
        ['4a090b', 'left'], ['4a090a', 'right'], ['4a0908', 'left'], ['4a0907', 'right'],
        ['4a0909', undefined], ['ffff0b', undefined], ['4a09', undefined],
    ])('manufacturer data %s: %s', (data, side) => {
        expect(getSideFromManufacturerData(Buffer.from(data,'hex'))).toBe(side)
    })

    test.each([
        [{unknown10:8}, 'left'],
        [{unknown10:7, serialNumber:'08-AABB'}, 'right'],     // the type field wins
        [{serialNumber:'0A-AABB'}, 'right'],
        [{serialNumber:'0B-AABB'}, 'left'],
        [{unknown10:9}, undefined],
        [{serialNumber:'AABB'}, undefined],
        [undefined, undefined],
    ])('device information %j: %s', (info, side) => {
        expect(getSideFromDeviceInfo(info)).toBe(side)
    })

    const settings:any = {address:'a', halves:{left:{address:'a'}, right:{address:'b'}}}

    test('all addresses of a device', () => {
        expect(new Set(getAddresses(settings))).toEqual(new Set(['a','b']))
        expect(getAddresses({address:'c'} as any)).toEqual(['c'])
    })

    test('the side of an address', () => {
        expect(getSideOfAddress(settings,'b')).toBe('right')
        expect(getSideOfAddress({address:'c', side:'left'} as any,'c')).toBe('left')
        expect(getSideOfAddress(settings,'z')).toBeUndefined()
    })
})
