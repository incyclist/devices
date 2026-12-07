import {EventLogger} from 'gd-eventlog';
import { BleDeviceData } from '../../base/types.js';
import { LegacyProfile } from '../../../antv2/types.js';
import BleAdapter from '../../base/adapter.js';
import { BleZwiftPlaySensor } from './sensor.js';
import { DeviceProperties, IAdapter, IncyclistAdapterData, IncyclistCapability } from '../../../types/index.js';
import { BleDeviceSettings, BleTwinConnectionState, BleTwinHalf, BleTwinHalfState, BleTwinSide, IBleInterface, IBlePeripheral } from '../../types.js';
import { runWithTimeout, sleep } from '../../../utils/utils.js';
import { BleAdapterFactory } from '../../factories/adapter-factory.js';
import { getAddresses } from './twin.js';

// how long the left half gets to show up, once only the right one was found
const LEFT_PREFERENCE_TIMEOUT = 5000
// how long the second half of a controller is waited for, once the first one is connected
const OTHER_HALF_TIMEOUT = 10000
// both halves can report the same button press, one shortly after the other
const KEY_COPY_WINDOW = 500
// how long connecting the second half of a controller may take
const HALF_CONNECT_TIMEOUT = 20000
// how often a missing half is tried again, at most
const HALF_RETRY_INTERVAL = 30000
// a half which has sent heartbeats and then stays silent for this long is considered lost
const HALF_SILENCE_TIMEOUT = 30000
// a half without a sign of life for this long is asked for its device information. The right half of a Click v2 never
// sends a heartbeat and a button only when it is pressed
const HALF_PROBE_INTERVAL = 60000
// how often is checked which halves need to be asked
const HALF_PROBE_CHECK_INTERVAL = 30000
// a half is considered lost once it has not answered this many requests in a row
const HALF_PROBE_FAILURES = 2

type ReportedKey = { key:string, sensor:BleZwiftPlaySensor, timestamp:number }

const SIDES:BleTwinSide[] = ['left','right']


export class ZwiftPlayAdapter extends BleAdapter<BleDeviceData,BleZwiftPlaySensor>{  
    protected static INCYCLIST_PROFILE_NAME:LegacyProfile = 'Controller'
    protected static CAPABILITIES:IncyclistCapability[] = [ IncyclistCapability.AppControl ]

    // the sensor of the second half of a controller, in addition to the one in `device`
    protected partner?:BleZwiftPlaySensor
    protected partnerPromise?:Promise<void>
    protected partnerWait?:BleDeviceSettings
    protected partnerGeneration = 0
    protected releasing?:Promise<void>
    protected keyHandlers = new WeakMap<BleZwiftPlaySensor,(event:any)=>void>()
    protected messageHandlers = new WeakMap<BleZwiftPlaySensor,(data?:any)=>void>()
    protected sideHandlers = new WeakMap<BleZwiftPlaySensor,(event:any)=>void>()
    // only halves which are known to send heartbeats are in here
    protected lastHeartbeats = new WeakMap<BleZwiftPlaySensor,number>()
    protected lastSigns = new WeakMap<BleZwiftPlaySensor,number>()
    protected probeFailures = new WeakMap<BleZwiftPlaySensor,number>()
    protected probeTimer?:ReturnType<typeof setInterval>
    // the address which might belong to the other half, valid for this session only
    protected partnerHint?:BleTwinHalf
    protected lastHalfAttempt = 0
    protected halfAttempts = 0
    protected halfFailure?:string
    // keys reported by one half, for which the copy of the other half has not arrived
    protected reportedKeys:ReportedKey[] = []
    protected lastTwinState?:string
    protected onHalfDisconnected = ()=> { this.updateTwinState() }

    constructor( settings:BleDeviceSettings, props?:DeviceProperties) {
        super(settings,props);

        this.logger = new EventLogger('ZwiftPlay')

        this.device = new BleZwiftPlaySensor( this.getPeripheral() , {logger: this.logger})
        this.capabilities = ZwiftPlayAdapter.CAPABILITIES       
    }

    protected async checkCapabilities():Promise<void> {
        return ;
    }


    /**
     * Sets the address which might be the other half of this controller, where the settings only know one of them. It is
     * connected like a second half, but it does not become a part of the identity of the device and is not saved.
     * A controller which is started already has to be told with usePreferredHalf()
     *
     * @param half the possible other half, undefined to remove the hint
     */
    setPartnerHint(half?:BleTwinHalf):void {
        this.partnerHint = half ? {...half} : undefined
    }

    /**
     * Releases all connections, for a controller which is not used any more
     */
    async release():Promise<void> {
        this.stopProbing()
        await Promise.all([ this.releaseOtherHalf(), this.releaseSensor(this.device) ])
    }

    async startSensor():Promise<boolean> {    
        return await this.startControllerSensor( async ()=>{
            if (this.isForeign(this.getSensorAddress()))
                this.updateSensor(this.getPeripheral())
            // which of the two halves is the best one to connect to first can differ from start to start
            if (this.hasTwoCandidates() && !this.isConnected())
                await this.waitForPeripheral()
            this.listenForSide(this.device)
            const connected = await super.startSensor()
            // the second half is optional, the start does not wait for it
            if (connected) {
                void this.connectOtherHalf()
                this.startProbing()
            }
            this.updateTwinState()
            return connected
        })
    }

    /**
     * Waits for a half of the controller: the left one, as it delivers the buttons of both, otherwise the other one
     */
    async waitForPeripheral() {
        if (!this.hasTwoCandidates())
            return super.waitForPeripheral()

        const [preferred, other] = this.getHalfCandidates()
        const ble = this.getBle()
        this.logEvent({message:'waiting for sensor ...',device:this.getName(),interface:this.getInterface(), address: preferred.address})

        // the order matters: the first wait owns a scan which it may have to start
        const first = ble.waitForPeripheral(this.getHalfSettings(preferred))
        const second = ble.waitForPeripheral(this.getHalfSettings(other))
            .then( async peripheral => { 
                await sleep(this.getLeftPreferenceTimeout())
                return peripheral 
            })

        try {
            const peripheral = await Promise.any([first,second])
            this.updateSensor(peripheral)
        }
        catch(err:any) {
            throw err.errors?.[0] ?? err
        }
        finally {
            this.cancelPeripheralWait(ble)
        }
    }

    /**
     * Connects the second half of the controller, if it has been found meanwhile. To be called also when the halves
     * which belong to the controller have changed
     */
    async usePreferredHalf():Promise<void> {
        // a start which is in progress connects the second half itself
        if (!this.isStarted() || this.isStarting())
            return

        if (this.isForeign(this.getSensorAddress()))
            await this.restart()
        else
            await this.connectOtherHalf()
    }

    // Both halves are connected and report their buttons. Which of the two delivers a button depends on the state of
    // the controller: the left half usually passes on those of the right one, but not always
    protected connectOtherHalf():Promise<void> {
        if (!this.partnerPromise) {
            const promise:Promise<void> = this.addOtherHalf()
                .catch( err=> { this.logEvent({message:'error', fn:'connectOtherHalf', error:err.message, stack:err.stack}) })
                .finally( ()=> { 
                    if (this.partnerPromise===promise)
                        this.partnerPromise = undefined 
                    this.updateTwinState()
                })
            this.partnerPromise = promise
            this.updateTwinState()
        }
        return this.partnerPromise
    }

    protected async addOtherHalf():Promise<void> {
        const current = this.getSensorAddress()
        if (!current)
            return

        const other = this.hasTwoCandidates() ? this.getHalfCandidates().find( h => h.address!==current) : undefined
        if (this.keepPartner(other) || !other)
            return

        this.lastHalfAttempt = Date.now()
        this.halfAttempts++

        const generation = this.partnerGeneration
        // a release of the same half which is still in progress would close the new link
        await this.releasing
        if (generation!==this.partnerGeneration)
            return

        const peripheral = await this.waitForOtherHalf(this.getHalfSettings(other))
        if (generation!==this.partnerGeneration)
            return
        if (!peripheral)
            return this.logMissingHalf(other, 'not found')
        // two connections to one device would break each other
        if (this.isUsedElsewhere(other.address))
            return this.logMissingHalf(other, 'in use')

        await this.openOtherHalf(peripheral, other, generation)
    }

    // true if the second half which is held already is the right one and still usable, otherwise it is released
    protected keepPartner(other?:BleTwinHalf):boolean {
        if (!this.partner)
            return false

        if (this.getAddressOf(this.partner)===other?.address && !this.isLost(this.partner)) {
            this.listenTo(this.partner)
            return true
        }
        void this.releaseSensor(this.partner)
        this.partner = undefined
        return false
    }

    protected async openOtherHalf(peripheral:IBlePeripheral, half:BleTwinHalf, generation:number):Promise<void> {
        const sensor = new BleZwiftPlaySensor( peripheral, {logger:this.logger})
        this.listenForSide(sensor)

        let connected = false
        let reason = 'connection failed'
        try {
            connected = await runWithTimeout( this.connectSensor(sensor), this.getHalfConnectTimeout())
        }
        catch(err:any) {
            reason = err.message
        }
        // not usable: failed, released meanwhile, or it has become the first half
        const obsolete = generation!==this.partnerGeneration || peripheral.getInfo().address===this.getSensorAddress()
        if (!connected || obsolete) {
            await this.releaseSensor(sensor)
            if (!obsolete)
                this.logMissingHalf(half, reason)
            return
        }

        this.partner = sensor
        this.listenTo(sensor)
        await sensor.pair()
        this.logEvent({message:'controller half connected', device:this.getName(), interface:this.getInterface(), 
            address:half.address, attempt:this.halfAttempts})
        this.halfAttempts = 0
        this.halfFailure = undefined
    }

    protected async connectSensor(sensor:BleZwiftPlaySensor):Promise<boolean> {
        return await sensor.startSensor() && await sensor.subscribe()
    }

    // only changes are logged, a half which is switched off would fill the log otherwise
    protected logMissingHalf(half:BleTwinHalf, reason:string):void {
        if (reason===this.halfFailure)
            return
        this.halfFailure = reason
        this.logEvent({message:'controller half not connected', device:this.getName(), interface:this.getInterface(), 
            address:half.address, reason, attempt:this.halfAttempts})
    }

    protected async waitForOtherHalf(settings:BleDeviceSettings):Promise<IBlePeripheral|undefined> {
        const ble = this.getBle()
        const generation = this.partnerGeneration
        this.partnerWait = settings

        let timeout:ReturnType<typeof setTimeout>
        try {
            return await Promise.race([
                ble.waitForPeripheral(settings),
                new Promise<undefined>( done => { timeout = setTimeout( ()=>done(undefined), this.getOtherHalfTimeout()) })
            ])
        }
        catch {
            return undefined
        }
        finally {
            clearTimeout(timeout)
            // after a release the wait has been cancelled already and a new one may be pending
            if (generation===this.partnerGeneration) {
                this.partnerWait = undefined
                ble.cancelWait?.(settings)
            }
        }
    }

    // Every message of a half, the heartbeat included, is an opportunity to look after the other one
    protected onHalfMessage(sensor:BleZwiftPlaySensor, data?:any):void {
        if (data?.alive) {
            this.lastHeartbeats.set(sensor, Date.now())
            this.markAlive(sensor)
        }
        this.updateTwinState()
        this.lookAfterHalves(sensor)
    }

    protected lookAfterHalves(sensor:BleZwiftPlaySensor):void {
        if (!this.isStarted() || this.isStarting() || this.partnerPromise!==undefined || !this.hasTwoCandidates())
            return
        if (Date.now()-this.lastHalfAttempt < HALF_RETRY_INTERVAL)
            return

        if (sensor===this.partner && this.isLost(this.device))
            this.replaceFirstHalf()
        else if (sensor===this.device && this.isLost(this.partner))
            void this.connectOtherHalf()
    }

    protected markAlive(sensor:BleZwiftPlaySensor):void {
        this.lastSigns.set(sensor, Date.now())
        this.probeFailures.delete(sensor)
    }

    /**
     * A half is lost if it is not connected. Which other sign tells that it is lost depends on what the half is known to
     * send: a half which sends heartbeats is lost when they stop. A half which has never sent one (the right half of a
     * Click v2) is idle most of the time, so its silence says nothing: it is lost when it does not answer requests
     */
    protected isLost(sensor?:BleZwiftPlaySensor):boolean {
        if (!sensor)
            return true
        if (sensor.isReconnectBusy())
            return false
        if (!sensor.isConnected())
            return true

        const heartbeat = this.lastHeartbeats.get(sensor)
        if (heartbeat!==undefined)
            return Date.now()-Math.max(heartbeat, this.lastSigns.get(sensor)??0) >= HALF_SILENCE_TIMEOUT

        return (this.probeFailures.get(sensor)??0) >= HALF_PROBE_FAILURES
    }

    protected startProbing():void {
        if (this.probeTimer)
            return
        this.probeTimer = setInterval( ()=>{ void this.probeHalves() }, HALF_PROBE_CHECK_INTERVAL)
        this.probeTimer.unref?.()
    }

    protected stopProbing():void {
        if (this.probeTimer)
            clearInterval(this.probeTimer)
        this.probeTimer = undefined
    }

    protected async probeHalves():Promise<void> {
        try {
            if (!this.isStarted() || this.isStarting() || this.partnerPromise!==undefined)
                return

            const halves = [this.device, this.partner].filter( s => !!s )
            await Promise.all( halves.map( s => this.probeHalf(s) ) )

            if (!this.isLost(this.device))
                this.lookAfterHalves(this.device)
            else if (!this.isLost(this.partner))
                this.lookAfterHalves(this.partner)
        }
        catch(err:any) {
            this.logEvent({message:'error', fn:'probeHalves', error:err.message, stack:err.stack})
        }
    }

    protected async probeHalf(sensor:BleZwiftPlaySensor):Promise<void> {
        if (this.lastHeartbeats.has(sensor) || !sensor.isConnected() || sensor.isReconnectBusy())
            return
        if (Date.now()-(this.lastSigns.get(sensor)??0) < HALF_PROBE_INTERVAL)
            return

        if (await sensor.probe()) {
            this.markAlive(sensor)
            return
        }

        const failures = (this.probeFailures.get(sensor)??0)+1
        this.probeFailures.set(sensor, failures)
        this.logEvent({message:'controller half does not answer', device:this.getName(), interface:this.getInterface(),
            address:this.getAddressOf(sensor), failures})
    }

    // The first half is lost while the second one is alive: that one takes over, the lost one is connected again
    protected replaceFirstHalf():void {
        this.logEvent({message:'controller half lost', device:this.getName(), interface:this.getInterface(), address:this.getSensorAddress()})
        this.device.off('data',this.onDeviceDataHandler)
        this.device.off('disconnected', this.onDeviceDisconnectHandler)
        this.updateSensor(this.partner.getPeripheral())
        this.device.on('disconnected', this.onDeviceDisconnectHandler)
        this.listenTo(this.device)
        void this.connectOtherHalf()
    }

    // true, if another controller holds a connection to this address
    protected isUsedElsewhere(address:string):boolean {
        const adapters:unknown[] = BleAdapterFactory.getInstance(this.getInterface()).getAllInstances()
        return adapters.some( a => a!==this && a instanceof ZwiftPlayAdapter && a.isUsing(address))
    }

    protected isUsing(address:string):boolean {
        return [this.device, this.partner].some( s => s?.isConnected() && this.getAddressOf(s)===address)
    }

    protected async releaseOtherHalf():Promise<void> {
        this.partnerGeneration++
        this.partnerPromise = undefined

        if (this.partnerWait) {
            this.getBle().cancelWait?.(this.partnerWait)
            this.partnerWait = undefined
        }

        const partner = this.partner
        this.partner = undefined
        await this.releaseSensor(partner)
        this.updateTwinState()
    }

    async restart(pause?:number):Promise<boolean> {
        if (!this.getSensor()?.isReconnectBusy())
            await this.releaseOtherHalf()
        return super.restart(pause)
    }

    protected async onDisconnectDone() {
        this.stopProbing()
        await Promise.all([ super.onDisconnectDone(), this.releaseOtherHalf() ])
    }

    protected getOtherHalfTimeout():number {
        return OTHER_HALF_TIMEOUT
    }

    protected getLeftPreferenceTimeout():number {
        return LEFT_PREFERENCE_TIMEOUT
    }

    protected getHalfConnectTimeout():number {
        return HALF_CONNECT_TIMEOUT
    }

    protected cancelPeripheralWait(ble:IBleInterface<any>):void {
        if (!this.hasTwoCandidates())
            return super.cancelPeripheralWait(ble)

        this.getHalfCandidates().forEach( half => ble.cancelWait?.(this.getHalfSettings(half)))
    }

    // the address of a controller with two halves identifies the device, it does not follow the connected half
    protected updateSettings(peripheral: IBlePeripheral): void {
        if (!this.hasTwoCandidates())
            super.updateSettings(peripheral)
    }

    // the addresses which can be connected, the preferred one first
    protected getHalfCandidates():BleTwinHalf[] {
        const {halves, side, address, id} = this.getSettings()
        if (halves?.left && halves?.right)
            return [halves.left, halves.right]

        const own = {address, id}
        const hint = this.partnerHint
        if (!hint || hint.address===address)
            return [own]
        return side==='right' ? [hint, own] : [own, hint]
    }

    protected hasTwoCandidates():boolean {
        return this.getHalfCandidates().length===2
    }

    // true for an address which (no longer) belongs to this controller
    protected isForeign(address?:string):boolean {
        const known = this.getHalfCandidates().map( h => h.address)
        return !!address && known.every( a => !!a) && !known.includes(address)
    }

    protected hasBothHalves():boolean {
        const {halves} = this.getSettings()
        return !!(halves?.left && halves?.right)
    }

    protected getHalfSettings(half:BleTwinHalf):BleDeviceSettings {
        const settings = {...this.getSettings(), address:half.address, id:half.id}
        delete settings.halves
        delete settings.side
        return settings
    }

    protected isVisible(half:BleTwinHalf):boolean {
        return !!this.getBle()?.createPeripheralFromSettings(this.getHalfSettings(half))
    }

    isEqual(settings: BleDeviceSettings): boolean {
        const own = this.getSettings()
        if (own.halves || settings.halves)
            return own.interface===settings.interface && own.protocol===settings.protocol && own.name===settings.name &&
                getAddresses(own).some( a=> getAddresses(settings).includes(a))

        const equal =  super.isEqual( settings) && 
            settings.address == (this.settings as BleDeviceSettings).address       

        return equal
    }
    

    isSame(adapter:IAdapter):boolean {
        if (!(adapter instanceof ZwiftPlayAdapter))
            return false;        
        
        if (!this.isEqual(adapter.settings as BleDeviceSettings))
            return false
        // an entry with both halves is the same device as any entry which shares one of its addresses, whatever name that has
        return this.hasBothHalves() || this.getUniqueName()===adapter.getUniqueName()
    }

    // There must only ever be one sensor per half: each additional one reports every button of the half again
    updateSensor(peripheral:IBlePeripheral) {
        const address = peripheral?.getInfo?.()?.address
        if (address && address===this.getSensorAddress())
            return

        const previous = this.device
        if (address && address===this.getAddressOf(this.partner)) {
            this.ignore(this.partner)
            this.device = this.partner
            this.partner = undefined
        }
        else {
            this.device = new BleZwiftPlaySensor( peripheral, {logger:this.logger})
        }
        this.listenForSide(this.device)
        void this.releaseSensor(previous)
    }

    protected getSensorAddress():string|undefined {
        return this.getAddressOf(this.device)
    }

    protected getAddressOf(sensor?:BleZwiftPlaySensor):string|undefined {
        return sensor?.getPeripheral()?.getInfo?.()?.address
    }

    protected releaseSensor(sensor?:BleZwiftPlaySensor):Promise<void> {
        if (!sensor)
            return Promise.resolve()

        this.ignore(sensor)
        sensor.off('disconnected', this.onDeviceDisconnectHandler)

        const released = sensor.stopSensor()
            .then( ()=>{} )
            .catch( err=> { this.logEvent({message:'error', fn:'releaseSensor', error:err.message}) })
        this.releasing = Promise.all([this.releasing, released]).then( ()=>{} )
        return released
    }

    protected listenTo(sensor:BleZwiftPlaySensor):void {
        sensor.off('data', this.onDeviceDataHandler)
        sensor.on('data', this.onDeviceDataHandler)
        this.listenForKeys(sensor)
    }

    protected ignore(sensor:BleZwiftPlaySensor):void {
        sensor.off('data', this.onDeviceDataHandler)
        sensor.off('disconnected', this.onHalfDisconnected)
        const handler = this.keyHandlers.get(sensor)
        if (handler)
            sensor.off('key-pressed', handler)
        const messageHandler = this.messageHandlers.get(sensor)
        if (messageHandler)
            sensor.off('data', messageHandler)
    }

    protected listenForSide(sensor?:BleZwiftPlaySensor):void {
        if (!sensor)
            return
        const previous = this.sideHandlers.get(sensor)
        if (previous)
            sensor.off('twin-side', previous)

        const handler = ({address,id,side}) => {
            this.emit('twin-side', {...this.getHalfSettings({address,id}), side})
        }
        this.sideHandlers.set(sensor, handler)
        sensor.on('twin-side', handler)
    }

    protected listenForMessages(sensor:BleZwiftPlaySensor):void {
        const previous = this.messageHandlers.get(sensor)
        if (previous)
            sensor.off('data', previous)

        const handler = (data?:any) => { this.onHalfMessage(sensor, data) }
        this.messageHandlers.set(sensor, handler)
        sensor.on('data', handler)

        sensor.off('disconnected', this.onHalfDisconnected)
        sensor.on('disconnected', this.onHalfDisconnected)
    }

    protected forwardKeyPressed():void {
        this.listenForKeys(this.getSensor())
    }

    protected listenForKeys(sensor:BleZwiftPlaySensor):void {
        const previous = this.keyHandlers.get(sensor)
        if (previous)
            sensor.off('key-pressed', previous)

        const handler = (event:any) => {
            this.markAlive(sensor)
            if (!this.isCopyOfOtherHalf(sensor, event.key))
                this.onKeyPressed(event)
        }
        this.keyHandlers.set(sensor, handler)
        sensor.on('key-pressed', handler)
        this.listenForMessages(sensor)
    }

    // A press which both halves report is only forwarded once. Repeated presses reported by one half all count
    protected isCopyOfOtherHalf(sensor:BleZwiftPlaySensor, key:string):boolean {
        const now = Date.now()
        this.reportedKeys = this.reportedKeys.filter( k => now-k.timestamp < KEY_COPY_WINDOW)

        const original = this.reportedKeys.findIndex( k => k.key===key && k.sensor!==sensor)
        if (original>=0) {
            this.reportedKeys.splice(original,1)
            return true
        }

        this.reportedKeys.push({key, sensor, timestamp:now})
        return false
    }
   
    getProfile():LegacyProfile {
        return ZwiftPlayAdapter.INCYCLIST_PROFILE_NAME
    }

    getUniqueName(): string {

        return this.getName()
    }


    getName(): string {
        
        const settings:BleDeviceSettings = this.settings as BleDeviceSettings
        const name = settings.name
        const id = (settings.id ?? settings.address ?? '').replace(/[:\-.]/g, '')
        const addressHash = id.length > 4 ? id.slice(-4).toUpperCase() : id.toUpperCase() 
        return `${name} ${addressHash}`
    }

    /**
     * The connection state of each half, for a controller of which the side of at least one half is known.
     * Changes are announced with the event 'twin-state'
     *
     * @returns undefined for a controller which does not consist of two halves
     */
    getTwinState():BleTwinConnectionState|undefined {
        const {side, halves} = this.getSettings()
        if (!halves && !side)
            return undefined

        return { halves: this.getHalfCandidates().map( half => ({
            side: this.getSideOfHalf(half),
            address: half.address,
            state: this.getHalfState(half)
        })) }
    }

    protected getSideOfHalf(half:BleTwinHalf):BleTwinSide|undefined {
        const {side, halves, address} = this.getSettings()
        if (halves)
            return SIDES.find( s => halves[s]?.address===half.address)
        if (half.address===address)
            return side
        // the hint is the other half of a controller of which one half is known
        return side ? SIDES.find( s => s!==side) : undefined
    }

    protected getHalfState(half:BleTwinHalf):BleTwinHalfState {
        const sensor = [this.device, this.partner].find( s => !!s && this.getAddressOf(s)===half.address)

        if (sensor?.isReconnectBusy())
            return 'connecting'
        if (sensor?.isConnected())
            return this.isLost(sensor) ? 'connecting' : 'connected'
        if (this.isConnecting(half))
            return 'connecting'
        return this.isVisible(half) ? 'found' : 'not-found'
    }

    // the half which is started with the adapter, or the second one while it is being connected
    protected isConnecting(half:BleTwinHalf):boolean {
        if (half.address===this.getSensorAddress())
            return this.isStarting()
        return this.partnerPromise!==undefined
    }

    // announces the connection state of the halves, if it has changed
    protected updateTwinState():void {
        const state = this.getTwinState()
        const json = JSON.stringify(state)
        if (json===this.lastTwinState)
            return
        this.lastTwinState = json
        this.emit('twin-state', state)
    }



    getDisplayName() {
        return this.getName()        
    }

    mapData(deviceData:BleDeviceData): IncyclistAdapterData{        
        return {} // nothing requires mapping
    }

    // the sensors is only sending data if a button is pressed. The start should not wait for this to happen
    protected shouldWaitForData(): boolean {
        return false;
    }

}

