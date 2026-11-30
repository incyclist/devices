import { Characteristic } from "./characteristic.js";
import { TValue } from "../types.js";
import { TrainerModel } from "../trainer-model.js";

const SYNC = 0xA4
const BROADCAST = 0x4E
const CHANNEL = 0x05
const PAGE_GENERAL = 0x10
const PAGE_TRAINER = 0x19
const STATE_IN_USE = 0x30
const EQUIPMENT_TRAINER = 25

export interface FecUpdate extends TValue {
    power: number
    cadence: number
    speed: number       // km/h
}

// wraps a data page into the ANT message that Tacx tunnels over BLE
const buildMessage = (page: number[]): Buffer => {
    const message = [SYNC, page.length + 1, BROADCAST, CHANNEL, ...page]
    const checksum = message.reduce((sum, byte) => sum ^ byte, 0)
    return Buffer.from([...message, checksum])
}

/** 6e40fec2: FE-C data pages, alternating between general FE data and trainer data */
export class TacxFecDataCharacteristic extends Characteristic<TValue> {

    protected current: FecUpdate = { power: 0, cadence: 0, speed: 0 }
    protected eventCount = 0
    protected accumulatedPower = 0
    protected messageCount = 0
    protected tsStart = Date.now()

    constructor() {
        super({ uuid: '6E40FEC2-B5A3-F393-E0A9-E50E24DCCA9E', value: null, properties: ['notify'], descriptors: [] });
    }

    update(event: FecUpdate) {
        this.current = event
    }

    notify(): void {
        const page = this.messageCount++ % 2 === 0 ? this.generalPage() : this.trainerPage()
        this.emitter.emit('notification', buildMessage(page))
    }

    protected generalPage(): number[] {
        const elapsed = Math.floor((Date.now() - this.tsStart) / 250) & 0xFF
        const speed = Math.round(this.current.speed / 3.6 * 1000) & 0xFFFF
        return [PAGE_GENERAL, EQUIPMENT_TRAINER, elapsed, 0, speed & 0xFF, speed >> 8, 0xFF, STATE_IN_USE]
    }

    protected trainerPage(): number[] {
        const power = Math.min(0xFFE, Math.round(this.current.power))
        this.eventCount = (this.eventCount + 1) & 0xFF
        this.accumulatedPower = (this.accumulatedPower + power) & 0xFFFF

        return [PAGE_TRAINER, this.eventCount, Math.round(this.current.cadence) & 0xFF,
            this.accumulatedPower & 0xFF, this.accumulatedPower >> 8,
            power & 0xFF, (power >> 8) & 0x0F, STATE_IN_USE]
    }
}

/** 6e40fec3: FE-C control pages sent by the client */
export class TacxFecControlCharacteristic extends Characteristic<TValue> {

    constructor(protected model: TrainerModel) {
        super({ uuid: '6E40FEC3-B5A3-F393-E0A9-E50E24DCCA9E', value: null, properties: ['write'], descriptors: [] });
    }

    write(data: Buffer, offset: number, withoutResponse: boolean, callback: (success: boolean) => void): void {
        callback(true)

        const message = Buffer.from(data)
        console.log('# tacx fe-c <', message.toString('hex'))

        // sync, length, message id, channel, 8 byte page, checksum
        if (message.length < 13 || message.readUInt8(0) !== SYNC) {
            console.log('# tacx fe-c: invalid message')
            return
        }
        this.model.applyFecPage(message.subarray(4, 12))
    }
}
