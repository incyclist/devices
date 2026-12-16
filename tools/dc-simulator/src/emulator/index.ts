export * from './characteristics/characteristic.js'
export * from './types.js'


import { EventEmitter } from 'events';
import CyclingPowerService from './services/csp.js';
import { Service } from "./services/service.js";
import { FitnessMachineService } from './services/ftms.js';
import { FtmsFeatures } from './characteristics/fitness-machine-feature-characteristic.js';
import { HeartRateService } from './services/hrs.js';
import { ZwiftPlayService } from './services/zwift-play.js';
import { CscOptions, CyclingSpeedCadenceService } from './services/csc.js';
import { addStaticServices } from './services/static.js';
import { StaticServiceConfig } from './types.js';
import { TrainerModel, TrainerModelConfig } from './trainer-model.js';
import { ZwiftTrainerService } from './services/zwift-trainer.js';
import { ZwiftTrainerOptions } from './characteristics/zwift-trainer.js';
import { TACX_FEC_SERVICE, TacxFecService } from './services/tacx-fec.js';
import { CyclingPowerWahooCharacteristicExtension } from './characteristics/cycling-power-wahoo-extension-characteristic.js';

const DEFAULT_FREQUENCY = 250;  // 250ms = 4Hz

export interface EmulatorOptions {
  name?: string;
  frequency?: number;
  uuids?: string[]
  power?: number
  ftms?: Partial<FtmsFeatures>   // FTMS feature flags; omitted flags default to true
  services?: StaticServiceConfig[]  // additional services/characteristics without any behaviour
  trainer?: TrainerModelConfig  // trainer with virtual shifting: enables the FC82 and Tacx FE-C services
  zwift?: ZwiftTrainerOptions   // behaviour of the Zwift protocol (FC82)
  csc?: CscOptions              // CSC feature flags and which data the measurements contain
}

interface DataUpdate  {
  power?: number;
  speed?: number;
  cadence?: number;
  heartrate?: number;
}

export class Emulator extends EventEmitter {
  name: string;
  csp: CyclingPowerService;
  csc: CyclingSpeedCadenceService;
  ftms: FitnessMachineService;
  play: ZwiftPlayService
  hrs: HeartRateService;
  trainer: TrainerModel
  zwiftTrainer: ZwiftTrainerService
  tacx: TacxFecService
  last_timestamp: number;
  rev_count: number;
  paused: boolean;

  targetPower: number
  protected services: Service[]
  protected crank_revolutions_frac = 0
  public crank_event_time = 0
  protected playActive: boolean

  public power = 0;
  public resistance = 0
  public speed = 0;
  public cadence = 0;
  public hideCadence = false;   // the trainer reports cadence 0, while power and speed continue
  public heartrate = 0;
  public wheel_revolutions = 0;
  protected wheel_revolutions_frac = 0;
  public wheel_event_time = 0;
  frequency = DEFAULT_FREQUENCY;
  wheelCircumference = 2.096; // meters, default 700c wheel

  mode: 'ERG' | 'SIM' | 'RES'

  constructor(options: EmulatorOptions={}) {
    super();

    const {frequency=DEFAULT_FREQUENCY, uuids=[],power,ftms,services=[],trainer,zwift,csc} = options??{}
    
    this.frequency = frequency
    this.targetPower = power
    this.name = options.name ?? "Emulator";

    this.hrs = uuids.includes('180D') ? new HeartRateService() : null;
    this.csp = uuids.includes('1818') ? new CyclingPowerService() : null;
    this.csc = uuids.includes('1816') ? new CyclingSpeedCadenceService(csc) : null;
    this.ftms = uuids.includes('1826') ? new FitnessMachineService(ftms) : null;
    this.play = uuids.includes('00000001-19CA-4651-86E5-FA29DCDD09D1') ? new ZwiftPlayService() : null

    this.trainer = trainer ? new TrainerModel(trainer) : null
    this.zwiftTrainer = this.trainer && uuids.includes('FC82') ? new ZwiftTrainerService('FC82', this.trainer, zwift) : null
    this.tacx = this.trainer && uuids.includes(TACX_FEC_SERVICE) ? new TacxFecService(this.trainer) : null
    // a Tacx trainer does not offer the Wahoo extension
    if (this.tacx && this.csp)
        this.csp.characteristics = this.csp.characteristics.filter(c => !(c instanceof CyclingPowerWahooCharacteristicExtension))

    const emulated = [this.ftms, this.csp, this.csc, this.hrs, this.play, this.zwiftTrainer, this.tacx].filter(s => s !== null);
    this.services = addStaticServices(emulated, services)

    this.last_timestamp = 0;
    this.rev_count = 0;
    this.mode = 'SIM'
    this.playActive = false
  }

  setName(name:string) {
    this.name = name
  }


  getServices():Service[] {
    console.log('Emulator services',this.services.map(s=>`${s.constructor?.name}:${s.uuid}`))
    return this.services
  }

  start() {
    this.last_timestamp = Date.now();
    this.getServices().forEach(s =>  {
      s.setEmulator(this)
      s.start(this.frequency) 
    });
  }

  setMode(mode: 'ERG' | 'SIM' | 'RES', value?) {
    
    this.mode = mode
    if (value && mode === 'ERG' && !this.paused) 
        this.power = value    
    if (value && mode === 'RES' && !this.paused)  {
        this.resistance = value
    }

  }

  pause() {
    this.cadence = 0
    this.power = 0
    this.speed = 0
    this.wheel_revolutions = 0
    this.wheel_revolutions_frac = 0
    this.wheel_event_time = 0
    this.paused = true

    this.updateServices()

  }

  resume() {
    this.paused = false
    this.cadence = 90
    this.power = 100
    this.speed = 20
    this.updateServices()
  }

  update(DataUpdate: DataUpdate) {
    const t = Date.now()-this.last_timestamp;


    // power and speed of a simulated trainer follow from cadence, gear and resistance
    if (this.trainer) {
      const cadence = DataUpdate.cadence ?? this.cadence
      DataUpdate = {...DataUpdate, power: this.trainer.power(cadence), speed: this.trainer.speed(cadence)}
      console.log('# trainer', this.trainer.describe(cadence))
    }

    if ('cadence' in DataUpdate) this.cadence = DataUpdate.cadence;

    if (this.cadence>0 && !this.hideCadence)
        this.updateCrankRevolutions(t)

    if ('power' in DataUpdate && this.mode!=='ERG') {
        this.power = this.targetPower??DataUpdate.power;
    }
    if ('speed' in DataUpdate) {
        this.speed = DataUpdate.speed;
        // Calculate wheel revolutions from speed
        if (this.speed > 0) {
          // speed is in km/h, convert to m/s and calculate distance
          const speedMs = (this.speed * 1000) / 3600;
          const distanceMeters = speedMs * (t / 1000);
          const wheelRevsDelta = distanceMeters / this.wheelCircumference;
          this.wheel_revolutions_frac += wheelRevsDelta;
          // Only increment integer revolutions when a full revolution completes
          const intPart = Math.floor(this.wheel_revolutions_frac);
          this.wheel_revolutions += intPart;
          this.wheel_revolutions_frac -= intPart;
          // wheel_event_time is in 1/1024 second units (Bluetooth standard)
          const timeDelta1024Units = (t / 1000) * 1024;
          this.wheel_event_time = (this.wheel_event_time + timeDelta1024Units) % 65536;
        } else {
          // Even when speed is 0, increment wheel_event_time to keep it in sync
          const timeDelta1024Units = (t / 1000) * 1024;
          this.wheel_event_time = (this.wheel_event_time + timeDelta1024Units) % 65536;
        }
    } else {
      // Increment wheel_event_time even when speed update isn't in DataUpdate
      const timeDelta1024Units = (t / 1000) * 1024;
      this.wheel_event_time = (this.wheel_event_time + timeDelta1024Units) % 65536;
    }
    if ('heartrate' in DataUpdate) {
        this.heartrate = DataUpdate.heartrate;
    }

    this.last_timestamp = Date.now();
    this.updateServices()

  }

  // counts completed crank revolutions; the event time (in 1/1024s) is the time of the last completed one,
  // which is what a client needs to calculate the cadence
  protected updateCrankRevolutions(t: number) {
    this.crank_revolutions_frac += this.cadence/60*t/1000
    const completed = Math.floor(this.crank_revolutions_frac)

    this.rev_count += completed
    this.crank_revolutions_frac -= completed
    this.crank_event_time = (this.crank_event_time + completed*60/this.cadence*1024) % 65536
  }

  updateServices()  {
    const cadence = this.hideCadence ? 0 : this.cadence

    this.csp?.cyclingPowerMeasurement.update({
        watts: this.power,
        heartrate:this.heartrate,
        rev_count: this.rev_count,
        cad_time: Math.round(this.crank_event_time) % 65536
    })

    if (this.csc) {
        const wheel_revolutions= this.wheel_revolutions % 4294967296 // uint32
        const wheel_event_time = Math.round(this.wheel_event_time) % 65536 // uint16
        const crank_revolutions = this.rev_count % 65536 // uint16
        const crank_event_time = Math.round(this.crank_event_time) % 65536 // uint16

        // a sensor only sends the data it measures, even if it announces more in the CSC Feature
        const mode = this.csc.measurementMode
        const measurement = {
            ...(mode !== 'crank' ? {wheel_revolutions, wheel_event_time} : {}),
            ...(mode !== 'wheel' ? {crank_revolutions, crank_event_time} : {})
        }
        this.csc.cscMeasurement.update(measurement)
        console.log( new Date().toISOString(),'CSC ',measurement)
    }


    this.ftms?.indoorBikeData.update({
        watts: this.power,
        resistance: this.resistance,
        cadence,
        heart_rate: this.heartrate
    })

    this.hrs?.heartRateMeasurement.update({
        heart_rate: this.heartrate
    })

    this.zwiftTrainer?.measurement.setRidingData(this.power, cadence, this.speed)
    this.tacx?.data.update({
        power: this.power,
        cadence,
        speed: this.speed
    })

    if (this.playActive) {
      this.play?.measurement.update( {
          cadence: this.cadence,
          power: this.power,
          speed: this.speed,
          heartrate: this.heartrate
      })
    }


    
    
  }

  async rideOn() {
    console.log('# processing ride on')
   
    //this.play.measurement.send(Buffer.from('2a08031211220f4154582030312c2053545820303100','hex'))
    this.play.measurement.send(Buffer.from('2a0803120d220b524944455f4f4e28312900','hex'))

    this.play.response.send(Buffer.from('526964654f6e0202','hex'))
    setTimeout( ()=>{
      this.playActive = true
    }, 500)
    
  
  }



}

