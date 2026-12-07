import { PowerData } from './types.js';
import {CSP, CSP_MEASUREMENT,CSP_FEATURE, HR_MEASUREMENT}  from '../consts.js'
import { HeartRateMeasurement, isMeasurementStale } from '../characteristics/hr/measurement.js';
import { matches } from '../utils.js';
import { LegacyProfile } from '../../antv2/types.js';
import { BleProtocol } from '../types.js';
import { TBleSensor } from '../base/sensor.js';
import { CrankCadenceCalculator } from '../crank-cadence.js';


export default class BleCyclingPowerDevice extends TBleSensor {
    static readonly profile: LegacyProfile = 'Power Meter'
    static readonly protocol:BleProtocol = 'cp'
    static readonly services =  [CSP];
    static readonly characteristics =  [ CSP_MEASUREMENT, CSP_FEATURE, '2a5d', '2a3c' ];
    // higher than heart rate: devices offering both services are power meters that also deliver heart rate
    static readonly detectionPriority = 3;

    instantaneousPower: number = undefined;
    balance: number = undefined;
    accTorque:number = undefined;
    rpm: number = undefined
    time: number = undefined
    protected crankCadence = new CrankCadenceCalculator()
    protected hrm = new HeartRateMeasurement()
    protected tsPower: number|undefined

    parsePower(_data: Uint8Array):PowerData {
        const data:Buffer = Buffer.from(_data);
        try {
            let offset = 4;
            const flags = data.readUInt16LE(0)

            this.instantaneousPower = data.readUInt16LE(2)
            
            if ( flags&0x1)  
                this.balance = data.readUInt8(offset++);
            if ( flags&0x4)  {
                this.accTorque = data.readUInt16LE(offset);
                offset+=2;
            }

            if ( flags&0x10)  {  // wheel revolutions
                offset+=6
            }
            if ( flags&0x20)  {  // crank revolutions
                const crankData = { 
                    revolutions: data.readUInt16LE(offset),
                    time: data.readUInt16LE(offset+2)
                }
                const {rpm,time} = this.crankCadence.update(crankData)
                this.rpm = rpm;
                this.time = time;
            }
            
        }
        catch  { 

        }
        return {...this.getPowerData(), raw:`2a63:${data.toString('hex')}`}
    }

    protected getPowerData():PowerData {
        const {instantaneousPower, balance,accTorque,rpm,time} = this
        const heartrate = this.hrm?.getValue()
        return {instantaneousPower, balance,accTorque,rpm,time, ...(heartrate===undefined ? {} : {heartrate})}
    }

    /**
     * Record for a heart rate notification: contains the last power data as well, as every record replaces the
     * previous one. Power and cadence are reported as 0 once they are outdated
     */
    protected getHeartRateRecord(data:Buffer):PowerData {
        const {raw} = this.hrm.parse(data)
        const res = {...this.getPowerData(), raw}

        if (isMeasurementStale(this.tsPower)) {
            if (res.instantaneousPower!==undefined) res.instantaneousPower = 0
            if (res.rpm!==undefined) res.rpm = 0
        }
        return res
    }

    protected getRequiredCharacteristics():Array<string> {
        // a missing heart rate characteristic is only logged, the subscription still succeeds
        return [CSP_MEASUREMENT, HR_MEASUREMENT]
    }

    onData(characteristic:string,characteristicData: Buffer):boolean {       
        const data = Buffer.from(characteristicData);
        const hasData = super.onData(characteristic,data);
        if (!hasData) 
            return false;



        if ( matches(characteristic,CSP_MEASUREMENT)) { //  name: 'Cycling Power Measurement',
            this.tsPower = Date.now()
            const res = this.parsePower(data)
            this.emit('data', res)
            return false;
        }
        if ( matches(characteristic,HR_MEASUREMENT)) { 
            this.emit('data', this.getHeartRateRecord(data))
            return false;
        }
        return true;
  
    }

    reset() {
        this.instantaneousPower = undefined;
        this.balance = undefined;
        this.accTorque = undefined;
        this.rpm = undefined
        this.time = undefined
        this.crankCadence = new CrankCadenceCalculator()
        // guarded: TBleSensor's constructor calls reset() before this class's own field initializers have run
        this.hrm?.reset()
        this.tsPower = undefined
    }

}

