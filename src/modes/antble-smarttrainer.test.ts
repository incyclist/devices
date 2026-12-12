import SmartTrainerCyclingMode, { VirtshiftMode } from "./antble-smarttrainer"
import MockAdapter from '../../test/mock-adapter';

let adapter = new MockAdapter()

describe('BLE-SmartTrainer',()=>{

    beforeAll( () => {
        jest.useFakeTimers();
    })
    afterAll( () => {
        jest.useRealTimers();
    })

    test('statics',()=>{
        const m = new SmartTrainerCyclingMode(adapter)

        expect(m.getName()).toBe('Smart Trainer')
        expect(m.getDescription()).toMatchSnapshot()
        expect(m.getProperties()).toMatchSnapshot()
        expect(SmartTrainerCyclingMode.supportsERGMode()).toBe(false)
    })

    describe ( 'getBikeInitRequest()',()=>{

        test('default',()=>{
            const cyclingMode = new SmartTrainerCyclingMode(adapter); 
            const request = cyclingMode.getBikeInitRequest();
            expect( request ).toEqual( { slope: 0})
        })
    })

    describe('getConfig()',()=>{

        const setup = (supportsVirtualShifting:boolean) => {
            const cm:any = new SmartTrainerCyclingMode(adapter)
            cm.adapter = { getName: ()=>'test', supportsVirtualShifting: ()=>supportsVirtualShifting }
            cm.logger = { logEvent: jest.fn() }
            // the property list is static: remove what earlier tests have added, so that it is prepared (and logged) again
            cm.resetConfig()
            cm.logger.logEvent.mockClear()
            return cm
        }

        test.each([true,false])('logs the property keys and the virtshift default as plain strings (supportsVirtualShifting=%p)',(supports)=>{
            const cm = setup(supports)
            const config = cm.getConfig()
            const virtshift = config.properties.find( p=>p.key==='virtshift')

            const event = cm.logger.logEvent.mock.calls.map(c=>c[0]).find( e=>e.message==='gear settings config')
            expect(event).toBeDefined()
            expect(event.config).toBeUndefined()
            expect(typeof event.properties).toBe('string')
            expect(event.properties.split(',')).toEqual(expect.arrayContaining(['bikeType','virtshift']))
            expect(event.virtshiftDefault).toBe(virtshift.default)
        })
    })

    describe('getVirtualShiftMode()',()=>{

        const setup = (virtshift:string, supportsVirtualShifting:boolean) => {
            const cm:any = new SmartTrainerCyclingMode(adapter)
            cm.getSetting = jest.fn().mockReturnValue(virtshift)
            cm.adapter = { supportsVirtualShifting: ()=>supportsVirtualShifting }
            return cm
        }

        test('SmartTrainer uses the adapter if the adapter supports virtual shifting',()=>{
            expect( setup('SmartTrainer',true).getVirtualShiftMode() ).toBe('Adapter')
        })

        test('SmartTrainer falls back to app only if the adapter does not support virtual shifting (any more)',()=>{
            expect( setup('SmartTrainer',false).getVirtualShiftMode() ).toBe('Simulated')
        })

        test('Mixed is not affected',()=>{
            expect( setup('Mixed',false).getVirtualShiftMode() ).toBe('SlopeDelta')
        })
    })

    describe('sendUpdate',()=>{

        let cm:SmartTrainerCyclingMode;
        let bikeType = 'Race'

        const setupMock = (c:any, props:{virtshiftMode?:VirtshiftMode}) => {
            if (props.virtshiftMode)
                c.getVirtualShiftMode = jest.fn().mockReturnValue(props.virtshiftMode)
        }

        beforeEach( ()=>{
            cm = new SmartTrainerCyclingMode(adapter);
            cm.getSetting = jest.fn( (key) => { 
                if (key==='bikeType') return bikeType
                return cm.settings[key]
            });

        })

        afterEach( ()=> {
            jest.resetAllMocks()
        })

        test('starting',()=>{

            let res;
            
            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})
            expect(cm.getSlope()).toBe(1)

            jest.advanceTimersByTime(1000);
            cm.updateData({time:0,slope:0,speed:3,isPedalling:true,power:100,distanceInternal:0,pedalRpm:11,heartrate:216,gear:10})
            res = cm.sendBikeUpdate({ refresh:true})
            expect(res).toEqual({slope:1});
        })
  

        test('resetting',()=>{
            let res;
            
            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})
            expect(cm.prevRequest).toEqual({slope:1})

            res = cm.sendBikeUpdate({ reset:true})
            expect(res).toEqual({reset:true});
            expect(cm.prevRequest).toEqual({})

        })

        test('empty request repeats last request',()=>{
            let res;
            
            res = cm.sendBikeUpdate({ slope:2})
            expect(res).toEqual({slope:2})

            res = cm.sendBikeUpdate({})
            expect(res).toEqual({slope:2,refresh:true})
        })

        test('empty request at start',()=>{
            let res;
            
            res = cm.sendBikeUpdate({})
            expect(res).toEqual({})

        })

        test('setting targetPower, triggers prev target to be sent again',()=>{
            let res;
            
            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})

            res = cm.sendBikeUpdate({targetPower:120})
            expect(res).toEqual({slope:1,refresh:true})
        })



        test('setting minPower will resend prev target',()=>{
            let res;

            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})
            
            res = cm.sendBikeUpdate({minPower:25})
            expect(res).toEqual({slope:1,refresh:true})
            
        })

        test('setting maxPower will resend prev target',()=>{
            let res;

            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})
            
            res = cm.sendBikeUpdate({maxPower:125})
            expect(res).toEqual({slope:1,refresh:true})
            
        })


        test('setting minPower=maxPower will resend prev target',()=>{
            let res;
            
            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})
            
            res = cm.sendBikeUpdate({minPower:125,maxPower:125})
            expect(res).toEqual({slope:1,refresh:true})
            
        })

        test('setting temporary updates  will resend prev target',()=>{
            let res;
            
            res = cm.sendBikeUpdate({ slope:1})
            expect(res).toEqual({slope:1})

            res = cm.sendBikeUpdate({targetPowerDelta:10})
            expect(res).toEqual({slope:1,refresh:true})

        })

        test('slope adjustment has been set',()=>{
            let res;

            cm.setSetting('slopeAdj',50)
            cm.setSetting('slopeAdjDown',10)
            
            res = cm.sendBikeUpdate({ slope:10})
            expect(res).toEqual({slope:5})
            expect(cm.data.slope).toBe(10)

            res = cm.sendBikeUpdate({ slope:-10})
            expect(res).toEqual({slope:-1})
            expect(cm.data.slope).toBe(-10)

        })

        test('slope change for smarttrainer virtual shifting',()=>{
            let res;

            setupMock(cm, {virtshiftMode:'Adapter'})
            res = cm.sendBikeUpdate({ slope:10})
            expect(res.isHub).toBeTruthy()
            expect(res.slope).toBe(10)
            expect(res.gearRatio).toBeDefined()
            
        })


    })


    describe('updateData',()=>{

        let cm:any;
        let bikeType = 'race'

        beforeEach( ()=>{
            cm = new SmartTrainerCyclingMode(adapter);
            cm.getSetting = jest.fn( (key) => { 
                if (key==='bikeType') return bikeType
            });
            cm.getTimeSinceLastUpdate = jest.fn().mockReturnValue(1) // 1s

        })

        test('initial call not cycling',()=>{
            const res = cm.updateData({power:0,pedalRpm:0,speed:0})
            expect(res).toMatchObject({power:0,pedalRpm:0,speed:0,time:0})
        })
        test('initial call cycling with low rpm',()=>{
            const res = cm.updateData({power:10,pedalRpm:8,speed:8})
            expect(res).toMatchObject({power:10,pedalRpm:8,speed:expect.closeTo(1.7,1),time:1,distanceInternal:expect.closeTo(0.5,1)})
        })

        test('stopped cycling, current speed below MIN and prev speed<1',()=>{
            cm.getData = jest.fn().mockReturnValue({speed:1, power:0, time:1})

            const res = cm.updateData({power:0,pedalRpm:0,speed:8})
            expect(res).toMatchObject({power:0,pedalRpm:0,speed:0,time:1})
        })
        test('stopped cycling, current speed below MIN and prev speed>1',()=>{
            cm.getData = jest.fn().mockReturnValue({speed:9, power:0, time:1})

            const res = cm.updateData({power:0,pedalRpm:0,speed:8})
            expect(res).toMatchObject({power:0,pedalRpm:0,speed:8,time:2})
        })

        test('stopped cycling, current speed above MIN ',()=>{
            cm.getData = jest.fn().mockReturnValue({speed:30, power:0, time:1})

            const res = cm.updateData({power:0,pedalRpm:0,speed:30})
            expect(res).toMatchObject({power:0,pedalRpm:0,speed:expect.closeTo(29.2,1),time:2})
        })

        test('bikeType race',()=>{
            cm.getData = jest.fn().mockReturnValue({speed:30, power:100, time:1,slope:1})
            bikeType = 'race'
            const res = cm.updateData({power:100,pedalRpm:90})
            expect(res).toMatchObject({speed:expect.closeTo(29.4,1),time:2})
        })
        test('bikeType mountain',()=>{
            cm.getData = jest.fn().mockReturnValue({speed:30, power:100, time:1,slope:1})
            bikeType = 'mountain'
            const res = cm.updateData({power:100,pedalRpm:90})
            expect(res).toMatchObject({speed:expect.closeTo(29.0,1),time:2})
        })

        test('bikeType triathlon',()=>{
            cm.getData = jest.fn().mockReturnValue({speed:30, power:100, time:1,slope:1})
            bikeType = 'triathlon'
            const res = cm.updateData({power:100,pedalRpm:90})
            expect(res).toMatchObject({speed:expect.closeTo(29.5,1),time:2})
        })

    })


    describe('checkSlopeWithSimulatedShifting',()=>{
        let cm:SmartTrainerCyclingMode;
        let bikeType = 'Race'

        const setData = (c:any, data:any) => {
            c.data = { ...c.data, ...data }
        }

        const setupMocks = (c:any, props?:any) => { 
            c.getTimeSinceLastUpdate = jest.fn().mockReturnValue(1) // 1s
            c.getSetting = jest.fn( (key) => { 
                if (key==='bikeType') return bikeType
                if (key==='slopeAdj') return 100
                if (key==='slopeAdjDown') return 50
                if (key==='startGear') return props?.startGear??15
                if (key==='virtshift') return 'Incyclist'
                return cm.settings[key]
            });
        }
            

        beforeEach( ()=>{
            cm = new SmartTrainerCyclingMode(adapter);

        })

        const pedal = (c:any, data:any) => {
            jest.advanceTimersByTime(1000)
            c.updateData({slope:0,speed:20,isPedalling:true,power:150,pedalRpm:90,...data})
        }
        const noCadence = (c:any, power=150) => pedal(c,{isPedalling:false,pedalRpm:0,power})

        describe('without cadence',()=>{
            beforeEach( ()=>{ setupMocks(cm,{startGear:12}) })

            test('the slope of the route is sent to the trainer',()=>{
                noCadence(cm)
                expect(cm.sendBikeUpdate({slope:3})).toEqual({slope:3})
            })

            test('gear changes are added to the slope',()=>{
                noCadence(cm)
                cm.sendBikeUpdate({slope:3})

                expect(cm.sendBikeUpdate({gearDelta:1})).toEqual({slope:3.5})
                expect(cm.sendBikeUpdate({gearDelta:2})).toEqual({slope:4.5})
                expect(cm.sendBikeUpdate({refresh:true})).toEqual({slope:4.5})
                expect(cm.getData().gearStr).toBe('15')
            })

            test('the slope offset is limited',()=>{
                setupMocks(cm,{startGear:1})
                noCadence(cm)
                cm.sendBikeUpdate({slope:0})

                expect(cm.sendBikeUpdate({gearDelta:23})).toEqual({slope:6})
            })

            test('target power is used as soon as there is cadence, approached in two steps',()=>{
                noCadence(cm,100)
                cm.sendBikeUpdate({slope:3})

                pedal(cm,{power:100})
                const first = cm.sendBikeUpdate({slope:3})
                pedal(cm,{power:100})
                const second = cm.sendBikeUpdate({slope:3})

                expect(first.slope).toBeUndefined()
                expect(first.targetPower).toBeGreaterThan(100)
                expect(second.targetPower).toBeCloseTo(100+2*(first.targetPower-100),0)
            })

            test('a short loss of cadence does not change to the slope',()=>{
                pedal(cm,{})
                cm.sendBikeUpdate({slope:3})

                noCadence(cm)
                expect(cm.sendBikeUpdate({slope:3}).slope).toBeUndefined()
            })

            test('the target power is released when the rider stops',()=>{
                pedal(cm,{})
                cm.sendBikeUpdate({slope:3})

                noCadence(cm,0)
                cm.sendBikeUpdate({slope:3})
                jest.advanceTimersByTime(3000)

                expect(cm.sendBikeUpdate({slope:3})).toEqual({slope:3})
            })
        })

        test('the bike type is used for the target power',()=>{
            const target = (type:string) => {
                bikeType = type
                const c:any = new SmartTrainerCyclingMode(adapter)
                setupMocks(c)
                pedal(c,{})
                return c.sendBikeUpdate({slope:0}).targetPower
            }

            expect(target('Mountain')).toBeGreaterThan(target('Race'))
            bikeType = 'Race'
        })

        test('cadence is smoothed',()=>{
            setupMocks(cm)
            pedal(cm,{pedalRpm:90})
            pedal(cm,{pedalRpm:100})

            expect(cm['smoothedCadence']).toBeCloseTo(96)
        })

        test('Mixed limits the number of gears',()=>{
            cm.getSetting = jest.fn( (key) => key==='virtshift' ? 'Mixed' : undefined)

            cm.sendBikeUpdate({slope:0})
            expect(cm.sendBikeUpdate({gearDelta:30})).toEqual({slope:6})
        })

        test.skip('start pedalling',()=>{

            setupMocks(cm,{startGear:13})
            
            let newRequest 
            cm.sendBikeUpdate({slope:0})
            cm.updateData({slope:0,speed:0,isPedalling:false,power:0,pedalRpm:0})

            cm.updateData({slope:-0.88,speed:0,isPedalling:true,power:126,pedalRpm:95})
            newRequest = cm.sendBikeUpdate({slope:-0.9})

            cm.updateData({slope:-0.9,speed:0,isPedalling:true,power:126,pedalRpm:94})
            newRequest = cm.sendBikeUpdate({slope:-0.9})


            cm.updateData({slope:-0.7,speed:0,isPedalling:true,power:127,pedalRpm:94})
            newRequest = cm.sendBikeUpdate({slope:-0.7})

            cm.updateData({slope:-0.7,speed:0,isPedalling:true,power:130,pedalRpm:94})
            newRequest = cm.sendBikeUpdate({slope:-0.7})

            cm.updateData({slope:-0.7,speed:0,isPedalling:true,power:130,pedalRpm:94})
            newRequest = cm.sendBikeUpdate({gearDelta:1})
            console.log('newRequest #1', newRequest, cm.data?.gearStr, cm['prevSimPower'])

            newRequest = cm.sendBikeUpdate({slope:-0.6})        
            console.log('newRequest #2', newRequest, cm.data?.gearStr, cm['prevSimPower'])

            cm.updateData({slope:-0.6,speed:0,isPedalling:true,power:132,pedalRpm:94})
            newRequest = cm.sendBikeUpdate({slope:-0.589})        
            console.log('newRequest #3', newRequest, cm.data?.gearStr, cm['prevSimPower'])

            newRequest = cm.sendBikeUpdate({gearDelta:-1})

            cm.updateData({slope:-0.6,speed:0,isPedalling:true,power:132,pedalRpm:94})
            newRequest = cm.sendBikeUpdate({slope:-0.589})        
            console.log('newRequest #3', newRequest, cm.data?.gearStr, cm['prevSimPower'])

            return 
            cm.updateData({slope:0,speed:0,isPedalling:true,power:100,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:0})
            //console.log('newRequest', newRequest)

            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:-0.20923})

            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:0})

            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:2})


            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({gearDelta:-5})

        })
      

        test.skip('real ride',()=>{

            setupMocks(cm,{startGear:12})
            
            let newRequest 
            cm.sendBikeUpdate({slope:0})
            cm.updateData({slope:0,speed:0,isPedalling:false,power:0,distanceInternal:0,pedalRpm:0})

            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:231,distanceInternal:3.0,pedalRpm:0})
            newRequest = cm.sendBikeUpdate({slope:-0.03})

            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:3.5,pedalRpm:0})
            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:4.0,pedalRpm:0})
            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:4.0,pedalRpm:0})
            newRequest = cm.sendBikeUpdate({slope:-0.03})

            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:4.0,pedalRpm:0})
            newRequest = cm.sendBikeUpdate({slope:-0.03})

            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:4.0,pedalRpm:0})
            newRequest = cm.sendBikeUpdate({slope:-0.031})

            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:4.0,pedalRpm:0})
            newRequest = cm.sendBikeUpdate({slope:-0.045})

            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:3.5,pedalRpm:0})
            cm.updateData({slope:0,speed:9.23,isPedalling:false,power:240,distanceInternal:4.0,pedalRpm:0})
            cm.updateData({slope:0,speed:9.23,isPedalling:true,power:139,distanceInternal:4.0,pedalRpm:84})
            newRequest = cm.sendBikeUpdate({slope:0.045})


            cm.updateData({slope:0,speed:9.23,isPedalling:true,power:139,distanceInternal:4.0,pedalRpm:84})
            newRequest = cm.sendBikeUpdate({slope:0.081})
            // was setting 102, now is settings 130

            cm.updateData({slope:0,speed:9.23,isPedalling:true,power:139,distanceInternal:4.0,pedalRpm:84})
            newRequest = cm.sendBikeUpdate({slope:0.166})
            // was setting 108, now is settings 131 (required:110)

            cm.updateData({slope:0,speed:0,isPedalling:true,power:88,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:0.166})

            cm.updateData({slope:0,speed:0,isPedalling:true,power:131,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:1.0})

            cm.updateData({slope:0,speed:0,isPedalling:true,power:131,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:2.0})

            cm.updateData({slope:0,speed:0,isPedalling:true,power:131,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:2.0})

                        cm.updateData({slope:0,speed:0,isPedalling:true,power:131,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:2.0})

                        cm.updateData({slope:0,speed:0,isPedalling:true,power:131,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:2.0})


            console.log('newRequest', newRequest)
            return 



            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:0})

            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({slope:2})


            cm.updateData({slope:0,speed:0,isPedalling:true,power:219,distanceInternal:0.46,pedalRpm:90})
            newRequest = cm.sendBikeUpdate({gearDelta:-5})

        })


    })

        


})