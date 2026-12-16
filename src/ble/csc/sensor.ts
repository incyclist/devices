import {CSC, CSC_MEASUREMENT,CSC_FEATURE, HR_MEASUREMENT}  from '../consts.js'
import { beautifyUUID, matches} from '../utils.js';
import { HeartRateMeasurement, isMeasurementStale } from '../characteristics/hr/measurement.js';
import { LegacyProfile } from '../../antv2/types.js';
import { BleProtocol } from '../types.js';
import { TBleSensor } from '../base/sensor.js';
import { CharacteristicParser } from '../characteristics/types.js';
import { CscMeasurement, CyclingCadenceAndSpeed, WheelDataState } from '../characteristics/csc/measurement.js';
import { BleCSCFeatures, CscFeatures } from '../characteristics/csc/features.js';
import { ISpeedSensor } from '../../types/sensor.js';


export class BleCyclingSpeedCadenceDevice extends TBleSensor implements ISpeedSensor{
    static readonly profile: LegacyProfile = 'Speed + Cadence Sensor'
    static readonly protocol:BleProtocol = 'csc'
    static readonly services =  [CSC];
    static readonly characteristics =  [ CSC_MEASUREMENT, CSC_FEATURE];
    // higher than heart rate: devices offering both services are cadence sensors that also deliver heart rate
    static readonly detectionPriority = 2;
    
    protected data : CyclingCadenceAndSpeed
    protected parsers: Record<string, CharacteristicParser<any>> = {}
    protected featureParser: CscFeatures
    protected measurement:CscMeasurement = new CscMeasurement()
    protected hrm = new HeartRateMeasurement()
    protected tsMeasurement: number|undefined

    constructor (peripheral, props?) {
        super(peripheral,props)
        this.data = {}

        this.featureParser = new CscFeatures()
        this.parsers[ beautifyUUID(CSC_MEASUREMENT)] = this.measurement 
    }
   

    protected getRequiredCharacteristics():Array<string> {
        // a missing heart rate characteristic is only logged, the subscription still succeeds
        return [CSC_MEASUREMENT, HR_MEASUREMENT]
    }

    async getFeatures():Promise<BleCSCFeatures> {
        try {
            const data = await this.read(CSC_FEATURE)
            const features = this.featureParser.parse(data)
            this.logEvent({message:'supported features',features, raw:data?.toString('hex')})
            return features

        }
        catch( err:any) {
            this.logEvent({message:'read failed',characteristic: CSC_FEATURE, reason:err.message})
            return {}
        }
    }

    onData(characteristic:string,characteristicData: Buffer):boolean {       
        const data = Buffer.from(characteristicData);
        const hasData = super.onData(characteristic,data);
        if (!hasData) 
            return false;

        if (matches(characteristic,HR_MEASUREMENT)) {
            this.onHeartRate(data)
            return true
        }

        const uuid = beautifyUUID( characteristic)
        const parser = this.parsers[uuid]
        if (!parser) {
            return false;
        }

        this.tsMeasurement = Date.now()
        const parsed =  parser.parse(data)
        this.data = {...this.data,...parsed}

        // we have detected negative speed values in production logs
        // adding some logs to allow further analysis
        if (this.data.speed!<0) {
            this.logEvent({message:'error', fn:'onData', error:'speed<0', speed:this.data.speed, raw:this.data.raw})
            return false
        }

        this.emit('data', this.data)
        return true;
  
    }

    /**
     * Emits a record for a heart rate notification: contains the last measurement as well, as every record replaces
     * the previous one. Speed and cadence are reported as 0 once they are outdated
     */
    protected onHeartRate(data:Buffer) {
        this.data = {...this.data, ...this.hrm.parse(data)}
        const res = {...this.data}

        const stale = isMeasurementStale(this.tsMeasurement)
        // an invalid (negative) speed must not be passed on either
        if (res.speed!==undefined && (stale || res.speed<0)) res.speed = 0
        if (res.cadence!==undefined && stale) res.cadence = 0

        this.emit('data', res)
    }

    reset() {
        this.data = {}
        this.tsMeasurement = undefined
        this.hrm?.reset()
        // guarded: TBleSensor's constructor calls reset() before this class's own field
        // initializers (incl. `measurement`) have run
        this.measurement?.reset()
    }

    protected onDisconnect() {
        super.onDisconnect()
        // a reconnect can mean the sensor's onboard cumulative counters have been reset (e.g. to 0).
        // Discard the parser's stale pre-disconnect baseline so the next notification is treated as
        // a fresh start (as the parser already does for the very first notification it ever sees),
        // instead of being diffed against stale state and producing a bogus (e.g. negative) reading.
        this.measurement.reset()
    }

    getWheelDataState():WheelDataState {
        return this.measurement.getWheelDataState()
    }

    async setWheelCircumference(wheelCircumference: number): Promise<void> {        
        this.measurement.setWheelCircumference(wheelCircumference)
    }
    getWheelCircumference(): number {
        return this.measurement.getWheelCircumference()
    }
}

