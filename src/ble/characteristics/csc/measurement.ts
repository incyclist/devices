import { DEFAULT_WHEEL_CIRCUMFERENCE } from "../../../base/consts.js";
import { CrankData } from "../../cp/index.js";
import { CharacteristicParser, Feature } from "../types.js";
import { CrankCadenceCalculator } from "../../crank-cadence.js";

export type CyclingCadenceAndSpeed = {
    cadence?: number    // rpm
    speed?:number       // m/s
    heartrate?:number   // bpm, only for sensors that also offer the Heart Rate service
    raw?:string
}

export class CscMeasurement implements CharacteristicParser<CyclingCadenceAndSpeed> {

    // seedOnFirstSample=true matches this class's own prior behavior exactly - see
    // ../../crank-cadence.js
    protected crankCadence = new CrankCadenceCalculator(true)
    protected prevWheelData: CrankData = undefined
    protected currentWheelData: CrankData = undefined

    protected timeOffset: number = 0
    protected cw: number = DEFAULT_WHEEL_CIRCUMFERENCE

    constructor(protected data: CyclingCadenceAndSpeed={}) {}

    setWheelCircumference(wheelCircumference):void {
        this.cw = wheelCircumference 
    }

    getWheelCircumference():number {
        return this.cw
    }


    parse(buffer: Buffer, features?: Feature): CyclingCadenceAndSpeed {
        const data:Buffer = Buffer.from(buffer);
        
        
        let offset = 0;


        const flags = data.readUInt8(offset); offset++;
        if (flags & 0x01) {  // wheel revolutions
            const wheelData = { 
                revolutions: data.readUInt32LE(offset),
                time: data.readUInt16LE(offset+4)
            }
            const {speed} = this.parseWheelData(wheelData)                

            this.data.speed = speed;         
            offset+=6;
        }
        if (flags & 0x02) {  // crank revolutions
            const crankData = { 
                revolutions: data.readUInt16LE(offset),
                time: data.readUInt16LE(offset+2)
            }
            const {rpm} = this.crankCadence.update(crankData)
            this.data.cadence = rpm;
        }

        this.data.raw = data.toString('hex')
        return this.data;

    }

    protected parseWheelData(wheelData) {
        if (!this.prevWheelData) {
            this.prevWheelData= {...wheelData, cntUpdateMissing:-1}
            return {}
        }

        const c = this.currentWheelData = wheelData
        const p = this.prevWheelData;
        let speed = this.data.speed;
        
        let hasUpdate = c.time!==p.time;

        if ( hasUpdate) { 
            let time = c.time - p.time //+ c.time<p.time ? 0x10000: 0
            let revs = c.revolutions - p.revolutions //+ c.revolutions<p.revolutions ? 0x10000: 0

            if (c.time<p.time) {
                 time+=0x10000;
                 this.timeOffset+=0x10000;
                 
            }

            const seconds = time/1024
            
            const rps = revs/seconds
            speed = rps * this.cw  *3.6  // km/h
        }
        else if ( p.cntUpdateMissing<0 || p.cntUpdateMissing>2) {
            speed = 0;            
        }


        const cntUpdateMissing = p.cntUpdateMissing;
        this.prevWheelData = this.currentWheelData
        if ( hasUpdate)  
            this.prevWheelData.cntUpdateMissing = 0;
        else 
            this.prevWheelData.cntUpdateMissing = cntUpdateMissing+1;

        return {speed, time:this.timeOffset+c.time }
    }

    reset() {
        this.data = {}
        this.crankCadence = new CrankCadenceCalculator(true)
        this.prevWheelData = undefined
        this.currentWheelData = undefined
        this.timeOffset = 0
    }


}