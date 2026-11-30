import {EventLogger} from 'gd-eventlog';
import BleCyclingPowerDevice from './sensor.js';
import BleAdapter from '../base/adapter.js';
import { PowerData } from './types.js';
import {  BleDeviceSettings, IBlePeripheral } from '../types.js';
import { DeviceProperties,IncyclistBikeData,IncyclistAdapterData,IncyclistCapability, ControllerConfig, IAdapter  } from '../../types/index.js';
import PowerMeterCyclingMode from '../../modes/power-meter.js';
import { LegacyProfile } from '../../antv2/types.js';
import { UpdateRequest } from '../../modes/types.js';


export default class PwrAdapter extends BleAdapter<PowerData,BleCyclingPowerDevice>{  
    protected static INCYCLIST_PROFILE_NAME:LegacyProfile = 'Power Meter'
    protected static controllers: ControllerConfig = {
        modes: [PowerMeterCyclingMode],
        default: PowerMeterCyclingMode
    }
    distanceInternal: number = 0;

    constructor( settings:BleDeviceSettings, props?:DeviceProperties) {
        super(settings,props);

        this.logger = new EventLogger('Ble-CP')

        this.device = new BleCyclingPowerDevice( this.getPeripheral() , {logger: this.logger})
        this.capabilities = [ 
            IncyclistCapability.Power, IncyclistCapability.Cadence, IncyclistCapability.Speed
        ]

        
    }

    isSame(device:IAdapter):boolean {
        if (!(device instanceof PwrAdapter))
            return false;        
        return this.isEqual(device.settings as BleDeviceSettings)
    }

    updateSensor(peripheral:IBlePeripheral) {
        this.device = new BleCyclingPowerDevice( peripheral, {logger:this.logger})
    }

   
    getProfile():LegacyProfile {
        return 'Power Meter';
    }

    getDisplayName() {
        const name = this.getName()
        const {instantaneousPower: power} = this.deviceData;
        const powerStr = power ? ` (${power})` : '';
        return `${name}${powerStr}`
    }


    protected async checkCapabilities():Promise<void> {
        if (this.addHeartRateCapability())
            this.emitCapabilitiesChanged()
    }

    mapData(deviceData:PowerData): IncyclistBikeData{
        // update data based on information received from ANT+PWR sensor
        const data = {
            isPedalling: false,
            power: 0,
            pedalRpm: undefined,
            speed: 0,
            heartrate:0,
            distanceInternal:0,        // Total Distance in meters             
            slope:undefined,
            time:undefined
        }

        data.power = deviceData?.instantaneousPower ??data.power;
        data.pedalRpm = deviceData?.rpm ??data.pedalRpm ;
        data.time = deviceData?.time ??data.time;
        data.heartrate = deviceData?.heartrate ??data.heartrate;
        data.isPedalling = data.pedalRpm>0 || (data.pedalRpm===undefined && data.power>0);
        return data;
    }

    transformData( bikeData:IncyclistBikeData): IncyclistAdapterData {
       
        if ( bikeData===undefined)
            return;
   
        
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

    async stop():Promise<boolean> {
        const stopped = await super.stop();
        if (stopped)
            this.distanceInternal = 0;
        return stopped;

    }

    
    async sendUpdate(request: any): Promise<UpdateRequest|void> {
        try {
            if (this.isPaused() || this.isStopped())
                return;

            return this.getCyclingMode().buildUpdate(request) 
        }
        catch(err) {
             this.logEvent({message:'Error',fn:'BleCP:sendUpdate',error:err.message })
        }       
    }

}

