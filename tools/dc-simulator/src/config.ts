import fs from 'node:fs/promises'
import { getAddress } from './net.js'
import { hostname } from 'node:os'
import { beautifyUUID } from 'incyclist-devices'
import { Emulator, EmulatorOptions } from './emulator/index.js'

const createRawText = (txt) => {
    const buffer = Buffer.from(txt,'utf8')
    return buffer
}

export const parseConfig = async (file:string) => {
  

    //import net from 'net'
    const config = await fs.readFile(file,'utf8')

    const json = JSON.parse(config)
    const target = JSON.parse(JSON.stringify(json))
    const name = target.name

    const {address,mac} = getAddress()
    target.addresses = [address]
    target.referer.address = address
    target.txt['mac-address'] = mac.toUpperCase().replace(/:/g,'-')
    target.host = `${hostname()}.local`
    target.fqdn = `${name}._wahoo-fitness-tnp._tcp.local`

    //target.txt['ble-service-uuids'] = uuids.map(s => beautifyUUID(s,true)).join(',')

    const uuids = target.txt['ble-service-uuids'].split(',').map( s => beautifyUUID(s))

    console.log(config, "\n", target ,uuids   )


    target.rawTxt = []
    const keys = Object.keys(target.txt)
    keys.forEach( (key) => {
        const txt = `${key}=${target.txt[key]}`
        target.rawTxt.push(createRawText(txt))
    })


    const props:Partial<EmulatorOptions> = {
    }
    if (target.frequency) {
        props.frequency = target.frequency
        delete target.frequency
    }

    if (target.power) {
        props.power = target.power
        delete target.power
    }
    // optional FTMS feature flags: { "simulation": bool, "powerTarget": bool, "resistanceTarget": bool }
    if (target.ftms) {
        props.ftms = target.ftms
        delete target.ftms
    }

    // optional static services: [{ "uuid", "characteristics": [{ "uuid", "properties", "value" }] }]
    if (target.services) {
        props.services = target.services
        delete target.services
    }

    // optional trainer with virtual shifting: { "riderWeight", "bikeWeight", "defaultGearRatio", ... }
    if (target.trainer) {
        props.trainer = target.trainer
        delete target.trainer
    }

    // optional Zwift protocol behaviour: { "rideOnReply": "<hex>", "rejectCommands": bool }
    if (target.zwift) {
        props.zwift = target.zwift
        delete target.zwift
    }

    // optional CSC behaviour: { "features": { "wheel_revolution_supported": bool, "crank_revolution_supported": bool, "multiple_locations_supported": bool },
    //                           "measurement": "both" | "wheel" | "crank" }
    if (target.csc) {
        props.csc = target.csc
        delete target.csc
    }

    // optional list of the services in the BLE advertisement, default: the Direct Connect list
    const advertised:string[] = target.advertised ?? uuids
    delete target.advertised

    const emulator= new Emulator({...props,name,uuids})

    return {config:target,emulator,advertised}
}