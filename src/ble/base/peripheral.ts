import { runWithTimeout, sleep } from "../../utils/utils.js";
import { BleCharacteristic, BleDeviceIdentifier, BlePeripheralAnnouncement, BleRawCharacteristic, BleRawPeripheral, BleService, BleWriteProps, IBleInterface, IBlePeripheral } from "../types.js";
import { beautifyUUID, fullUUID, isSameServiceFamily, matches, uuid } from "../utils.js";
import { BleInterface } from "./interface.js";

// FIXES_BACKLOG #26: production logs turned up several devices whose announced-vs-discovered
// mismatch has nothing to do with the genuine late-GATT-registration race the check was built for
// (vendor UUID family drift - TICKR FIT, HRM Pro+; unrelated vendor service fragments - NEO Bike
// Plus, Concept2 PM5) - trying to generalize the comparison to correctly handle every vendor's BLE
// quirks is a losing game. The whole completeness check now only runs for device names we've
// *specifically* confirmed exhibit the late-registration behavior (currently just the rower from
// the original investigation, MRK-R15-D829) - everything else skips it entirely and is never
// disconnected over an announced/discovered mismatch. Grow this list only from confirmed production
// evidence of the actual registration race, not from any other kind of mismatch.
const SERVICE_COMPLETENESS_WHITELIST = ['MRK-R15']

// After a (re)connect, the OS GATT cache can take a few seconds to expose vendor-specific services.
// Discovery that comes back empty right after connecting is retried with a growing delay before it
// is accepted as the device's real (empty) characteristic table.
const POST_CONNECT_DISCOVERY_ATTEMPTS = 4
const POST_CONNECT_DISCOVERY_BACKOFF_MS = 1000

// Upper bound for each step of a disconnect (unsubscribing, closing the link). On a stalled BLE stack
// (observed with WebBLE on Linux) these calls never settle, which would otherwise block the
// disconnect - and with it every reconnect attempt - forever.
const BLE_DISCONNECT_STEP_TIMEOUT = 3000

// Upper bound for the disconnect that is sent before a reconnect. The link is usually already gone at
// that point, so a long wait would only delay the reconnect.
const BLE_RELEASE_LINK_TIMEOUT = 1500

export class BlePeripheral implements IBlePeripheral {

    protected connected = false
    protected connectPromise:Promise<void>|undefined
    protected characteristics: Record<string, BleRawCharacteristic> = {}        // known characteristics
    protected onDisconnectHandler?: () => void
    protected ble: BleInterface
    protected subscribed: Array<{uuid:string,callback:(data:Buffer)=>void}> = []
    protected disconnecting: boolean = false
    protected disconnectedSignalled: boolean = false
    protected discoveredServiceUUIds: Array<string>|undefined

    // FIXES_BACKLOG #26: set by discoverServices() whenever a service the peripheral advertised
    // (BlePeripheralAnnouncement.serviceUUIDs, captured at scan time) is missing from the live
    // discoverServicesAsync() result - a self-powered device that has *just* powered back on can
    // advertise before its GATT server has actually finished registering the Fitness Machine
    // Service. subscribeSelected() consults this flag to fail the connection attempt cleanly
    // instead of proceeding against an incomplete characteristic table. Matching uses
    // isSameServiceFamily() rather than exact equality: custom 128-bit UUIDs may legitimately
    // differ in their vendor-assigned prefix between advertisement and GATT while sharing the same
    // vendor base (see isSameServiceFamily()'s comment) - only a genuinely missing service (no
    // family match at all) counts as incomplete.
    protected serviceDiscoveryIncomplete: boolean = false

    protected discoverServicesPromise: Promise<string[]>|undefined
    protected discoverCharacteristicsPromise: Record<string,Promise<BleCharacteristic[]>|undefined> = {}

    // Every characteristic this peripheral has ever exposed. `characteristics` is wiped on each
    // disconnect, this set is not: it is the reference a reconnect is verified against
    // (see verifyCharacteristics()). It only grows, so a broken first connect never blocks anything.
    protected knownCharacteristics: Set<string> = new Set()

    // Characteristics that were actually read, written or subscribed to. A reconnect that is missing
    // one of these cannot work; a missing characteristic nobody used is only worth a log entry.
    protected usedCharacteristics: Set<string> = new Set()

    // true once a full characteristic discovery has completed on the current connection
    protected characteristicsDiscovered: boolean = false

    // set on every successful connect(); cleared once characteristic discovery returns a non-empty
    // result, or once the post-connect retries are exhausted
    protected awaitingPostConnectDiscovery: boolean = false

    protected onErrorHandler = this.onPeripheralError.bind(this)

    constructor(protected announcement:BlePeripheralAnnouncement) { 
        this.ble = BleInterface.getInstance()
        
    }
    get services(): BleService[] {
        return this.announcement.peripheral.services
    }

    getPeripheral():BleRawPeripheral {
        return this.announcement.peripheral
    }

    getInterface():IBleInterface<any> {
        return this.ble
    }

    getAnnouncedServices(): string[] {
        return this.announcement.serviceUUIDs.map( s=> beautifyUUID(s))
    }
    getDiscoveredServices(): string[] {
        return this.discoveredServiceUUIds ??[]
    }

    getKnownCharacteristics(): string[] {
        return Object.keys(this.characteristics)
    }

    getInfo(): BleDeviceIdentifier {
        return {
            id: this.announcement?.peripheral?.id,
            address: this.announcement?.peripheral?.address,
            name: this.announcement?.advertisement?.localName ?? this.announcement?.peripheral?.id,
        }
    }


    async connect(): Promise<boolean> {
        if (this.isConnected())
            return true;

        

        if (this.connectPromise!==undefined) {
            return this.connectPromise.then( ()=>this.connected)
        }

        let address

        this.connectPromise = new Promise<void> ( (done) => {

            const peripheral = this.getPeripheral()
            this.connected = false;

            if (!peripheral?.id)
                return done()

            const peripheralId: string = peripheral.id
            this.ble.unregisterConnected(peripheral.id)            
            if (!this.ble.isConnected()) {
                return done()
            }
            address = peripheral.address

            this.logEvent({message:'connect peripheral',address})
            peripheral.connectAsync().then( ()=>{
                this.ble.registerConnected(this as IBlePeripheral,peripheralId)
                peripheral.once('disconnect',()=>{ this.onPeripheralDisconnect() })
                peripheral.on('error',this.onErrorHandler)
        
                this.connected = true;
                this.awaitingPostConnectDiscovery = true
                done()

            })
            .catch( ()=> {
                this.connected = false
                done()
            })
        })

        await this.connectPromise
        delete this.connectPromise

        this.logEvent({message:'connect peripheral result',address, connected:this.connected})

        return this.connected
    }
    async disconnect(connectionLost:boolean=false): Promise<boolean> {

        this.disconnecting = true

        // `disconnecting` makes read()/write() return immediately. It must never stay set if one of the
        // steps below fails or hangs, otherwise the peripheral is unusable until the app is restarted.
        try {
            return await this.doDisconnect(connectionLost)
        }
        finally {
            this.disconnecting = false
        }
    }

    protected async doDisconnect(connectionLost:boolean): Promise<boolean> {

        if (this.isConnected() || connectionLost) {
            // On a stalled BLE stack, stopNotifications never settles: don't wait for it forever
            try {
                await runWithTimeout(this.unsubscribeAll(connectionLost), BLE_DISCONNECT_STEP_TIMEOUT)
            }
            catch(err) {
                this.logEvent({message:'peripheral unsubscribe timeout', timeoutMs:BLE_DISCONNECT_STEP_TIMEOUT, reason:err?.message})
            }
        }

        Object.keys(this.characteristics).forEach( uuid=> { 
            const c = this.characteristics[uuid] 
            c.removeAllListeners()
        })

        // unregisterall characteristics
        this.characteristics = {}
        this.characteristicsDiscovered = false

        // there should be no subscription left
        this.subscribed = []


        const peripheral = this.getPeripheral()
        if (peripheral) {
            if (!connectionLost) {
                // old versions of the app did not support disconnectAsync
                // so we need to "promisify" the disconnect
                this.logEvent({message:'disconnect peripheral',address:peripheral.address})

                if (!peripheral.disconnectAsync) {
                    peripheral.disconnectAsync = ():Promise<void>=> {
                        return new Promise ( (done) => { this.getPeripheral().disconnect(()=> {done()} )})
                    }
                }
    
                try {
                    await runWithTimeout(this.getPeripheral().disconnectAsync(), BLE_DISCONNECT_STEP_TIMEOUT)
                }
                catch(err) {
                    this.logEvent({message:'peripheral disconnect timeout', address:peripheral.address, timeoutMs:BLE_DISCONNECT_STEP_TIMEOUT, reason:err?.message})
                }

            }
    
            peripheral.removeAllListeners()            
            this.ble.unregisterConnected(peripheral.id!)
        }
        else {
            delete this.onDisconnectHandler
        }


        this.connected = false;
        this.logEvent({message:'peripheral disconnect completed',address:peripheral?.address})

        return !this.connected
    }

    isConnected(): boolean {
        return this.connected
    }
    isConnecting(): boolean {
        return false
    }

    onDisconnect(callback: () => void): void {
        this.onDisconnectHandler = callback
    }

    getManufacturerData():Buffer {
        return this.announcement?.manufacturerData as Buffer
    }

    getServiceData(uuid:string): Buffer|undefined {
        const serviceData = this.announcement?.serviceData

        if (!serviceData)
            return;

        const data = serviceData.find( sd=> matches(sd.uuid,uuid))?.data
        if (data)
            return Buffer.from(data)
        return data
    }

    protected async onPeripheralDisconnect() {

        // sometimes event was sent twice within 3ms, avoid to process it twice
        if (this.disconnectedSignalled || this.disconnecting)
            return

        this.disconnectedSignalled = true
        this.getPeripheral().removeAllListeners()
        

        // ensure that this is logged
        this.ble.resumeLogging()

        this.logEvent({message:'peripheral disconnected', address:this.getPeripheral()?.address })
        try {
            await this.disconnect(true)
            this.disconnectedSignalled = false
        }
        catch {}

        if (this.onDisconnectHandler)
            this.onDisconnectHandler()
    }

    protected onPeripheralError(err:Error) {
        this.logEvent({message:'peripheral error', address:this.getPeripheral()?.address,error:err.message })
    }

    async discoverServices(): Promise<string[]> {

        // shield this function from parallel calls
        this.discoverServicesPromise = this.discoverServicesPromise ?? this._discoverServices()
        const promise = this.discoverServicesPromise
        
        const res = await promise
        setTimeout( ()=> { delete this.discoverServicesPromise}, 0)

        const isComplete = !this.isServiceCompletenessCheckApplicable() || this.checkAnnouncedServices(res)
        this.serviceDiscoveryIncomplete = !isComplete
        if (!isComplete) {
            const {name,address} = this.getInfo()
            this.logEvent({message:'service data incomplete - disconnecting', name, address,
                announced:this.getAnnouncedServices(), discovered:this.getDiscoveredServices()})
        }

        return res

    }

    protected isServiceCompletenessCheckApplicable(): boolean {
        const {name} = this.getInfo()
        return !!name && SERVICE_COMPLETENESS_WHITELIST.some( prefix => name.startsWith(prefix) )
    }

    protected checkAnnouncedServices(discovered:string[]) {
        // FIXES_BACKLOG #26: only an announced service some *implemented* sensor type actually cares
        // about (BleInterface.getSupportedServices() - the same list announced upfront to bindings
        // like WebBluetooth) is worth requiring in discovery. A device can advertise vendor UUIDs no
        // sensor of ours ever uses (e.g. NEO Bike Plus advertising a bare "1000" fragment alongside
        // its real FE03xxxx custom service - not a real completeness gap, since nothing we implement
        // needs it), and those must never fail an otherwise-complete connection attempt.
        const expected = this.ble.getSupportedServices()
        const announced = this.getAnnouncedServices().filter( a => expected.some(e => isSameServiceFamily(a,e)) )
        const toBeChecked = discovered.map(x=>beautifyUUID(x))

        const cntAnnounced = announced.length;
        let cntVerified  = 0;
        for ( const s of announced) {
            if ( toBeChecked.some(d => isSameServiceFamily(s,d)) )
                cntVerified++
        }
        return cntAnnounced===cntVerified
    }

    protected async _discoverServices(): Promise<string[]> {

        if (!this.getPeripheral())
            return []

        const {name,address} = this.getInfo()
        
        if (this.getPeripheral().discoverServicesAsync) {
            this.logEvent({message:'discover services', name,address})
            const peripheral = this.getPeripheral()
            
            let services:BleService[] = []
            if (peripheral?.discoverServicesAsync) {
                services = await peripheral.discoverServicesAsync([])
                    .catch( ()=>[]) 
            }
            

            this.discoveredServiceUUIds = services.map(s=>beautifyUUID(s.uuid))
            this.logEvent({message:'discover services result', name,address, services:this.discoveredServiceUUIds})
            
            return services.map(s=>s.uuid)    
        }
        else {
            this.logEvent({message:'discover services and characteristics', name,address})
            const res = await this.getPeripheral().discoverSomeServicesAndCharacteristicsAsync([],[])    
            
            this.discoveredServiceUUIds = res.services.map(s=>beautifyUUID(s.uuid))
            this.logEvent({message:'discover services result', name,address, services:this.discoveredServiceUUIds})

            return res.services.map(s=>s.uuid)
        }
    }

    async discoverCharacteristics(serviceUUID: string): Promise<BleCharacteristic[]> {

        // shield this function from parallel calls
        this.discoverCharacteristicsPromise[serviceUUID] = this.discoverCharacteristicsPromise[serviceUUID] ?? this._discoverCharacteristics(serviceUUID)
        const promise = this.discoverCharacteristicsPromise[serviceUUID]
        const res = await promise
        setTimeout( ()=> { delete this.discoverCharacteristicsPromise[serviceUUID]}, 0)
        return res
    }

    protected async _discoverCharacteristics(serviceUUID: string): Promise<BleCharacteristic[]> {
        if (!this.getPeripheral())
            return []

        const {name,address} = this.getInfo()

        this.logEvent({message:'discover services and characteristics',name,address, service:serviceUUID})
        const res = await this.getPeripheral().discoverSomeServicesAndCharacteristicsAsync([serviceUUID],[])
            .catch( ()=> ({services:[], characteristics:[]}))                
        res.characteristics.forEach( c => this.cacheCharacteristic(c))

        this.logEvent({message:'discover services and characteristics result',name,address, service:serviceUUID})

        return res.characteristics.map( c => {
            const  {uuid,properties,name,_serviceUuid} = c
            return {uuid,properties,name,_serviceUuid} 
        })
    }


    async subscribe(characteristicUUID: string, callback: (characteristicUuid: string, data: Buffer, isNotify?:boolean) => void): Promise<boolean> {

        try {
            if (this.disconnecting || !this.connected) {
                this.logEvent({message:'peripheral subscribe failed', characteristic:beautifyUUID(characteristicUUID), reason:'not connected',
                    disconnecting:this.disconnecting, connected:this.connected
                }) 
                return false
            }

            const uuid = beautifyUUID(characteristicUUID)

            const onData=(data:Buffer, isNotify?:boolean):void => {                        
                try {
                    //this.logEvent({message:'notify', characteristic:beautifyUUID(uuid),data:Buffer.from(data).toString('hex') })
                    callback(characteristicUUID,data,isNotify)                        
                }
                catch {}
            }

            const subscription = this.subscribed.find( s => s.uuid ===uuid)
            if (subscription) {
                this.logEvent({message:'peripheral subscribe skipped', characteristic:beautifyUUID(characteristicUUID), reason:'already subscribed'}) 
                const c = this.getRawCharacteristic(characteristicUUID)
                if (c) {
                    c.off('data',onData)
                    c.on('data',onData)
                }
                this.markUsed(characteristicUUID)
                return true
            }

            let c = await this.queryRawCharacteristic(characteristicUUID).catch( ()=>null)
            if (!c) {
                this.logEvent({message:'peripheral subscribe failed', characteristic:beautifyUUID(characteristicUUID), reason:'not found'})
                return false
            }
            this.markUsed(characteristicUUID)

            return new Promise( (resolve,reject) => {

                const info = this.subscribed.find( s => s.uuid ===characteristicUUID)
                if (info) {
                    this.logEvent({message:'peripheral subscribe skipped', characteristic:beautifyUUID(characteristicUUID), reason:'already subscribed'}) 
                    // already subscribed
                    return Promise.resolve(true)
                }

                this.logEvent({message:'subscribe request',address:this.getPeripheral().address, characteristic:uuid, success:true})
                c.subscribe( (err:Error|undefined) => {
                    if (err) {
                        this.logEvent({message:'subscribe result',address:this.getPeripheral().address, characteristic:uuid, success:false, reason:err.message})                    
                        resolve(false)
                    }
                    else {
                        if (callback) {
                            this.subscribed.push( {uuid,callback:onData})
                            c.off('data',onData)
                            c.on('data',onData)
                        }
                        else  {
                            this.subscribed.push( {uuid,callback:null})
                        }
                        this.logEvent({message:'subscribe result',address:this.getPeripheral().address, characteristic:uuid, success:true})
                        resolve(true)
                    }
                })
            })
        }
        catch(err) {
            this.logEvent( {message:'Error', fn:'subscribe', error:err.message, stack:err.stack})
            return false
        }        
    }


    unsubscribe(characteristicUUID: string): Promise<boolean> {
        try {

            const uuid = beautifyUUID(characteristicUUID)

            const subscription = this.subscribed.find( s => s.uuid ===uuid)
            if (!subscription) {
                return Promise.resolve(true)
            }
            const c = this.getRawCharacteristic(characteristicUUID)
            if (!c) {
                return Promise.resolve(false)
            }
            return new Promise( (resolve,reject) => {
                c.unsubscribe( (err:Error|undefined) => {
                    if (err) {
                        resolve(false)
                    }
                    else {
                        const info = this.subscribed.find( s => s.uuid ===uuid)
                        if (info) {
                            this.subscribed.splice(this.subscribed.indexOf(info),1)
    
                            if (info.callback)
                                c.off('data',info.callback)
                        }
                        resolve(true)
                    }
                })
            })
    
        }
        catch(err) {
            this.logEvent( {message:'Error', fn:'unsubscribe', error:err.message, stack:err.stack})
            return Promise.resolve(false)
        }


        
    }

    async subscribeSelected(characteristics:string[], callback: (characteristicUuid: string, data: Buffer, isNotify?:boolean) => void): Promise<boolean> {

        const uuids = characteristics!=null ? characteristics.map( c=>beautifyUUID(c)).join('|') : 'none'

        this.logEvent({message:'peripheral subscribe selected', uuids})

        if (!this.discoveredServiceUUIds) {
            try {
                await this.discoverServices()
            }
            catch {}
        }

        // FIXES_BACKLOG #26: an advertised service that didn't show up in discovery (in any member of
        // its UUID family - see isSameServiceFamily()) means the peripheral's GATT server (most
        // likely) hasn't finished initializing yet - proceeding to discoverAllCharacteristics()/
        // subscribe() here would only ever find a partial (or empty) characteristic table for it. Fail
        // this connection attempt cleanly instead: disconnect (so the physical BLE connection is
        // genuinely torn down, not left half-subscribed) and reset the cached discovery state, so the
        // *next* connection attempt performs a real, fresh discovery rather than reusing this
        // incomplete result or re-hitting a live-connection GATT cache.
        if (this.serviceDiscoveryIncomplete) {
            this.logEvent({message:'peripheral subscribe selected failed', uuids, reason:'service discovery incomplete',
                announced:this.getAnnouncedServices(), discovered:this.getDiscoveredServices()})

            this.discoveredServiceUUIds = undefined
            this.serviceDiscoveryIncomplete = false

            await this.disconnect().catch(()=>{})
            return false
        }

        try {
            if (Object.keys(this.characteristics).length===0) {
                await this.discoverAllCharacteristics();
            }
            const retry = []
    
            for (const element of characteristics) {            
                const c = this.getRawCharacteristic(element)
                if (c?.properties.includes('notify') || c?.properties.includes('indicate')) {
                    const success = await this.subscribe(c.uuid, callback)
                    if (!success)
                        retry.push(c)
                }
                else {
                    const uuid =  beautifyUUID(element)
                    if (c?.properties) {
                        this.logEvent({message:'cannot subscribe',characteristics:beautifyUUID(uuid), reason:'invalid type', properties:c.properties.join('|')})
                    }
                    else {
                        this.logEvent({message:'cannot subscribe',characteristics:beautifyUUID(uuid), reason:'not found'})
                    }
                }
            }
    
            for (const element of retry) {
                const c = element
                await this.subscribe(c.uuid, callback)
            }
            return true
    
        }
        catch(err) {
            this.logEvent( {message:'Error', fn:'subscribeSelected',uuids, error:err.message, stack:err.stack})
            return false
        }
    }

    protected cacheCharacteristic(c:BleRawCharacteristic):void {
        const uuid = beautifyUUID(c.uuid)
        this.characteristics[uuid] = c
        this.knownCharacteristics.add(uuid)
    }

    protected markUsed(characteristicUUID:string):void {
        this.usedCharacteristics.add(beautifyUUID(characteristicUUID))
    }

    /**
     * Compares the characteristics the peripheral exposes on the current connection with all
     * characteristics it has exposed before. Used after a reconnect: a device is expected to deliver
     * exactly what it delivered before the link was lost.
     *
     * - `missing`: characteristics seen before but not exposed now
     * - `missingUsed`: the subset of `missing` that was read, written or subscribed to before
     */
    async verifyCharacteristics():Promise<{missing:string[], missingUsed:string[]}> {
        if (!this.connected)
            return { missing:[], missingUsed:[] }

        if (!this.characteristicsDiscovered) {
            await this.discoverAllCharacteristics()
        }

        const present = new Set(Object.keys(this.characteristics))
        const missing = Array.from(this.knownCharacteristics).filter( uuid => !present.has(uuid) )
        const missingUsed = missing.filter( uuid => this.usedCharacteristics.has(uuid) )
        return { missing, missingUsed }
    }

    /**
     * Tells the BLE stack (and thereby the device) that the link is gone, before a reconnect is
     * attempted. After a lost link the stack - or the device - may still consider the old connection
     * open and then not expose all services/characteristics on the new one.
     * Errors are ignored: on a link that is already gone the call is expected to fail.
     */
    async releaseLink():Promise<void> {
        const peripheral = this.getPeripheral()
        if (!peripheral)
            return

        const {name,address} = this.getInfo()
        this.logEvent({message:'release link before reconnect', name, address})

        try {
            // old versions of the app did not support disconnectAsync
            const disconnected:Promise<void> = peripheral.disconnectAsync
                ? peripheral.disconnectAsync()
                : new Promise<void>( (done) => { void peripheral.disconnect( ()=> { done() } ) })

            await runWithTimeout(disconnected, BLE_RELEASE_LINK_TIMEOUT)
        }
        catch {
            // ignore
        }
    }

    async discoverAllCharacteristics():Promise<string[]> {
        const attempts = this.awaitingPostConnectDiscovery ? POST_CONNECT_DISCOVERY_ATTEMPTS : 1
        return this.discoverAllCharacteristicsAttempt(1, attempts)
    }

    protected async discoverAllCharacteristicsAttempt(attempt:number, maxAttempts:number):Promise<string[]> {
        const found = await this.queryAllCharacteristics()

        if (found.length>0 || attempt>=maxAttempts) {
            this.awaitingPostConnectDiscovery = false
            return found
        }

        const {name,address} = this.getInfo()
        this.logEvent({message:'discover all characteristics empty after connect - retrying',name,address,attempt})
        await sleep(POST_CONNECT_DISCOVERY_BACKOFF_MS*attempt)
        return this.discoverAllCharacteristicsAttempt(attempt+1, maxAttempts)
    }

    protected async queryAllCharacteristics():Promise<string[]> {
        try {
            const {name,address} = this.getInfo()

            this.logEvent({message:'discover all characteristics',name,address})


            const res = await this.getPeripheral().discoverSomeServicesAndCharacteristicsAsync([],[])

            const found:string[] = []
            const uuids:string[] = []

            // FIXES_BACKLOG #30: this call queries ALL characteristics on the device, so its result
            // is a complete, authoritative picture of what the live GATT connection currently exposes.
            // A UUID that was cached from an earlier round but is not reconfirmed here is stale (the
            // device/adapter no longer serves it on this connection) and must be dropped - otherwise
            // subscribe()/read()/write() would keep handing out a dead characteristic reference instead
            // of falling through to their existing "not found" handling.
            const freshUuids = new Set(res.characteristics.map(c => beautifyUUID(c.uuid)))
            Object.keys(this.characteristics).forEach( existing => {
                if (!freshUuids.has(existing))
                    delete this.characteristics[existing]
            })

            res.characteristics.forEach(c => {
                this.cacheCharacteristic(c)
                found.push(c.uuid)
                uuids.push(beautifyUUID(c.uuid))
            });
            this.characteristicsDiscovered = true

            this.logEvent({message:'discover all characteristics result',name,address,uuids:uuids.join('|')})


            return found
        }
        catch(err) {
            this.logEvent( {message:'Error', fn:'discoverAllCharacteristics', error:err.message, stack:err.stack})
            return []
        }
    }

    async discoverSomeCharacteristics(characteristics:string[]):Promise<string[]> {
        try {
            const target = characteristics.map(c=> fullUUID(c))
            const res = await this.getPeripheral().discoverSomeServicesAndCharacteristicsAsync([],target)

            const found = []

            // FIXES_BACKLOG #30: this call targets a specific set of UUIDs - any of the requested
            // UUIDs not reconfirmed by this fresh, targeted discovery is stale and must be removed
            // from the cache, rather than continuing to serve a dead reference from an earlier round.
            const freshUuids = new Set(res.characteristics.map(c => beautifyUUID(c.uuid)))
            characteristics.forEach( requested => {
                const requestedUuid = beautifyUUID(requested)
                if (!freshUuids.has(requestedUuid))
                    delete this.characteristics[requestedUuid]
            })

            res.characteristics.forEach(c => {
                this.cacheCharacteristic(c)
                found.push(c.uuid)
            });
            return found
        }
        catch(err) {
            this.logEvent( {message:'Error', fn:'discoverAllCharacteristics', error:err.message, stack:err.stack})
            return []
        }
    }

    async subscribeAll(callback: (characteristicUuid: string, data: Buffer) => void): Promise<boolean> {   
        this.logEvent({message:'peripheral subscribe all'})

        if (!this.discoveredServiceUUIds) {
            try {
                await this.discoverServices()
            }
            catch {}
        }
        
        const characteristics = await this.discoverAllCharacteristics()
        const success = await this.subscribeSelected(characteristics,callback)
        return success
    }

    async unsubscribeAll(connectionLost:boolean=false):Promise<void> {
        this.logEvent({message:'peripheral unsubscribe all', connectionLost})
        if (connectionLost) {
            this.subscribed = []
            return
        }

        const promises = []
        this.subscribed.forEach(d => {
            promises.push(this.unsubscribe(d.uuid))
        })

        await Promise.allSettled(promises)
    }

    async read(characteristicUUID: string): Promise<Buffer> {
        if (this.disconnecting || !this.connected)
            return Buffer.from([])

        let c = this.characteristics[beautifyUUID(characteristicUUID)]
        if (!c) {
            await this.discoverAllCharacteristics()
            c = this.characteristics[beautifyUUID(characteristicUUID)]
            if (!c) {
                return Promise.reject( new Error('characteristic not found: '+characteristicUUID))
            }

        }
        this.markUsed(characteristicUUID)

        return new Promise( (resolve,reject) => {
            c.read( (err:Error|undefined, data:Buffer) => {
                if (err) {
                    reject(err)
                }
                else {
                    resolve(data)
                }
            })
        })
    }

    async write(characteristicUUID: string, data: Buffer, options?: BleWriteProps): Promise<Buffer> {
        if (this.disconnecting || !this.connected)
            return Buffer.from([])

        const uuid = beautifyUUID(characteristicUUID)
        let c = this.characteristics[uuid]
        if (!c) {
            await this.discoverAllCharacteristics()
            c = this.characteristics[beautifyUUID(characteristicUUID)]
            if (!c) {
                return Promise.reject( new Error('characteristic not found: '+characteristicUUID))
            }
        }
        this.markUsed(characteristicUUID)

        const signal = options?.signal

        return new Promise( (resolve,reject) => {

            // FIXES_BACKLOG #25: a write that is abandoned (timed out or explicitly cancelled via
            // `signal`) must not leave its 'data' listener attached to `c` forever - `c` is the same,
            // reused characteristic object across adapter generations, so a leaked listener here
            // survives long past this call and can steal a later, unrelated write's real response.
            // `onData` holds the *specific* listener reference this call attached, so cleanup only
            // ever removes its own listener - never a concurrent/later write's.
            let settled = false
            let onData: ((data:Buffer)=>void)|undefined

            const cleanup = () => {
                if (onData) {
                    c.off('data', onData)
                    onData = undefined
                }
                signal?.removeEventListener('abort', onAbort)
            }

            const settleResolve = (result:Buffer) => {
                if (settled) return
                settled = true
                cleanup()
                resolve(result)
            }

            const settleReject = (err:Error) => {
                if (settled) return
                settled = true
                cleanup()
                reject(err)
            }

            const onAbort = () => {
                settleReject(new Error('aborted'))
            }

            if (signal) {
                if (signal.aborted) {
                    settleReject(new Error('aborted'))
                    return
                }
                signal.addEventListener('abort', onAbort, {once:true})
            }

            const write = () => {
                if (this.disconnecting || !this.connected) {
                    settleResolve(Buffer.from([]))
                    return
                }

                onData = (responseData:Buffer) => {
                    settleResolve(responseData)
                }
                c.on('data', onData)

                this.logEvent({message:'write request', characteristic:uuid, data:data.toString('hex'), withoutResponse:options?.withoutResponse===true})

                c.write( data, options?.withoutResponse===true,(err) =>{
                    if (err)
                        settleReject(err)
                })

                if (options?.withoutResponse) {
                    settleResolve(Buffer.from([]))
                }

            }

            if ( !options?.withoutResponse ) {
                // a failure to subscribe or write must reject this write, otherwise it never settles
                this.subscribe(characteristicUUID,null)
                    .then( () => { write() })
                    .catch( settleReject )
            }
            else {
                write()
            }

        })

    }

    protected async queryRawCharacteristic(uuid:string):Promise<BleRawCharacteristic> {
        const characteristicUUID = beautifyUUID(uuid)
        let c =  this.characteristics[beautifyUUID(uuid)]       
        if (c)
            return c

        const res = await this.getPeripheral().discoverSomeServicesAndCharacteristicsAsync([],[characteristicUUID])                
        if (res.characteristics.length===0) {
            return
        }

        c = res.characteristics.find( dc => beautifyUUID(dc.uuid) === beautifyUUID(characteristicUUID))
        if (c) {
            this.characteristics[characteristicUUID] = c
        }
        return c        
    }

    protected getRawCharacteristic(uuid:string, query:boolean=false):BleRawCharacteristic {
        return   this.characteristics[beautifyUUID(uuid)]       
    }

    logEvent( event) {
        event.peripheral = this.announcement?.name
        this.ble.logEvent(event)
    }


}