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

export type WheelDataState = 'unknown' | 'present' | 'absent'

// number of measurements without wheel data after which we assume that the sensor does not measure the wheel
const MIN_MEASUREMENTS_WITHOUT_WHEEL = 5

export class CscMeasurement implements CharacteristicParser<CyclingCadenceAndSpeed> {

    // seedOnFirstSample=true matches this class's own prior behavior exactly - see
    // ../../crank-cadence.js
    protected crankCadence = new CrankCadenceCalculator(true)
    protected prevWheelData: CrankData = undefined
    protected currentWheelData: CrankData = undefined

    // what the sensor really sends, which can differ from what it announces in the CSC Feature
    // (e.g. a cadence sensor that announces wheel revolution support). It is a property of the hardware
    // and therefore not cleared by reset()
    protected cntMeasurements = 0
    protected wheelSeen = false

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
        this.cntMeasurements++
        if (flags & 0x01)
            this.wheelSeen = true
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

    /**
     * Tells if the sensor sends wheel revolution data, based on the measurements received so far
     */
    getWheelDataState():WheelDataState {
        if (this.wheelSeen)
            return 'present'
        return this.cntMeasurements>=MIN_MEASUREMENTS_WITHOUT_WHEEL ? 'absent' : 'unknown'
    }

    reset() {
        this.data = {}
        this.crankCadence = new CrankCadenceCalculator(true)
        this.prevWheelData = undefined
        this.currentWheelData = undefined
        this.timeOffset = 0
    }


}