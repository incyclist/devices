import {EventLogger} from 'gd-eventlog';
import { BleDeviceData } from '../../base/types.js';
import { LegacyProfile } from '../../../antv2/types.js';
import BleAdapter from '../../base/adapter.js';
import { BleZwiftPlaySensor } from './sensor.js';
import { DeviceProperties, IAdapter, IncyclistAdapterData, IncyclistCapability } from '../../../types/index.js';
import { BleDeviceSettings,  BleTwinHalf, BleTwinSide, IBleInterface, IBlePeripheral } from '../../types.js';
import { sleep } from '../../../utils/utils.js';
import { getAddresses } from './twin.js';

// how long the left half gets to show up, once only the right one was found
const LEFT_PREFERENCE_TIMEOUT = 5000

const SIDE_LABELS:Record<BleTwinSide,string> = { left:'L', right:'R' }
const SIDES:BleTwinSide[] = ['left','right']


export class ZwiftPlayAdapter extends BleAdapter<BleDeviceData,BleZwiftPlaySensor>{  
    protected static INCYCLIST_PROFILE_NAME:LegacyProfile = 'Controller'
    protected static CAPABILITIES:IncyclistCapability[] = [ IncyclistCapability.AppControl ]

    constructor( settings:BleDeviceSettings, props?:DeviceProperties) {
        super(settings,props);

        this.logger = new EventLogger('ZwiftPlay')

        this.device = new BleZwiftPlaySensor( this.getPeripheral() , {logger: this.logger})
        this.capabilities = ZwiftPlayAdapter.CAPABILITIES       
    }

    protected async checkCapabilities():Promise<void> {
        return ;
    }


    async startSensor():Promise<boolean> {    
        return await this.startControllerSensor( async ()=>{
            // which of the two halves is the best one to connect to can differ from start to start
            if (this.hasBothHalves() && !this.isConnected())
                await this.waitForPeripheral()
            return super.startSensor()
        })
    }

    /**
     * Waits for a half of the controller: the left one, as it delivers the buttons of both, otherwise the right one
     */
    async waitForPeripheral() {
        if (!this.hasBothHalves())
            return super.waitForPeripheral()

        const {halves} = this.getSettings()
        const ble = this.getBle()
        this.logEvent({message:'waiting for sensor ...',device:this.getName(),interface:this.getInterface(), address: halves.left.address})

        // the order matters: the first wait owns a scan which it may have to start
        const left = ble.waitForPeripheral(this.getHalfSettings(halves.left))
        const right = ble.waitForPeripheral(this.getHalfSettings(halves.right))
            .then( async peripheral => { 
                await sleep(this.getLeftPreferenceTimeout())
                return peripheral 
            })

        try {
            const peripheral = await Promise.any([left,right])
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
     * Reconnects to the left half, if the controller is currently connected to the right one and the left one has been
     * found meanwhile
     */
    async usePreferredHalf():Promise<void> {
        if (!this.hasBothHalves() || !this.isStarted())
            return

        const {left} = this.getSettings().halves
        const current = this.getSensor()?.getPeripheral()?.getInfo()?.address
        if (current===left.address || !this.isVisible(left))
            return

        this.logEvent({message:'switching to the left half', device:this.getName(), interface:this.getInterface()})
        await this.stop()
        await this.start()
    }

    protected getLeftPreferenceTimeout():number {
        return LEFT_PREFERENCE_TIMEOUT
    }

    protected cancelPeripheralWait(ble:IBleInterface<any>):void {
        if (!this.hasBothHalves())
            return super.cancelPeripheralWait(ble)

        const {halves} = this.getSettings()
        SIDES.forEach( side => ble.cancelWait?.(this.getHalfSettings(halves[side])))
    }

    // the address of a controller with two halves identifies the device, it does not follow the connected half
    protected updateSettings(peripheral: IBlePeripheral): void {
        if (!this.hasBothHalves())
            super.updateSettings(peripheral)
    }

    protected hasBothHalves():boolean {
        const {halves} = this.getSettings()
        return !!(halves?.left && halves?.right)
    }

    protected getHalfSettings(half:BleTwinHalf):BleDeviceSettings {
        const settings = {...this.getSettings(), address:half.address, id:half.id}
        delete settings.halves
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
        // the name of a controller with two halves changes with the halves which are found
        return this.hasBothHalves() || this.getUniqueName()===adapter.getUniqueName()
    }

    updateSensor(peripheral:IBlePeripheral) {
        this.device = new BleZwiftPlaySensor( peripheral, {logger:this.logger})
    }

   
    getProfile():LegacyProfile {
        return ZwiftPlayAdapter.INCYCLIST_PROFILE_NAME
    }

    getUniqueName(): string {

        return this.getName()
    }


    getName(): string {
        
        const settings:BleDeviceSettings = this.settings as BleDeviceSettings
        let name = settings.name
        if (settings.name==='Zwift-Ride') {
            if (this.device.getDeviceType()==='ride-left') name = name + '-L'
            if (this.device.getDeviceType()==='ride-right') name = name + '-R'
        }
        const id = (settings.id ?? settings.address ?? '').replace(/[:\-.]/g, '')
        const addressHash = id.length > 4 ? id.slice(-4).toUpperCase() : id.toUpperCase() 
        const label = this.getSideLabel()
        return label ? `${name} ${addressHash} (${label})` : `${name} ${addressHash}`
    }

    // L, R or L+R: the halves which are currently found. If none is, those which are known
    protected getSideLabel():string {
        const {side, halves} = this.getSettings()
        if (!halves)
            return side ? SIDE_LABELS[side] : ''

        const known = SIDES.filter( s=> !!halves[s])
        const found = known.filter( s=> this.isVisible(halves[s]))
        return (found.length>0 ? found : known).map( s=> SIDE_LABELS[s]).join('+')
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

