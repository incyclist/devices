import ICyclingMode,{ CyclingMode, UpdateRequest } from "../modes/types.js";
import { DeviceProperties, DeviceSettings,ControllerConfig, IAdapter, OnDeviceDataCallback,IncyclistCapability,IncyclistAdapterData,User, UpdateRequestInput  } from "../types/index.js";
import { EventLogger } from "gd-eventlog";
import { EventEmitter } from "node:events";
import { DEFAULT_PROPS, DEFAULT_USER_WEIGHT, DEFAULT_BIKE_WEIGHT } from "./consts.js";
import { sleep } from "../utils/utils.js";


export default class IncyclistDevice<P extends DeviceProperties> 
                extends EventEmitter 
                implements IAdapter  {

    onDataFn: OnDeviceDataCallback;
    settings: DeviceSettings;
    lastUpdate?: number;
    updateFrequency: number;

    capabilities: IncyclistCapability[]
    started: boolean
    stopped: boolean
    paused: boolean;
    scanning: boolean

    protected props: P
    protected cyclingMode: ICyclingMode;
    protected modes: Record<string,ICyclingMode> = {}
    protected logger: EventLogger
    protected static controllers:ControllerConfig = {}
    protected user:User
    protected data:IncyclistAdapterData
    protected debugLogEnabled: boolean
    protected logPaused



    /**
        * @param {DeviceSettings}   settings    A Json Object that defines all neccessary parameters of the device (interface, port, ...)
        * @param {DeviceProperties} settings    Adapter Specific Configuration Properties ( e.. User/ User weight, Bike weight, ...)
    */
    constructor( settings:DeviceSettings, props?:P) {
        super();


        this.onDataFn = undefined;
        this.settings = settings;
        this.props = props|| {} as unknown as P
        this.capabilities = []
        this.started = false;
        this.stopped = false;
        this.paused = false
        this.scanning = false
        this.user = {}
        this.data = {}
        this.cyclingMode = this.getDefaultCyclingMode()
        this.debugLogEnabled = false
    
    }
    supportsVirtualShifting(): boolean {
        return false
    }

    requiresVirtualShiftingOptIn(): boolean {
        return false
    }

    getLogger(): EventLogger { return this.logger}

    isDebugEnabled() {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = global.window as any
  
        if (w?.DEVICE_DEBUG||process.env.BLE_DEBUG || process.env.ANT_DEBUG) {
            return true;
        }
        return false;
    }

    pauseLogging():void {
        this.logPaused = true
    }

    resumeLogging(): void {
        this.logPaused = false
    }

    isLogPaused():boolean {
        return this.logPaused
    }

    logEvent( event:any) {

        if (!this.logger || this.paused || this.logPaused)
            return;

        if (this.isDebugEnabled() && !this.debugLogEnabled)
            this.initDebugLog()

        this.logger.logEvent(event)

    }


    // --------------------------------------------------------
    // Adapter Interface
    // --------------------------------------------------------
    getName():string { 
        return this.settings.name
    }
    getID():string { return ''}

    getUniqueName(): string {
        throw new Error("Method not implemented."); 
    } 
    getDisplayName():string { 
        return this.getName()
    }
    getSettings(): DeviceSettings {
        return this.settings;
    }

    isSame(adapter:IAdapter):boolean {throw new Error("Method not implemented.");}
    isEqual(settings: DeviceSettings):boolean {throw new Error("Method not implemented.");}

    getInterface(): string {
        return  typeof this.settings.interface==='string' ? this.settings.interface : this.settings.interface.getName()
    }

    isReconnecting():boolean {
        return false
    }

    async restart(pause?:number):Promise<boolean> {

        this.logger.logEvent({message:'restarting device',  device:this.getName()})
        const stopped = await this.stop();
        if (!stopped && !this.isStopped()) {
            this.logger.logEvent({message:'restarting device - stop failed',  device:this.getName()})
            return false;
        }

        if (pause)
            await sleep(pause)

        return await this.start()
    }

    check(): Promise<boolean> {throw new Error("Method not implemented.");}
    start(props?: DeviceProperties): Promise<boolean> { throw new Error("Method not implemented.");}
    stop(): Promise<boolean> { throw new Error("Method not implemented.");}
    
    async pause(): Promise<boolean> {
        if (this.isStarted() && !this.isStopped())
            this.logEvent( {message:'pausing device', device:this.getName()})

        this.paused = true;
        return true;
    }

    async resume(): Promise<boolean> {
        if (this.isStarted() && !this.isStopped())
            this.logger?.logEvent( {message:'resuming device', device:this.getName()})
        this.paused = false;
        return true;
    }
    connect():Promise<boolean> { throw new Error('not implemented') }
    close():Promise<boolean> { throw new Error('not implemented') }

    resetData():void {
        delete this.lastUpdate
    }


    // --------------------------------------------------------
    // Sensor interface
    // --------------------------------------------------------
    getControllerInfo():ControllerConfig|undefined {
        const a = this.constructor as typeof IncyclistDevice<P> 
        const config = a.controllers
        if (!config)
            return undefined;

        if (config.modes &&  config.modes.length>0) {
            if (!config.default) 
                config.default = config.modes[0]
            return config
        }

        return undefined
    }

    isControllable(): boolean {
        if (!this.getControllerInfo())
            return false;
        return true;
    }   

    getCapabilities(): IncyclistCapability[] { return this.capabilities }
    hasCapability(capability: IncyclistCapability):boolean {         
        return this.capabilities.find(c => c===capability)!==undefined
    }
    addCapability(capability:IncyclistCapability ):void {
        if (!this.capabilities.includes(capability))
            this.capabilities.push(capability)
    }
    getMaxUpdateFrequency(): number {
        return this.updateFrequency;
    }
    setMaxUpdateFrequency(value: number) {
        this.updateFrequency = value;
    }
    update() {throw new Error("Method not implemented."); }


    // --------------------------------------------------------
    // Bike Interface
    // --------------------------------------------------------

    setCyclingMode(mode: string | ICyclingMode, settings?: any, sendInitCommands?: boolean): void {
        if (!this.isControllable() || !mode)
            return;

        const selectedMode :ICyclingMode = this.createOrGetMode(mode)
        this.cyclingMode = selectedMode;        
        this.cyclingMode.setSettings(settings);
    
    }

    createMode(ModeClass:typeof CyclingMode):ICyclingMode {
        try {
            const mode = new ModeClass(null)
            return this.createOrGetMode(mode.getName(), false)
        }
        catch(err) {
            this.logEvent({message:'error', error:err.message, stack:err.stack, mode: ModeClass?.name})
        }
    }
 


    protected createOrGetMode(mode: string | ICyclingMode, useCurrent:boolean=true) {
        if ( typeof mode === 'string') {

            if (useCurrent && this.cyclingMode && mode===this.cyclingMode?.getName() && this.isModeSupported(mode)) {
                return  this.cyclingMode
            }

            const supported = this.getSupportedCyclingModes();
            const CyclingModeClass = supported.find( M => { const m = new M(null); return m.getName() === mode })

            if (CyclingModeClass) {
                this.modes[mode] = this.modes[mode] ?? new CyclingModeClass(this)
                    
                return this.modes[mode];    
            }
            else {
                return this.getDefaultCyclingMode();
            }
        }
        

        if (mode.getName()===this.cyclingMode?.getName()) {
            return this.cyclingMode
        }

        return mode;
    }




    /**
     * Allows adapters to veto the "keep the current mode" shortcut in createOrGetMode(),
     * e.g. once device capabilities are known and the current mode is not supported
     */
    protected isModeSupported(_modeName:string):boolean {
        return true
    }

    getSupportedCyclingModes() : Array<typeof CyclingMode>  {
        if (!this.isControllable())
            return [];
        const config = this.getControllerInfo()    
        return config.modes
    }

    getCyclingMode(): ICyclingMode {
        if (this.isControllable())
            return this.cyclingMode
    }

    getDefaultCyclingMode(): ICyclingMode {
        if (!this.isControllable())
            return;

        const config = this.getControllerInfo()    
        const C = config.default

        try {
            return this.createMode(C)
        }
        catch(err) {
            this.logEvent({message:'error', error:err.message, fn:'getDefaultCyclingMode', stack:err.stack})

        }
    }

    setBikeProps(props: P): void {
        const {user,userWeight} = props||{}

        if (user) 
            this.setUser(user)
        if (userWeight)
            this.user.weight = userWeight

        const keys = Object.keys(props)
        keys.forEach( k=> {
            const p = props[k]
            if (p===null) 
                delete this.props[k]
            else if (p!==undefined)
                this.props[k] = p;
        })
    }

    async sendInitCommands():Promise<boolean> {
        return false;
    }

    async sendUpdate(request: UpdateRequestInput):Promise<UpdateRequest|void> { 
        if (!this.isControllable())
            return;

        if (!request.enforced && (this.isPaused() || this.isStopped()))
            return;

        // in case the adapter is not able to control the device, we are calling the Cycling Mode to adjust slope
        // Otherwise the method needs to be overwritten
        if (this.hasCapability(IncyclistCapability.Control))
            throw new Error('method not implemented')
        
        return this.getCyclingMode().buildUpdate(request) 
    }

    setUser(user: User): void {
        this.user = user;
        if (!user.weight)
            this.user.weight = DEFAULT_USER_WEIGHT
    }

    getUser():User {
        return this.user

    }
    getWeight():number {
        const {user={},props=DEFAULT_PROPS} = this;
        const userWeight = user.weight||props.userWeight||DEFAULT_USER_WEIGHT;
        const bikeWeight = props.bikeWeight ||DEFAULT_BIKE_WEIGHT;
        return userWeight+bikeWeight
    }


    // --------------------------------------------------------
    // helpers
    // --------------------------------------------------------

    isUpdateWithinFrequency():boolean {
        const updateFrequency = this.getMaxUpdateFrequency()
        if (updateFrequency===-1 || updateFrequency===undefined)
            return true

        const ok =  (!this.lastUpdate || (Date.now()-this.lastUpdate)>updateFrequency)        
        return ok

    }

    canEmitData() {
        if (this.scanning)
            return this.isUpdateWithinFrequency();

        if (this.paused || this.stopped) {
            return false
        }

        return this.isUpdateWithinFrequency()
    }

    emitData(data:IncyclistAdapterData) {
        if (!this.canEmitData())
            return;

        if( this.onDataFn)
            this.onDataFn(data)
        this.emit('data', this.getSettings(), data)    
        this.lastUpdate = Date.now();    
    }


    isStopped() {
        return this.stopped;
    }
    isStarted() {
        return this.started;
    }
    isPaused() {
        return this.paused
    }

    getData() {
        return this.data
    }

    getStartProps(startProps?:P):P {

        if (startProps) {
            const current = this.props||{} as P
            this.props = {  ...current,...startProps}
        }

        return startProps??{} as P
    }

    //@deprecate  ( use on('data) instead)
    hasDataListeners() {
        return this.onDataFn || this.listenerCount('data')>0
    }

    //@deprecate  ( use on('data) instead)
    onData( callback: OnDeviceDataCallback ) {
        this.onDataFn = callback;
    }

    onScanStart() {
        this.scanning = true
    }

    onScanStop() {
        this.scanning = false

    }

    protected initDebugLog() {

        if (this.debugLogEnabled) {
            return;
        }

        if (this.isDebugEnabled() && this.logger) {

            const logText = `~~~ ${this.getInterface()}: ${this.logger.getName()}`            
            const logEvent = this.logger.logEvent.bind(this.logger)

            this.logger.logEvent = (event:any) => {
                try {
                    logEvent(event)
                } catch {}

                try {
                    console.log(logText,event)
                }
                catch {}

            }
            this.debugLogEnabled = true;
        }
        
    }


}

export type IncyclistDeviceAdapter = IncyclistDevice<DeviceProperties>



