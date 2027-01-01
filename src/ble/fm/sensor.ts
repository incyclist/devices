import { LegacyProfile } from "../../antv2/types.js";
import { BleProtocol, BleWriteProps, IBlePeripheral  } from "../types.js";
import { FtmsServiceData, IndoorBikeData, IndoorBikeFeatures } from "./types.js";
import { CSP, FTMS, FTMS_CP, FTMS_STATUS, HRS, INDOOR_BIKE_DATA, ROWER_DATA, TREADMILL_DATA } from "../consts.js";
import { parseHeartRate } from "../characteristics/hr/measurement.js";
import { TBleSensor } from "../base/sensor.js";
import { beautifyUUID, bit, matches } from "../utils.js";
import { IndoorBikeDataFlag, FitnessMachineStatusOpCode, FitnessMachineFeatureFlag, TargetSettingFeatureFlag, OpCode, OpCodeResut as OpCodeResult, ZWIFT_PLAY_UUID, ZWIFT_FC82_UUID, ZWIFT_SYNC_RX_UUID } from "./consts.js";
import { InteruptableTask, TaskState } from "../../utils/task.js";
import { BlePeripheral } from "../base/peripheral.js";
import { Sport } from "../../types/sport.js";


const BLE_COMMAND_TIMEOUT = 800;  // ms

export default class BleFitnessMachineDevice extends TBleSensor {
    static readonly profile: LegacyProfile = 'Smart Trainer'
    static readonly protocol: BleProtocol = 'fm'
    static readonly services =  [FTMS];
    static readonly characteristics =  [ '2acc', INDOOR_BIKE_DATA, '2ad6', '2ad8', FTMS_CP, FTMS_STATUS ];
    static readonly detectionPriority:number = 100;

    protected data!: IndoorBikeData
    protected _features: IndoorBikeFeatures|undefined = undefined
    protected hasControl: boolean = false
    protected isCheckingControl: boolean = false;
    protected isCPSubscribed: boolean = false;

    protected crr: number = 0.0033;
    protected cw: number = 0.6;
    protected windSpeed = 0;
    protected wheelSize = 2100;
    protected ftmsServiceData!: FtmsServiceData
    protected ftmsServiceDataAttempts: number = 0

    protected rowerDataTS: number|undefined
    protected rowerMaxPower: number|undefined

    protected indoorBikeDataTruncationLogged: boolean = false
    protected hrmParseErrorLogged: boolean = false

    constructor (peripheral:IBlePeripheral, props?:any) {
        super(peripheral,props)

        this.reset()
        
    }

    public get features(): IndoorBikeFeatures {
        return this._features!
    }
    reset() {
        this.data = {}
    
    }

    protected getRequiredCharacteristics():Array<string> {

        this.parseServiceData()
        if (this.ftmsServiceData?.rower)
            return [ROWER_DATA,'2a37',FTMS_STATUS ]
        return [INDOOR_BIKE_DATA,'2a37',FTMS_STATUS ]
        
    } 

    onData(characteristic:string,characteristicData: Buffer):boolean {       
        const data = Buffer.from(characteristicData);
        try {
            const hasData = super.onData(characteristic,data);

            if (!hasData)
                return false;
    
            const uuid = beautifyUUID( characteristic).toLowerCase();
    
    
    
    
            let res = undefined
            switch( uuid ) {
                case INDOOR_BIKE_DATA:    //  name: 'Indoor Bike Data',
                    res = this.parseIndoorBikeData(data)
                    break;
                case ROWER_DATA:    //  name: 'Indoor Bike Data',
                    res = this.parseRowerData(data)
                    break;
                case TREADMILL_DATA:
                    res = this.parseTreadmillData(data)
                case '2a37':     //  name: 'Heart Rate Measurement',
                    res = this.parseHrm(data)
                    break;
                case FTMS_STATUS:     //  name: 'Fitness Machine Status',
                    res = this.parseFitnessMachineStatus(data)
                    break;
                case '2a63':
                case '2a5b':
                case '347b0011-7635-408b-8918-8ff3949ce592':
                    //this.logger.logEvent( {message:'onBleData',raw:`${uuid}:${data.toString('hex')}`})        
                    break;
    
                default:    // ignore
                    break;
    
            }
            if (res) {
                this.emit('data', res)
                return false;
            }
    
    
            // we might also get: 
            // '2a63' => Cycling Power Measurement
            // '2a5b' => CSC Measurement
            // '347b0011-7635-408b-8918-8ff3949ce592' => Elite 
            return true;
    
        }
        catch(err:any) {
            this.logEvent({message:'Error',fn:'onData',error:err.message, stack:err.stack})
            return false
        }
    }


    setCrr(crr:number) { this.crr = crr;}
    getCrr():number { return this.crr}
    
    setCw(cw:number) { this.cw = cw}
    getCw(): number { return this.cw}

    setWindSpeed(windSpeed:number) {this.windSpeed = windSpeed}
    getWindSpeed():number { return this.windSpeed}

    getSupportedSports():Array<Sport> {
        this.parseServiceData()

        if (!this.ftmsServiceData)
            return ['cycling']

        const sports:Array<Sport> = []
        if (this.ftmsServiceData?.indoorBike)
            sports.push('cycling')
        if (this.ftmsServiceData?.rower)
            sports.push('rowing')
        if (this.ftmsServiceData?.treadmill)
            sports.push('running')

        return sports
    }

    protected onDisconnect(): void {
        this.hasControl = false
        this.ftmsServiceDataAttempts = 0
    }

    async requestControl(signal?:AbortSignal): Promise<boolean> {

        if (this.hasControl) {
            return true;
        }

        if (!this.isSubscribed())
            return false

        // Note: previously, devices whose features flag reported setPower/setSlope/setResistance all
        // false (i.e. no controllable resistance) short-circuited here, returning true without ever
        // writing to the Control Point. Some FTMS firmwares require a RequestControl (and StartOrResume)
        // handshake before they start streaming Indoor Bike Data at all, independent of whether the
        // device has settable targets - so the write is now always attempted. Callers that only need
        // this best-effort for such devices (see BleFmAdapter.initControlBestEffort) are responsible for
        // treating a false/failed outcome as non-fatal (FIXES_BACKLOG #22).

        this.logEvent( {message:'requestControl'})
        this.isCheckingControl = true;
        const data = Buffer.alloc(1)
        data.writeUInt8(OpCode.RequestControl,0)

        // FIXES_BACKLOG #25: an optional external cancellation signal - passed down by
        // BleFmAdapter.establishControl() so its own dedicated timeout can genuinely cancel this
        // specific in-flight write, instead of just abandoning it once establishControl() gives up.
        const res = await this.writeFtmsMessage(OpCode.RequestControl, data , {timeout:5000, signal})
        if (res===OpCodeResult.Success) {
            this.hasControl = true
        }
        else {
            this.logEvent( {message:'requestControl failed', reason:res})
        }
        this.isCheckingControl = false;

        return this.hasControl;
    }

    async setTargetPower( power: number): Promise<boolean> {
        if (!this.isSubscribed())
            return false


        this.logEvent( {message:'setTargetPower', device:this.getName(),power, skip:(this.data.targetPower!==undefined && this.data.targetPower===power)})

        // avoid repeating the same value
        if (this.data.targetPower!==undefined && this.data.targetPower===power)
            return true;

        const hasControl = await this.requestControl(); 
        if (!hasControl) {
            this.logEvent({message: 'setTargetPower failed',reason:'control is disabled'})
            return true;
        }
        
   
        const data = Buffer.alloc(3)
        data.writeUInt8(OpCode.SetTargetPower,0)
        data.writeInt16LE( Math.round(power), 1)

        const res = await this.writeFtmsMessage( OpCode.SetTargetPower, data )
        if (res === OpCodeResult.ControlNotPermitted) {
            this.hasControl = false            
        }
        return ( res===OpCodeResult.Success)    
    }

    async setTargetResistanceLevel( resistanceLevel: number): Promise<boolean> {

        if (!this.isSubscribed())
            return false

        this.logEvent( {message:'setTargetResistanceLevel', device:this.getName(), resistanceLevel, skip:(this.data.resistanceLevel!==undefined && this.data.resistanceLevel===resistanceLevel)})

        // avoid repeating the same value
        if (this.data.resistanceLevel!==undefined && this.data.resistanceLevel===resistanceLevel)
            return true;

        const hasControl = await this.requestControl(); 
        if (!hasControl) {
            this.logEvent({message: 'setTargetResistanceLevel failed',reason:'control is disabled'})
            return true;
        }
        
   
        const data = Buffer.alloc(3)
        data.writeUInt8(OpCode.SetTargetResistance,0)
        let resistance = Math.min(resistanceLevel, 100);
        resistance = Math.max(resistance, 0);
        data.writeInt16LE( Math.round(resistance*10), 1)

        const res = await this.writeFtmsMessage( OpCode.SetTargetResistance, data ) 
        if (res === OpCodeResult.ControlNotPermitted) {
            this.hasControl = false
        }
        if (res!==OpCodeResult.Success) {
            this.logEvent({message: 'setTargetResistanceLevel failed', device:this.getName(), resistanceLevel, result:String(res)})
        }
        return ( res===OpCodeResult.Success)
    }

    async setSlope(slope:number) {
        if (!this.isSubscribed())
            return false

        this.logEvent( {message:'setSlope',  device:this.getName(), slope})

        const {windSpeed,crr, cw} = this;
        return await this.setIndoorBikeSimulation( windSpeed, slope, crr, cw)
    }



    protected parseHrm(_data: Uint8Array):IndoorBikeData { 
        const data = Buffer.from(_data);

        if (data.length==0)
            return { ...this.data, raw:'<empty>'};

        try {
            this.data.heartrate = parseHeartRate(data);
        }
        catch (err:any) {
            if (!this.hrmParseErrorLogged) {
                this.hrmParseErrorLogged = true
                this.logEvent({message:'error',fn:'parseHrm()',error:err.message, stack:err.stack, raw:`2a37:${data.toString('hex')}`})
            }
        }
        return { ...this.data, raw:`2a37:${data.toString('hex')}`};
    }

    protected parseTreadmillData(_data: Uint8Array):IndoorBikeData {
        const data: Buffer = Buffer.from(_data);
        let offset = 2;

        if (data.length > 2) {
            try {
                const flags = data.readUInt16LE(0);

                // Bit 0: More Data — when NOT set, instantaneous speed is present
                if ((flags & 0x0001) === 0) {
                    this.data.speed = data.readUInt16LE(offset) / 100; offset += 2;
                }
                if (flags & 0x0002) { // Average Speed
                    this.data.averageSpeed = data.readUInt16LE(offset) / 100; offset += 2;
                }
                if (flags & 0x0004) { // Total Distance (uint24)
                    const dvLow  = data.readUInt8(offset); offset += 1;
                    const dvHigh = data.readUInt16LE(offset); offset += 2;
                    this.data.totalDistance = (dvHigh << 8) + dvLow;
                }
                if (flags & 0x0008) { // Inclination + Ramp Angle Setting
                    this.data.targetInclination = data.readInt16LE(offset) / 10; offset += 2;
                    offset += 2; // ramp angle (int16) — no matching field in IndoorBikeData
                }
                if (flags & 0x0010) { // Positive + Negative Elevation Gain
                    offset += 2; // positive elevation gain (uint16) — no matching field
                    offset += 2; // negative elevation gain (uint16) — no matching field
                }
                if (flags & 0x0020) { // Instantaneous Pace (min/km, uint8) → speed (km/h)
                    const pace = data.readUInt8(offset); offset += 1;
                    this.data.speed = pace > 0 ? Math.round(60 / pace * 100) / 100 : 0;
                }
                if (flags & 0x0040) { // Average Pace (min/km, uint8) → averageSpeed (km/h)
                    const avgPace = data.readUInt8(offset); offset += 1;
                    this.data.averageSpeed = avgPace > 0 ? Math.round(60 / avgPace * 100) / 100 : 0;
                }
                if (flags & 0x0080) { // Expended Energy
                    this.data.totalEnergy     = data.readUInt16LE(offset); offset += 2;
                    this.data.energyPerHour   = data.readUInt16LE(offset); offset += 2;
                    this.data.energyPerMinute = data.readUInt8(offset);    offset += 1;
                }
                if (flags & 0x0100) { // Heart Rate
                    this.data.heartrate = data.readUInt8(offset); offset += 1;
                }
                if (flags & 0x0200) { // Metabolic Equivalent
                    this.data.metabolicEquivalent = data.readUInt8(offset) / 10; offset += 1;
                }
                if (flags & 0x0400) { // Elapsed Time
                    this.data.time = data.readUInt16LE(offset); offset += 2;
                }
                if (flags & 0x0800) { // Remaining Time
                    this.data.remainingTime = data.readUInt16LE(offset);
                }
                // Bit 12: Force on Belt + Power Output — no matching fields in IndoorBikeData
            }
            catch (err: any) {
                this.logEvent({ message: 'error', fn: 'parseTreadmillData()', device: this.getName(), data: data.toString('hex'), offset, error: err.message, stack: err.stack });
            }
        }

        return { ...this.data, raw: `2acd:${data.toString('hex')}` };
    }

    protected parseRowerData(_data: Uint8Array):IndoorBikeData {
        const data: Buffer = Buffer.from(_data);
        let offset = 2;
        let maxPower:number|undefined

        if (!this.rowerDataTS || this.rowerDataTS+1000<Date.now()) {
            this.rowerDataTS = Date.now()
            maxPower = this.rowerMaxPower;
            delete this.rowerMaxPower
        }

        if (data.length > 2) {
            try {
                const flags = data.readUInt16LE(0);



                // Bit 0: More Data — when NOT set, stroke rate + stroke count are present
                if ((flags & 0x0001) === 0) {
                    this.data.cadence = data.readUInt8(offset) / 2; offset += 1;
                    offset += 2; // stroke count (uint16) — no matching field in IndoorBikeData
                }
                if (flags & 0x0002) { // Average Stroke Rate
                    this.data.averageCadence = data.readUInt8(offset) / 2; offset += 1;
                }
                if (flags & 0x0004) { // Total Distance (uint24)
                    const dvLow  = data.readUInt8(offset); offset += 1;
                    const dvHigh = data.readUInt16LE(offset); offset += 2;
                    this.data.totalDistance = (dvHigh << 8) + dvLow;
                }
                if (flags & 0x0008) { // Instantaneous Pace (s/500m) → speed (km/h)
                    const pace = data.readUInt16LE(offset); offset += 2;
                    this.data.speed = pace > 0 ? Math.round(1800 / pace * 100) / 100 : 0;
                }
                if (flags & 0x0010) { // Average Pace (s/500m) → average speed (km/h)
                    const avgPace = data.readUInt16LE(offset); offset += 2;
                    this.data.averageSpeed = avgPace > 0 ? Math.round(1800 / avgPace * 100) / 100 : 0;
                }
                if (flags & 0x0020) { // Instantaneous Power
                    this.data.instantaneousPower = data.readInt16LE(offset); offset += 2;
                    this.rowerMaxPower = Math.max( this.rowerMaxPower??0, this.data.instantaneousPower)
                }
                if (flags & 0x0040) { // Average Power
                    this.data.averagePower = data.readInt16LE(offset); offset += 2;
                }
                if (flags & 0x0080) { // Resistance Level
                    this.data.resistanceLevel = data.readInt16LE(offset); offset += 2;
                }
                if (flags & 0x0100) { // Expended Energy
                    this.data.totalEnergy    = data.readUInt16LE(offset); offset += 2;
                    this.data.energyPerHour  = data.readUInt16LE(offset); offset += 2;
                    this.data.energyPerMinute = data.readUInt8(offset);   offset += 1;
                }
                if (flags & 0x0200) { // Heart Rate
                    this.data.heartrate = data.readUInt8(offset); offset += 1;
                }
                if (flags & 0x0400) { // Metabolic Equivalent
                    this.data.metabolicEquivalent = data.readUInt8(offset) / 10; offset += 1;
                }
                if (flags & 0x0800) { // Elapsed Time
                    this.data.time = data.readUInt16LE(offset); offset += 2;
                }
                if (flags & 0x1000) { // Remaining Time
                    this.data.remainingTime = data.readUInt16LE(offset);
                }

                this.logEvent( {message:'rower data', device:this.getName(), raw: data.toString('hex'), data: structuredClone(this.data), maxPower:this.rowerMaxPower})

                this.data.instantaneousPower = this.rowerMaxPower


            }
            catch (err: any) {
                this.logEvent({ message: 'error', fn: 'parseRowerData()', device: this.getName(), data: data.toString('hex'), offset, error: err.message, stack: err.stack });
            }
        }

        return { ...this.data, raw: `2ad1:${data.toString('hex')}` };
    }

    protected logIndoorBikeDataTruncated(data:Buffer, flags:number, offset:number, needed:number) {
        if (this.indoorBikeDataTruncationLogged)
            return
        this.indoorBikeDataTruncationLogged = true
        this.logEvent({message:'error', fn:'parseIndoorBikeData()', device:this.getName(), data:data.toString('hex'), flags, offset, needed, error:'Indoor Bike Data flags declare more fields than the packet contains'})
    }

    protected parseIndoorBikeData(_data: Uint8Array):IndoorBikeData {
        const data:Buffer = Buffer.from(_data);
        let offset = 2 ;

        if (data.length>2) {

            try {
                const flags = data.readUInt16LE(0)

                const need = (size:number):boolean => {
                    if (offset+size > data.length) {
                        this.logIndoorBikeDataTruncated(data, flags, offset, size)
                        return false
                    }
                    return true
                }

                if ((flags & IndoorBikeDataFlag.MoreData)===0 && need(2)) {
                    this.data.speed = data.readUInt16LE(offset)/100; offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.AverageSpeedPresent) && need(2)) {
                    this.data.averageSpeed = data.readUInt16LE(offset)/100; offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.InstantaneousCadence) && need(2)) {
                    this.data.cadence = data.readUInt16LE(offset)/2; offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.AverageCadencePresent) && need(2)) {
                    this.data.averageCadence = data.readUInt16LE(offset)/2; offset+=2;
                }

                if ((flags & IndoorBikeDataFlag.TotalDistancePresent) && need(3)) {
                    const dvLow  = data.readUInt8(offset); offset+=1;
                    const dvHigh = data.readUInt16LE(offset); offset+=2;
                    this.data.totalDistance = (dvHigh<<8) +dvLow;
                }
                if ((flags & IndoorBikeDataFlag.ResistanceLevelPresent) && need(2)) {
                    this.data.resistanceLevel = data.readInt16LE(offset); offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.InstantaneousPowerPresent) && need(2)) {
                    this.data.instantaneousPower = data.readInt16LE(offset); offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.AveragePowerPresent) && need(2)) {
                    this.data.averagePower = data.readInt16LE(offset); offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.ExpendedEnergyPresent) && need(5)) {
                    this.data.totalEnergy = data.readUInt16LE(offset); offset+=2;
                    this.data.energyPerHour = data.readUInt16LE(offset); offset+=2;
                    this.data.energyPerMinute = data.readUInt8(offset); offset+=1;
                }

                if ((flags & IndoorBikeDataFlag.HeartRatePresent) && need(1)) {
                    this.data.heartrate = data.readUInt8(offset); offset+=1;
                }
                if ((flags & IndoorBikeDataFlag.MetabolicEquivalentPresent) && need(1)) {
                    this.data.metabolicEquivalent = data.readUInt8(offset)/10; offset+=1;
                }
                if ((flags & IndoorBikeDataFlag.ElapsedTimePresent) && need(2)) {
                    this.data.time = data.readUInt16LE(offset); offset+=2;
                }
                if ((flags & IndoorBikeDataFlag.RemainingTimePresent) && need(2)) {
                    this.data.remainingTime = data.readUInt16LE(offset);
                }

            }
            catch(err:any) {
                this.logEvent({message:'error',fn:'parseIndoorBikeData()', device:this.getName(), data:data.toString('hex'),offset, error:err.message, stack:err.stack})
            }
        }

        return { ...this.data, raw:`2ad2:${data.toString('hex')}`};

    }

    protected parseFitnessMachineStatus(_data: Uint8Array):IndoorBikeData {  
        const data:Buffer = Buffer.from(_data);
        try {
            const OpCode = data.readUInt8(0);
            switch(OpCode) {
                case FitnessMachineStatusOpCode.TargetPowerChanged:
                    if (data.length>=3)
                        this.data.targetPower = data.readInt16LE(1);
                    else 
                        this.logEvent({message:'warning',fn:'parseFitnessMachineStatus()', warning:'invalid message - message too short',data:data.toString('hex')})                        
                    break;
                case FitnessMachineStatusOpCode.TargetInclineChanged:
                    if (data.length>=3)
                        this.data.targetInclination = data.readInt16LE(1)/10;
                    else 
                        this.logEvent({message:'warning',fn:'parseFitnessMachineStatus()', warning:'invalid message - message too short',data:data.toString('hex')})                        
                    break;
                case FitnessMachineStatusOpCode.FitnessMachineStartedOrResumed:
                    this.data.status = "STARTED"
                    break;
                case FitnessMachineStatusOpCode.FitnessMachineStoppedBySafetyKey:
                case FitnessMachineStatusOpCode.FitnessMachineStoppedOrPaused:
                    this.data.status = "STOPPED"
                    break;
                case FitnessMachineStatusOpCode.SpinDownStatus:
                    if (data.length>=2)
                    {
                        const spinDownStatus = data.readUInt8(1);
                        switch (spinDownStatus) {
                            case 1: this.data.status = "SPIN DOWN REQUESTED"; break;
                            case 2: this.data.status = "SPIN DOWN SUCCESS"; break;
                            case 3: this.data.status = "SPIN DOWN ERROR"; break;
                            case 4: this.data.status = "STOP PEDALING"; break;
                            default: break;
                        }
                    }
                    else  {
                        this.logEvent({message:'warning',fn:'parseFitnessMachineStatus()', warning:'invalid message - message too short',data:data.toString('hex')})                        
                    }
                    break;
                }
    
        }
        catch(err:any) {
            this.logEvent({message:'error',fn:'parseFitnessMachineStatus()', error:err.message,device:this.getName(), data:data.toString('hex'), stack:err.stack})
        }

        return { ...this.data, raw:`2ada:${data.toString('hex')}`};
    }

    protected parseServiceData():FtmsServiceData|undefined {
        if (this.ftmsServiceData)
            return this.ftmsServiceData

        if (this.ftmsServiceDataAttempts>3)
            return this.ftmsServiceData

        try {
            const peripheral = this.peripheral as BlePeripheral
            if (peripheral?.getServiceData===undefined)
                return

            const bitSet = ( value:number, bitNo:number) => (value & bit(bitNo))>0

            this.ftmsServiceDataAttempts++;
            const data = peripheral.getServiceData(FTMS)
            const dataLength = data?.length??0
            if (dataLength>=2) {
                const flags = data!.readUInt8(0)
                const fmType = dataLength===3 ? data!.readUInt16LE(1) : data!.readUInt8(1)

                const available = bitSet(flags,0)

                const treadmill     = bitSet(fmType,0)
                const crossTrainer  = bitSet(fmType,1)
                const stepClimber   = bitSet(fmType,2)
                const stairClimber  = bitSet(fmType,3)
                const rower         = bitSet(fmType,4)
                const indoorBike    = bitSet(fmType,5)

                const raw = data?.toString('hex')!
                const serviceData: FtmsServiceData = {available, treadmill, crossTrainer, stepClimber,stairClimber,rower,indoorBike, raw}
                this.logEvent( {message:'service data',device:this.getName(),...serviceData})
                this.ftmsServiceData = serviceData
                return serviceData
                
            }
            else {
                this.logEvent({message:'could not parse service data', reason: data==null ? 'not available' : 'not enough data', raw:data?.toString('hex')})
            }
        }
        catch(err:any) {
            this.logEvent({message:'could not parse service data', reason:err.message, stack:err.stack})
        }
    }
    
    async getFitnessMachineFeatures():Promise<IndoorBikeFeatures|undefined> {

    
        if (this._features)
            return this._features;

        if (this.getName().startsWith('MRK-')) {
            return {fitnessMachine:0, targetSettings:0, setPower:true,power:true, heartrate:true}
        }
        
        let data
        try {
            this.logEvent({message:'reading FitnessMachineFeatures', device:this.getName()})
            data = await this.read('2acc')  // Fitness Machine Feature
        }
        catch(err:any) {
            this.logEvent({message:'could not read FitnessMachineFeatures', error:err.message, stack: err.stack,device:this.getName()})
            return undefined
        }

        const buffer = data ? Buffer.from(data) : undefined
        try {

            let power: boolean|undefined = this.hasService(CSP)
            let heartrate = this.hasService(HRS)
            const dataLength = buffer?.length??0

            const fitnessMachine = dataLength>=4 ? buffer!.readUInt32LE(0) : 0
            const targetSettings = dataLength>=8 ? buffer!.readUInt32LE(4) : 0
            const fmInfo = this.buildFitnessMachineInfo(fitnessMachine) ?? []
            const tsInfo = this.buildTargetSettingsInfo(targetSettings) ?? []


            power = power || (fitnessMachine & FitnessMachineFeatureFlag.PowerMeasurementSupported) !== 0
            heartrate = heartrate || (fitnessMachine & FitnessMachineFeatureFlag.HeartRateMeasurementSupported) !==0
            let cadence: boolean|undefined = (fitnessMachine & FitnessMachineFeatureFlag.CadenceSupported)!==0

            const setSlope = (targetSettings & TargetSettingFeatureFlag.IndoorBikeSimulationParametersSupported)!==0  
                            || (targetSettings & TargetSettingFeatureFlag.InclinationTargetSettingSupported)!==0  

            const setPower = (targetSettings & TargetSettingFeatureFlag.PowerTargetSettingSupported)!==0  
            const setResistance = (targetSettings & TargetSettingFeatureFlag.ResistanceTargetSettingSupported)!==0


            // Some bikes (e.g. TX-390XB, IC Bike) report no features at all, but do send power and cadence:
            // all bits zero means "unknown", not "not supported"
            if (dataLength>=8 && fitnessMachine===0 && targetSettings===0) {
                power = power || undefined
                cadence = undefined
            }

            this._features = {fitnessMachine, targetSettings,power, heartrate, cadence, setPower, setSlope, setResistance}

            this.logEvent( {message:'supported features',device:this.getName(),fmFeatures: fmInfo.join('|'), tsFeatures: tsInfo.join('|'), features:this._features, raw: buffer?.toString('hex') })
            this._features.fmInfo = fmInfo
            this._features.tsInfo = tsInfo

            return this._features
        
    
        }
        catch(err:any) {
            this.logEvent({message:'could not parse FitnessMachineFeatures', error:err.message, stack: err.stack,device:this.getName(), raw:buffer?.toString('hex')})
            return undefined
        }

        
    }

    supportsVirtualShifting(): boolean {
        return this.getSupportedServiceUUids()?.some( s=> matches(s,ZWIFT_PLAY_UUID))
    }

    /**
     * Whether the device offers the Zwift protocol under the FC82 service.
     *
     * The service alone is trusted as long as no characteristics have been discovered. Once they are
     * known, the command characteristic of the protocol must be one of them
     */
    supportsVirtualShiftingViaFC82(): boolean {
        const hasService = this.getSupportedServiceUUids()?.some( s=> matches(s,ZWIFT_FC82_UUID))
        if (!hasService)
            return false

        const characteristics = this.peripheral?.getKnownCharacteristics?.() ?? []
        return characteristics.length===0 || characteristics.some( c=> matches(c,ZWIFT_SYNC_RX_UUID))
    }


    protected buildFitnessMachineInfo(fitnessMachine?:number):string[]|undefined { 
        if (fitnessMachine==null)
            return

        if (this.getName().startsWith('MRK-')) {
            return ['avgSpeed', 'cadence','power', 'pace']
        }

        const info:Array<string> = [];

        const check = (flag:number, name:string):void => {
            if (fitnessMachine & flag) 
                info.push(name);
        }

        try {
            check( FitnessMachineFeatureFlag.AverageSpeedSupported, 'avgSpeed');
            check( FitnessMachineFeatureFlag.CadenceSupported, 'cadence');
            check( FitnessMachineFeatureFlag.TotalDistanceSupported, 'totalDistance');
            check( FitnessMachineFeatureFlag.InclinationSupported, 'inclination');
            check( FitnessMachineFeatureFlag.ElevationGainSupported, 'elevationGain');
            check( FitnessMachineFeatureFlag.PaceSupported, 'pace');
            check( FitnessMachineFeatureFlag.StepCountSupported, 'stepCount');
            check( FitnessMachineFeatureFlag.ResistanceLevelSupported, 'resistanceLevel');
            check( FitnessMachineFeatureFlag.StrideCountSupported, 'strideCount');
            check( FitnessMachineFeatureFlag.ExpendedEnergySupported, 'expendedEnergy') ;
            check( FitnessMachineFeatureFlag.HeartRateMeasurementSupported, 'heartrate');
            check( FitnessMachineFeatureFlag.MetabolicEquivalentSupported, 'metabolicEquivalent');
            check( FitnessMachineFeatureFlag.ElapsedTimeSupported, 'elapsedTime');
            check( FitnessMachineFeatureFlag.RemainingTimeSupported, 'remainingTime');
            check( FitnessMachineFeatureFlag.PowerMeasurementSupported, 'power');
            check( FitnessMachineFeatureFlag.ForceOnBeltAndPowerOutputSupported, 'force');
            check( FitnessMachineFeatureFlag.UserDataRetentionSupported, 'userDataRetention');
        }
        catch(err:any) {
            this.logEvent({message:'could not read FitnessMachineInfo', error:err.message, stack: err.stack,device:this.getName()})
            return undefined
        }
        return info;
    }


    protected buildTargetSettingsInfo(targetSettings?:number):string[]|undefined { 
        if (targetSettings==null) 
            return 

        const info:Array<string> = [];

        const check = (flag:number, name:string):void => {
            if (targetSettings & flag) 
                info.push(name);
        }

        try {
            check( TargetSettingFeatureFlag.SpeedTargetSettingSupported, 'speed');
            check( TargetSettingFeatureFlag.InclinationTargetSettingSupported, 'inclination');
            check( TargetSettingFeatureFlag.ResistanceTargetSettingSupported, 'resistance');
            check( TargetSettingFeatureFlag.PowerTargetSettingSupported, 'power');
            check( TargetSettingFeatureFlag.HeartRateTargetSettingSupported, 'heartrate');
            check( TargetSettingFeatureFlag.TargetedExpendedEnergyConfigurationSupported, 'expendedEnergy');
            check( TargetSettingFeatureFlag.TargetedStepNumberConfigurationSupported, 'steps');
            check( TargetSettingFeatureFlag.TargetedStrideNumberConfigurationSupported, 'strides');
            check( TargetSettingFeatureFlag.TargetedDistanceConfigurationSupported, 'distance');
            check( TargetSettingFeatureFlag.TargetedTrainingTimeConfigurationSupported, 'trainingTime');
            check( TargetSettingFeatureFlag.TargetedTimeInTwoHeartRateZonesConfigurationSupported, 'timeInTwoHRZones');     
            check( TargetSettingFeatureFlag.TargetedTimeInThreeHeartRateZonesConfigurationSupported, 'timeInThreeHRZones');     
            check( TargetSettingFeatureFlag.TargetedTimeInFiveHeartRateZonesConfigurationSupported, 'timeInFiveHRZones');     
            check( TargetSettingFeatureFlag.IndoorBikeSimulationParametersSupported, 'SIM');     
            check( TargetSettingFeatureFlag.WheelCircumferenceConfigurationSupported, 'wheelCircumference');     
            check( TargetSettingFeatureFlag.SpinDownControlSupported, 'spindown');     
            check( TargetSettingFeatureFlag.TargetedCadenceConfigurationSupported, 'cadence');

            if (this.supportsVirtualShifting()) {
                info.push('virtualShifting')
            }
        }
        catch(err:any) {
            this.logEvent({message:'could not read TargetSettingsInfo', error:err.message, stack: err.stack,device:this.getName()})
            return undefined
        }
        return info;
    }




    protected async writeFtmsMessage(requestedOpCode:number, data:Buffer, props?:BleWriteProps) {

        try {
            this.logEvent({message:'fmts:write', device:this.getName(), data:data.toString('hex')})
            let res:Buffer
            let tsStart  = Date.now()

            if (props?.timeout) {
                // FIXES_BACKLOG #25: bound the underlying write() with its own AbortController, so
                // that if this dedicated timeout fires, the in-flight write is genuinely cancelled
                // (its 'data' listener removed, its promise settled) instead of being abandoned to
                // run - and hold a listener on the shared characteristic - until its own eventual
                // (much later, or non-existent) settlement. Merged with any externally supplied
                // signal (e.g. from BleFmAdapter.establishControl()'s own dedicated timeout), so
                // either giving up aborts this specific write.
                //
                // FIXES_BACKLOG (follow-up): AbortSignal.any() is not implemented on React Native's
                // Hermes engine (confirmed via real-device testing - "AbortSignal.any is not a
                // function"), so the two signals are merged manually instead of relying on that
                // static method.
                const internalAbort = new AbortController()
                const combined = new AbortController()
                props.signal?.addEventListener('abort', () => combined.abort(), {once:true})
                internalAbort.signal.addEventListener('abort', () => combined.abort(), {once:true})
                const signal = combined.signal

                res = await new InteruptableTask<TaskState,Buffer>(
                    this.write( FTMS_CP, data, {...props, signal} ),
                    {
                        timeout: props.timeout??800,
                        errorOnTimeout: true,
                        onCancel: () => internalAbort.abort()
                    }
                ).run()
            }
            else {
                res = await this.write( FTMS_CP, data, props )
            }

            const responseData = Buffer.from(res)

            // The peripheral answers with an empty buffer when it is disconnecting/disconnected.
            // Report that as such instead of failing in readUInt8() with a misleading RangeError
            if (responseData.length<3)
                throw new Error('not connected')

            const opCode = responseData.readUInt8(0)
            const request = responseData.readUInt8(1)
            const result = responseData.readUInt8(2)

            if (opCode !== OpCode.ResponseCode || request!==requestedOpCode)
                throw new Error('Illegal response ')

            const duration = Date.now() - tsStart
            this.logEvent({message:'fmts:write result', device:this.getName(), res:responseData.toString('hex'),result, duration})

            return result
        }
        catch(err:any) {
            this.logEvent({message:'fmts:write failed', device:this.getName(), opCode: requestedOpCode, reason: err.message})
            return OpCodeResult.OperationFailed
        } 
    }


    async setTargetInclination( inclination: number): Promise<boolean> {
        // avoid repeating the same value
        if (this.data.targetInclination!==undefined && this.data.targetInclination===inclination)
            return true;

        // If we know from features flag that setSlope is not supported, just ignore
        if (this.features?.setSlope===false)
            return true;

        this.logEvent( {message:'setTargetInclination', device:this.getName(), inclination})
        const hasControl = await this.requestControl();
        if (!hasControl) {
            this.logEvent({message: 'setTargetInclination failed',reason:'control is disabled'})
            return false;
        }
    
        const data = Buffer.alloc(3)
        data.writeUInt8(OpCode.SetTargetInclination,0)
        data.writeInt16LE( Math.round(inclination*10), 1)

        const res = await this.writeFtmsMessage( OpCode.SetTargetInclination, data, {timeout:BLE_COMMAND_TIMEOUT} )
        return ( res===OpCodeResult.Success)    
    }


    async setIndoorBikeSimulation( windSpeed:number, gradient:number, crr:number, cw:number): Promise<boolean> {


        // If we know from features flag that setSlope is not supported, just ignore
        if (this.features?.setSlope===false)
            return true;

        this.logEvent( {message:'setIndoorBikeSimulation', device:this.getName(), windSpeed, gradient, crr, cw})
        const hasControl = await this.requestControl(); 
        if (!hasControl) {
            this.logEvent({message: 'setIndoorBikeSimulation failed', device:this.getName(), reason:'control is disabled'})
            return false;
        }
    
    
        const data = Buffer.alloc(7)
        data.writeUInt8(OpCode.SetIndoorBikeSimulation,0)
        data.writeInt16LE( Math.round(windSpeed*1000), 1)
        data.writeInt16LE( Math.round(gradient*100), 3)
        data.writeUInt8( Math.round(crr*10000), 5)
        data.writeUInt8( Math.round(cw*100), 6)

        const res = await this.writeFtmsMessage( OpCode.SetIndoorBikeSimulation, data, {timeout:BLE_COMMAND_TIMEOUT} )
        if (res === OpCodeResult.ControlNotPermitted) {
            this.hasControl = false            
        }

        return ( res===OpCodeResult.Success)    
    }


    async startRequest(): Promise<boolean> {
        const hasControl = await this.requestControl();
        if (!hasControl) {
            this.logEvent({message: 'startRequest failed',reason:'control is disabled'})
            return false;
        }
    
        const data = Buffer.alloc(1)
        data.writeUInt8(OpCode.StartOrResume,0)

        const res = await this.writeFtmsMessage( OpCode.StartOrResume, data )
        return ( res===OpCodeResult.Success)    
    }

    async stopRequest(): Promise<boolean> {
        const hasControl = await this.requestControl();
        if (!hasControl) {
            this.logEvent({message: 'stopRequest failed',reason:'control is disabled'})
            return false;
        }
    
        const data = Buffer.alloc(2)
        data.writeUInt8(OpCode.StopOrPause,0)
        data.writeUInt8(1,1)

        const res = await this.writeFtmsMessage( OpCode.StopOrPause, data )
        return ( res===OpCodeResult.Success)    
    }

    async PauseRequest(): Promise<boolean> {
        const hasControl = await this.requestControl();
        if (!hasControl) {
            this.logEvent({message: 'PauseRequest failed',reason:'control is disabled'})
            return false;
        }
    
        const data = Buffer.alloc(2)
        data.writeUInt8(OpCode.StopOrPause,0)
        data.writeUInt8(2,1)

        const res = await this.writeFtmsMessage( OpCode.StopOrPause, data )
        return ( res===OpCodeResult.Success)    
    }

    protected getName(): string {
        return this.peripheral?.getInfo().name ?? 'ble-fm-device';
    }

}
