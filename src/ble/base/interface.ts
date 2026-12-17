import { EventEmitter }from "node:events";
import { DeviceSettings, InterfaceProps } from "../../types/index.js";
import { EventLogger } from "gd-eventlog";
import { BleBinding,  BleDeviceSettings,  BleInterfaceState,  BlePeripheralAnnouncement, BleRawPeripheral, BleScanProps,  BleTwinSide, IBlePeripheral  } from "../types.js";
import { IBleInterface } from '../../ble/types.js';
import { InteruptableTask, TaskState } from "../../utils/task.js";
import { BlePeripheral } from "./peripheral.js";
import { beautifyUUID, getPeripheralInfo, matches, parseUUID } from "../utils.js";
import { InterfaceFactory } from "./types.js";
import { BleAdapterFactory } from "../factories/index.js";
import { TBleSensor } from "./sensor.js";
import { BleZwiftPlaySensor } from "../zwift/play/sensor.js";
import { CSP } from "../consts.js";
import { BKOOL_SERVICE, isBkoolDeviceName } from "../bkool/consts.js";
import { ZWIFT_FC82_UUID } from "../fm/consts.js";
import { useFeatureToggle } from "../../features/index.js";
import { getSideFromManufacturerData, getSideOfAddress, isZwiftTwinModel } from "../zwift/play/twin.js";
import { sleep } from "../../utils/utils.js";

const BLE_EXPIRATION_TIMEOUT = 10*1000*60 // 10min
const DEFAULT_PAUSE_REASON = 'app-background'
// how long a twin controller gets to report its side before it is listed without one
const TWIN_SIDE_TIMEOUT = 8000
// when a controller which has not reported its side is asked once more
const TWIN_SIDE_REPEAT_DELAY = 30000

// how long waitForPeripheral() scans on its own while the background scan is paused
const TEMPORARY_SCAN_TIMEOUT = 30*1000
const BLE_DEFAULT_CONNECT_TIMEOUT = 30*1000; // 30s

let instanceCount = 0


interface Announcement {
    service: BlePeripheralAnnouncement
    ts: number
}

type TStateChangeHandler = (state:BleInterfaceState)=>void
/**
 * Direct Connect Interface class.
 * 
 * This class provides an interface to detect devices in Direct Connect protocol.
 *
 * @class
 * @public 
 * 
 */

export class BleInterface   extends EventEmitter implements IBleInterface<BlePeripheralAnnouncement> { 

    protected static _instance:BleInterface
     /**
     * The name of the interface.
     */
    static readonly INTERFACE_NAME:string = 'ble'

    protected logger: EventLogger
    protected props: InterfaceProps
    protected logEnabled: boolean
    protected binding: BleBinding
    protected debug: boolean
    protected logDisabled: boolean
    protected internalEvents: EventEmitter
    protected services: Announcement[] = []
    protected pendingWaits: Array<{address?:string, name?:string, cancel:()=>void}> = []
    protected incompleteServices: BlePeripheralAnnouncement[] = []
    protected unsupported: BlePeripheralAnnouncement[] = []
    protected expectedServices: string[] = ['180d','1818','1826','6e40fec1']
    protected matching: string[] = []
    // sides controllers have reported in this session, by address (undefined: asked, but no side reported)
    protected requestedSides = new Map<string,BleTwinSide|undefined>()
    // controllers which have been asked a second time, or are going to be
    protected repeatedSideRequests = new Map<string,ReturnType<typeof setTimeout>>()

    /**
     * Desired state for the self-restarting peripheral scan. Deliberately not cleared by
     * disconnect(): the scan must stay suspended across a reconnect until it is resumed.
     */
    protected backgroundPaused: boolean = false
    // Why the background scan is paused: several independent callers can request a pause (e.g. app in
    // background, ride in progress). The scan resumes only once all of them have released their pause.
    protected pauseReasons: Set<string> = new Set()
    protected pausedSince?: number

    protected connectTask: InteruptableTask<TaskState,boolean>
    protected disconnectTask: InteruptableTask<TaskState,boolean>
    protected scanTask: InteruptableTask<TaskState,void>
    protected discoverTask: InteruptableTask<TaskState,void>
    protected onDiscovered: (peripheral:BleRawPeripheral)=>void   
    protected instanceId: number
    protected connectedPeripherals: {id:string, peripheral:IBlePeripheral}[] = []
    protected emitted: BlePeripheralAnnouncement[] = []
    protected confirmedBleState: BleInterfaceState
    protected currentBleState: BleInterfaceState
    protected isAutoStart: boolean = false

    protected stateChangeEventHandler:TStateChangeHandler|null = null
    
 
    static getInstance(props:InterfaceProps={}): BleInterface {
        if (BleInterface._instance===undefined)
            BleInterface._instance = new BleInterface(props)
        else {  
            BleInterface._instance.setProps(props)
            if ( props.binding) {
                BleInterface._instance.setBinding(props.binding)
            }
            if ( props.logger) {
                BleInterface._instance.logger = props.logger
            }
            if ( props.log && !BleInterface._instance.logger) { 
                BleInterface._instance.logger = new EventLogger( 'BLE');
            }
        }

        return BleInterface._instance
    }

    /**
     * Creates a new BleInterface instance.
     * @param {InterfaceProps} props - The properties of the interface.
     */
    protected constructor(props:InterfaceProps) {  
        super()

        this.instanceId = ++instanceCount

        this.props = props;       
        this.logEnabled = props.log||true

        const {binding} = props;

        this.setLogger(props.logger??new EventLogger( 'Ble'))
        if (binding) {
            this.setBinding(binding)

        }
        this.internalEvents = new EventEmitter()
        this.onDiscovered = this.onPeripheralFound.bind(this)

        const {enabled=true} = props
        if (this.binding && enabled)
            this.autoConnect()
    }

    setProps(props:InterfaceProps) {
        this.props = props
    }   

    /**
     * Gets the logger instance.
     * @returns {EventLogger} The logger instance.
     */
    getLogger() {
        return this.logger
    }

    /**
     * Sets the logger instance.
     * @param {EventLogger} logger - The logger instance.
    */
    setLogger(logger:EventLogger) {
        this.logger = logger
    }

    /**
    * Gets the name of the interface.
    * @returns {string} The name of the interface.
    */
    getName(): string {
        return BleInterface.INTERFACE_NAME
    } 

    /**
     * Sets the binding for this instance
     * 
     * Bindings are used to allow providing functionality on different patforms, 
     * e.g. on Desktop(Electron), the binding will be using IPC between Web and Electron App
     *      on Mobile(React Native), the binding might require native code
     * @param {BleBinding} binding - The binding instance.
     */
    setBinding(binding: BleBinding): void {

        const prev=this.binding
        this.binding = binding

        if (!prev && !this.isConnected() && this.props.enabled) {        
            this.autoConnect()            
        }

    }

    /**
     * Gets the binding instance.
     * @returns {BleBinding} The binding instance.
     */
    getBinding() {
        return this.binding
    }

    protected async autoConnect() {
        this.isAutoStart = true
        await this.connectInternal()
    }


    async connect(reconnect?:boolean): Promise<boolean> { 
        if (this.isAutoStart && !reconnect)
            return this.isConnected()
        else 
            return await this.connectInternal(reconnect)
    }

    
    /**
     * Connects to the interface.
     * @param {boolean} [reconnect=false] - Whether the connection is originated from a reconnect
     * 
     * @returns {Promise<boolean>} Whether the connection was successful.
     */
    async connectInternal(reconnect?:boolean): Promise<boolean> {

        if (this.isConnected())
            return true;

        //this.logEvent( {message: 'Trigger BLE autoconnect', state:this.getBinding().state})
        if (!this.stateChangeEventHandler) {
            this.stateChangeEventHandler = this.onBleStateChange.bind(this)
            this.getBinding()?.on( 'stateChange',this.stateChangeEventHandler)
        }


        if (!this.getBinding()) {
            this.logEvent({message:'BLE not available'})
            return false;
        }

        if (this.isConnecting()) {
            return this.connectTask.getPromise()
        }

        this.logEvent({message:'BLE connect request'});

        this.connectTask = new InteruptableTask( this.connectBle(), {
            timeout:this.getConnectTimeout(),
            name:'BLE connect',
            errorOnTimeout:false,
            
            log: this.logEvent.bind(this),
        })

        
        const success = await  this.connectTask.run().catch(()=>false)
        this.removeAllListeners('ble-state-change')

        if (success)
            this.emit('connected')
        return success;
    }


    /**
     * Disconnects from the interface and cleans up resources
     * @returns {Promise<boolean>} Whether the disconnection was successful.
     */
    async disconnect(connectionLost?:boolean): Promise<boolean> {


        if (!this.isConnected())
            return true

        const performDisconnect = async ():Promise<boolean>=> {
            if (!this.getBinding()) {
                this.confirmedBleState = 'poweredOff'
                return false;
            }

            // stop listening for state changes and errors
            this.getBinding()?.removeAllListeners('error');
   
            if (!this.isConnected() && !connectionLost) {
                this.confirmedBleState = 'poweredOff'
                return true
            }
            
            if (!connectionLost)
                this.logEvent({message:'disconnect request'});
    
            this.emit('disconnect-request')
            this.cancelSideRepeats()
            // stop peripheral discovery
            await this.stopPeripheralScan()
    
            // disconnect all peripherals
            if (connectionLost) {
                this.emitDisconnectAllPeripherals()
            }
            else {
                await this.disconnectAllPeripherals()
            }
    
            // stop interface
            if (this.isConnecting())
                await this.connectTask?.stop()

            // TODO: call binding discconnect -> termintes BLE server on Windows and Linux
    
            this.emit('disconnect-done')

            // start listening for state changes and errors
            if (connectionLost) {
                this.getBinding()?.removeAllListeners('stateChange');
                this.stateChangeEventHandler = this.stateChangeEventHandler ?? this.onBleStateChange.bind(this)
                this.getBinding()?.on('stateChange', this.stateChangeEventHandler);
            }
            else {
                this.getBinding()?.removeAllListeners('stateChange');
                this.stateChangeEventHandler = null;
            }

            this.getBinding()?.on('error', this.onError.bind(this));

            this.logEvent({message:'interface disconnected', interface:'BLE'})
            this.confirmedBleState = 'poweredOff'
            this.emit('disconnect')
            return true        
    
        }

        if (this.isDisconnecting()) {
            return this.disconnectTask.getPromise()
        }


        this.disconnectTask = new InteruptableTask( performDisconnect(), {
            timeout:this.getConnectTimeout(),
            name:'BLE disconnect',
            errorOnTimeout:false,
            log: this.logEvent.bind(this),
        })

        const success = await  this.disconnectTask.run().catch(()=>false)        
        return success
    }

    async terminate():Promise<void> {
        await this.disconnect()
    }


    /**
    * Checks if the interface is connected.
    * @returns {boolean} Whether the interface is connected.
    */
    isConnected(): boolean {
        return  this.confirmedBleState === 'poweredOn'
    }

    registerConnected(peripheral: IBlePeripheral,id:string) {
        const p = this.connectedPeripherals.find( p=> p.id===id)
        if (p) {
            p.peripheral = peripheral
        }
        else 
            this.connectedPeripherals.push({peripheral,id})
    }

    unregisterConnected(id:string) {
        const p = this.connectedPeripherals.find( p=> p.id===id)
        if (p) {
            this.connectedPeripherals.splice(this.connectedPeripherals.indexOf(p),1)
        }
    }


    protected isConnecting() {
        return this.connectTask?.isRunning()===true
    }
    protected isDisconnecting() {
        return this.disconnectTask?.isRunning()===true
    }


    /**
    * Scans for devices.
    * @param {BleScanProps} props - The scan properties.
    * 
    * @emits device   {DeviceSettings} a device that was found during the scan

    * @returns {Promise<DeviceSettings[]>} The list of device settings.
    */
    async scan(props: BleScanProps): Promise<DeviceSettings[]> {
        this.resumeLogging()

        if (this.isScanning()) {
            this.logEvent({message:'starting scan - already scanning'})
            return this.scanTask.getPromise()
                .then( ()=>{ return this.onScanDone()} )
                .catch( ()=>[])
        }
        this.logEvent({message:'starting scan ..', interface:'ble'})

        this.scanTask = new InteruptableTask( this.startScan(), {
            timeout:props.timeout,
            name:'scan',
            errorOnTimeout: false,
            log: this.logEvent.bind(this),            
        })

        try {
            await this.scanTask.run()

        }
        catch(err) {
            this.logError(err,'scan')
        }

        return this.onScanDone()



        
    }
    async stopScan(): Promise<boolean> {
        if (!this.isScanning()) return true;

        this.logEvent({message:'stopping scan ...', interface:'ble'})
        const res = await this.scanTask.stop()
        return (res===true)
    }

    onScanDone():DeviceSettings[] {
        this.logEvent({message:'scan stopped'})                
        delete this.scanTask
        return this.buildDeviceSettings(this.matching)
    }

    async pauseBackgroundActivity(reason:string=DEFAULT_PAUSE_REASON):Promise<void> {
        if (this.pauseReasons.has(reason))
            return

        this.pauseReasons.add(reason)
        const alreadyPaused = this.backgroundPaused
        this.backgroundPaused = true
        this.logEvent({message:'pausing background activity', reason, reasons:Array.from(this.pauseReasons).join(','), interface:'ble'})

        // the scan is already stopped by the first pause
        if (alreadyPaused)
            return

        this.pausedSince = Date.now()
        await this.stopPeripheralScan()
    }

    async resumeBackgroundActivity(reason:string=DEFAULT_PAUSE_REASON):Promise<void> {
        if (!this.pauseReasons.delete(reason))
            return

        const reasons = Array.from(this.pauseReasons).join(',')
        if (this.pauseReasons.size>0) {
            this.logEvent({message:'resuming background activity skipped', reason, reasons, interface:'ble'})
            return
        }

        this.backgroundPaused = false
        const pausedMs = this.pausedSince ? Date.now()-this.pausedSince : 0
        delete this.pausedSince
        this.logEvent({message:'resuming background activity', reason, reasons, pausedMs, interface:'ble'})

        // If the interface is not connected right now this is a no-op - the scan will be started
        // by onConnected() once it reconnects, as the guard in startPeripheralScan() now passes.
        // Not awaited: it only returns when the scan loop ends, which would keep every caller of
        // resumeBackgroundActivity waiting for as long as the app scans (the loop restarts itself the same way).
        this.startPeripheralScan().catch( err=> this.logError(err,'resumeBackgroundActivity'))
    }

    pauseLogging() {
        this.logEvent({message:'pausing logging'})
        this.logDisabled = true
        try {
            this.getBinding()?.pauseLogging()
        }
        catch {}
    }


    resumeLogging() {
        try {
            this.getBinding()?.resumeLogging()
        }
        catch {}
        this.logDisabled = false
        this.logEvent({message:'resuming logging'})
    }
    isLoggingPaused(): boolean {
        return this.logDisabled
    }

    createPeripheral(announcement: BlePeripheralAnnouncement): IBlePeripheral {
        return new BlePeripheral(announcement)
    }
    createPeripheralFromSettings(settings: BleDeviceSettings): IBlePeripheral {
        const info = this.getAll().find(a => a.service?.peripheral?.address===settings.address)

        if (!info?.service)
            return null;
        return this.createPeripheral(info.service)
    }

    waitForPeripheral(settings:BleDeviceSettings): Promise<IBlePeripheral> {
        
        const peripheral =  this.createPeripheralFromSettings(settings)
        if (peripheral) return Promise.resolve(peripheral)

        return new Promise ( (done,reject)=>{

            // While the background scan is paused nobody would ever announce the device: run a
            // temporary scan, which must not wait forever either
            const temporary = this.backgroundPaused
            const wasDiscovering = this.isDiscovering()
            const tsStart = Date.now()
            let timer:ReturnType<typeof setTimeout>|undefined

            const finish = ()=> {
                this.off('device', onDevice)
                if (timer) clearTimeout(timer)
                this.pendingWaits = this.pendingWaits.filter( w=> w!==pending)
                if (temporary || !wasDiscovering)
                    this.stopPeripheralScan().catch( ()=>{} )
            }

            // a cancelled start must not stay behind this wait until its own timeout
            const pending = {
                address: settings.address,
                name: settings.name,
                cancel: ()=>{
                    finish()
                    reject(new Error('peripheral wait cancelled'))
                }
            }
            this.pendingWaits.push(pending)

            const onDevice = (device:BleDeviceSettings)=>{
                if (device.address===settings.address) {
                    const peripheral =  this.createPeripheralFromSettings(device)

                    if (peripheral) {
                        finish()
                        if (temporary)
                            this.logEvent({message:'temporary discovery for peripheral', interface:'ble', device:settings.name, waitedMs:Date.now()-tsStart, found:true})
                        done(peripheral)
                    }
                }                        
            }

            this.on('device', onDevice)

            if (temporary) {
                timer = setTimeout( ()=>{
                    finish()
                    this.logEvent({message:'temporary discovery for peripheral', interface:'ble', device:settings.name, waitedMs:Date.now()-tsStart, found:false})
                    reject(new Error('peripheral not found'))
                }, TEMPORARY_SCAN_TIMEOUT)
                this.startPeripheralScan(false,true).catch( ()=>{} )
            }
            else if (!wasDiscovering)
                this.startPeripheralScan()
        })
    }


    /**
     * Rejects the still pending waitForPeripheral() of a device, if there is one, so that a start that is being
     * cancelled does not have to wait for the end of the wait
     */
    cancelWait(settings:BleDeviceSettings):void {
        this.pendingWaits
            .filter( w=> settings.address!==undefined ? w.address===settings.address : w.name===settings.name)
            .forEach( w=> w.cancel())
    }

    createDeviceSetting(service:BlePeripheralAnnouncement):BleDeviceSettings {
        const {peripheral} = service

        // I found some scans (on Mac) where address was not set
        if (peripheral.address===undefined || peripheral.address==='')
            peripheral.address = peripheral.id || peripheral.name;

        // Zwift Ride and Zwift Click v2 only advertise FC82, not the Play service (00000001-19ca-...)
        const isZwiftFC82Controller = service.name==='Zwift Ride' || service.name==='Zwift Click'
        if (isZwiftFC82Controller && service.serviceUUIDs.some(  uuid=> matches(uuid,'FC82'))) {
            const protocol = 'zwift-play'
            const {id,name,address} = getPeripheralInfo(peripheral)
            return this.addTwinSide({interface:BleInterface.INTERFACE_NAME, protocol, id,name,address}, service)
        }

        const protocol = this.getAdapterFactory().getProtocol(service.serviceUUIDs)
        const {id,name,address} = getPeripheralInfo(peripheral)
        
        return this.addTwinSide({interface:BleInterface.INTERFACE_NAME, protocol, id,name,address}, service)
    }

    protected addTwinSide(settings:BleDeviceSettings, service:BlePeripheralAnnouncement):BleDeviceSettings {
        if (settings.protocol!=='zwift-play' || !isZwiftTwinModel(service.name))
            return settings

        const side = getSideFromManufacturerData(service.manufacturerData) ?? service.side
        return side ? {...settings, side} : settings
    }

    // The halves of a twin controller are listed with their side. Where the announcement does not tell it, the
    // controller is asked before it gets listed
    protected announce(announcement:BlePeripheralAnnouncement):void {
        if (!isZwiftTwinModel(announcement.name) || announcement.manufacturerData?.length) {
            this.addService(announcement)
            return
        }

        const address = getAnnouncedAddress(announcement)
        const known = this.getSavedSide(address) 
        if (known || this.requestedSides.has(address)) {
            announcement.side = known ?? this.requestedSides.get(address)
            this.addService(announcement)
            return
        }

        this.identifySide(announcement)
    }

    // a side which is part of the settings of a known device does not need to be requested again
    protected getSavedSide(address:string):BleTwinSide|undefined {
        const adapters = this.getAdapterFactory().getAllInstances?.() ?? []
        for (const adapter of adapters) {
            const side = getSideOfAddress(adapter.getSettings(), address)
            if (side)
                return side
        }
    }

    protected identifySide(announcement:BlePeripheralAnnouncement):void {
        if (this.isCompleting(announcement))
            return
        this.addCompleting(announcement)

        this.requestSide(announcement)
            .then( side=> {
                announcement.side = side
                this.requestedSides.set(getAnnouncedAddress(announcement), side)
                this.removeCompleting(announcement)
                this.addService(announcement)
                if (!side)
                    this.scheduleSideRepeat(announcement)
            })
            .catch( err=> { this.logError(err,'identifySide') })
    }

    // a request can remain unanswered, so a controller is asked once more later on
    protected scheduleSideRepeat(announcement:BlePeripheralAnnouncement):void {
        const address = getAnnouncedAddress(announcement)
        if (this.repeatedSideRequests.has(address))
            return

        const timer = setTimeout( ()=> { this.repeatSideRequest(announcement) }, TWIN_SIDE_REPEAT_DELAY)
        this.repeatedSideRequests.set(address, timer)
    }

    protected repeatSideRequest(announcement:BlePeripheralAnnouncement):void {
        // asking would close the connection of a controller which is in use, and a connected one reports its side itself
        const id = announcement.peripheral?.id
        if (!this.isConnected() || this.connectedPeripherals.some( p=> p.id===id))
            return

        // the controller must not be connected by anyone else while it is asked
        const listed = this.services.findIndex( s=> this.isSameDevice(s.service,announcement))
        if (listed!==-1) {
            this.services.splice(listed,1)
            const name = this.matching.indexOf(announcement.name)
            if (name!==-1)
                this.matching.splice(name,1)
        }
        this.emitted = this.emitted.filter( s=> !this.isSameDevice(s,announcement))
        this.identifySide(announcement)
    }

    // the controllers whose repeat has not happened yet are asked again when they are announced again
    protected cancelSideRepeats():void {
        this.repeatedSideRequests.forEach( (timer,address) => {
            clearTimeout(timer)
            if (this.requestedSides.get(address)===undefined)
                this.requestedSides.delete(address)
        })
        this.repeatedSideRequests.clear()
    }

    protected async requestSide(announcement:BlePeripheralAnnouncement):Promise<BleTwinSide|undefined> {
        const {name} = announcement
        const address = getAnnouncedAddress(announcement)
        let sensor:any

        try {
            const Sensor = this.getAdapterFactory().getAdapterInfo('zwift-play').Sensor as any
            sensor = new Sensor(this.createPeripheral(announcement), {logger:this.logger})

            const side = await Promise.race([sensor.requestSide(), sleep(TWIN_SIDE_TIMEOUT).then( ()=>undefined)])
            this.logEvent({message:'controller side requested', name, address, side:side??'unknown'})
            return side
        }
        catch(err) {
            this.logEvent({message:'controller side request failed', name, address, reason:err.message})
        }
        finally {
            await sensor?.stopSensor().catch( ()=>{} )
        }
    }


    protected async reconnect() {
        let error
        try {
            throw new Error('')
        }
        catch(err) {
            error = err
        }
        
        this.logEvent({message:'reconnecting interface', stack:error.stack})    
        await this.disconnect()
        await this.connectInternal(true)
    }

    protected async startPeripheralScan(retry:boolean=false, force:boolean=false):Promise<void> {
        // Guarded here rather than at the call sites: connect(), onConnected() (i.e. reconnect)
        // and the restart at the end of discover() all funnel through this method, so a single
        // check keeps the scan suspended across a disconnect/reconnect cycle.
        // force: temporary scan requested by waitForPeripheral(), which must run despite the pause
        if (this.backgroundPaused && !force)
            return;

        if (!this.isConnected() || this.isDiscovering())  {
            return;
        }
        
        this.expectedServices = this.getExpectedServices()
        if (!retry)
            this.logEvent({message:'starting peripheral discovery ...'})
        

        this.discoverTask = new InteruptableTask( this.discoverPeripherals(), {
            errorOnTimeout: false,
            //timeout: 20000,
            name:'discover',
            log: this.logEvent.bind(this),
        })

        try {
            await this.discoverTask.run()
        }
        catch(err) {
            this.logError(err,'discover')
        }

        // scan should always run unless explicitly stopped
        if (this.discoverTask.getState().result !== 'stopped' ) {
            // not awaited: this restarts the scan loop, awaiting it would chain the promises of all iterations
            this.startPeripheralScan(true, force).catch( err=> this.logError(err,'discover') )
        }

    }

    protected async stopPeripheralScan():Promise<void> {
        const ble = this.getBinding()
        if (!ble)
            return;

        this.logEvent({message:'stopping peripheral discovery ...'})

        // The native scan is stopped unconditionally: isDiscovering() reflects the discover task,
        // which can be out of sync with the binding, and skipping the stop in that case would
        // leave the native scan running for the rest of the process lifetime.
        this.discoverTask?.stop().catch( err=> this.logError(err,'stopPeripheralScan') )

        ble.off('discover',this.onDiscovered )

        return new Promise( done =>{            
            ble.stopScanning( ()=>{
                done()
            })       
        })
    }

    protected emitDisconnectAllPeripherals() {
        this.connectedPeripherals.forEach( p=> {
            const peripheral = (p.peripheral as BlePeripheral).getPeripheral()
            peripheral.emit('disconnect')
        })       
        this.connectedPeripherals = []    
    }

    protected async disconnectAllPeripherals():Promise<void> {
        const promises = this.connectedPeripherals.map( p=> p.peripheral.disconnect())
        await Promise.allSettled(promises)
        this.connectedPeripherals = []    
    }


    protected isDiscovering() {
        return this.discoverTask?.isRunning()===true
    }

    // FC82 is only announced to the binding, it must not become a service that is expected from devices
    protected getServicesToAnnounce():string[] {
        if (!useFeatureToggle().has('VirtualShiftingFC82'))
            return this.expectedServices

        return [...(this.expectedServices??[]), ZWIFT_FC82_UUID]
    }

    protected discoverPeripherals():Promise<void> {

        return new Promise( done =>{
            const ble = this.getBinding()

            // announce the supported services to bindings that need them upfront
            // (e.g. WebBluetooth on Linux); noble bindings don't implement this
            const announcedServices = this.getServicesToAnnounce()
            ble.setSupportedServices?.(announcedServices)
            if (ble.setSupportedServices) {
                const expected = (announcedServices??[]).join('|')
                this.logEvent({message:'announce expected services',expected })
            }

            ble.startScanning([], true,(err)=>{
                if(err) {
                    this.logEvent({message:'start scanning error',error:err.message})
                    ble.stopScanning( ()=>{
                        done()    
                    })
                }
                else  {
                    ble.on('discover',this.onDiscovered )
                    ble.on('error',(err)=>{
                        this.logEvent({message:'error during discovery',error:err.message})
                    })
            
                }
            })    
        })        
    }

    protected onPeripheralFound(peripheral:BleRawPeripheral) {
        if (!this.isConnected() || !this.isDiscovering())
            return;

        const announcement = this.buildAnnouncement(peripheral)

        if (!announcement.name || this.isKnownUnsupported(announcement)) {
            return;            
        }

        const device = {...announcement}
        delete device.peripheral

        if (this.find(announcement)) {
            return
        }

        // some devices (especially Tacx) don't advertise their supported services
        // we need to request them explicitely from the device
        // this is currently deactivated, assuming that upon re-advertisement at some point the services would be announced
        if (announcement.serviceUUIDs.length === 0){               
            return 
        }

        // wahoo has a special enhancement, which is not advertised
        // we need to explcitly check if this peripheral has this enhancement
        // to do so, we need to stop the scan, request the services and restart scan
        const isWahoo = this.checkForWahooEnhancement(announcement)
        if (isWahoo) {
            this.processEnrichedAnnouncement(announcement)
            return
        }

        // some older tacx devices (e.g. Bushido) only announce CP, CSC and a Tacx proprietory service
        // but actually also do support "Tacx ANT FE over BLE"
        const isTacx = this.checkForTacxEnhancement(announcement)
        if (isTacx) {
            this.processEnrichedAnnouncement(announcement)
            return
        }

        // Bkool SmartPro/Pro2/Pro3 never advertise their proprietary control service, only
        // standard CP + Device Information (confirmed against real devices' own advertisements) -
        // same situation as the Wahoo/Tacx enhancements above, so it goes through the same
        // connect-and-discover-first path instead of a name-based protocol override.
        const isBkool = this.checkForBkoolEnhancement(announcement)
        if (isBkool) {
            this.processEnrichedAnnouncement(announcement)
            return
        }

        this.announce(announcement)
    }

    protected checkForBkoolEnhancement(announcement:BlePeripheralAnnouncement):boolean {
        if (!isBkoolDeviceName(announcement.name))
            return false

        const supported = new Set(announcement.serviceUUIDs.map( s=> beautifyUUID(s)))
        const cp = beautifyUUID(CSP)
        const bkoolService = beautifyUUID(BKOOL_SERVICE)
        return supported.has(cp) && !supported.has(bkoolService)
    }

    protected checkForWahooEnhancement(announcement:BlePeripheralAnnouncement):boolean {

        if (announcement.name.includes('KICKR') || announcement.name.includes('Zwift')) {
            const supported = announcement.serviceUUIDs.map( s=> beautifyUUID(s))
            if (supported.length===1 && (supported[0]==='1818' || supported[0]==='FC82')) {
                return true            
            }
        }
        return false
    }

    protected processEnrichedAnnouncement(announcement:BlePeripheralAnnouncement) {

        if (this.isCompleting(announcement)) {
            return  
        }
    
        this.updateWithServices(announcement)
        .then( ()=>{
            if (this.isSupportedPeripheral(announcement))
                this.announce(announcement)

        })

        
    }

    protected checkForTacxEnhancement(announcement:BlePeripheralAnnouncement):boolean {
        const name = announcement?.name?.toUpperCase()

        if (name.startsWith('TACX') ) {
            const supported = announcement.serviceUUIDs.map( s=> beautifyUUID(s))
            const tacxService = beautifyUUID('6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E')
            const cp = beautifyUUID('1818')
            const fe = beautifyUUID('1826')
            if (supported.includes(cp) && !supported.includes(fe)&& !supported.includes(tacxService)) {
                return true            
            }
        }
        return false
    }


    protected buildAnnouncement(peripheral:BleRawPeripheral):BlePeripheralAnnouncement {
        return {
            advertisement:peripheral.advertisement,
            name:peripheral.advertisement.localName,
            manufacturerData:peripheral.advertisement?.manufacturerData ? Buffer.from(peripheral.advertisement.manufacturerData) : undefined,
            serviceUUIDs:peripheral.advertisement.serviceUuids??[],
            serviceData:peripheral.advertisement.serviceData,
            peripheral,
            transport: this.getName()
        }
    }
    protected async updateWithServices(announcement:BlePeripheralAnnouncement):Promise<BlePeripheralAnnouncement> {
        if (!this.isConnected() || !this.isDiscovering())
            return;

        this.addCompleting(announcement)
        this.logEvent({message:'updateWithServices',peripheral:announcement.name})

        try {
            announcement.serviceUUIDs = await this.discoverServices(announcement)
            
        }
        catch(err) {
            this.logError(err,'updateWithServices')
        }


        this.removeCompleting(announcement)
        
    }

    protected async discoverServices(announcement:BlePeripheralAnnouncement):Promise<string[]> {
        const device = {...announcement}
        delete device.peripheral
        
        const {peripheral} = announcement
        
        try {

            peripheral.on('error',(err:Error)=>{ 
                peripheral.removeAllListeners()
                
                this.logEvent({message:'discover services: peripheral error',error:err.message})
            })
            peripheral.on('disconnect',()=>{ 
                peripheral.removeAllListeners()
                
                this.logEvent({message:'discover services: peripheral disconnected'})
                
            })


            await peripheral.connectAsync()

            if ( peripheral.discoverServicesAsync!==undefined) {
                const services = await peripheral.discoverServicesAsync([]) 
                announcement.serviceUUIDs = services.map(s=>s.uuid)   
            }
            else {
                const res = await peripheral.discoverSomeServicesAndCharacteristicsAsync([],[])                
                announcement.serviceUUIDs = res.services.map(s=>s.uuid)
            }


            
            
        }
        catch(err) {
            this.logEvent({message:'discover services failed',reason:err.message,device})       
        } 


        peripheral?.removeAllListeners()

        return announcement.serviceUUIDs
    }


    protected isScanning() {
        return this.scanTask?.isRunning()===true
    }

    protected startScan() {

        this.logEvent({message:'scan started',scanning:this.isScanning()})   
        this.emitted = []
        this.emitCachedDevices();

        return  new Promise( ()=>{
            //  wait indefinitely (until stopped)
        })        

    }

    private emitCachedDevices() {
        const announced = this.getAll();
        this.matching = announced.map(a => a.service.name);

        announced.forEach(a => {
            this.emitDevice(a.service);
        });
    }

    protected emitDevice(service:BlePeripheralAnnouncement) {

        if (this.alreadyEmitted(service)) {
            return;   
        }

        const settings = this.createDeviceSetting(service)
        this.logEvent({message:'device found',settings})
        this.emit('device',settings,service)
        this.emitted.push(service)
    }

    protected alreadyEmitted(service:BlePeripheralAnnouncement):boolean {
        return this.emitted.some(s => this.isSameDevice(s,service) || s.peripheral.address===service.peripheral.address )
    }


    protected buildDeviceSettings(matching:string[]=[]) {

        const used:BlePeripheralAnnouncement[] = []

        return matching.map( (name)=> {
            const candidates = this.services.filter(s=>s.service.name===name)
            // different devices can share a name (see isSameDevice), each occurrence then stands for another one
            const announcement = candidates.find( c=> !used.some( u=> this.isSameDevice(u,c.service))) ?? candidates[0]
            used.push(announcement.service)
            return this.createDeviceSetting(announcement.service)
        })
    }

    // Names are not unique (e.g. the two pods of a Zwift Click v2, or two trainers of the same model), so the address
    // counts too: devices must not hide each other. A device which changes its address is seen as a new one
    protected isSameDevice(a:BlePeripheralAnnouncement, b:BlePeripheralAnnouncement):boolean {
        return a.name===b.name && getAnnouncedAddress(a)===getAnnouncedAddress(b)
    }


    protected addCompleting(service:BlePeripheralAnnouncement):void { 

        const existing = this.incompleteServices.find(s => this.isSameDevice(s,service))
        if (existing)  {
            const idx = this.incompleteServices.indexOf(existing)
            this.incompleteServices[idx]= service
        }
        else {
            this.incompleteServices.push(service)
        }
    }

    protected addUnsupported(service:BlePeripheralAnnouncement):void {

        const existing = this.unsupported.find(s => this.isSameDevice(s,service))
        if (existing)  {
            const idx = this.unsupported.indexOf(existing)
            this.unsupported[idx]= service  
        }
        else {
            this.unsupported.push(service)
        }   
    }

    protected isKnownUnsupported(service:BlePeripheralAnnouncement):boolean {
        return this.unsupported.some(s => this.isSameDevice(s,service))
    }
    protected removeCompleting(service:BlePeripheralAnnouncement):void { 
        const existingIdx = this.incompleteServices.findIndex(s => this.isSameDevice(s,service))
        if (existingIdx !== -1) { 
            this.incompleteServices.splice(existingIdx,1)            
        }
    }


    protected isCompleting(service:BlePeripheralAnnouncement):boolean {
        return this.incompleteServices.some(s => this.isSameDevice(s,service))
    }



    protected addService(service:BlePeripheralAnnouncement):void {

        try {

            const isSuported = this.isSupportedPeripheral(service)
            if (!isSuported) {
                return;
            }

            const existing = this.find(service)
            if (existing)  {
                const idx = this.services.indexOf(existing)
                this.services[idx]= {ts:Date.now(),service}
            }
            else {
                const device = {...service}
                delete device.peripheral
                this.logEvent({message:'device announced', device})

                this.matching.push(service.name)
                this.services.push( {ts:Date.now(),service})
                this.emitDevice(service)
            }
        }
        catch(err) {
            this.logError(err, 'addService')
        }
        
    }

    protected isSupportedPeripheral(service:BlePeripheralAnnouncement):boolean {
        
        if (!service.serviceUUIDs?.length || service.name===undefined)
            return false

        const found = service.serviceUUIDs.map(parseUUID)
        const expected = this.expectedServices.map(parseUUID)

        if (service.name.startsWith('Zwift'))
            return true

        const supported = found.filter( uuid => expected.includes(uuid) )??[]

        if (!supported.length) {
            // logged once per name: devices which change their address would fill the log otherwise
            if (!this.unsupported.some(s => s.name===service.name))
                this.logEvent({message:'peripheral not supported', name:service.name, uuids:service.serviceUUIDs})
            this.addUnsupported(service)
        }

        return supported.length > 0

    }

    protected find(service:BlePeripheralAnnouncement) {
        return  this.services.find( a=> this.isSameDevice(a.service,service) && a.service?.peripheral?.address  && this.isAnnouncementValid(a) )
    }
    protected getAll() {
        return this.services.filter( a=> this.isAnnouncementValid(a) )
    }

    // An announcement is only refreshed by the scan. While the scan is paused, announcements of connected
    // peripherals must not expire: the peripheral is in use, and a reconnect needs the announcement to
    // re-create it.
    protected isAnnouncementValid(a:{ts:number, service:BlePeripheralAnnouncement}):boolean {
        if (a.ts>Date.now()-BLE_EXPIRATION_TIMEOUT)
            return true
        if (!this.backgroundPaused)
            return false
        const id = a.service?.peripheral?.id
        return id!==undefined && this.connectedPeripherals.some( p=> p.id===id )
    }

    setDebug(enabled:boolean) {
        this.debug = enabled
    }

    addKnownDevice(_settings: BleDeviceSettings): void {
        // not supported
    }

    protected async connectBle():Promise<boolean> {

        const prev = this.currentBleState
        this.currentBleState = this.currentBleState ?? this.getBinding()?.state
        if(this.currentBleState === 'poweredOn' && prev!=='poweredOn') {
            this.onConnected()
            return true;
        }
        else if (this.currentBleState==='unauthorized' || this.currentBleState==='unsupported' ) {
            return false
        }

        const res = await this.waitForBleConnected()
        return res
    }

    protected waitForBleConnected():Promise<boolean> {
        return new Promise<boolean>( (done)=>{

            this.getBinding()?.once('error', (err) => {                        
                this.logEvent({message:'Ble connect result: error', error:err.message});
                return done(false)
            })
            
            this.on('ble-state-change', (state:BleInterfaceState) => {
                try {
                    this.currentBleState = state

                    if(state === 'poweredOn'){
                        this.onConnected();
                        this.removeAllListeners('ble-state-change')

                        this.currentBleState = state
                        return done(true);
                    }  
                    if (state==='unauthorized') {
                        this.removeAllListeners('ble-state-change')
                        this.currentBleState = state
                        return done(false)
                    }

                }
                catch(err) {
                    console.log('# BLE waitForBleConnected error',err)
                }

            })
    
        })
    }

    protected onError(err:Error|string) {
        if (typeof err ==='string') {
            this.logError( new Error(err),'BLE connect')
        }
        this.logError(err as Error,'BLE connect')
    }

    protected onConnected():void {
        if (this.isConnected() )
            return;


        try {
            this.confirmedBleState = 'poweredOn'


            this.getBinding()?.removeAllListeners('error');
            this.getBinding()?.on('error', this.onError.bind(this));

            this.logEvent({ message: 'BLE connected' });
            this.startPeripheralScan().catch( err=> this.logError(err,'discover') )
        }
        catch(err) {
            console.log('# BLE onConnected error',err)
        }
    }
    protected async onDisconnected() {

        if (this.isDisconnecting() || !this.isConnected())
            return;

        this.logEvent({ message: 'BLE Disconnected' });

        // cleanup internal state and terminate ongoing activities
        await this.disconnect(true)
    }

    protected async onBleStateChange(state:BleInterfaceState) {
        if (state===this.currentBleState)
            return;
        
        this.logEvent({message:'BLE state change', state});
                   

        this.currentBleState = state
        if (this.isConnecting()) {
            this.emit('ble-state-change',state)
            return
        }


        if (state==='poweredOff' || state==='unauthorized') {
            if (this.isConnected()) {
                this.onDisconnected()
            }
        }
        else {
            if ( this.isDisconnecting()) {
                await this.disconnectTask.getPromise()        
            }
            this.connectInternal().catch( err=> this.logError(err,'BLE state change') )

        }
    }

    protected getAdapterFactory():BleAdapterFactory<TBleSensor> {
        return BleAdapterFactory.getInstance('ble')
    }

    protected getConnectTimeout():number {
        return BLE_DEFAULT_CONNECT_TIMEOUT
    }

    protected getExpectedServices(): string[] {
        return this.getAdapterFactory().getAllSupportedServices();
    }

    // FIXES_BACKLOG #26: the service UUIDs of all currently-registered sensor implementations, as
    // last announced to bindings that need it upfront (e.g. WebBluetooth's optionalServices) -
    // used by BlePeripheral to scope its announced-vs-discovered completeness check to services an
    // implemented sensor actually cares about, ignoring vendor UUIDs no sensor type ever uses.
    getSupportedServices(): string[] {
        return this.expectedServices
    }



    public logEvent(event) {

        if (this.logDisabled && event.message!=='Error')    
            return;

        this.getLogger().logEvent({...event, interface:'ble'})
        const emitPayload = {...event}
        delete emitPayload.ts


        this.emit('log',emitPayload)
        
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = global.window as any
    
        if (this.debug || w?.SERVICE_DEBUG || process.env.DEBUG) 
            console.log(`~~~ ${this.logger.getName().toUpperCase()}-SVC`, {...event, interface:'ble'})
    }


    public logError(err:Error, fn:string, args?) {
        const logInfo = args || {}

        this.logEvent({message:'Error', fn, ...logInfo, error:err.message, stack:err.stack})
    }

     protected async  reset() {
        if (this.connectTask) {
            await this.connectTask.stop()
        }
        if (this.disconnectTask) {
            await this.disconnectTask.stop()
        }
        if (this.scanTask) {
            await this.scanTask.stop()
        }
        if (this.discoverTask) {
            await this.discoverTask.stop()
        }

        this.cancelSideRepeats()
        this.removeAllListeners()
        this.internalEvents.removeAllListeners()

        //console.log(this)
    }



}



export class BleInterfaceFactory extends InterfaceFactory{

    protected iface:BleInterface
    constructor() {
        super()
        this.iface = BleInterface.getInstance()
    }   

    public getInterface() {
        return this.iface
    }
}

// not every binding provides an address, the id identifies the device then
const getAnnouncedAddress = (announcement:BlePeripheralAnnouncement):string =>
    announcement.peripheral?.address || announcement.peripheral?.id
