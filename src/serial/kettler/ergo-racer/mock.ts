/* istanbul ignore file */
import {MockBindingInterface, MockPortBinding,CreatePortOptions, MockBinding,MockPortInternal} from '@serialport/binding-mock'
import { SerialInterface, SerialPortProvider } from '../../index.js';
import { BindingInterface  } from '@serialport/bindings-interface'
import { resolveNextTick } from '../../../utils/utils.js';
import { Gender, User } from '../../../types/user.js';
import { buildFrame, ElexFrameParser, ElexMessage, ElexSubType } from '../elex/framing.js';
import { buildAuthPayload } from '../elex/handshake.js';

const CRLF = '\r\n'; 

export type MockProps = {
    interface: string;
    path: string;
}
export interface KettlerRacerMockBindingInterface extends BindingInterface<KettlerRacerMockBinding> {
    reset(): void
    createPort(path: string, opt?: CreatePortOptions): void
}

function pad(num:number, size:number):string {
    let str = Math.round(num).toString();
    while (str.length < size) str = "0" + str;
    return str;
}

// Mock towards SerialPort library
// This needs to be registered to the SerialPortProvider
export const KettlerRacerMock : MockBindingInterface = {
    reset() {
        KettlerRacerMockImpl.getInstance().reset()
    }, 
    createPort(path: string, options: CreatePortOptions = {}) {
        return KettlerRacerMockImpl.getInstance().createPort(path,options)
    },
    async list() {
        return KettlerRacerMockImpl.getInstance().list()
    },
    async open(options) {
        return KettlerRacerMockImpl.getInstance().open(options)
    }
}

export class KettlerRacerMockImpl  {

    static _instance: KettlerRacerMockImpl;
   
    static getInstance():KettlerRacerMockImpl {
        if (!KettlerRacerMockImpl._instance)
            KettlerRacerMockImpl._instance = new KettlerRacerMockImpl()
        return KettlerRacerMockImpl._instance;
    }

    static reset() {
        KettlerRacerMockImpl._instance = undefined;
        SerialPortProvider._instance = undefined
        SerialInterface._instances = [];
    }

    simulators: Map<string,KettlerRacerSimulator>
    ports: {path:string, binding:KettlerRacerMockBinding}[]

    constructor() {
        this.simulators = new Map<string,KettlerRacerSimulator>();
        this.ports = [];
    }

    setSimulator( path:string, simulator:KettlerRacerSimulator ) {
        this.simulators.set(path,simulator)
    }

    getSimulator(path) {
        return this.simulators.get(path)
    }

    reset() {
        MockBinding.reset();
    }
    createPort(path: string, options: CreatePortOptions = {}) {
        return MockBinding.createPort(path,options)
    }
    async list() {
        return MockBinding.list()
    }
    async open(options) {
        const port = await MockBinding.open(options)
        return new KettlerRacerMockBinding(port);
    }




}

export class KettlerRacerSimulator {

    identifier: string = 'SDFB3129'
    version: string = '131'

    bikeType: string = 'SDJB'
    ifVersion: string = 'E5'


    power: number = 0;
    requestedPower: number = 0;
    person: User = { weight:75, length:180, age:30, sex:Gender.MALE } ;
    cadence:number =0;
    distance:number=0; 
    speed:number=0;
    heartrate:number=0;
    time:number=4; 
    energy:number =0

    // Racer S generation: starts in the binary Elex protocol and needs the handshake before text commands
    elex: boolean = false
    // classic bikes always speak text; Elex bikes only after the handshake (and stay in text mode afterwards)
    textMode: boolean = true
    // the first text command after switching to text mode is answered with ERROR
    errorOnNextText: boolean = false
    elexId: string = 'EA10S1201'
    elexFirmware: number = 0x1201
    resetCount: number = 0
    authCount: number = 0

    static createElex(): KettlerRacerSimulator {
        const simulator = new KettlerRacerSimulator()
        simulator.elex = true
        simulator.textMode = false
        simulator.identifier = 'EA10S1801'
        simulator.version = '1801'
        simulator.bikeType = 'EA10S'
        simulator.ifVersion = 'RACER S'
        return simulator
    }
}


export class KettlerRacerMockBinding extends MockPortBinding {

    waitingForCommand: boolean;
    waitingForAck: boolean;
    prevCommand: Buffer
    simulator: KettlerRacerSimulator;
    handlers: Map<string,(payload:string)=>void>
    elexParser = new ElexFrameParser()
    // readonly port: MockPortInternal 
    // isOpen: boolean
    // writeOperation: null | Promise<void>
    //private pendingRead: null | ((err: null | Error) => void)


    constructor(parent:MockPortBinding) {
        super(parent.port,parent.openOptions)


        this.simulator = KettlerRacerMockImpl.getInstance().getSimulator( this.getPath() )
        if (!this.simulator) {
            this.simulator = new KettlerRacerSimulator()
            KettlerRacerMockImpl.getInstance().setSimulator( this.getPath(),this.simulator )
        }

        this.initHandlers()
    }

    getPath():string {
        return this.port.info.path;
    } 

    initHandlers() {
        this.handlers = new Map<string,(payload:string)=>void>()
        this.handlers.set('CP', this.onSetComputerMode.bind(this))
        this.handlers.set('CM', this.onSetClientMode.bind(this))
        this.handlers.set('RS', this.onReset.bind(this))
        this.handlers.set('ID', this.onGetIdentifier.bind(this))
        this.handlers.set('VE', this.onGetVersion.bind(this))
        this.handlers.set('KI', this.onGetKettlerInfo.bind(this))
        this.handlers.set('PW', this.onSetPower.bind(this))
        this.handlers.set('ST', this.onGetStatus.bind(this))
    }


    async write(buffer: Buffer): Promise<void>  {

        if (!Buffer.isBuffer(buffer)) {
            throw new TypeError('"buffer" is not a Buffer')
          }
      
          if (!this.isOpen || !this.port) {
            throw new Error('Port is not open')
          }
      
          if (this.writeOperation) {
            throw new Error('Overlapping writes are not supported and should be queued by the serialport object')
          }


          this.writeOperation = (async () => {
            await resolveNextTick()
            if (!this.isOpen || !this.port) {
              throw new Error('Write canceled')
            }

                
            setTimeout( ()=>{this.processData(buffer)},5 )


            this.writeOperation = null
            
          })()
          return this.writeOperation        
    }

    processElexData(buffer: Buffer) {
        // in binary mode, text is ignored
        for (const frame of this.elexParser.feed(buffer)) {
            const {messageId,payload} = frame
            const answer = (data:Buffer|number[]) => this.emitData(buildFrame(messageId, ElexSubType.Answer, data))

            switch (messageId) {
                case ElexMessage.Authentication:
                    this.simulator.authCount++
                    if (payload.length===18 && buildAuthPayload(payload.subarray(0,2)).equals(payload))
                        answer(Buffer.alloc(18,7))
                    break
                case ElexMessage.DeviceId:
                    answer(Buffer.from(this.simulator.elexId,'latin1'))
                    break
                case ElexMessage.FirmwareVersion:
                    answer([this.simulator.elexFirmware>>8, this.simulator.elexFirmware & 0xff])
                    break
                case ElexMessage.SwitchToTextMode:
                    this.simulator.textMode = true
                    this.simulator.errorOnNextText = true
                    break
            }
        }
    }

    async processData(buffer: Buffer) { 

        if (this.simulator.elex && !this.simulator.textMode) {
            this.processElexData(buffer)
            return
        }

        // simplified model
        const data = buffer.toString()
        const lines = data.split(CRLF)
        lines.forEach( line => {
            let payload;
            let cmd = line.substring(0,2)
            if (cmd==='ES') {
                cmd = line.substring(0,3)
                payload = line.substring(3)
            }
            else {
                payload = line.substring(2)
            }

            if(!cmd || cmd.length===0)
                return;

            const handler = this.handlers.get(cmd)
            if (this.simulator.errorOnNextText) {
                this.simulator.errorOnNextText = false
                this.emitData('ERROR'+CRLF)
            }
            else if (handler) {
                handler(payload)
            }
            else {
                this.emitData('ERROR'+CRLF)
            }
            
        })


    }

    // emitData(data: Buffer | string) {
    //     if (!this.isOpen || !this.port) {
    //     throw new Error('Port must be open to pretend to receive data')
    //     }
    //     const bufferData = Buffer.isBuffer(data) ? data : Buffer.from(data)
    
    //     this.port.data = Buffer.concat([this.port.data, bufferData])
    //     if (this.pendingRead) {
    //     process.nextTick(this.pendingRead)
    //     this.pendingRead = null
    //     }
    // }    

    onSetComputerMode(_payload:string) {
        this.sendResponse('ACK')
    }

    onSetClientMode(_payload:string) {
        this.sendResponse('ACK')
    }

    onReset(_payload:string) {
        this.simulator.resetCount++
        this.sendResponse('ACK')
    }
    onGetIdentifier(_payload:string) {
        this.sendResponse(this.simulator.identifier)
    }
    onGetVersion(_payload:string) {
        this.sendResponse(this.simulator.version)
    }
    onGetKettlerInfo(_payload:string) {
        const {bikeType,ifVersion} = this.simulator
        this.sendResponse(`${bikeType}\t${ifVersion}`)
    }

    onSetPower(payload:string) {
        this.simulator.requestedPower = Number(payload)
        setTimeout(()=>{ this.simulator.power=this.simulator.requestedPower}, 1000)

        this.onGetStatus()
    }

    onGetStatus() {
        const {heartrate,cadence,speed,distance,power,energy,time,requestedPower} = this.simulator

        const mins = time%60;
        const secs = time-mins*60;

        const data = []
        data.push( pad(heartrate,3))
        data.push( pad(cadence,3))
        data.push( pad(speed*10,3))
        data.push( pad(distance,3))
        data.push( pad(power,3))
        data.push( pad(energy,3))
        data.push( pad(mins,2)+':'+pad(secs,2))
        data.push( pad(requestedPower,3))
        const response = data.join('\t')       

        this.sendResponse(response)

    }

    sendResponse(msg:string) {
        this.emitData(msg+CRLF)
    }
    

}

