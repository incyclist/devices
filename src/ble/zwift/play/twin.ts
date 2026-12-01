/**
 * Some Zwift controllers consist of two halves (Click v2, Ride). Each half is a Bluetooth device of its own and both
 * announce the same name. The left half delivers the buttons of both, the right half only its own
 */
import { BleDeviceSettings, BleTwinSide } from "../../types.js"

const TWIN_MODELS = new Set(['Zwift Click', 'Zwift Ride'])

// device type, as found in the manufacturer data and in the device information a controller reports on request
const SIDES:Record<number,BleTwinSide> = {
    0x07: 'right',      // Ride
    0x08: 'left',       // Ride
    0x0A: 'right',      // Click v2
    0x0B: 'left',       // Click v2
}

/** @returns true if a controller of this name can consist of two halves */
export const isZwiftTwinModel = (name?:string):boolean => TWIN_MODELS.has(name)

/** @returns the side of a device type, undefined for anything which is not a half of a twin controller */
export const getSideOfType = (type?:number):BleTwinSide|undefined => type===undefined ? undefined : SIDES[type]

/** Manufacturer data: company id 0x094A (little endian) followed by the device type */
export const getSideFromManufacturerData = (data?:Buffer):BleTwinSide|undefined =>
    data?.length>=3 && data[0]===0x4a && data[1]===0x09 ? SIDES[data[2]] : undefined

/**
 * @param info the device information a controller reports: the type is a field of its own, the serial number starts
 *             with it as well ("08-...")
 */
export const getSideFromDeviceInfo = (info?:{unknown10?:number, serialNumber?:string}):BleTwinSide|undefined => 
    getSideOfType(getTypeFromDeviceInfo(info))

/** @returns the device type a controller reports, undefined if its information does not contain one */
export const getTypeFromDeviceInfo = (info?:{unknown10?:number, serialNumber?:string}):number|undefined => {
    if (info?.unknown10!==undefined)
        return info.unknown10

    const prefix = /^([0-9A-Fa-f]{2})-/.exec(info?.serialNumber??'')?.[1]
    return prefix===undefined ? undefined : Number.parseInt(prefix,16)
}

/** @returns all addresses which belong to the device described by the settings */
export const getAddresses = (settings?:BleDeviceSettings):string[] =>
    [settings?.address, settings?.halves?.left?.address, settings?.halves?.right?.address].filter( a=> !!a)

/** @returns the side the settings assign to an address, if it is known */
export const getSideOfAddress = (settings:BleDeviceSettings, address:string):BleTwinSide|undefined => {
    if (settings?.halves?.left?.address===address)
        return 'left'
    if (settings?.halves?.right?.address===address)
        return 'right'
    return settings?.address===address ? settings.side : undefined
}
