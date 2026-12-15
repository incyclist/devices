import KettlerRacerAdapter from './adapter';
import { EventLogger } from 'gd-eventlog';
import {MockLogger} from '../../../../test/logger'
import { KettlerRacerMock, KettlerRacerMockImpl, KettlerRacerSimulator } from './mock';
import { SerialPortProvider } from '../..';
import { MockBinding } from '@serialport/binding-mock';
import { useFeatureToggle } from '../../../features';

if ( process.env.DEBUG===undefined)
    console.log = jest.fn();

interface CounterHashMap  {
    [msg: string] : number;
}

let resLookup: CounterHashMap = {}

describe( 'ErgoRacerAdapter', () => {

    beforeAll( ()=> {
        const tsStart = Date.now()
        if (process.env.DEBUG!==undefined && process.env.DEBUG!=='' && Boolean(process.env.DEBUG)!==false)
            EventLogger.useExternalLogger ( { log: (str)=>console.log(str), logEvent:(event)=>console.log( Date.now()-tsStart,event) } )
        //jest.useFakeTimers();
    })

    afterAll( ()=> {
        EventLogger.useExternalLogger ( MockLogger)
        jest.useRealTimers();
    })

    describe( 'parseStatus',()=>{

        test('initial data',()=>{
            const ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'});
            const res = ad.parseStatus('000\t000\t000\t000\t100\t0000\t00:04\t000')
            expect(res).toMatchObject({cadence:0, distance:0, speed:0, power:0, heartrate:0, time:4, energy:0, requestedPower:100})
        })

        test('with distance',()=>{
            const ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'});
            const res = ad.parseStatus('000\t075\t266\t001\t070\t0012\t00:36\t065')
            expect(res).toMatchObject({cadence:75, distance:100, speed:26.6, power:65, heartrate:0, time:36, energy:12, requestedPower:70})
        })
        test('too short',()=>{
            const ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'});
            const res = ad.parseStatus('000\t075\t266\t001\t070\t0012\t00:36')
            expect(res).toEqual({})
        })

    })


    describe( 'mapData',()=>{

        test('initial data',()=>{
            const ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'});
            const res = ad.mapData({cadence:0, distance:0, speed:0, power:0, heartrate:0, time:4, energy:0, requestedPower:100,timestamp:Date.now()})
            expect(res).toMatchObject({isPedalling:false, pedalRpm:0, distanceInternal:0, speed:0, power:0, heartrate:0, time:4})
        })
        test('with distance',()=>{
            const ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'});
            const res = ad.mapData({cadence:75, distance:100, speed:26.6, power:65, heartrate:0, time:36, energy:12, requestedPower:70})
            expect(res).toMatchObject({isPedalling:true, pedalRpm:75, distanceInternal:100, speed:26.6, power:65, heartrate:0, time:36 })
        })

    })


    describe( 'sendRequest',()=>{

        const setup = (error:Error) => {
            const ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'}) as any
            ad.setPower = jest.fn().mockRejectedValue(error)
            ad.logEvent = jest.fn()
            return ad
        }

        test('response timeout is logged as information, not as error',async ()=>{
            const ad = setup(new Error('response timeout'))
            await ad.sendRequest({targetPower:'99'})

            expect(ad.logEvent).toHaveBeenCalledWith({message:'send failed',reason:'response timeout'})
            expect(ad.logEvent).not.toHaveBeenCalledWith(expect.objectContaining({message:'error'}))
            expect(ad.requestBusy).toBe(false)
        })

        test('other failures are still logged as error',async ()=>{
            const ad = setup(new Error('something else'))
            await ad.sendRequest({targetPower:'99'})

            expect(ad.logEvent).toHaveBeenCalledWith({message:'error',fn:'sendRequest()',error:'something else'})
        })
    })

    describe('integration tests',()=>{

        let ad;
        let comms;
        let open
        beforeAll( ()=> {
            KettlerRacerMockImpl.reset()
            SerialPortProvider.getInstance().setBinding('serial', KettlerRacerMock)
        })

        afterEach( async ()=>{
            if (ad )
                await ad.close()
        })
    
    
        beforeEach( async ()=> {
            MockBinding.reset();
            MockBinding.createPort('COM1')
            ad = new KettlerRacerAdapter( {interface:'serial',name:'test',port:'COM1', protocol:'Kettler Racer'});
        })

        test('check',async ()=>{
            const available = await ad.check()
            expect(available).toBeTruthy()
        })

        test('classic bike: no RS when closing',async ()=>{
            const simulator = new KettlerRacerSimulator()
            KettlerRacerMockImpl.getInstance().setSimulator('COM1',simulator)

            expect(await ad.check()).toBeTruthy()
            await ad.close()
            expect(simulator.resetCount).toBe(0)
        })

        test('Racer S (Elex): check after handshake, RS when closing',async ()=>{
            useFeatureToggle().add('KettlerRacerBluetooth')
            try {
                const simulator = KettlerRacerSimulator.createElex()
                KettlerRacerMockImpl.getInstance().setSimulator('COM1',simulator)

                expect(await ad.check()).toBeTruthy()
                expect(ad._getComms().isElexDevice()).toBe(true)

                await ad.close()
                expect(simulator.resetCount).toBe(1)
            }
            finally {
                useFeatureToggle().remove('KettlerRacerBluetooth')
            }
        })

        test('Racer S still in text mode: RS when closing',async ()=>{
            useFeatureToggle().add('KettlerRacerBluetooth')
            try {
                const simulator = KettlerRacerSimulator.createElex()
                simulator.textMode = true
                KettlerRacerMockImpl.getInstance().setSimulator('COM1',simulator)

                expect(await ad.check()).toBeTruthy()
                expect(simulator.authCount).toBe(0)

                await ad.close()
                expect(simulator.resetCount).toBe(1)
            }
            finally {
                useFeatureToggle().remove('KettlerRacerBluetooth')
            }
        })

        test('Racer S (Elex): not detected without feature KettlerRacerBluetooth',async ()=>{
            const simulator = KettlerRacerSimulator.createElex()
            KettlerRacerMockImpl.getInstance().setSimulator('COM1',simulator)

            expect(await ad.check()).toBeFalsy()
            expect(ad._getComms().isElexDevice()).toBe(false)
        })

        describe('started flag',()=>{
            const stubDevice = (adapter) => {
                adapter.waitForOpened = vi.fn().mockResolvedValue(true)
                adapter.check = vi.fn().mockResolvedValue(true)
                adapter.startTraining = vi.fn().mockResolvedValue('ACK')
                adapter.setPower = vi.fn().mockResolvedValue({})
                adapter.update = vi.fn().mockResolvedValue({})
                adapter.startUpdatePull = vi.fn()
                adapter.waitForClosed = vi.fn().mockResolvedValue(true)
            }

            test('is not started before start()',()=>{
                expect(ad.isStarted()).toBe(false)
            })

            test('is started once start() succeeded',async ()=>{
                stubDevice(ad)

                const started = await ad.start()

                expect(started).toBe(true)
                expect(ad.isStarted()).toBe(true)
            })

            test('is not started any more after stop()',async ()=>{
                stubDevice(ad)
                await ad.start()

                await ad.stop()

                expect(ad.isStarted()).toBe(false)
            })

            test('is not started if start() failed',async ()=>{
                stubDevice(ad)
                ad.update = vi.fn().mockRejectedValue(new Error('no response'))
                ad.reset = vi.fn().mockResolvedValue(true)

                await expect(ad.start()).rejects.toThrow('could not start device')

                expect(ad.isStarted()).toBe(false)
                expect(ad.startUpdatePull).not.toHaveBeenCalled()
            })
        })
    })



    
})