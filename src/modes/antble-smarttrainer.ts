import ICyclingMode, { CyclingModeConfig, CyclingModeProperyType, UpdateRequest } from "./types.js";
import PowerBasedCyclingModeBase from "./power-base.js";
import { IAdapter, IncyclistBikeData } from "../types/index.js";
import calc, { calculateVirtualSpeed } from "../utils/calculations.js";
import { intVal } from "../utils/utils.js";


export type VirtshiftMode = 'Disabled' |  'SlopeDelta' | 'Adapter' | 'Simulated';

const MIN_POWER = 25;
const SLOPE_PER_GEAR = 0.5              // % slope per gear when shifting is done by modifying the slope
const MAX_SLOPE_GEARS = 12              // limit of the gears that are added to the slope
const CADENCE_LOST_TIMEOUT = 3000       // ms without cadence before simulated shifting uses the slope
const CADENCE_SMOOTHING = 0.6           // share of a cadence change that is applied per second
export default class SmartTrainerCyclingMode extends PowerBasedCyclingModeBase implements ICyclingMode {

    protected static config ={
        name: "Smart Trainer",
        isSIM: true,
        description: "Calculates speed based on power and slope. Slope is set to the device",
        properties: [
            {key:'bikeType',name: 'Bike Type', description: '', type: CyclingModeProperyType.SingleSelect, options:['Race','Mountain','Triathlon'], default: 'Race'},
            {key:'slopeAdj', name:'Bike Reality Factor', description:'Percentage of slope that should be sent to the SmartTrainer. Should be used in case the slopes are feeling too hard', type: CyclingModeProperyType.Integer,default:100,min:0, max:200},
            {key:'slopeAdjDown', name:'Bike Reality Factor downhill', description:'Percentage of slope that should be sent during downhill sections. Should be used to avoid spinning out', type: CyclingModeProperyType.Integer,default:50,min:0, max:100},
        ]
    }

    protected gearDelta: number  = 0
    protected gear?: number
    protected tsStart?: number

    protected simPower?: number
    protected simSlope?: number
    protected maintainPower?: number
    protected prevData?:any
    protected prevSimPower?: number

    protected isRamping = false
    protected smoothedCadence?: number
    protected tsSmoothedCadence?: number
    protected hadCadence = false
    protected tsCadenceLost?: number
    protected tsDegraded?: number       // set while simulated shifting has to use the slope, due to missing cadence

    protected readonly gearRatios = [
        0.75, 0.87, 0.99, 1.11, 1.23, 1.38, 1.53, 1.68, 1.86, 2.04, 2.22, 2.40,
        2.61, 2.82, 3.03, 3.24, 3.49, 3.74, 3.99, 4.24, 4.54, 4.84, 5.14, 5.49
    ];


    constructor(adapter: IAdapter, props?:any) {
        super(adapter,props);
        this.initLogger('SmartTrainerMode')
    }


    getBikeInitRequest(): UpdateRequest {
        const virtshiftMode = this.getVirtualShiftMode();

        if (virtshiftMode==='Adapter' ) {
            this.gear = intVal(this.getSetting('startGear'))
            const gearRatio = this.gearRatios[this.gear-1]
            return {slope:0, gearRatio, isHub:true}
        }

        this.prevRequest = {slope:0}
        return { slope:0};
    }    

    checkForResetOrEmpty(request: UpdateRequest):UpdateRequest|undefined {
        if ( !request || request.reset  ) {
            this.prevRequest = {};
            return {reset:true} 
        }        

        if (request.slope===undefined && request.refresh && this.prevRequest && !this.isDegraded()) {
            return this.prevRequest
        }

    }

    resetConfig(): void {
        const config = this.getConfig()

        const virtshiftIdx = config.properties.findIndex(p => p.key==='virtshift');
        if (virtshiftIdx!==-1) {
            config.properties.splice(virtshiftIdx,1)
        }

        let startGearIdx = config.properties.findIndex(p => p.key==='startGear');
        if (startGearIdx!==-1) {
            config.properties.splice(startGearIdx,1)
        }

        try {
            const device = this.adapter?.getName()
            this.logger.logEvent({message:'reset config', device})
        }
        catch  {}

        
    }

    getConfig(): CyclingModeConfig {
        const config  = super.getConfig();

        let virtshift = config.properties.find(p => p.key==='virtshift');
        let startGear = config.properties.find(p => p.key==='startGear');

        if (!virtshift) {
            const device = this.adapter?.getName()
            const supportsZwift = this.adapter?.supportsVirtualShifting()
            this.logger.logEvent({message:'prepare gear settings config', device,supportsZwift })

            if (supportsZwift) {            
                const options = [
                    'Disabled',
                    { key: 'Incyclist', display:'Incyclist' },
                    { key: 'Mixed', display: 'Mixed' },
                    { key: 'SmartTrainer', display: 'SmartTrainer' }
                ]            

                virtshift = {key:'virtshift', name: 'Virtual Shifting', description: 'Enable virtual shifting', type: CyclingModeProperyType.SingleSelect, options, default: 'SmartTrainer'}
                config.properties.push( virtshift )
            }
           
            else {
                const options= [
                    'Disabled',
                    { key: 'Incyclist', display:'Incyclist' },
                    { key: 'Mixed', display: 'Mixed' }
                ] 
                virtshift = {key:'virtshift', name: 'Virtual Shifting', description: 'Enable virtual shifting', type: CyclingModeProperyType.SingleSelect, options, default: 'Incyclist'}
                config.properties.push( virtshift )
            }
            this.logger.logEvent({message:'gear settings config', properties:config.properties.map(p=>p.key).join(','), virtshiftDefault:virtshift.default })
        
        }

        if (virtshift && !startGear) {
            startGear = {key:'startGear', name: 'Initial Gear', description: 'Initial Gear', type: CyclingModeProperyType.Integer,default:12,min:1, max:24,condition: (s)=> s?.virtshift==='Incyclist'||s?.virtshift==='SmartTrainer' }
            config.properties.push(startGear)

        }
        
        return config;
    }

    protected checkSlopeNoShiftig(request: UpdateRequest, newRequest: UpdateRequest={}) { 
        if (request.slope!==undefined) {
            const targetSlope = newRequest.slope = Number.parseFloat(request.slope.toFixed(1));
            this.data.slope = newRequest.slope;

            try {
                const slopeAdj = targetSlope>=0 ? this.getSetting('slopeAdj') : this.getSetting('slopeAdjDown')
                if (slopeAdj!==undefined)
                    newRequest.slope = newRequest.slope * slopeAdj/100
            }
            catch {

            }
            
        }

    }


    protected checkSlopeWithAdapterShifting(request: UpdateRequest, newRequest: UpdateRequest={}) { 
        this.checkSlopeNoShiftig(request,newRequest);

        // enforce to add gearRatio on every request that is sent
        const gear = this.gear ?? this.getSetting('startGear')
        newRequest.gearRatio = this.gearRatios[gear-1];
        newRequest.isHub = true;

    }

    protected getSlopeDelta()  {
        return this.gearDelta*SLOPE_PER_GEAR
    }

    protected limitSlopeGears(gears:number):number {
        return Math.max(-MAX_SLOPE_GEARS, Math.min(MAX_SLOPE_GEARS, gears))
    }

    protected isDegraded():boolean {
        return this.tsDegraded!==undefined && this.getVirtualShiftMode()==='Simulated'
    }

    // simulated shifting needs the cadence to calculate the target power. While there is none, the gears are
    // added to the slope instead, so that gears and the slope of the route still have an effect
    protected checkCadenceAvailability() {
        if (this.getVirtualShiftMode()!=='Simulated')
            return

        const now = Date.now()
        const available = this.data?.isPedalling && (this.data?.pedalRpm??0)>0

        if (available) {
            this.hadCadence = true
            delete this.tsCadenceLost
            if (this.tsDegraded!==undefined) {
                const degradedSec = Math.round((now-this.tsDegraded)/1000)
                this.logEvent({message:'virtual shifting restored', device:this.adapter?.getName(), degradedSec, gear:this.gear})
                delete this.tsDegraded
            }
            return
        }

        this.tsCadenceLost = this.tsCadenceLost??now
        const timedOut = !this.hadCadence || (now-this.tsCadenceLost)>=CADENCE_LOST_TIMEOUT

        if (this.tsDegraded===undefined && timedOut) {
            this.tsDegraded = now
            // the next target power has to be approached gradually again
            delete this.prevSimPower
            delete this.smoothedCadence
            this.isRamping = false
            this.logEvent({message:'virtual shifting degraded', device:this.adapter?.getName(), reason:'no-cadence', gear:this.gear})
        }
    }

    protected checkSlopeWithoutCadence(request: UpdateRequest, newRequest: UpdateRequest) {
        const slope = request.slope??this.data.slope??0
        const gear = this.gear??0
        const startGear = Number(this.getSetting('startGear')??gear)
        const offset = this.limitSlopeGears(gear-startGear)*SLOPE_PER_GEAR

        delete request.slope
        delete newRequest.targetPower
        this.checkSlopeWithOffset(slope, offset, newRequest)
        this.simSlope = this.getAdjustedSlope(this.data.slope??0)
    }

    protected getAdjustedSlope(slope:number):number {
        try {
            const slopeAdj = slope>=0 ? this.getSetting('slopeAdj') : this.getSetting('slopeAdjDown')
            if (slopeAdj!==undefined)
                return slope * slopeAdj/100
        }
        catch {
            // use the unadjusted slope
        }
        return slope
    }

    protected checkSlopeWithOffset(slope:number, offset:number, newRequest: UpdateRequest) {
        this.data.slope = Number.parseFloat(slope.toFixed(1))
        newRequest.slope = this.getAdjustedSlope(this.data.slope + offset)
    }

    protected checkSlopeWithSlopeDelta(request: UpdateRequest, newRequest: UpdateRequest={}) { 
        if (request.slope!==undefined) {
            this.checkSlopeWithOffset(request.slope, this.getSlopeDelta(), newRequest)
        }
    }

    protected checkSlopeWithSimulatedShifting(request: UpdateRequest, newRequest: UpdateRequest={}) { 
        // simPower already set
        if (this.simPower)
            return

        if (this.gear===undefined) { 
            this.checkSlopeNoShiftig(request,newRequest);
            return
        }

        if (this.isDegraded()) {
            this.checkSlopeWithoutCadence(request,newRequest)
            return
        }

        if (request.slope===undefined ) {
            // console.log('# set simulated power (same slope):', {simPower:this.simPower, gear:this.gear, simSlope:this.simSlope, routeSlope:this.data.slope, cadence:this.data.pedalRpm, power:this.data.power})                    
            // this.logEvent({message:'set simulated power (same slope)', simPower:this.simPower, gear:this.gear, simSlope:this.simSlope, routeSlope:this.data.slope, cadence:this.data.pedalRpm, power:this.data.power})                    
        }
        else {
            const prev = this.data.slope??0
            this.data.slope = Number.parseFloat(request.slope.toFixed(1));
            delete request.slope
            delete newRequest.slope;

            this.simSlope = this.getAdjustedSlope(this.data.slope)
            this.calculateSimulatedPower('slope')
            this.verifySimPower()
        }

        newRequest.targetPower = this.simPower;

    }

    checkSlope(request: UpdateRequest, newRequest: UpdateRequest={}) {  
        const virtshiftMode = this.getVirtualShiftMode();

        switch (virtshiftMode) {
            case 'SlopeDelta':
                this.checkSlopeWithSlopeDelta(request,newRequest);
                break;
            case 'Simulated':
                this.checkSlopeWithSimulatedShifting(request,newRequest);
                break;
            case 'Adapter':
                this.checkSlopeWithAdapterShifting(request,newRequest);
                break;
            case 'Disabled':
            default:
                this.checkSlopeNoShiftig(request,newRequest);
                break;
        }


    }

    checkCadenceChange(request: UpdateRequest, newRequest: UpdateRequest={}) {  
        const virtshiftMode = this.getVirtualShiftMode();
        // if ( virtshiftMode!=='Simulated' || request.targetPower!==undefined || request.targetPowerDelta!==undefined || request.gearDelta!==undefined || request.gearRatio!==undefined) {    
        //     return
        // }

        if ( virtshiftMode!=='Simulated') {    
            return
        }

        if ( request.targetPower!==undefined || request.targetPowerDelta!==undefined || request.gearDelta!==undefined || request.gearRatio!==undefined) {    
            return
        }

        if (this.data?.pedalRpm!==this.prevData?.pedalRpm) {
            this.logEvent({message:'cadence changed', cadence:this.data?.pedalRpm, prevCadence:this.prevData?.pedalRpm})            
            //this.calculateSimulatedPower('cadence')
            request.slope = request.slope??this.data.slope
        }

    }

    calculateSimulatedPower(changed?:string) {
        if (this.simPower)
            return

        const m = this.adapter?.getWeight()??85
        const rpm = this.data?.pedalRpm??0
        const cadence = rpm>0 ? (this.smoothedCadence??rpm) : 0
        const gear = this.gear??1
        const simSlope = this.simSlope??0

        if (cadence>0) {
            const virtualSpeed = calculateVirtualSpeed(cadence, this.gearRatios[gear-1])*3.6;

            // power required to maintain current cadence at given slope   
            const bikeType = this.getSetting('bikeType')?.toLowerCase()
            const newPower = calc.calculatePower(m, virtualSpeed/3.6, simSlope, {bikeType});
            const prevPower = this.data.power;
            const prev= (this.prevSimPower??prevPower??0)
            const delta = newPower-prev
            let reason = changed ? `${changed} change` : 'mothing changed'


            if (this.prevSimPower===undefined && this.data.isPedalling )  {
                // starting or resuming: approach the target in two steps, beginning at the current power
                this.simPower = prev+delta/2
                this.isRamping = true
                reason = 'starting'
            }
            else if (changed==='gear') {
                this.simPower = prev+delta // immediate adjustment
                this.isRamping = false
            }
            else if (this.isRamping) {
                this.simPower = newPower
                this.isRamping = false
            }
            else if (changed==='slope' || changed==='cadence') {
                const adjustTime = (this.simSlope??0) < 0 ? 5 : 3
                this.simPower = prev+delta/adjustTime // 3 seconds to adapt
            }
            this.logEvent({message:`set simulated power (${reason})`, target:this.simPower, gear:this.gear, simSlope:this.simSlope, routeSlope:this.data.slope,prevTarget:this.prevSimPower,  actualPower:prevPower, newPower})
            
        }
        else {
            delete this.simPower
        }

    }

    checkGearChange(request: UpdateRequest, newRequest: UpdateRequest={}) {  
        const virtshiftMode = this.getVirtualShiftMode();
        

        switch (virtshiftMode) {
            case 'SlopeDelta':
                if (request.gearDelta!==undefined) {
//                    console.log(new Date().toISOString(), '# slopeDelta', request.gearDelta, 'from', this.gear   )
                    this.gearDelta = this.limitSlopeGears(this.gearDelta + request.gearDelta);
                    request.slope = this.data.slope; // force slope to be reprocessed

                    delete request.gearDelta
                }
                break;
            case 'Simulated':
                if (request.gearDelta!==undefined) {
                    const oldGear = this.gear
//                    console.log(new Date().toISOString(), '# gearDelta', request.gearDelta, 'from', this.gear   )
                    if (this.gear===undefined) {
                        const initialGear = intVal(this.getSetting('startGear'))
                        this.gear = initialGear + (intVal(request.gearDelta)??0)
                    }
                    else { 
                        this.gear += (intVal(request.gearDelta)??0);
                    }
                    if (this.gear<1) {
                        this.gear = 1;
                    }
                    if (this.gear>this.gearRatios.length) {
                        this.gear = this.gearRatios.length;
                    }
                    delete request.gearDelta

                    this.logEvent( {message:'gear changed', gear:this.gear, oldGear})
                    this.data.gearStr = this.getGearString()
                    if (!this.isDegraded()) {
                        this.calculateSimulatedPower('gear')
                    }
                    if (this.simPower!==undefined) {                        
                        newRequest.targetPower = this.simPower                        
                    }


                }
                break;
            case 'Adapter':
                if (request.gearRatio!==undefined) {
                    const oldGear = this.gear;
                    newRequest.gearRatio = request.gearRatio
                    if (this.gear===undefined) {

                        const requestedRatio = request.gearRatio;
                        let closestIndex = 0;
                        let minDiff = Math.abs(this.gearRatios[0] - requestedRatio);

                        for (let i = 1; i < this.gearRatios.length; i++) {
                            const diff = Math.abs(this.gearRatios[i] - requestedRatio);
                            if (diff < minDiff) {
                                minDiff = diff;
                                closestIndex = i;
                            }
                        }
                        this.gear = closestIndex+1;
                        this.logEvent( {message:'gear changed', gear:this.gear, gearRatio:newRequest.gearRatio, oldGear})                        
                    }

                }
                else if (request.gearDelta!==undefined) {
                    const oldGear = this.gear;
                    if (this.gear===undefined) {
                        const initialGear = intVal(this.getSetting('startGear'))
                        this.gear = initialGear +request.gearDelta
                    }
                    else { 
                        this.gear += request.gearDelta;
                    }
                    if (this.gear<1) {
                        this.gear = 1;
                    }
                    if (this.gear>this.gearRatios.length) {
                        this.gear = this.gearRatios.length;
                    }
                    delete request.gearDelta
                    newRequest.gearRatio = this.gearRatios[this.gear]
                    this.logEvent( {message:'gear changed', gear:this.gear, gearRatio:newRequest.gearRatio, oldGear})                        



                }
                else {
                    if (this.gear===undefined) {
                        const initialGear = intVal(this.getSetting('startGear'))
                        this.gear = initialGear +(request.gearDelta??0)
                    }
                    if (this.gear<1) this.gear = 1
                    if (this.gear>this.gearRatios.length-1) this.gear = this.gearRatios.length-1


                    newRequest.gearRatio = this.gearRatios[this.gear-1]
                    this.logEvent( {message:'gear initialized', gear:this.gear, gearRatio:newRequest.gearRatio})                        
                }


                break;
            case 'Disabled':
            default:
                break;
        }


    }

    protected verifySimPower() {
        if ((this.simPower??0) < 0) {
            this.simPower = 0;
        }

        if ((this.data.pedalRpm??0) > 0 && (this.simPower??0) < MIN_POWER) {
            this.simPower = MIN_POWER;
        }

        if (!this.data.isPedalling) {
            delete this.simPower
        }
    }   

    protected checkEmptyRequest(newRequest: UpdateRequest) {
        if (Object.keys(newRequest).length === 0) {
            if (this.prevRequest) {
                newRequest.slope = this.prevRequest.slope;                
                newRequest.refresh = true;
            }
        }
    }

    protected getVirtualShiftMode():VirtshiftMode {

        try {
            const virtshiftMode = this.getSetting('virtshift');

            if (virtshiftMode === 'Disabled') {
                return 'Disabled';
            } 
            else if (virtshiftMode==='Incyclist') {
                return 'Simulated'
            }
            else if (virtshiftMode==='SmartTrainer') {
                // a saved choice must not force the hub if the adapter can't (or no longer can) use it
                return this.adapter?.supportsVirtualShifting() ? 'Adapter' : 'Simulated'
            }
            else if (virtshiftMode==='Mixed') {
                return 'SlopeDelta'
            }
            else if (virtshiftMode === 'Enabled') {
                return this.adapter?.supportsVirtualShifting() ? 'Adapter' : 'Simulated';
            }
        }
        catch(err:any) {
            this.logEvent({message:'error', fn:'getVirtualShiftMode', error:err.message,  stack:err.stack})
        }
        return 'Disabled'
    }

    updateData(bikeData: IncyclistBikeData, log?: boolean): IncyclistBikeData {

        const prev = this.prevData = {...this.data}

        const data = super.updateData(bikeData,log);

        const mode = this.getVirtualShiftMode();
        let virtualSpeed
        data.gearStr = this.getGearString()

        if (mode!=='Simulated')  {
            return data
        }

        if (data.power>0 && !this.tsStart) {
            this.tsStart = Date.now();
        }
        if (this.gear===undefined && this.tsStart && data.power>0 && (Date.now() - this.tsStart > 3000)) { 
            this.gear = Number(this.getSetting('startGear')??0)
            data.gearStr = this.getGearString()
        }
        this.smoothCadence(data.pedalRpm)
        return data
    }

    // the cadence of a trainer can be noisy, and the target power changes a lot with every rpm
    protected smoothCadence(cadence?:number) {
        const now = Date.now()
        const seconds = (now-(this.tsSmoothedCadence??now))/1000
        this.tsSmoothedCadence = now

        if (!cadence) {
            delete this.smoothedCadence
        }
        else if (this.smoothedCadence===undefined) {
            this.smoothedCadence = cadence
        }
        else {
            this.smoothedCadence += (cadence-this.smoothedCadence) * Math.min(1, CADENCE_SMOOTHING*seconds)
        }
    }

    getData(): Partial<IncyclistBikeData> {
        const gearStr = this.getGearString();
        const data = super.getData();

        return {...data,gearStr}
    }

    protected updateRequired(request?: UpdateRequest): boolean {

        const virtshiftMode = this.getVirtualShiftMode();
        if (virtshiftMode==='Adapter' || virtshiftMode==='Simulated') {
            return true;
        }
        return super.updateRequired(request);
    }

    sendBikeUpdate(incoming: UpdateRequest): UpdateRequest {
        this.logEvent( {message:"processing update request",request:incoming,prev:this.prevRequest,data:this.getData()} );        

        let newRequest:UpdateRequest = {}
        const request = {...incoming}

        delete this.simPower
        try {

            this.checkCadenceAvailability()

            const req = this.checkForResetOrEmpty(request)
            if (req) {
                return req
            }

            this.checkCadenceChange(request,newRequest) 
            this.checkGearChange(request,newRequest)
            this.checkSlope(request,newRequest)

            // if the request object is empty at this point, we just refresh the prev request
            this.checkEmptyRequest(newRequest); 

            this.prevRequest = JSON.parse(JSON.stringify(newRequest));
            this.prevRequest.slope = this.data.slope // don't use adjusted slope here as prevRequest will be used to update slope data in the future
        }
                
        catch ( err:any)  /* istanbul ignore next */ {
            // I'm not expecting any error here, but just in case, if we catch anything we'll log
            this.logEvent( {message:"error",fn:'sendBikeUpdate()',error:err.message,stack:err.stack} );
        }

        if (newRequest.targetPower && this.simPower) {
            this.prevSimPower = newRequest.targetPower
        }
            
        return newRequest
        
    }


    protected getGearString(): string|undefined {
        const mode = this.getVirtualShiftMode();

        if (mode==="Disabled")
            return undefined

        if ( mode==='Simulated') {
            this.gear = this.gear ?? Number(this.getSetting('startGear') ?? 0)
            return this.gear.toString()
        }

        if (mode==="SlopeDelta")
            return this.gearDelta >0 ? `+${this.gearDelta}` : `${this.gearDelta}`;

        if (mode==='Adapter') {
            this.gear = this.gear ?? Number(this.getSetting('startGear')  ?? 1)
            return this.gear.toString()
        }

        return this.gear?.toString()        
    }

}