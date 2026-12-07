import { DeviceDataEnvelope, DeviceSettingsSubContent, HubCommand, HubRequest, HubRidingData, SubContent } from 'incyclist-devices'
import { Characteristic } from "./characteristic.js";
import { TValue } from "../types.js";
import { TrainerModel } from "../trainer-model.js";

const MESSAGE_RIDING_DATA = 0x03
const MESSAGE_DEVICE_DATA = 0x3c

const REQUEST = 0x00
const COMMAND = 0x04
const INFO_REQUEST = 0x41

// message type of the settings message that is sent after a command
const SETTINGS_ID = 520
const RIDING_DATA_INTERVAL = 1000

const withType = (type: number, payload: Uint8Array): Buffer => Buffer.concat([Buffer.from([type]), Buffer.from(payload)])

/** characteristic 0002: riding data and other asynchronous messages */
export class ZwiftTrainerMeasurementCharacteristic extends Characteristic<TValue> {

    protected active = false
    protected tsLastRidingData = 0
    protected ridingData: HubRidingData = { power: 0, cadence: 0, speedX100: 0, hR: 0 }

    constructor() {
        super({ uuid: '00000002-19ca-4651-86e5-fa29dcdd09d1', value: null, properties: ['notify'], descriptors: [] });
    }

    setRidingData(power: number, cadence: number, speed: number) {
        this.ridingData = {
            power: Math.round(power),
            cadence: Math.round(cadence),
            speedX100: Math.round(speed * 100),
            hR: 0,
            unknown1: speed > 0 ? 8123 : 0,
            unknown2: 29159
        }
    }

    /** starts the periodic riding data, as done after a client has said "RideOn" */
    activate() {
        this.active = true
    }

    sendRidingData() {
        this.tsLastRidingData = Date.now()
        this.send(withType(MESSAGE_RIDING_DATA, HubRidingData.toBinary(this.ridingData)))
    }

    notify(): void {
        if (this.active && Date.now() - this.tsLastRidingData >= RIDING_DATA_INTERVAL)
            this.sendRidingData()
    }

    send(message: Buffer): void {
        console.log('# zwift trainer 0002 >', message.toString('hex'))
        this.emitter.emit('notification', message)
    }
}

/** characteristic 0004: responses, each message is only sent once */
export class ZwiftTrainerResponseCharacteristic extends Characteristic<TValue> {

    constructor() {
        // real trainers announce this as "notify" via Direct Connect
        super({ uuid: '00000004-19ca-4651-86e5-fa29dcdd09d1', value: null, properties: ['notify'], descriptors: [] });
    }

    notify(): void {
        // nothing is repeated
    }

    send(message: Buffer): void {
        console.log('# zwift trainer 0004 >', message.toString('hex'))
        this.emitter.emit('notification', message)
    }
}

export interface ZwiftTrainerOptions {
    deviceName?: string         // name in the device information
    rideOnReply?: string        // hex bytes following "RideOn" in the reply
    rejectCommands?: boolean    // commands are answered with result code 5 and are not applied
}

// result of a command: message 0x3e, containing the command id and the result code 5
const COMMAND_REJECTED = '3e08041005'

/** characteristic 0003: the commands of the client */
export class ZwiftTrainerControlPointCharacteristic extends Characteristic<TValue> {

    constructor(
        protected model: TrainerModel,
        protected measurement: ZwiftTrainerMeasurementCharacteristic,
        protected response: ZwiftTrainerResponseCharacteristic,
        protected options: ZwiftTrainerOptions = {}
    ) {
        super({ uuid: '00000003-19ca-4651-86e5-fa29dcdd09d1', value: null, properties: ['write'], descriptors: [] });
    }

    write(data: Buffer, offset: number, withoutResponse: boolean, callback: (success: boolean, response?: Buffer) => void): void {
        callback(true)

        const message = Buffer.from(data)
        console.log('# zwift trainer 0003 <', message.toString('hex'))

        try {
            this.process(message)
        }
        catch (err) {
            console.log('# zwift trainer: could not process message', err.message)
        }
    }

    protected process(message: Buffer) {
        if (message.subarray(0, 6).toString() === 'RideOn') {
            this.onRideOn()
            return
        }

        const payload = message.subarray(1)
        switch (message.readUInt8(0)) {
            case INFO_REQUEST:
                this.sendDeviceInformation()
                break
            case REQUEST:
                this.onRequest(HubRequest.fromBinary(payload))
                break
            case COMMAND:
                this.onCommand(HubCommand.fromBinary(payload))
                break
            default:
                console.log('# zwift trainer: unknown message', message.toString('hex'))
        }
    }

    protected onRideOn() {
        const reply = Buffer.from(this.options.rideOnReply ?? '0200', 'hex')
        this.response.send(Buffer.concat([Buffer.from('RideOn'), reply]))
        this.measurement.activate()
    }

    protected onRequest(request: HubRequest) {
        const dataId = request.dataId ?? 0
        if (dataId >= 512)
            this.sendSettings(dataId)
        else
            this.sendDeviceInformation()
    }

    protected onCommand(command: HubCommand) {
        console.log('# zwift trainer command', JSON.stringify(command))
        if (this.options.rejectCommands) {
            this.response.send(Buffer.from(COMMAND_REJECTED, 'hex'))
            return
        }
        this.model.applyHubCommand(command)
        this.sendSettings(SETTINGS_ID)
        this.measurement.sendRidingData()
    }

    protected sendDeviceInformation() {
        const payload = SubContent.toBinary({
            content: {
                unknown1: 512,
                softwareVersion: [2, 6, 0],
                deviceName: this.options.deviceName ?? 'Tacx Neo 2T',
                serialNumber: '00000000',
                hardwareVersion: '1',
                replyData: []
            }
        })
        this.response.send(withType(MESSAGE_DEVICE_DATA, DeviceDataEnvelope.toBinary({ messageType: 0, payload })))
    }

    protected sendSettings(dataId: number) {
        const { model } = this
        const settings = DeviceSettingsSubContent.toBinary({
            windx100: Math.round(model.wind * 100),
            inclineX100: this.options.rejectCommands ? 0 : Math.round(model.slope * 100),
            gearRatiox10000: this.options.rejectCommands ? 0 : Math.round(model.gearRatio * 10000),
            bikeWeightx100: Math.round(model.bikeWeight * 100),
            riderWeightx100: Math.round(model.riderWeight * 100),
            crrx100000: Math.round(model.crr * 100000)
        })
        // DeviceSettings message: the settings are field 1 (the library does not export the message itself)
        const payload = withType(0x0a, Buffer.concat([Buffer.from([settings.length]), Buffer.from(settings)]))
        this.response.send(withType(MESSAGE_DEVICE_DATA, DeviceDataEnvelope.toBinary({ messageType: dataId, payload })))
    }
}
