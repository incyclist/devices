import { EventEmitter } from "events";
import { EventLogger } from "gd-eventlog";
import { DeviceProperties, DeviceSettings, DeviceStartProperties, IncyclistInterface, IncyclistScanProps,InterfaceProps } from "../types/index.js";


export type BleProtocol = 'hr' | 'fm' | 'cp' | 'tacx' | 'wahoo' | 'bkool' | 'elite' | 'csc' | 'zwift-play' | 'openbikecontrol'
export type BleInterfaceState  =  'unknown' | 'resetting' | 'unsupported' | 'unauthorized' | 'poweredOff'|  'poweredOn'


export interface BleBinding extends EventEmitter {
    startScanning(serviceUUIDs?: string[], allowDuplicates?: boolean, callback?: (error?: Error) => void): void;
    stopScanning(callback?: () => void): void;
//    open(): {err: Error, opened: boolean}
    pauseLogging()
    resumeLogging()
    setServerDebug(enabled:boolean)
    _bindings: any;
    state: BleInterfaceState;
    on(eventName: string | symbol, listener: (...args: any[]) => void):this

    /**
     * Optional: announces the full set of BLE service UUIDs supported by this library.
     *
     * Bindings that must know the supported services upfront implement this —
     * e.g. the WebBluetooth binding (Linux desktop), which has to pass them as
     * `optionalServices` when requesting device access. Noble bindings do not
     * implement it; callers must feature-detect (`binding.setSupportedServices?.(...)`).
     */
    setSupportedServices?(serviceUUIDs: string[]): void
}


/** 
 * Advertisement as provided by the binding (Noble library)
 **/

export interface BleRawAdvertisement  {
    address?: string
    localName?:string
    serviceUuids?:string[]
    rssi?: number,
}



/** 
 * Peripheral as provided by the binding (Noble library)
 * this will be used as interface to communicate with the device
 **/
export interface BleRawPeripheral extends EventEmitter{
    id?: string;
    address?: string;
    name?: string;
    services: any[];
    advertisement: any;
    state: string

    connectAsync(): Promise<void>;
    disconnectAsync(): Promise<void>;

    disconnect( cb:(err?:Error)=>void ): Promise<void>;
    discoverSomeServicesAndCharacteristicsAsync(serviceUUIDs: string[], characteristicUUIDs: string[]): Promise<DiscoverResult>;
    discoverServicesAsync?(serviceUUIDs: string[]): Promise<BleService[]>;
}


export interface PeripheralAnnouncement {
    name        : string
    serviceUUIDs: string[]
    transport:    string  
}

export interface ServiceData  {
    uuid: string,
    data: Buffer
}

export interface BlePeripheralAnnouncement extends PeripheralAnnouncement { 
    advertisement: any;
    manufacturerData?: Buffer;
    serviceData?: Array<ServiceData>
    peripheral: BleRawPeripheral
    /** side reported by a half of a twin controller, where the announcement does not tell it */
    side?: BleTwinSide
}

export interface BlePeripheralInfo {
    id: string;
    uuid: string
    address: string;
    addressType: string;
    advertisement: any;
    rssi: number;
    serviceUUIDs: string[]
    stats: string
}



export interface BleScanProps extends IncyclistScanProps{
    protocol?: BleProtocol
    protocols?: BleProtocol[]    
    isBackgroundScan?: boolean    
}



export interface BleDeviceConstructProps extends BlePeripheralAnnouncement {
    log?: boolean;
    logger?: EventLogger;    
}

export interface BleDeviceIdentifier { 
    id?: string;
    address?: string;    
    name?: string;
}

export type BleTwinSide = 'left'|'right'

export interface BleTwinHalf {
    address: string
    id?: string
}

/**
 * - connected:  the link is up
 * - connecting: the link is being set up, or is silent and about to be set up again
 * - found:      switched on and in range, but no link
 * - not-found:  not seen
 */
export type BleTwinHalfState = 'connected'|'connecting'|'found'|'not-found'

export interface BleTwinHalfStatus {
    /** undefined as long as the side of the half is not known */
    side?: BleTwinSide
    address: string
    state: BleTwinHalfState
}

/** The connection state of each half of a controller with two halves */
export interface BleTwinConnectionState {
    halves: BleTwinHalfStatus[]
}

export interface BleDeviceSettings extends DeviceSettings {
    id?: string;
    protocol: BleProtocol;
    profile?:string; // Legacy
    address?: string;    
    name?: string;
    services?: string
    /** set for one half of a controller with two halves */
    side?: BleTwinSide
    /** set once both halves of a controller are known to belong together */
    halves?: Partial<Record<BleTwinSide,BleTwinHalf>>
}


export interface BleDeviceProperties extends DeviceProperties {
    wheelDiameter?:number, 
    gearRatio?:number
}

export interface BleStartProperties extends DeviceStartProperties {
    wheelDiameter?:number, 
    gearRatio?:number
    restart?:boolean
    scanOnly?:boolean
}

export interface BleInterfaceProps extends InterfaceProps {
    binding?: BleBinding
    timeout?: number;
    reconnect?: boolean;
}



export type DiscoverResult = {
    services: BleService[]
    characteristics: BleRawCharacteristic[]
}



export type BleProperty = 'notify' | 'read' | 'write' | 'writeWithoutResponse' | 'indicate'

export interface BleCharacteristic  {
    uuid: string;
    properties: BleProperty[];
    name?: string
    _serviceUuid?: string
}

export interface BleRawCharacteristic extends BleCharacteristic, EventEmitter {
    subscribe( callback: (err:Error|undefined)=>void): void
    unsubscribe( callback: (err:Error|undefined)=>void): void
    read( callback: (err:Error|undefined, data:Buffer)=>void): void
    write(data:Buffer, withoutResponse:boolean,callback?: (err:Error|undefined)=>void): void
}


export type BleService = {
    uuid: string;
    characteristics?: BleCharacteristic[]
}


export type BleCommsConnectProps = {
    timeout?: number;
    reconnect?: boolean;
}


export interface BleWriteProps {
    withoutResponse?: boolean;
    timeout?: number
    /**
     * Optional cancellation signal (FIXES_BACKLOG #25). When aborted while a write() is still
     * waiting for its response, the in-flight write settles immediately and cleans up its own
     * 'data' listener on the characteristic, instead of being abandoned until its own timeout
     * (or forever, if none was given).
     */
    signal?: AbortSignal
}



export interface ConnectState  {
    isConnecting: boolean;
    isConnected: boolean;
    isDisconnecting: boolean;
}
export type BleDeviceInfo = {
    manufacturer?: string;
    hwRevision?: string;
    swRevision?: string;
    fwRevision?: string;
    model?:string;
    serialNo?: string;

}
export interface IBleInterface<T extends PeripheralAnnouncement> extends IncyclistInterface {
    pauseLogging(debugOnly?: boolean): void;
    resumeLogging():void;
    isLoggingPaused():boolean
    logEvent(event:any):void;
    logError(err: Error, fn: string, args?:any):void;

    createPeripheral(announcement: T):IBlePeripheral
    createPeripheralFromSettings(settings:DeviceSettings):IBlePeripheral
    createDeviceSetting(announcement: T):DeviceSettings
    waitForPeripheral(settings:DeviceSettings): Promise<IBlePeripheral>
    // settles (rejects) a specific device's still-pending waitForPeripheral(), if any - lets a
    // cancelled/timed-out start interrupt that wait immediately instead of leaving it to its own,
    // much longer, internal timeout. Optional: an interface whose waitForPeripheral() has no
    // comparable internal wait (or settles quickly on its own) doesn't need one.
    cancelWait?(settings:DeviceSettings): void
    pauseDiscovery?():Promise<void>
    resumeDiscovery?():Promise<void>

    // the service UUIDs of all currently-registered sensor implementations (BleAdapterFactory) -
    // the same list announced upfront to bindings that need it (e.g. WebBluetooth's optionalServices).
    // A service outside this set is one no implemented sensor type ever uses, so it's irrelevant to
    // any completeness check - see FIXES_BACKLOG #26.
    getSupportedServices(): string[]
}


export interface IBlePeripheral {
    services: BleService[];

    connect(): Promise<boolean>;
    disconnect(): Promise<boolean>;

    isConnected():boolean
    isConnecting():boolean

    onDisconnect( callback:()=>void):void

    discoverServices(): Promise<string[]>;
    discoverCharacteristics(serviceUUID: string): Promise<BleCharacteristic[]>;

    subscribe(characteristicUUID: string, callback: (characteristicUuid: string, data:Buffer) => void): Promise<boolean>;
    unsubscribe(characteristicUUID: string): Promise<boolean>;
    subscribeAll?(callback: (characteristicUuid: string, data: Buffer) => void): Promise<boolean>
    subscribeSelected(characteristics:string[], callback: (characteristicUuid: string, data: Buffer) => void): Promise<boolean>

    read(characteristicUUID: string): Promise<Buffer>;
    write(characteristicUUID: string, data: Buffer, options?: BleWriteProps): Promise<Buffer>;

    getManufacturerData?():Buffer
    getInfo():BleDeviceIdentifier
    getAnnouncedServices(): string[]
    getDiscoveredServices(): string[]
    /** the UUIDs of the characteristics discovered so far */
    getKnownCharacteristics?(): string[]

    getInterface():IBleInterface<any>

    /**
     * After a reconnect: which characteristics that the peripheral exposed before are missing now,
     * and which of those had been read/written/subscribed to (`missingUsed`)
     */
    verifyCharacteristics?():Promise<{missing:string[], missingUsed:string[]}>

    /** tells the BLE stack that the link is gone, before a reconnect is attempted. Never rejects */
    releaseLink?():Promise<void>

}

export interface IBleSensor extends EventEmitter  {
    startSensor(): Promise<boolean>;
    stopSensor(): Promise<boolean>;

    reset():void
    isConnected():boolean
    isReady():boolean
    read(characteristicUUID: string): Promise<Buffer>;
    write(characteristicUUID: string, data: Buffer, options?: BleWriteProps): Promise<Buffer>;
}

