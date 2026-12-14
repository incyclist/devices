import { EventLogger } from "gd-eventlog";
import { LegacyProfile } from "../../../antv2/types.js";
import { ClickKeyPadStatus, DeviceDataEnvelope, DeviceInformationContent, DeviceSettings, DeviceSettingsSubContent, HubCommand, HubRequest, HubRidingData, Idle, PhysicalParam, PlayButtonStatus, RideKeyPadStatus, SimulationParam, TrainerResponse } from "../../../proto/zwift_hub.js";
import { TBleSensor } from "../../base/sensor.js";
import { BinaryReader, WireType } from "@protobuf-ts/runtime";
import { sleep } from "../../../utils/utils.js";
import { BleProtocol, BleTwinSide, IBlePeripheral  } from "../../types.js";
import { getSideFromDeviceInfo, getTypeFromDeviceInfo, isZwiftTwinModel } from "./twin.js";
import { beautifyUUID, fullUUID  } from "../../utils.js";
import { EventEmitter } from "node:events";
import { BindingsFactory } from "../../../bindings/index.js";
import { ICryptoBinding } from "../../../bindings/crypto/types.js";

type ButtonState = {
    pressed: boolean
    timestamp: number
}

type BleZwiftPlaySensorProps = 
{ 
    logger?:EventLogger
    isTrainer?:boolean

}    


type DeviceType = 'left' | 'right' | 'click' | 'hub' | 'ride-left' | 'ride-right' | 'click-v2-left' | 'click-v2-right'

// device type byte in the Zwift manufacturer data (company id 0x094A)
const ZWIFT_DEVICE_TYPES: Record<number, DeviceType> = {
    0x02: 'right',
    0x03: 'left',
    0x07: 'ride-right',
    0x08: 'ride-left',
    0x09: 'click',
    0x0A: 'click-v2-right',
    0x0B: 'click-v2-left',
}

type PendingMeasurement = {
    type: number
    buffer: Buffer
    timer: ReturnType<typeof setTimeout>
}

// button presses and heartbeat
const MEASUREMENT_CHARACTERISTIC = '00000002-19ca-4651-86e5-fa29dcdd09d1'
// Zwift Ride keypad message
const RIDE_KEYPAD_TYPE = 0x23
// replies to commands
const RESPONSE_CHARACTERISTIC = '00000004-19ca-4651-86e5-fa29dcdd09d1'

// the trainer is considered not to apply the hub commands once this many different values were sent and this many
// reports came back, all of them 0
const HUB_FROZEN_MIN_VALUES = 3
const HUB_FROZEN_MIN_REPORTS = 3

type HubCheckedField = 'inclineX100' | 'gearRatiox10000'
const HUB_CHECKED_FIELDS:HubCheckedField[] = ['inclineX100','gearRatiox10000']
type HubCheck = { sent:Set<number>, reports:number, nonZeroReported:boolean }
const newHubChecks = ():Record<HubCheckedField,HubCheck> => ({
    inclineX100: { sent:new Set(), reports:0, nonZeroReported:false },
    gearRatiox10000: { sent:new Set(), reports:0, nonZeroReported:false }
})

export class BleZwiftPlaySensor extends TBleSensor {
    static readonly profile:LegacyProfile  = 'Controller'
    static readonly protocol:BleProtocol = 'zwift-play'
    static readonly services =  ['0000000119ca465186e5fa29dcdd09d1'];
    static readonly characteristics =  [];
    static readonly detectionPriority = 1;
    static readonly MEASUREMENT_REASSEMBLY_TIMEOUT = 250 // ms

    protected emitter: EventEmitter
    protected isHubPairConfirmed: boolean
    protected encrypted: boolean
    protected deviceKey: Buffer
    protected prevClickMessage: string
    protected upState:  ButtonState
    protected downState: ButtonState
    protected rideKeyPadStates: Map<number, ButtonState>
    protected isClickV2FallbackLogged: boolean
    protected isControllerInfoRequested: boolean
    protected deviceType: DeviceType
    protected publicKey: Buffer
    protected privateKey: Buffer
    protected isFM: boolean
    protected tsLastRidingData: number
    protected isHubServiceActive: boolean
    protected isHubServicePaired: boolean
    protected isHubServiceSubscribed: boolean

    protected initHubServicePromise: Promise<boolean>
    protected pairPromise: Promise<boolean>
    protected subscribePromise: Promise<boolean>
    protected prevHubSettings: DeviceSettingsSubContent|undefined
    protected prevcWax10000: number
    protected hubWeightsSent = false
    protected prevRidingDataKey: string|undefined
    protected tsLastRidingDataLog: number|undefined
    protected hubNotApplied = false
    protected hubChecks = newHubChecks()

    protected pendingMeasurement: PendingMeasurement|undefined
    // only for diagnostics: was the message that is being decoded glued together from several notifications?
    protected lastMeasurementReassembled: boolean = false
    protected measurementReassemblyErrorLogged: boolean = false
    protected isKeyPadErrorLogged: boolean = false

    static readonly RECONNECT_PAIR_ATTEMPTS = 3
    static readonly RECONNECT_PAIR_RETRY_DELAY = 1000 // ms

    // the sensor that owns the shared peripheral (e.g. the FTMS sensor of a Zwift Hub trainer)
    protected owner: TBleSensor|undefined
    protected ownerReconnectCount: number = 0
    protected reconnectAndPairPromise: Promise<boolean>|undefined

    constructor (peripheral:IBlePeripheral|TBleSensor , props?:BleZwiftPlaySensorProps) {

        if ( props?.isTrainer && peripheral) {
            const sensor = peripheral as TBleSensor
            super(sensor.getPeripheral(),props)
            this.isFM = true
            this.owner = sensor
        }

        else if ( peripheral &&
            'startSensor' in peripheral && typeof peripheral.startSensor === 'function'  &&
            'getPeripheral' in peripheral && typeof peripheral.getPeripheral === 'function'
        ) {
            super(peripheral.getPeripheral(),props)
            // peripheral is IBleSensor
            this.isFM = true
            this.owner = peripheral as TBleSensor
        }
        else {
            super(peripheral as IBlePeripheral,props)
            this.isFM = false
        }

        this.ownerReconnectCount = this.owner?.getReconnectCount?.() ?? 0
        this.emitter = new EventEmitter()
        this.setInitialState()
    }

    async reconnectSensor():Promise<boolean> {
        // shield from parallel calls (e.g. disconnect handler and adapter restart)
        this.reconnectAndPairPromise = this.reconnectAndPairPromise ?? this.reconnectAndPair()
        const promise = this.reconnectAndPairPromise
        const reconnected = await promise
        if (this.reconnectAndPairPromise===promise)
            delete this.reconnectAndPairPromise
        return reconnected
    }

    isReconnectBusy(): boolean {
        return super.isReconnectBusy() || this.reconnectAndPairPromise!==undefined || this.isOwnerReconnecting()
    }

    protected isOwnerReconnecting():boolean {
        return this.owner?.isReconnectBusy?.() ?? false
    }

    protected async reconnectAndPair():Promise<boolean> {
        this.setInitialState()
        const reconnected = await super.reconnectSensor()
        if (!reconnected)
            return false

        const paired = await this.pairWithRetry(1)
        if (paired===undefined) {
            const {name,address} = this.peripheral?.getInfo()??{}
            this.logEvent({message:'reconnect sensor pairing failed', name,address, attempts:BleZwiftPlaySensor.RECONNECT_PAIR_ATTEMPTS})
            return false
        }
        return paired
    }

    // returns true if paired, false if a stop was requested, undefined if all attempts failed
    protected async pairWithRetry(attempt:number):Promise<boolean|undefined> {
        if (this.stopRequested)
            return false

        if (await this.pair())
            return true

        if (attempt>=BleZwiftPlaySensor.RECONNECT_PAIR_ATTEMPTS)
            return undefined

        await sleep(BleZwiftPlaySensor.RECONNECT_PAIR_RETRY_DELAY)
        return this.pairWithRetry(attempt+1)
    }

    /**
     * Checks if writes to the hub service can be sent right now.
     *
     * If the sensor shares its peripheral with a trainer sensor, any reconnect of that sensor
     * invalidates the hub state (subscription and pairing). While that reconnect is in flight,
     * hub commands are skipped - they would fail anyway and a hub (re-)init would trigger a
     * second, concurrent GATT discovery. The next command after the reconnect re-initializes the hub
     */
    protected canSendHubCommand(fn:string):boolean {
        if (this.hubNotApplied)
            return false

        if (!this.owner)
            return true

        const reconnectCount = this.owner.getReconnectCount?.() ?? 0
        if (reconnectCount!==this.ownerReconnectCount) {
            this.ownerReconnectCount = reconnectCount
            this.setInitialState()
        }

        if (this.isOwnerReconnecting()) {
            this.logger.logEvent({message:'warning', fn, reason:'reconnect in progress', skipped:true})
            return false
        }
        return true
    }

    stopSensor(): Promise<boolean> {
        this.emitter.removeAllListeners()
        this.setInitialState()

        this.removeAllListeners('key-pressed')

        return super.stopSensor()
    }

    protected getRequiredCharacteristics():Array<string> {
        return [MEASUREMENT_CHARACTERISTIC, RESPONSE_CHARACTERISTIC]
    }

    getDeviceType():DeviceType {
        if (this.deviceType) return this.deviceType


        if (this.isFM) {
            this.deviceType = 'hub'
        }
        else if (this.peripheral?.getManufacturerData) {
            const manufacturerData = this.getManufacturerData()

            this.setDeviceTypeFromManufacturerData(manufacturerData)
            
        }
        
        console.log('# [ZwiftPlay] device type ', this.deviceType, this.peripheral?.getInfo().name,this.peripheral?.getInfo().address  )


        if ( !this.deviceType && !this.encryptedSupported()) {
            this.deviceType = 'click'
            this.encrypted = false
        }

        // fallback to 'click if we could not identify a device yet
        this.deviceType = this.deviceType ?? 'click'
        return this.deviceType

    }



    onData(characteristic: string, data: Buffer, isNotify?: boolean): boolean {

        const uuid = beautifyUUID(characteristic).toLowerCase()

        if (uuid === '00000002-19ca-4651-86e5-fa29dcdd09d1') { 
            this.onMeasurement(data)
        }
        else if (uuid === '00000004-19ca-4651-86e5-fa29dcdd09d1') {
            this.onResponse(data)
        }
        else {
            //console.log('# data', uuid, data?.toString('hex'),isNotify? 'N': 'I')            
        }

        return true
    }

    /**
     * Connects, asks the controller for its device information and returns the side it reports. Used to identify the
     * halves of a twin controller where the announcement does not tell it. The caller has to stop the sensor
     */
    async requestSide():Promise<BleTwinSide|undefined> {
        const info = new Promise<DeviceInformationContent>( done => this.once('hub-device-info', done))
        const ready = await this.startSensor() && await this.subscribeResponses() && await this.pair()
        return ready ? getSideFromDeviceInfo(await info) : undefined
    }

    // The buttons are deliberately not subscribed: the right half of a controller stops sending them - also to the
    // left half - once it is told to stop notifying them, which happens when this sensor is stopped
    protected async subscribeResponses():Promise<boolean> {
        const res = await this.peripheral.subscribeSelected([RESPONSE_CHARACTERISTIC], this.onDataHandler)
        return this.onSubscribeResult(res)
    }

    async requestDataUpdate( dataId:number) {
        await this.sendHubRequest({dataId})
    }

    async setSimulationData( data?:SimulationParam) {
        try {
            if (!this.canSendHubCommand('setSimulationData'))
                return

            if (!this.isHubServiceActive) {
                await this.initHubService(false)
            }

            if (!this.isHubServiceActive || !this.isHubPairConfirmed)
                return

            const crrx100000 = Math.round(data?.crrx100000??400)
            const cWax10000 = Math.round(data?.cWax10000??5100)
            const windx100 = Math.round(data?.windx100??0)
            
            let inclineX100 = Math.round(data?.inclineX100??1)
            if (inclineX100===0 || Number.isNaN(inclineX100)) inclineX100 = 1
            

            // only send things that have changed
            const simulation:SimulationParam = {}
            if (inclineX100 !== this.prevHubSettings?.inclineX100) {
                simulation.inclineX100 = inclineX100
            }
            if ( crrx100000 !== this.prevHubSettings?.crrx100000) 
                simulation.crrx100000 = crrx100000
            if ( cWax10000 !== this.prevcWax10000) {
                simulation.cWax10000 = cWax10000
                this.prevcWax10000 = cWax10000
            }
            if ( windx100!== this.prevHubSettings?.windx100) {
                simulation.windx100 = windx100
            }

            await this.sendHubCommand( {simulation})
            if (simulation.inclineX100!==undefined)
                this.registerHubValue('inclineX100', simulation.inclineX100)
            await this.requestDataUpdate(512)
        }
        catch(err) {
            // a command queued just before a pairing-group abort can still reach write() a
            // moment after stopSensor() tore this sensor down, or while a known disconnect is
            // already being handled by a reconnect in flight - neither is a new failure, so
            // both are logged at a lower noise level
            // a write on a link that is gone fails with 'not connected': the disconnect itself is logged where it is
            // detected, this is only its consequence
            const linkLost = err?.message==='not connected'
            const message = (this.stopRequested || this.isReconnectBusy() || linkLost) ? 'warning' : 'error'
            this.logger.logEvent( {message,fn:'setSimulationData',data, error:err.message,stack:err.stack} );
        }

    }

    async setIncline( incline:number) {
        const inclineX100 = Math.round(incline *100);
        await this.setSimulationData({inclineX100})
    }

    async setGearRatio( gearRatio:number):Promise<number> {

        try {
            if (!this.canSendHubCommand('setGearRatio'))
                return

            if (!this.isHubServiceActive) {
                await this.initHubService()
            }
            if (!this.isHubServiceActive|| !this.isHubPairConfirmed)
                return
            
            const gearRatioX10000 = Math.round(gearRatio*10000)

            // Weights are sent once per session and as a command of their own. Other apps (e.g. Rouvy) change the gear
            // ratio on its own, and a Justo 2 after a firmware update has been seen to reject it when the weights
            // are part of the same command. The weights the trainer reports back never match what was sent
            // (rider weight is reported as 0), so they cannot be compared to find out if they were already sent.
            if (!this.hubWeightsSent) {
                const weights:PhysicalParam = { bikeWeightx100: 10*100, riderWeightx100: 75*100 }
                this.hubWeightsSent = true
                await this.sendHubCommand( {physical: weights})
            }

            if (gearRatioX10000===this.prevHubSettings?.gearRatiox10000) {
                // no update
                return
            }
            const physical:PhysicalParam = { gearRatioX10000 }

            await this.sendHubCommand( {physical})
            if (physical.gearRatioX10000!==undefined)
                this.registerHubValue('gearRatiox10000', physical.gearRatioX10000)
            await this.requestDataUpdate(512)
        }
        catch(err) {
            // a write on a link that is gone fails with 'not connected': the disconnect itself is logged where it is
            // detected, this is only its consequence
            const linkLost = err?.message==='not connected'
            const message = (this.stopRequested || this.isReconnectBusy() || linkLost) ? 'warning' : 'error'
            this.logger.logEvent( {message,fn:'setGearRatio',gearRatio, error:err.message,stack:err.stack} );

        }

        return gearRatio

    }

    /**
     * Some trainers (seen on a Justo 2 after a firmware update) accept the hub commands without applying them:
     * the settings they report stay frozen at 0, whatever was sent. Once several different values have been sent
     * and every report so far was 0, the hub is given up and 'hub-not-applied' is emitted, so that the owner can fall
     * back to controlling the trainer via FTMS.
     *
     * Deliberately nothing else counts: reports lag behind the commands, are rounded or clamped, and some trainers
     * do not report at all - none of this says that the commands were not applied
     */
    isHubNotApplied():boolean {
        return this.hubNotApplied
    }

    protected registerHubValue(field:HubCheckedField, value:number) {
        if (!this.isFM)
            return
        this.hubChecks[field].sent.add(value)
    }

    protected checkHubReport(settings?:DeviceSettingsSubContent) {
        if (!this.isFM || this.hubNotApplied || !settings)
            return

        for (const field of HUB_CHECKED_FIELDS) {
            const check = this.hubChecks[field]
            const reported = settings[field]
            // reports without a command before are not related to what was sent
            if (check.sent.size===0 || reported===undefined)
                continue

            check.reports++
            if (reported!==0)
                check.nonZeroReported = true

            if (check.sent.size>=HUB_FROZEN_MIN_VALUES && check.reports>=HUB_FROZEN_MIN_REPORTS && !check.nonZeroReported) {
                this.hubNotApplied = true
                const info = { field, sent: Array.from(check.sent), reports: check.reports }
                this.logEvent({message:'hub not applied', ...info})
                this.emit('hub-not-applied', info)
                return
            }
        }
    }

    protected async sendPlayCommand( id:number, command: Buffer) {
        const data = Buffer.concat([Buffer.from([id]), command]);

        return await this.write('00000003-19ca-4651-86e5-fa29dcdd09d1',data,{withoutResponse:true})
    }

    protected onMeasurement(d: Buffer): boolean {
        const data = Buffer.from(d)

        if (data?.length<1) {
            console.log('Invalid click measurement data', data.toString('hex'))
            return false
        }

        let type: number
        let message: Buffer

        // a keypad message is never the continuation of an incomplete message, it must not be glued onto it
        if (data[0]===RIDE_KEYPAD_TYPE)
            this.clearPendingMeasurement()

        try {
            // a message that couldn't be fully decoded from the previous notification is still
            // pending - this notification is treated as its continuation, not a new message
            this.lastMeasurementReassembled = this.pendingMeasurement!==undefined
            if (this.pendingMeasurement) {
                type = this.pendingMeasurement.type
                message = Buffer.concat([this.pendingMeasurement.buffer, data])
            }
            else {
                type = data.readUInt8(0)
                message = data.subarray(1)
            }

            this.dispatchMeasurement(type, message)
            this.clearPendingMeasurement()
        }
        catch (err:any) {
            if (err instanceof RangeError && err.message==='premature EOF') {
                // message is split across more than one BLE notification - buffer it and
                // wait for the remaining fragment(s) instead of decoding a truncated buffer
                this.bufferPendingMeasurement(type, message)
            }
            else {
                this.clearPendingMeasurement()
            }
        }

        return true
    }

    protected dispatchMeasurement(type: number, message: Buffer) {
        if (type===0x37) {
            this.onClickButtonMessage(message)
        }
        else if (type===0x19 ) {
            this.onPingMessage(message)
        }
        else if (type===0x42) {
            console.log('# init confirmed')
        }
        else if (type===0x03) {
            this.onRidingData(message)
        }
        else if (type===RIDE_KEYPAD_TYPE) {
            this.onRideKeyPadStatus(message)
        }
        else if (type===0x2A) {
            this.onTrainerResponse(message)
        }
        else if (type===0x3c) {
            this.onDeviceInformation(message)
        }
        else if (type===0x15) {
            // empty message, seem to signal that device is pairing
        }

        else {
            this.logEvent({message:'got hub notification', raw:message.toString('hex')})
            //this.emit('data', { raw: message.toString('hex')})

        }
    }

    protected bufferPendingMeasurement(type: number, buffer: Buffer) {
        this.clearPendingMeasurement()

        const timer = setTimeout( ()=>{
            const pending = this.pendingMeasurement
            this.pendingMeasurement = undefined

            if (!this.measurementReassemblyErrorLogged) {
                this.measurementReassemblyErrorLogged = true
                this.logEvent({message:'error', fn:'onMeasurement', error:'message reassembly timed out - incomplete message dropped', type:pending?.type, payload:pending?.buffer?.toString('hex')})
            }
        }, BleZwiftPlaySensor.MEASUREMENT_REASSEMBLY_TIMEOUT)

        this.pendingMeasurement = {type, buffer, timer}
    }

    protected clearPendingMeasurement() {
        if (this.pendingMeasurement) {
            clearTimeout(this.pendingMeasurement.timer)
            this.pendingMeasurement = undefined
        }
    }

    async initHubService( setSimulation:boolean = true):Promise<boolean> {

        if (!this.canSendHubCommand('initHubService'))
            return false

        if (!this.isHubServiceActive && this.initHubServicePromise!==undefined) {
            await this.initHubServicePromise            
        }


        const subscribe = async () => {
            if (!this.isHubServiceSubscribed) {
                this.logEvent({message:'subscribe to hub service characteristics'})

                this.subscribePromise  = this.subscribePromise ?? this.subscribe()
                const subscribed = await this.subscribePromise
                this.subscribePromise = undefined

                this.isHubServiceSubscribed = subscribed
                if (!subscribed)
                    return false

                this.logEvent({message:'subscribed to hub service characteristics'})

            }

        }

        const pair = async ()=> {
            if (!this.isHubServicePaired) {

                this.logEvent({message:'pair hub service'})

                this.pairPromise  = this.pair()
                const paired = await this.pairPromise
                this.pairPromise = undefined

                if (!paired)
                    return false
                
            }

        }
        



        if (this.isHubServiceActive)
            return true;

        this.logEvent({message:'init hub service', paired:this.isHubPairConfirmed,subscribed:this.isHubServiceSubscribed })


        // the link can drop at any time (e.g. while the owner reconnects): pairing or sending to a lost link would only fail
        const linkLost = ():boolean => {
            if (this.isConnected())
                return false
            this.logEvent({message:'could not init hub service', reason:'not connected'})
            return true
        }

        await subscribe()
        if (linkLost())
            return false

        await pair()
        if (linkLost())
            return false

        await subscribe() // if subscribe was not successfull before pairing, try again after pairing


        this.initHubServicePromise  = new Promise<boolean> ( (done)=>{

            this.logEvent({message:'send hub init message'})

            let timeout = setTimeout( ()=>{
                this.logEvent({message:'could not init hub service', reason: 'timeout'})
                done(false)
            }, 2000)

            this.once('hub-riding-data', ()=>{
                if (timeout) {
                    clearTimeout(timeout)
                    timeout = undefined
                }
                this.isHubServiceActive = true

                this.logEvent({message:'init hub service done', paired: this.isHubServicePaired,confirmed:this.isHubPairConfirmed,subscribed:this.isHubServiceSubscribed })


                if (setSimulation) {
                    this.logEvent({message:'hub: send initial simulation data'})
                    this.setSimulationData().then( ()=>{
                        done(true)
                    })
                    .catch( () => {
                        done(true)
                    })
                }
                else {
                    done(true)
                }                
            })
            
            this.sendPlayCommand( 0x41, Buffer.from([0x08, 0x05]))
            .catch(err =>{
                if (timeout) {
                    clearTimeout(timeout)
                    timeout = undefined
                }
                done(false)
                this.logEvent({message:'could not init hub service', reason: err.message})
            })
        })

        return this.initHubServicePromise

    }

    async sendHubRequest( request:HubRequest) {
        const message =  Buffer.from(HubRequest.toBinary(request))      
        this.logEvent({mesage:'send zwift hub request',request})
        return await this.sendPlayCommand( 0x00, message)
    }

    async sendHubCommand( command:HubCommand) {
        const message =  Buffer.from(HubCommand.toBinary(command))      
        this.logEvent({mesage:'send zwift hub command',command})
        return await this.sendPlayCommand( 0x04, message)

    }

    protected onTrainerResponse(m:Buffer) {
        try {

            const data = TrainerResponse.fromBinary( m)
            // Text isn't always valid UTF-8 on the wire (hence the `bytes` wire type); decode
            // leniently here so we still get a readable string without risking a throw.
            const text = data.content?.text!==undefined ? Buffer.from(data.content.text).toString('utf-8') : undefined

            this.emit('hub-trainer-response', data)
            this.logEvent({ message:'trainer response received', unknown:data.unknown, text})
        }
        catch(err:any) {
            if (err instanceof RangeError && err.message==='premature EOF')
                throw err

            let payload = 'unknown'
            try { payload = m.toString('hex')} catch {}

            this.logEvent( {message:'Error', fn:'onTrainerResponse', error:err.message, stack:err.stack, payload})
        }
    }

    protected onRidingData(m:Buffer) {
        try {

            this.tsLastRidingData = Date.now()
            const data = HubRidingData.fromBinary( m)
            this.emit('hub-riding-data', data)

            // the trainer sends this about once a second, mostly unchanged: log only changes and a heartbeat
            const content = { power:data.power,  cadence:data.cadence, Speed:data.speedX100/100, heartrate:data.hR,  unknown1: data.unknown1, unknown2:data.unknown2}
            const key = JSON.stringify(content)
            if (key!==this.prevRidingDataKey || this.tsLastRidingDataLog===undefined || this.tsLastRidingData-this.tsLastRidingDataLog>=1000) {
                this.prevRidingDataKey = key
                this.tsLastRidingDataLog = this.tsLastRidingData
                this.logEvent({ message:'riding data received', ...content})
            }
        }
        catch(err) {
            if (err instanceof RangeError && err.message==='premature EOF')
                throw err

            let payload = 'unknown'
            try { payload = m.toString('hex')} catch {}

            this.logEvent( {message:'Error', fn:'onRidingData', error:err.message, stack:err.stack, payload, reassembled:this.lastMeasurementReassembled})
        }
    }

    protected onRideKeyPadStatus(m:Buffer) {
        try {
            const buttonMap = this.readButtonMap(m)

            // without the button field there is no state to evaluate: reading it as 0 would press every button
            if (buttonMap!==undefined)
                this.updateRideKeyStates(buttonMap)
        }
        catch(err) {
            this.logKeyPadError(m, (err as Error).message, (err as Error).stack)
        }
    }

    // a message which got cut off is not completed by a later notification, but the button state is at its start
    protected readButtonMap(m:Buffer):number|undefined {
        try {
            return RideKeyPadStatus.fromBinary(m).buttonMap
        }
        catch(err) {
            if (!(err instanceof RangeError && err.message==='premature EOF'))
                throw err

            this.logKeyPadError(m, 'message truncated', err.stack)
            return this.readLeadingButtonMap(m)
        }
    }

    // throws if even the button field is incomplete
    protected readLeadingButtonMap(m:Buffer):number|undefined {
        const reader = new BinaryReader(m)
        const [fieldNo, wireType] = reader.tag()
        return fieldNo===1 && wireType===WireType.Varint ? reader.uint32() : undefined
    }

    // logged once per connection, the controller reports its buttons several times a second
    protected logKeyPadError(m:Buffer, error:string, stack?:string) {
        if (this.isKeyPadErrorLogged)
            return
        this.isKeyPadErrorLogged = true

        // Buffer.from(): on some platforms subarray() returns a plain Uint8Array, which cannot be printed as hex
        this.logEvent({message: 'Error', fn: 'onRideKeyPadStatus', error, payload: Buffer.from(m).toString('hex'), stack})
    }

    protected updateRideKeyStates(buttonMap:number) {
        const buttonNames = new Map<number, string>([
            [0x01,'left'],
            [0x02,'up'],
            [0x04,'right'],
            [0x08,'down'],

            [0x10, 'a'],             
            [0x20, 'b'],             
            [0x40, 'y'],             
            [0x80, 'z'],             

            [0x0100, 'l-shift-up'],  
            [0x0200, 'l-shift-down'],
            [0x1000, 'r-shift-up'],  
            [0x2000, 'r-shift-down'],

            [0x0400, 'l-power-up'],
            [0x4000, 'r-power-up'],
            [0x0800, 'l-power'],
            [0x8000, 'r-power'],      
        ])

        const currentPresses = new Set<number>()
        const address = this.peripheral?.getInfo()?.address
        const name = this.peripheral?.getInfo()?.name


        // Check each button bit (0 = pressed, 1 = released)
        buttonNames.forEach((name, bit) => {
            const isPressed = (buttonMap & bit) === 0

            if (isPressed) {
                currentPresses.add(bit)
                const prevState = this.rideKeyPadStates.get(bit)
                if (!prevState || !prevState.pressed) {
                    this.rideKeyPadStates.set(bit, {pressed: true, timestamp: Date.now()})
                }
            }
        })

        // Detect releases
        this.rideKeyPadStates.forEach((state, bit) => {
            if (!currentPresses.has(bit) && state.pressed) {
                const keyName = this.getKeyName(buttonNames.get(bit))
                const duration = Date.now() - state.timestamp
                this.logEvent({message:'key pressed',key: keyName, name,address, duration, deviceType:this.deviceType})
                this.emit('key-pressed', {key: keyName, duration, deviceType: this.deviceType})
                this.rideKeyPadStates.set(bit, {pressed: false, timestamp: Date.now()})
            }
        })
    }

    protected onDeviceInformation(m:Buffer) {

        try {
            const envelope: DeviceDataEnvelope = DeviceDataEnvelope.fromBinary(m)
            const {messageType,payload} = envelope

            // e.g. an empty settings reply (message type only): nothing to decode, and the known settings must stay
            if (payload===undefined)
                return

            if (messageType<16) {
                const deviceInfo = DeviceInformationContent.fromBinary(payload)
                this.emit('hub-device-info', deviceInfo)
                this.logEvent({message:'hub device info update', deviceInfo})
                this.logControllerInfo(deviceInfo)
                this.reportSide(deviceInfo)
            }
            else if (messageType>=512 && messageType<526) {
                const si = DeviceSettings.fromBinary(payload)

                this.emit('hub-settings', si?.subContent)
                this.logEvent({message:'hub settings update', settings:si?.subContent})
                this.prevHubSettings = si?.subContent
                this.checkHubReport(si?.subContent)
            }

        // PB
        }
        catch(err) {
            let payload = 'unknown'
            try { payload = m.toString('hex')} catch {}

            this.logEvent( {message:'Error', fn:'onDeviceInformation', error:err.message, stack:err.stack, payload, reassembled:this.lastMeasurementReassembled})
        }
    }

    onClickButtonMessage(d:Buffer) {

        try {
            const address = this.peripheral?.getInfo()?.address
            const name = this.peripheral?.getInfo()?.name
            const message = Buffer.from(d)
            const messageStr = message.toString('hex')

            if (messageStr===this.prevClickMessage) { 
                return
            }

            const status:ClickKeyPadStatus = ClickKeyPadStatus.fromBinary(message)
            if (status.buttonPlus===PlayButtonStatus.OFF) {
                const prev = {...this.upState}
                this.upState = { pressed: false, timestamp: Date.now() }
                if (prev.pressed) {
                    this.logEvent({message:'key pressed',key: 'up', name,address, duration:this.upState.timestamp-prev.timestamp, deviceType:this.deviceType})
                    this.emit( 'key-pressed',{key: 'up', duration:this.upState.timestamp-prev.timestamp, deviceType:this.deviceType})
                }
            }
            else {
                this.upState = { pressed: true, timestamp: Date.now() }                            

            }

            if (status.buttonMinus===PlayButtonStatus.OFF) {
                const prev = {...this.downState}
                this.downState = { pressed: false, timestamp: Date.now() }
                if (prev.pressed) {
                    this.logEvent({message:'key pressed',key: 'down', name,address, duration:this.downState.timestamp-prev.timestamp, deviceType:this.deviceType})                    
                    this.emit( 'key-pressed',{key: 'down', duration:this.downState.timestamp-prev.timestamp, deviceType:this.deviceType})
                }

            }
            else {
                this.downState = { pressed: true, timestamp: Date.now() }                            
            }

            this.prevClickMessage = messageStr
        }
        catch(err) {
            if (err instanceof RangeError && err.message==='premature EOF')
                throw err

            this.logEvent({message:'error', fn:'onButtonMessage', error:err.message, stack:err.stack})
        }
    }

    onPingMessage(message:Buffer) {
        const idle:Idle = Idle.fromBinary(message)

        this.emit('data', { deviceType:this.deviceType, paired: this.isHubPairConfirmed, alive:true, ts:Date.now() })
    }

    onResponse(d: Buffer): boolean {

        const data = Buffer.from(d)
        this.logEvent({message:'got hub message',raw:data.toString('hex'),str:data.toString() })

        if (data?.length<1) {
            console.log('Invalid response data', data.toString('hex'))
            return false
        }
        const type = data.readUInt8(0)
        const message = data.subarray(1)

        if (type===0x3c) {
            this.onDeviceInformation(message)
        }
        else {
            const len = data.length

            if (data.subarray(0, 6).toString()==='RideOn')
                this.requestControllerInfo()

            if (len==6 && data.toString()==='RideOn') {
                this.encrypted = false
                this.isHubPairConfirmed = true
                this.emitter.emit('paired')
                try {
                    this.emit('data', { deviceType:this.deviceType, paired:true, ts:Date.now() })
                } catch (err) {
                    
                    this.logEvent({message:'error', fn:'onPairResponse', error:err.message, stack:err.stack})
                }

            }
            

            else if (len > 8 && Buffer.from(data.subarray(0, 6)).toString() === 'RideOn') {
                const message = Buffer.from(data.subarray(6,2)).toString('hex')
                if (message==='0900') {
                    this.encrypted = true
                    this.isHubPairConfirmed = true
                    this.deviceKey = data.subarray(8)
                    this.emitter.emit('paired')
                    try {
                        this.emit('data', { deviceType:this.deviceType, paired:true, ts:Date.now() })
                    } catch (err) {
                        this.logEvent({message:'error', fn:'onPairResponse', error:err.message, stack:err.stack})
                    }
                }
                else {
                    this.logEvent({message: 'Pairing failed! ', reason:'unknown message', raw:message})
                }
                
            }
            else if (Buffer.from(data.subarray(0, 6)).toString() === 'RideOn'){
                this.encrypted = false
                this.isHubPairConfirmed = true
                this.emitter.emit('paired')
                try {
                    this.emit('data', { deviceType:this.deviceType, paired:true, ts:Date.now() })
                } catch (err) {
                    
                    this.logEvent({message:'error', fn:'onPairResponse', error:err.message, stack:err.stack})
                }

            }

            return true

        }


    }

    // A half which is connected before it has been asked for its side reports it here. A side of undefined means that
    // the controller has reported a type which is not one of a half
    protected reportSide(info:DeviceInformationContent):void {
        if (this.isFM || getTypeFromDeviceInfo(info)===undefined)
            return

        const {name,address,id} = this.peripheral?.getInfo()??{}
        if (isZwiftTwinModel(name))
            this.emit('twin-side', {address, id, side:getSideFromDeviceInfo(info)})
    }

    // Controllers report their device type (and serial number, which starts with it) on request. That tells the side
    // of a controller with two halves, also where no manufacturer data is available. Only logged for now
    protected requestControllerInfo():void {
        if (this.isFM || this.isControllerInfoRequested)
            return
        this.isControllerInfoRequested = true

        this.sendHubRequest({dataId:0})
            .catch( err => this.logEvent({message:'warning', fn:'requestControllerInfo', error:err.message}))
    }

    /**
     * Checks if the controller still answers: asks for its device information, which every half reports on request.
     * Does not touch the subscriptions of the buttons
     *
     * @param timeout how long the answer is waited for (ms)
     */
    async probe(timeout:number = 5000):Promise<boolean> {
        if (this.isFM || !this.isConnected() || !this.canSendHubCommand('probe'))
            return false

        let onInfo:()=>void
        let timer:ReturnType<typeof setTimeout>
        const answered = new Promise<boolean>( done => {
            onInfo = ()=>done(true)
            this.once('hub-device-info', onInfo)
            timer = setTimeout( ()=>done(false), timeout)
        })

        try {
            await this.sendHubRequest({dataId:0})
            return await answered
        }
        catch {
            return false
        }
        finally {
            clearTimeout(timer)
            this.off('hub-device-info', onInfo)
        }
    }

    protected logControllerInfo(info:DeviceInformationContent):void {
        if (this.isFM)
            return

        const {name,address} = this.peripheral?.getInfo()??{}
        const {serialNumber, unknown10, hardwareVersion} = info
        const serialPrefix = serialNumber?.includes('-') ? serialNumber.split('-')[0] : undefined

        this.logEvent({message:'controller info', name, address, reportedType:unknown10, serialPrefix,
            hwVersion:hardwareVersion, manufacturerData:this.getManufacturerData()})
    }

    async read(characteristic: string, ignoreErrors: boolean=false): Promise<Buffer | null> {
        try {
            return await super.read(characteristic)
        } catch (error) {
            if (!ignoreErrors)
                throw error
            return null
        }
    }

    async pair() : Promise<boolean> {

        if (this.isHubServicePaired)
            return true

        if (this.pairPromise!==undefined) {
            const paired = await this.pairPromise
            this.pairPromise = undefined
            if (paired)
                return true
        }

        let manufacturerData:string
        try {
           
            if (this.isFM) {
                this.deviceType = 'hub'
                this.encrypted = false
            }
            else if (this.peripheral?.getManufacturerData) {
                manufacturerData = this.getManufacturerData()

                this.setDeviceTypeFromManufacturerData(manufacturerData)
                
            }
            

            if ( !this.deviceType && !this.encryptedSupported()) {
                this.deviceType = 'click'
                this.encrypted = false
            }

            // fallback to 'click if we could not identify a device yet
            this.deviceType = this.deviceType ?? 'click'


            this.logEvent({message:'Play protocol pairing info', deviceType:this.deviceType, encrypted:this.encrypted, manufacturerData:this.getManufacturerData()})

            let message;

            if (this.isFM) {
                message = Buffer.concat( [ Buffer.from('RideOn'), Buffer.from( [0x02, 0x01]) ] ) 
            }
            else if (this.isClickV2()) {
                // Click v2 expects the 8 byte start command (same as BikeControl)
                message = Buffer.concat( [ Buffer.from('RideOn'), Buffer.from( [0x02, 0x03]) ] )
            }
            else if (this.encrypted) {
                const { publicKey, privateKey } = this.createKeyPair()

                this.privateKey = this.privateKey ?? Buffer.from(privateKey)
                this.publicKey = this.publicKey ?? Buffer.from(publicKey)

                message = Buffer.concat( [ Buffer.from('RideOn'), Buffer.from( [0x02, 0x03]), this.publicKey ] )
               
            }
            else {
                message = Buffer.from('RideOn') 
            }

            this.logEvent({message:`send rideOn` })
            await this.write( fullUUID('00000003-19ca-4651-86e5-fa29dcdd09d1'), 
                         message, 
                         {withoutResponse:true} )
            this.isHubServicePaired = true

            this.logEvent({message: 'pairing done', deviceType:this.deviceType, encrypted:this.encrypted, manufacturerData:this.getManufacturerData()})
            return true
        } catch (err) {

            this.logEvent({message:'error', fn:'pair', error:err.message, stack:err.stack})
            this.isHubServicePaired = false
            return false
        }
    }

    reset(): void {
        // 
    }

    protected setDeviceTypeFromManufacturerData(manufacturerData:string|undefined) {
        if (!manufacturerData?.startsWith('4a09'))
            return

        const deviceType = ZWIFT_DEVICE_TYPES[Number('0x'+manufacturerData.substring(4,6))]
        if (!deviceType)
            return

        this.deviceType = deviceType
        if (deviceType==='click')
            this.encrypted = false
    }

    // Click v2 uses the Ride keypad format, but its +/- buttons should behave like the Click v1 +/-
    // (right "+" reports r-shift-up, left "-" reports l-shift-up)
    protected getKeyName(rideKeyName:string):string {
        this.getDeviceType() // resolves the type from the manufacturer data, in case a key arrives first
        if (!this.isClickV2() && !this.isUnidentifiedClickV2())
            return rideKeyName
        if (rideKeyName==='r-shift-up') return 'up'
        if (rideKeyName==='l-shift-up') return 'down'
        return rideKeyName
    }

    protected isClickV2():boolean {
        return this.deviceType==='click-v2-left' || this.deviceType==='click-v2-right'
    }

    // Some platforms (older desktop apps) do not provide manufacturer data, so a Click v2 is taken for a Click v1.
    // Only to be used for Ride keypad messages: a "Zwift Click" which sends those is a v2, a v1 uses its own message.
    // Deliberately not part of isClickV2(), which also selects the start command used for pairing
    protected isUnidentifiedClickV2():boolean {
        const {name,address} = this.peripheral?.getInfo()??{}
        if (name!=='Zwift Click' || this.getManufacturerData())
            return false

        if (!this.isClickV2FallbackLogged) {
            this.isClickV2FallbackLogged = true
            this.logEvent({message:'Zwift Click v2 assumed, no manufacturer data', name, address})
        }
        return true
    }

    getManufacturerData() : string {
        const data = this.peripheral?.getManufacturerData?.()

        if (typeof data === 'string')
            return data

        if (Buffer.isBuffer(data)){
            return data.toString('hex')
        }
        return undefined
    }

    protected getCrypto():ICryptoBinding {
        let crypto =  BindingsFactory.getInstance()?.getBinding()?.crypto
        if (!crypto) 
            crypto = require('node:crypto')
        return crypto as ICryptoBinding
    }


    protected encryptedSupported():boolean {
        // TODO implement with crypto feature
        const crypto = this.getCrypto() as any
        return crypto?.generateKeyPairSync!==undefined && typeof (crypto?.generateKeyPairSync)==='function'
    }

    protected createKeyPair():any {
        // TODO implement with crypto feature

        const crypto = this.getCrypto()
        return crypto.generateKeyPairSync('ec', {
                            namedCurve: 'prime256v1',
                            publicKeyEncoding: { type: 'spki', format: 'der' },
                            privateKeyEncoding: { type: 'pkcs8', format: 'der' }
                        });
    }




    // This sensor does not own the shared peripheral's lifecycle, so it is not notified when the
    // peripheral reconnects. The owner calls this so the next setSimulationData()/setGearRatio()
    // re-runs initHubService() instead of trusting pairing state from before the reconnect.
    resetHubState() {
        this.setInitialState()
    }

    protected setInitialState() {
        this.isHubPairConfirmed = false
        this.encrypted = false
        this.deviceKey = null

        this.isHubServicePaired = false
        this.isHubServiceSubscribed = false
        this.isHubServiceActive = false
        delete this.initHubServicePromise
        delete this.prevHubSettings
        this.hubWeightsSent = false
        this.rideKeyPadStates = new Map()
        this.isClickV2FallbackLogged = false
        this.isControllerInfoRequested = false
        this.isKeyPadErrorLogged = false
        this.clearPendingMeasurement()

    }


    

}
