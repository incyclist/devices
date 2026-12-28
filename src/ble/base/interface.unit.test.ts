import { EventLogger } from "gd-eventlog"
import { BleInterface } from "./interface"
import { BleBinding,  BleInterfaceState, BlePeripheralAnnouncement, BlePeripheralInfo, BleRawPeripheral } from "../types"

import { resolveNextTick } from "../../utils/utils"
import { EventEmitter } from "events"
import { beautifyUUID } from "../utils"
import { nextTick } from "process"

const logger:Partial<EventLogger>= {logEvent:jest.fn(),getName:()=>'Ble'} 

const FTMSPeripheral: Partial<BleRawPeripheral> = {
    id: "c08248a35c70",
    address: "cb:ae:55:05:bc:99",
    advertisement: {localName: "Volt", serviceUuids: ['00001826-0000-1000-8000-00805f9b34fb','00001816-0000-1000-8000-00805f9b34fb','00001818-0000-1000-8000-00805f9b34fb','0000180a-0000-1000-8000-00805f9b34fb']},
}

const WahooPeripheral: Partial<BleRawPeripheral> = { ...FTMSPeripheral,
    advertisement: {localName: "KICKR SNAP 8616", serviceUuids: ['00001818-0000-1000-8000-00805f9b34fb']},
}

const CPPeripheral: Partial<BleRawPeripheral> = { ...FTMSPeripheral,
    advertisement: {localName: "Favero", serviceUuids: ['00001818-0000-1000-8000-00805f9b34fb']},
}

const HRPeripheral: Partial<BleRawPeripheral>  = { ...FTMSPeripheral,
    advertisement: {localName: "HR", serviceUuids: ['0000180D-0000-1000-8000-00805f9b34fb']},
}
const TacxPeripheral: Partial<BleRawPeripheral>  = { ...FTMSPeripheral,
    advertisement: {localName: "Tacx", serviceUuids: ['00001818-0000-1000-8000-00805f9b34fb','6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E']},
}
const TacxBushidoPeripheral: Partial<BleRawPeripheral>  = { ...FTMSPeripheral,
    advertisement: {localName: "Tacx Bushido", serviceUuids: [
        '00001818-0000-1000-8000-00805f9b34fb',
        '00001816-0000-1000-8000-00805f9b34fb',
        '669AA405-0C08-969E-E211-86AD5062675F'
    ]},
}
const NoNamePeripheral: Partial<BleRawPeripheral>  = { ...FTMSPeripheral,
    advertisement: { serviceUuids: ['00001818-0000-1000-8000-00805f9b34fb']},
}
const NoServicesPeripheral: Partial<BleRawPeripheral>  = { ...FTMSPeripheral,
    advertisement: { localName:'Test', serviceUuids: []},
}
const UnsupportedPeripheral: Partial<BleRawPeripheral>  = { ...FTMSPeripheral,
    advertisement: { localName:'Test', serviceUuids: ['1234']},
}


class MockBinding extends EventEmitter implements BleBinding {
    public state
    public _bindings: any
    constructor() {
        super()
        this.state = undefined
        
    }
    startScanning(serviceUUIDs?: string[], allowDuplicates?: boolean, callback?: (error?: Error) => void): void {
        throw new Error("Method not implemented.")
    }
    stopScanning(callback?: () => void): void {
        throw new Error("Method not implemented.")
    }
    pauseLogging() {
        throw new Error("Method not implemented.")
    }
    resumeLogging() {
        throw new Error("Method not implemented.")
    }
    setServerDebug(enabled: boolean) {
        throw new Error("Method not implemented.")
    }
}

describe('BleInterface', () => {   

    describe('connect', () => {

        interface Mocks {
            binding?:Partial<BleBinding>
            startPeripheralScan?:jest.Mock
        }

        let i
        const logger:Partial<EventLogger>= {logEvent:jest.fn(), getName:()=>'Ble'} 
        let mocks:Mocks        

        const setupMocks  = ( iface, props:{ binding?:boolean, connectState?:BleInterfaceState|(()=>BleInterfaceState), expected?:string[]} ) =>{
            const {binding=true, connectState,expected=['0x1818','0x1826']} = props??{}
            mocks = {}
            
            if (binding) {
                const b = new MockBinding()
                mocks.binding = b  
                mocks.binding.startScanning = jest.fn()
                mocks.binding.stopScanning = jest.fn()
                mocks.binding.pauseLogging = jest.fn()
                mocks.binding.resumeLogging = jest.fn()
                if (typeof connectState === 'function') {
                    resolveNextTick().then(()=>{
                        const state = connectState();
                        b.state = state
                        b.emit('stateChange', state)
                    })
                }
                else {
                    mocks.binding.state = connectState
                }                
            }
            iface.getBinding = jest.fn().mockReturnValue(mocks.binding)
            iface.getConnectTimeout = jest.fn().mockReturnValue(100)
            mocks.startPeripheralScan = iface.startPeripheralScan = jest.fn().mockResolvedValue(undefined)
            iface.getAdapterFactory = jest.fn().mockReturnValue({ getAllSupportedServices:jest.fn().mockReturnValue(expected)})
        }
        const cleanupMocks = () => {
            if (mocks.binding) {
                const b:BleBinding = mocks.binding as BleBinding
                b.removeAllListeners()
            }
        }

        beforeEach(() => {
            BleInterface.prototype['autoConnect'] = jest.fn()
            i = BleInterface.getInstance({logger: logger as EventLogger})
        })
        afterEach(async () => {
            // cleanup instance
            (BleInterface as any)._instance = undefined

            cleanupMocks()

            await i.reset()
        })



        test('BLE already poweredOn - successfull connect', async () => {
            setupMocks(i, {binding: true, connectState:'poweredOn'})
            await i.connect()
            

            const res = await i.connect()
            expect(res).toBeTruthy()
            expect(i.isConnected()).toBeTruthy()

            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connected',interface:'ble'})
            expect(mocks.startPeripheralScan).toHaveBeenCalledTimes(1)

        })

        test('BLE changes to poweredOn -  successfull connect', async () => {
            setupMocks(i, {binding: true, connectState: ()=>'poweredOn'})
            
            

            const res = await i.connect()
            expect(res).toBeTruthy()
            expect(i.isConnected()).toBeTruthy()

        })

        test('no binding', async () => {
            setupMocks(i, {binding: false})

            const res = await i.connect()
            expect(res).toBeFalsy()
            expect(i.isConnected()).toBeFalsy()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE not available',interface:'ble'})

        })
        test('connect failure', async () => {
            setupMocks(i, {binding: true, connectState: ()=>'unauthorized'})

            const res = await i.connect()
            expect(res).toBeFalsy()
            expect(i.isConnected()).toBeFalsy()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connect request',interface:'ble'})
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE state change', state:'unauthorized',interface:'ble'})
            //expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connect timeout', active:true,interface:'ble'})
        })
        test('already connecting', async () => {
            setupMocks(i, {binding: true, connectState: ()=>'unknown'})

            i.connect()
            const res = await i.connect()
            expect(res).toBeFalsy()
            expect(i.isConnected()).toBeFalsy()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connect request',interface:'ble'})
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE state change', state:'unknown',interface:'ble'})
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connect timeout', active:true,duration:100,interface:'ble'})

        })

        test('interface already connected ', async () => {
            setupMocks(i, {binding: true, connectState:'poweredOn'})

            const res = await i.connect()
            expect(res).toBeTruthy()
            expect(i.isConnected()).toBeTruthy()
            expect(mocks.startPeripheralScan).toHaveBeenCalledTimes(1)

            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connect request',interface:'ble'})
            expect(logger.logEvent).toHaveBeenCalledWith({message:'BLE connected',interface:'ble'})

        })
        test('already connected - connect called twice', async () => {
            setupMocks(i, {binding: true, connectState:'poweredOn'})

            await i.connect()
            jest.clearAllMocks()

            const res = await i.connect()
            expect(res).toBeTruthy()
            expect(i.isConnected()).toBeTruthy()
            expect(mocks.startPeripheralScan).not.toHaveBeenCalled()
            expect(logger.logEvent).not.toHaveBeenCalled()
            

        })

        

    })
    describe('disconnect', () => {})

    describe('internal peripheral scan', () => {

        interface Mocks {
            binding?:Partial<BleBinding>
            discoverServices?
            processEnrichedAnnouncement?
            addService?
        }

        let i
        let mocks:Mocks      
        let iv  
        let to 
        

        const setupMocks  = ( iface, props:{ connected?:boolean, expected?:string[], peripheral?:Partial<BleRawPeripheral> ,protocol?:string}={},  ) =>{
            const {connected=true, expected=['0x1818','0x1826','0x180D','6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E'],peripheral,protocol='fm'} = props??{}
            mocks = {}
           
            
            const ble = mocks.binding = new MockBinding()
            mocks.binding.startScanning = jest.fn( (_s,_allowDuplicates,cb)=>{
                if (peripheral) {
                    iv = setInterval( () => {
                        ble.emit('discover',peripheral)
                    },10)
                }    
                if (cb)
                    cb()
            })
            mocks.binding.stopScanning = jest.fn( (cb)=>{
                clearInterval(iv)
                iv = undefined
                if (cb)
                    cb()
            })
            mocks.binding.pauseLogging = jest.fn()
            mocks.binding.resumeLogging = jest.fn()
            mocks.binding.state = connected ? 'poweredOn' : 'poweredOff'
            mocks.processEnrichedAnnouncement = jest.spyOn(iface,'processEnrichedAnnouncement')
            mocks.addService = jest.spyOn(iface,'addService')
                            
            iface.getBinding = jest.fn().mockReturnValue(mocks.binding)
            iface.getConnectTimeout = jest.fn().mockReturnValue(100)
            iface.getAdapterFactory = jest.fn().mockReturnValue(
                { 
                    getAllSupportedServices:jest.fn().mockReturnValue(expected),
                    getProtocol:jest.fn().mockReturnValue(protocol)

                })
            iface.discoverServices = mocks.discoverServices = jest.fn()
        }
        const cleanupMocks = () => {
            if (mocks.binding) {
                const b:BleBinding = mocks.binding as BleBinding
                b.removeAllListeners()
            }
            jest.resetAllMocks()
        }

        const waitForDevice = (timeout?:number,cnt?:number):Promise<{device:BleRawPeripheral,service:BlePeripheralAnnouncement}|undefined>=>{
            let cntFound = 0;
            return new Promise( resolve => {  
                if ((cnt??1)>1) {
                    i.on('device',(device,service)=>{
                        cntFound++
                        if (cntFound>=(cnt??1)) {
                            resolve({device,service})
                            if (to)
                                clearTimeout(to)
                        }
                            
                    })
                }
                else {
                    i.on('device',(device,service)=>{
                        resolve({device,service})
                        if (to)
                            clearTimeout(to)

                    })
                }
                
                i.connect()

                to = setTimeout(()=>{ 
                    resolve(undefined)

                },timeout??1000)
            })            
        }

        beforeEach(() => {
            BleInterface.prototype['autoConnect'] = jest.fn()
            i = BleInterface.getInstance({logger: logger as EventLogger})
        })
        afterEach(async () => {

            await i.disconnect(); 

            // cleanup instance
            (BleInterface as any)._instance = undefined

            cleanupMocks()
            if (iv) clearInterval(iv)
            if (to) clearTimeout(to)

            await i.reset()

        })

        test('no device announced', async () => {
            setupMocks(i)

            const res = await waitForDevice(10)

            expect(res).toBeUndefined()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })

        test('binding with setSupportedServices gets the supported services announced before scanning', async () => {
            setupMocks(i)
            mocks.binding.setSupportedServices = jest.fn()

            await waitForDevice(10)

            expect(mocks.binding.setSupportedServices).toHaveBeenCalledWith(['0x1818','0x1826','0x180D','6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E','fc82'])
            const announced = (mocks.binding.setSupportedServices as jest.Mock).mock.invocationCallOrder[0]
            const scanned = (mocks.binding.startScanning as jest.Mock).mock.invocationCallOrder[0]
            expect(announced).toBeLessThan(scanned)
        })

        test('FTMS announced', async () => {
            setupMocks(i,{peripheral:FTMSPeripheral})
            const {device} = await waitForDevice()??{}

            expect(device).toMatchObject({interface:'ble',protocol:'fm',id:'c08248a35c70',name:'Volt',address:'cb:ae:55:05:bc:99' })
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
            expect(mocks.addService).toHaveBeenCalledTimes(1)
        })

        test('Device only announced once', async () => {
            setupMocks(i,{peripheral:FTMSPeripheral})

            await waitForDevice(50,3)
            expect(mocks.addService).toHaveBeenCalledTimes(1)
            
        })

        test('Wahoo device announced', async () => {
            setupMocks(i,{peripheral:WahooPeripheral, protocol:'wahoo'})
            mocks.discoverServices.mockResolvedValue(['0x1818','a026ee0b-0a7d-4ab3-97fa-f1500f9feb8b'])

            const {device,service} = await waitForDevice()??{}

            expect(service?.serviceUUIDs.map( s => beautifyUUID(s) )).toEqual(['1818','A026EE0B-0A7D-4AB3-97FA-F1500F9FEB8B'])

            expect(device).toMatchObject({interface:'ble',protocol:'wahoo',id:'c08248a35c70',name:'KICKR SNAP 8616',address:'cb:ae:55:05:bc:99' })
            expect(mocks.discoverServices).toHaveBeenCalled()
            expect(mocks.processEnrichedAnnouncement).toHaveBeenCalled()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })
        
        test('CP device announced', async () => {
            setupMocks(i,{peripheral:CPPeripheral, protocol:'cp'})

            const {device,service} = await waitForDevice()??{}

            expect(device).toMatchObject({interface:'ble',protocol:'cp',id:'c08248a35c70',name:'Favero',address:'cb:ae:55:05:bc:99' })
            expect(mocks.discoverServices).not.toHaveBeenCalled()
            expect(mocks.processEnrichedAnnouncement).not.toHaveBeenCalled()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })

        test('TACX ANT over BLE device announced', async () => {
            setupMocks(i,{peripheral:TacxPeripheral, protocol:'tacx'})

            const {device} = await waitForDevice()??{}

            expect(device).toMatchObject({interface:'ble',protocol:'tacx',id:'c08248a35c70',name:'Tacx',address:'cb:ae:55:05:bc:99' })
            expect(mocks.discoverServices).not.toHaveBeenCalled()
            expect(mocks.processEnrichedAnnouncement).not.toHaveBeenCalled()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })
        test('TACX device announced', async () => {
            setupMocks(i,{peripheral:TacxBushidoPeripheral, protocol:'tacx'})
            mocks.discoverServices.mockResolvedValue(['0x1818','6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E','669AA405-0C08-969E-E211-86AD5062675F'])

            const {device} = await waitForDevice()??{}

            expect(device).toMatchObject({interface:'ble',protocol:'tacx',id:'c08248a35c70',name:'Tacx Bushido',address:'cb:ae:55:05:bc:99' })
            expect(mocks.discoverServices).toHaveBeenCalled()
            expect(mocks.processEnrichedAnnouncement).toHaveBeenCalled()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })

        test('HR device announced', async () => {
            setupMocks(i,{peripheral:HRPeripheral, protocol:'hr'})

            const {device} = await waitForDevice()??{}

            expect(device).toMatchObject({interface:'ble',protocol:'hr',id:'c08248a35c70',name:'HR',address:'cb:ae:55:05:bc:99' })
            expect(mocks.discoverServices).not.toHaveBeenCalled()
            expect(mocks.processEnrichedAnnouncement).not.toHaveBeenCalled()
            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })
        test('announced with no name', async () => {
            setupMocks(i,{peripheral:NoNamePeripheral})

            const {device} = await waitForDevice(50)??{}
            expect(device).toBeUndefined()

            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })
        test('announced with no services', async () => {
            setupMocks(i,{peripheral:NoServicesPeripheral})

            const {device} = await waitForDevice(50)??{}
            expect(device).toBeUndefined()

            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })
        test('Unsupported', async () => {
            setupMocks(i,{peripheral:UnsupportedPeripheral})

            const {device} = await waitForDevice(50)??{}
            expect(device).toBeUndefined()

            expect(logger.logEvent).toHaveBeenCalledWith({message:'starting peripheral discovery ...',interface:'ble'})
        })


    })

    // check also isConnected, getName, setBinding


    describe('scan', () => {
        interface Mocks {
            
        }

        let i

        const P = (info:BlePeripheralInfo):Partial<BlePeripheralAnnouncement>=> {
            const p: Partial<BleRawPeripheral> = {
                address: info.advertisement.address,
                advertisement: info.advertisement,
                name:info.advertisement.localName 
            }

            const a:Partial<BlePeripheralAnnouncement> = {}
            a.advertisement = info.advertisement
            a.name = info.advertisement.localName
            a.serviceUUIDs = info.serviceUUIDs
            a.peripheral = p as BleRawPeripheral
            return a
        }
        const setupMocks =(iface,props:{discovered?:Partial<BleRawPeripheral>[]}) => {
            const {discovered=[]} = props

            discovered.forEach(peripheral=> {
                iface.matching.push(peripheral.name)
                iface.services.push({ts:Date.now(), service:{peripheral, advertisement:peripheral.advertisement, serviceUUIDs:peripheral.advertisement.serviceUuids}})
            })            
            
            iface.getAdapterFactory = jest.fn().mockReturnValue(
                { 
                    getProtocol:jest.fn( (services)=>{
                        const announced = services.map(s=>beautifyUUID(s))
                        if (announced.includes('1826') ) return ('fm')
                            // TODO mock other service->sensor mappings
                    })

                })
            iface.getBinding = jest.fn().mockReturnValue( {
                    resumeLogging:jest.fn(),
                    pauseLogging:jest.fn()
                })
    
        }

        const cleanupMocks = ( ) =>{
            jest.resetAllMocks()
        }

        beforeEach(() => {
            BleInterface.prototype['autoConnect'] = jest.fn()
            i = BleInterface.getInstance({logger: logger as EventLogger})
        })
        afterEach(async () => {

            await i.disconnect(); 

            // cleanup instance
            (BleInterface as any)._instance = undefined

            cleanupMocks()
            i.reset()
        })

        test('FM device',async ()=>{
            const discovered = [ FTMSPeripheral]
            setupMocks(i,{discovered})

            const devices = await i.scan({timeout:10})
            expect(devices).toEqual([{interface:'ble', name:'Volt', id:'c08248a35c70', address:'cb:ae:55:05:bc:99', protocol:'fm'}])
        })


    })


    describe('stopScan', () => {})

    describe('createPeripheral', () => {})
    describe('createPeripheralFromSettings', () => {})
    describe('createDeviceSetting', () => {
        let i
        beforeEach(() => {
            i = BleInterface.getInstance({logger: logger as EventLogger})
        })
        afterEach(() => {
            (BleInterface as any)._instance = undefined
        })

        test.each(['Zwift Ride','Zwift Click'])('%s advertising only FC82 is a zwift-play controller', (name) => {
            const peripheral = {id:'c1', address:'c1', name}
            const settings = i.createDeviceSetting({name, serviceUUIDs:['fc82'], peripheral})
            expect(settings).toMatchObject({interface:'ble', protocol:'zwift-play', name})
        })
    })

    describe('isSupportedPeripheral', () => {
        let i
        beforeEach(() => {
            i = BleInterface.getInstance({logger: logger as EventLogger})
            i.expectedServices = []
        })
        afterEach(() => {
            (BleInterface as any)._instance = undefined
        })

        const clickV2 = (type:number) => ({id:'c'+type, address:'c'+type, advertisement:{localName:'Zwift Click', serviceUuids:['fc82'], manufacturerData:Buffer.from([0x4a,0x09,type,0x41,0xdb])}})

        test('both halves of a Zwift Click v2 are supported', () => {
            expect(i.isSupportedPeripheral(i.buildAnnouncement(clickV2(0x0a)))).toBe(true)
            expect(i.isSupportedPeripheral(i.buildAnnouncement(clickV2(0x0b)))).toBe(true)
        })

        test('other Zwift controllers are supported', () => {
            expect(i.isSupportedPeripheral(i.buildAnnouncement(clickV2(0x09)))).toBe(true)
        })
    })
    describe('requestSide', () => {
        let i:any
        const announcement = {name:'Zwift Click', peripheral:{id:'1', address:'a1'}, advertisement:{}, serviceUUIDs:['fc82']}
        const sensor = {requestSide:jest.fn(), stopSensor:jest.fn().mockResolvedValue(true)}

        beforeEach( ()=>{
            i = BleInterface.getInstance({logger: logger as EventLogger})
            i.logEvent = jest.fn()
            sensor.stopSensor.mockResolvedValue(true)
            i.getAdapterFactory = jest.fn().mockReturnValue({getAdapterInfo:()=>({Sensor:function() { return sensor }})})
        })
        afterEach( ()=>{
            jest.useRealTimers()
            jest.clearAllMocks();
            (BleInterface as any)._instance = undefined
        })

        test('returns the reported side and stops the sensor', async () => {
            sensor.requestSide.mockResolvedValue('left')
            await expect(i.requestSide(announcement)).resolves.toBe('left')
            expect(sensor.stopSensor).toHaveBeenCalled()
        })

        test('gives up after a while', async () => {
            jest.useFakeTimers()
            sensor.requestSide.mockReturnValue(new Promise( ()=>{}))

            const result = i.requestSide(announcement)
            await jest.advanceTimersByTimeAsync(8000)

            await expect(result).resolves.toBeUndefined()
            expect(sensor.stopSensor).toHaveBeenCalled()
        })

        test('a failure results in an unknown side', async () => {
            sensor.requestSide.mockRejectedValue(new Error('no connection'))
            await expect(i.requestSide(announcement)).resolves.toBeUndefined()
            expect(sensor.stopSensor).toHaveBeenCalled()
        })
    })

    describe('devices sharing a name', () => {
        let i:any
        let found:any[]

        // a pod without manufacturer data, as older desktop apps announce it
        const pod = (id:string, props:{name?:string, services?:string[], manufacturerData?:Buffer}={}) => {
            const {name='Zwift Click', services=['1800','fc82'], manufacturerData} = props
            return {id, address:`address-${id}`, advertisement:{localName:name, serviceUuids:services, manufacturerData}}
        }
        const announce = async (peripheral:any) => {
            i.onPeripheralFound(peripheral)
            await resolveNextTick()
        }
        const addresses = (list:any[]) => list.map( d=>d.address)

        beforeEach( ()=>{
            i = BleInterface.getInstance({logger: logger as EventLogger})
            i.expectedServices = []
            i.services = []
            i.emitted = []
            i.matching = []
            i.incompleteServices = []
            i.unsupported = []
            i.isConnected = jest.fn().mockReturnValue(true)
            i.isDiscovering = jest.fn().mockReturnValue(true)
            i.logEvent = jest.fn()
            i.requestedSides = new Map()
            i.requestSide = jest.fn().mockResolvedValue(undefined)
            found = []
            i.on('device', (d:any)=> found.push(d))
        })
        afterEach( ()=>{
            i.removeAllListeners('device');
            (BleInterface as any)._instance = undefined
        })

        test.each([['left','right'],['right','left']])('without manufacturer data both are listed (%s first)', async (first, second) => {
            await announce(pod(first))
            await announce(pod(second))

            expect(addresses(found)).toEqual([`address-${first}`,`address-${second}`])
            expect(addresses(i.buildDeviceSettings(i.matching))).toEqual([`address-${first}`,`address-${second}`])
        })

        test('each one can be re-created from its saved settings', async () => {
            await announce(pod('left'))
            await announce(pod('right'))

            for (const settings of found) {
                expect(i.createPeripheralFromSettings(settings).getInfo().address).toBe(settings.address)
            }
        })

        test('repeated announcements do not add entries', async () => {
            await announce(pod('left'))
            await announce(pod('right'))
            await announce(pod('left'))
            await announce(pod('right'))

            expect(found).toHaveLength(2)
            expect(i.services).toHaveLength(2)
        })

        test('cached devices are all emitted again on the next scan', async () => {
            await announce(pod('left'))
            await announce(pod('right'))
            found.length = 0
            i.emitted = []

            i.emitCachedDevices()

            expect(addresses(found)).toEqual(['address-left','address-right'])
        })

        test('while the services of one are being discovered, the other one is not skipped', async () => {
            i.updateWithServices = jest.fn( (announcement:any)=> {
                i.addCompleting(announcement)
                return new Promise( ()=>{})
            })

            // announcing only FC82 requires a service discovery first
            announce(pod('left', {services:['fc82']}))
            announce(pod('right', {services:['fc82']}))
            announce(pod('left', {services:['fc82']}))

            expect(i.updateWithServices).toHaveBeenCalledTimes(2)
        })

        test('with manufacturer data both halves of a Click v2 are listed with their side, without asking them', async () => {
            await announce(pod('right', {manufacturerData:Buffer.from([0x4a,0x09,0x0a])}))
            await announce(pod('left', {manufacturerData:Buffer.from([0x4a,0x09,0x0b])}))

            expect(found.map( d=>[d.address,d.side])).toEqual([['address-right','right'],['address-left','left']])
            expect(i.requestSide).not.toHaveBeenCalled()
        })

        test('a first generation Click is neither asked nor given a side', async () => {
            await announce(pod('one', {manufacturerData:Buffer.from([0x4a,0x09,0x09])}))

            expect(found[0].side).toBeUndefined()
            expect(i.requestSide).not.toHaveBeenCalled()
        })

        describe('an unanswered side request', () => {
            beforeEach( ()=>{ 
                jest.useFakeTimers() 
                i.repeatedSideRequests = new Map()
                i.connectedPeripherals = []
                i.requestSide = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValue('right')
            })
            afterEach( ()=>{ i.cancelSideRepeats(); jest.useRealTimers() })

            const announceAndWait = async (ms:number) => {
                i.onPeripheralFound(pod('one'))
                await jest.advanceTimersByTimeAsync(ms)
            }

            test('is repeated once later, and the controller is announced with its side', async () => {
                await announceAndWait(29000)
                expect(found.map( d=>d.side)).toEqual([undefined])

                await jest.advanceTimersByTimeAsync(2000)

                expect(found.map( d=>d.side)).toEqual([undefined,'right'])
                expect(i.services).toHaveLength(1)
                expect(i.matching).toEqual(['Zwift Click'])
            })

            test('is not repeated a second time', async () => {
                i.requestSide = jest.fn().mockResolvedValue(undefined)

                await announceAndWait(200000)

                expect(i.requestSide).toHaveBeenCalledTimes(2)
                expect(i.services).toHaveLength(1)
            })

            test('is not repeated while the controller is connected', async () => {
                await announceAndWait(1000)
                i.connectedPeripherals = [{id:'one', peripheral:{}}]

                await jest.advanceTimersByTimeAsync(60000)

                expect(i.requestSide).toHaveBeenCalledTimes(1)
                expect(i.services).toHaveLength(1)
            })

            test('the controller cannot be connected by others while it is asked again', async () => {
                i.requestSide = jest.fn().mockResolvedValueOnce(undefined).mockReturnValue(new Promise( ()=>{}))

                await announceAndWait(31000)

                expect(i.createPeripheralFromSettings({address:'address-one'})).toBeNull()
            })

            test('a disconnect cancels the repeat, the controller is asked when it is announced again', async () => {
                await announceAndWait(1000)
                i.cancelSideRepeats()
                await jest.advanceTimersByTimeAsync(60000)
                expect(i.requestSide).toHaveBeenCalledTimes(1)

                i.services = []
                i.emitted = []
                await announceAndWait(1000)

                expect(i.requestSide).toHaveBeenCalledTimes(2)
            })
        })

        test('without manufacturer data the controller is asked before it is listed', async () => {
            i.requestSide = jest.fn().mockResolvedValue('right')

            i.onPeripheralFound(pod('one'))
            expect(found).toHaveLength(0)
            await resolveNextTick()

            expect(found.map( d=>[d.address,d.side])).toEqual([['address-one','right']])
        })

        test('a controller is asked once per session', async () => {
            await announce(pod('one'))
            i.services = []
            i.emitted = []
            await announce(pod('one'))

            expect(i.requestSide).toHaveBeenCalledTimes(1)
        })

        test('the side of a saved device is not requested again', async () => {
            const getAll = jest.fn().mockReturnValue([{getSettings:()=>({address:'x', halves:{left:{address:'address-one'}}})}])
            i.getAdapterFactory = jest.fn().mockReturnValue({getAllInstances:getAll, getProtocol:()=>undefined})

            await announce(pod('one'))

            expect(found.map( d=>d.side)).toEqual(['left'])
            expect(i.requestSide).not.toHaveBeenCalled()
        })

        const volt = (id:string, services:string[]=['1826']) => pod(id, {name:'Volt', services})
        const notSupportedLogs = () => i.logEvent.mock.calls.filter( (c:any[])=> c[0].message==='peripheral not supported')

        test('any two devices with the same name and different addresses are both listed', () => {
            i.expectedServices = ['1826']
            announce(volt('one'))
            announce(volt('one'))
            announce(volt('two'))

            expect(addresses(found)).toEqual(['address-one','address-two'])
            expect(addresses(i.buildDeviceSettings(i.matching))).toEqual(['address-one','address-two'])
            expect(i.services).toHaveLength(2)
        })

        test('without an address the id tells them apart', () => {
            i.expectedServices = ['1826']
            const withoutAddress = (id:string) => ({...volt(id), address:undefined})

            announce(withoutAddress('one'))
            announce(withoutAddress('one'))
            announce(withoutAddress('two'))

            expect(addresses(found)).toEqual(['one','two'])
            expect(i.services).toHaveLength(2)
        })

        test('an unsupported device does not hide a supported one with the same name', () => {
            i.expectedServices = ['1826']
            announce(volt('other', ['1234']))
            announce(volt('trainer'))

            expect(addresses(found)).toEqual(['address-trainer'])
        })

        test('an unsupported device is not evaluated again', () => {
            i.expectedServices = ['1826']
            const isSupported = jest.spyOn(i, 'isSupportedPeripheral')

            announce(volt('other', ['1234']))
            announce(volt('other', ['1234']))

            expect(isSupported).toHaveBeenCalledTimes(1)
            isSupported.mockRestore()
        })

        test('unsupported devices are logged once per name', () => {
            i.expectedServices = ['1826']
            announce(volt('one', ['1234']))
            announce(volt('two', ['1234']))
            announce(pod('three', {name:'Speaker', services:['1234']}))

            expect(notSupportedLogs().map( (c:any[])=>c[0].name)).toEqual(['Volt','Speaker'])
            expect(i.unsupported).toHaveLength(3)
        })
    })

    describe('background activity (pause reasons)', () => {
        let i:any

        beforeEach( ()=>{
            i = BleInterface.getInstance({logger: logger as EventLogger})
            i.pauseReasons = new Set()
            i.backgroundPaused = false
            i.services = []
            i.connectedPeripherals = []
            i.stopPeripheralScan = jest.fn().mockResolvedValue(undefined)
            i.startPeripheralScan = jest.fn().mockResolvedValue(undefined)
            i.logEvent = jest.fn()
        })

        test('the scan stays paused until every reason has been released', async () => {
            await i.pauseBackgroundActivity('app-background')
            await i.pauseBackgroundActivity('ride')
            expect(i.stopPeripheralScan).toHaveBeenCalledTimes(1)

            await i.resumeBackgroundActivity('app-background')
            expect(i.backgroundPaused).toBe(true)
            expect(i.startPeripheralScan).not.toHaveBeenCalled()

            await i.resumeBackgroundActivity('ride')
            expect(i.backgroundPaused).toBe(false)
            expect(i.startPeripheralScan).toHaveBeenCalledTimes(1)
        })

        test('resuming does not wait for the discovery loop, which only ends when the scan is stopped', async () => {
            i.startPeripheralScan = jest.fn().mockReturnValue(new Promise(() => undefined))
            await i.pauseBackgroundActivity('ride')

            await i.resumeBackgroundActivity('ride')

            expect(i.startPeripheralScan).toHaveBeenCalledTimes(1)
            expect(i.backgroundPaused).toBe(false)
        })

        test('a failing scan start after the resume is logged and does not reject the resume', async () => {
            i.logError = jest.fn()
            i.startPeripheralScan = jest.fn().mockRejectedValue(new Error('boom'))
            await i.pauseBackgroundActivity('ride')

            await expect(i.resumeBackgroundActivity('ride')).resolves.toBeUndefined()
            await Promise.resolve()

            expect(i.logError).toHaveBeenCalledWith(expect.any(Error), 'resumeBackgroundActivity')
        })

        test('without a reason the pause is attributed to the app going to the background', async () => {
            await i.pauseBackgroundActivity()
            await i.pauseBackgroundActivity('ride')
            await i.resumeBackgroundActivity('ride')
            expect(i.backgroundPaused).toBe(true)

            await i.resumeBackgroundActivity()
            expect(i.backgroundPaused).toBe(false)
        })

        test('pausing twice for the same reason, or resuming a reason that is not set, does nothing', async () => {
            await i.resumeBackgroundActivity('ride')
            expect(i.startPeripheralScan).not.toHaveBeenCalled()

            await i.pauseBackgroundActivity('ride')
            await i.pauseBackgroundActivity('ride')
            expect(i.stopPeripheralScan).toHaveBeenCalledTimes(1)
        })

        describe('announcement expiry', () => {
            const old = Date.now() - 11*60*1000
            const announcement = (id:string) => ({ts:old, service:{name:'Volt', peripheral:{id,address:'a'+id}}})

            test('announcements expire after 10 minutes while the scan is running', () => {
                i.services = [announcement('1')]
                i.connectedPeripherals = [{id:'1', peripheral:{}}]
                expect(i.getAll()).toHaveLength(0)
            })

            test('announcements of connected peripherals do not expire while the scan is paused', async () => {
                i.services = [announcement('1'), announcement('2')]
                i.connectedPeripherals = [{id:'1', peripheral:{}}]
                await i.pauseBackgroundActivity('ride')

                expect(i.getAll().map( a=>a.service.peripheral.id)).toEqual(['1'])
            })
        })

        describe('waitForPeripheral', () => {
            const settings = {interface:'ble', protocol:'fm', name:'Volt', address:'a1'}

            beforeEach( ()=>{
                jest.useFakeTimers()
                i.createPeripheralFromSettings = jest.fn().mockReturnValue(undefined)
            })
            afterEach( ()=>{ jest.useRealTimers(); i.removeAllListeners('device') })

            test('resolves immediately if the peripheral is already announced', async () => {
                i.createPeripheralFromSettings = jest.fn().mockReturnValue({id:'p'})
                await expect(i.waitForPeripheral(settings)).resolves.toEqual({id:'p'})
                expect(i.startPeripheralScan).not.toHaveBeenCalled()
            })

            test('while paused: runs a temporary scan, and stops it when the device was found', async () => {
                await i.pauseBackgroundActivity('ride')
                i.stopPeripheralScan.mockClear()

                const promise = i.waitForPeripheral(settings)
                expect(i.startPeripheralScan).toHaveBeenCalledWith(false,true)

                i.createPeripheralFromSettings = jest.fn().mockReturnValue({id:'p'})
                i.emit('device', settings)

                await expect(promise).resolves.toEqual({id:'p'})
                expect(i.stopPeripheralScan).toHaveBeenCalledTimes(1)
            })

            test('while paused: does not wait forever', async () => {
                await i.pauseBackgroundActivity('ride')
                const promise = i.waitForPeripheral(settings)
                const assertion = expect(promise).rejects.toThrow('peripheral not found')

                await jest.advanceTimersByTimeAsync(30000)

                await assertion
                expect(i.listenerCount('device')).toBe(0)
            })

            test('cancelWait() rejects the pending wait of that device at once', async () => {
                const promise = i.waitForPeripheral(settings)
                const assertion = expect(promise).rejects.toThrow('peripheral wait cancelled')

                i.cancelWait(settings)

                await assertion
                expect(i.listenerCount('device')).toBe(0)
            })

            test('cancelWait() leaves the wait of another device alone', async () => {
                const other = {...settings, name:'Other', address:'a2'}
                const promise = i.waitForPeripheral(other)
                let settled = false
                promise.then( ()=>{settled=true}, ()=>{settled=true})

                i.cancelWait(settings)
                await jest.advanceTimersByTimeAsync(0)

                expect(settled).toBe(false)
                i.cancelWait(other)
                await expect(promise).rejects.toThrow('peripheral wait cancelled')
            })

            test('cancelWait() without a pending wait does nothing', () => {
                expect( ()=> i.cancelWait(settings)).not.toThrow()
            })

            test('a wait that has finished can no longer be cancelled', async () => {
                const promise = i.waitForPeripheral(settings)
                i.createPeripheralFromSettings = jest.fn().mockReturnValue({id:'p'})
                i.emit('device', settings)
                await expect(promise).resolves.toEqual({id:'p'})

                expect( ()=> i.cancelWait(settings)).not.toThrow()
            })
        })
    })

    describe('waitForPeripheral', () => {})

    // Real Bkool SmartPro/Pro2/Pro3 devices only ever advertise standard CP (1818) + Device
    // Information (180a) - never their proprietary control service - confirmed via real devices'
    // own advertisements captured live (serviceUuids:[1818,180a]). So, same as the existing
    // Wahoo/Tacx "enhancement" checks, this can't be resolved by the service-UUID-driven factory
    // from the advertisement alone - it has to trigger a connect-and-discover-services round trip
    // (processEnrichedAnnouncement) before protocol detection runs.
    describe('checkForBkoolEnhancement', () => {
        let i

        beforeEach(() => {
            i = BleInterface.getInstance({logger: logger as EventLogger})
        })
        afterEach(() => {
            (BleInterface as any)._instance = undefined
        })

        test('Bkool SmartPro2 advertising only CP+DIS triggers the enhancement path', () => {
            const announcement: Partial<BlePeripheralAnnouncement> = {
                name: 'BkoolSmartPro2', serviceUUIDs: ['1818', '180a']
            }
            expect(i.checkForBkoolEnhancement(announcement)).toBe(true)
        })

        test('already-enriched announcement (proprietary service present) does not re-trigger', () => {
            const announcement: Partial<BlePeripheralAnnouncement> = {
                name: 'BkoolSmartPro2', serviceUUIDs: ['1818', '180a', 'f03eee01-4910-473c-be46-960948c2f59c']
            }
            expect(i.checkForBkoolEnhancement(announcement)).toBe(false)
        })

        test('devices outside the confirmed name family (e.g. BkoolSmartGo) are left alone', () => {
            const announcement: Partial<BlePeripheralAnnouncement> = {
                name: 'BkoolSmartGo', serviceUUIDs: ['1818']
            }
            expect(i.checkForBkoolEnhancement(announcement)).toBe(false)
        })

        test('unrelated device name does not trigger', () => {
            const announcement: Partial<BlePeripheralAnnouncement> = {
                name: 'Favero', serviceUUIDs: ['1818']
            }
            expect(i.checkForBkoolEnhancement(announcement)).toBe(false)
        })
    })

    // FIXES_BACKLOG #26: BlePeripheral.checkAnnouncedServices() consults this to scope its
    // announced-vs-discovered completeness check to services an implemented sensor actually cares
    // about - it must expose whatever was last announced to bindings (setSupportedServices()), not
    // recompute a fresh value.
    describe('getSupportedServices', () => {
        afterEach(() => {
            (BleInterface as any)._instance = undefined
        })

        test('returns the cached expectedServices field', () => {
            const i = BleInterface.getInstance({logger: logger as EventLogger})
            const custom = ['180d', '1826', 'a0260001-0a7d-4ab3-97fa-f1500f9feb8b']
            ;(i as any).expectedServices = custom

            expect(i.getSupportedServices()).toBe(custom)
        })
    })

} )