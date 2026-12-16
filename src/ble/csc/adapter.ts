import {EventLogger} from 'gd-eventlog';
import BleAdapter from '../base/adapter.js';
import {  BleDeviceSettings, IBlePeripheral } from '../types.js';
import { DeviceProperties,IncyclistCapability, IAdapter, IncyclistAdapterData, ControllerConfig, IncyclistBikeData  } from '../../types/index.js';
import { LegacyProfile } from '../../antv2/types.js';
import {BleCyclingSpeedCadenceDevice} from './sensor.js';
import { CSCData } from './types.js';
import ICyclingMode from '../../modes/types.js';
import SpeedCyclingMode from '../../modes/speed.js';


export class BleCSCAdapter extends BleAdapter<CSCData,BleCyclingSpeedCadenceDevice>{  
    protected static INCYCLIST_PROFILE_NAME:LegacyProfile = 'Speed + Cadence Sensor'
    protected static CAPABILITIES:IncyclistCapability[] = [ IncyclistCapability.Speed, IncyclistCapability.Cadence]
    protected static controllers: ControllerConfig = {
        modes: [SpeedCyclingMode],
        default: SpeedCyclingMode
    }
    

    constructor( settings:BleDeviceSettings, props?:DeviceProperties) {
        super(settings,props);

        this.logger = new EventLogger('Ble-CSC')

        this.device = new BleCyclingSpeedCadenceDevice( this.getPeripheral() , {logger: this.logger})
        // copy: capabilities are added per device
        this.capabilities = [...BleCSCAdapter.CAPABILITIES]
    }

    // the sensor announces that it measures the wheel (CSC Feature)
    protected wheelAnnounced = false

    protected async checkCapabilities():Promise<void> {
        const before = this.capabilities.join(',')

        const sensor = this.getSensor()
        if (!sensor)
            return

        // must be decided before the first await: data of the device can already arrive while the features are
        // read, and a missing capability would remove the heart rate selection of the user
        this.addHeartRateCapability()

        const features = await sensor.getFeatures()
        if (features && (features.wheelRevolutionData !== undefined || features.crankRevolutionData !== undefined)) {
            this.wheelAnnounced = !!features.wheelRevolutionData
            // some sensors announce wheel support, but only send crank data
            const wheelMissing = sensor.getWheelDataState() === 'absent'
            const supported = BleCSCAdapter.CAPABILITIES.filter(c =>
                (c !== IncyclistCapability.Speed || (features.wheelRevolutionData && !wheelMissing)) &&
                (c !== IncyclistCapability.Cadence || features.crankRevolutionData)
            )
            const heartrate = this.capabilities.filter(c => c === IncyclistCapability.HeartRate)
            this.capabilities = [...supported, ...heartrate]
        }

        if (before !== this.capabilities.join(','))
            this.emitCapabilitiesChanged()
    }


    onDeviceData(deviceData:CSCData) {
        super.onDeviceData(deviceData)
        this.verifyWheelData()
    }

    /**
     * The CSC Feature only tells what a sensor could do, the measurements tell what it does:
     * speed is only offered if the sensor really sends wheel data
     */
    protected verifyWheelData():void {
        if (!this.wheelAnnounced)
            return

        const state = this.getSensor()?.getWheelDataState()
        const hasSpeed = this.capabilities.includes(IncyclistCapability.Speed)

        if (state === 'absent' && hasSpeed) {
            this.capabilities = this.capabilities.filter(c => c !== IncyclistCapability.Speed)
            this.emitCapabilitiesChanged()
        }
        else if (state === 'present' && !hasSpeed) {
            this.capabilities = [IncyclistCapability.Speed, ...this.capabilities]
            this.emitCapabilitiesChanged()
        }
    }

    isSame(device:IAdapter):boolean {
        if (!(device instanceof BleCSCAdapter))
            return false;        
        return this.isEqual(device.settings as BleDeviceSettings)
    }

    updateSensor(peripheral:IBlePeripheral) {
        this.device = new BleCyclingSpeedCadenceDevice( peripheral, {logger:this.logger})
    }

   
    getProfile():LegacyProfile {
        return BleCSCAdapter.INCYCLIST_PROFILE_NAME
    }

    getDisplayName() {
        return this.getName()        
    }

    mapData(deviceData:CSCData): IncyclistAdapterData & Partial<IncyclistBikeData>{
        const {cadence, speed=0, heartrate}  = deviceData
        // speed is already in km/h from sensor
        return {cadence, pedalRpm:cadence, speed, ...(heartrate===undefined ? {} : {heartrate})}
    }

    transformData( bikeData:IncyclistBikeData): IncyclistAdapterData {
      
        if ( bikeData===undefined)
            return {};
   
        
        let data =  {
            speed: bikeData.speed,
            power: bikeData.power,
            cadence: bikeData.pedalRpm,
            timestamp: Date.now()
        } as IncyclistAdapterData;

        if (bikeData.time)
            data.deviceTime = bikeData.time

        if (this.hasCapability(IncyclistCapability.HeartRate))
            data.heartrate = bikeData.heartrate

        this.data = data
        return data;
    }



    setCyclingMode(mode: string | ICyclingMode, settings?: any, sendInitCommands?: boolean): void { 
        super.setCyclingMode(mode,settings,sendInitCommands)        

        // set wheel circumference (in m)
        try { 
            const wc = this.getCyclingMode().getSetting('wc')  // setting is in mm
            this.getSensor().setWheelCircumference( wc / 1000)
                .catch( err => this.logEvent({message:'error',fn:'setWheelCircumference', error:err.message}))
        }
        catch { /*ignore */}
    }

}

