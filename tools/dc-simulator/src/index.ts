import { parseConfig } from "./config.js"
import {createServer} from 'node:net'
import { Bonjour } from 'bonjour-service'
import { DirectConnectComms } from './comms.js'
import { getAddresses } from "./net.js"
import { startBle } from "./ble.js"
import readline from "readline/promises"


const listenKeyPresses = (onKeyPress) => {

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
  
    process.stdin.on("keypress", onKeyPress);
    return rl;
  };

const main = async ({configFile = './config/smarttrainer.json', useBle = false}) => {

    console.log('configFile',configFile, '\n')

    let paused = false
    let currentCadence = 90
    let currentPower = 0
    let randomPower = true
    let simulateGlitch = false
    let isEmulatorStarted = false
    let iv

    const {config, emulator, advertised} = await parseConfig(configFile)

    const serverCallbacks = (socket) => {//#endregion
        const services = emulator.getServices()
        return new DirectConnectComms(socket,services)
    }

    const startEmulator = () => {
        if (!isEmulatorStarted) {
            console.log('start emulator')
            emulator.start()
            isEmulatorStarted = true;
            setTimeout(simulate,3000)
        }
    }

    const start = (a,p) => {
        console.log('START: ',a,p,'\n\n')
        const server = createServer( serverCallbacks);

        startEmulator()

        server.on('error',  (err) => { console.log('ERROR',err)})
        server.on('connection',  (conn) => { console.log('CONNECTION',conn.address())})
        server.on('listening',  () => { console.log(`listening on ${a}:${p}`) })
            
        server.listen( p,a);
    
    }

    const simulate = () => {   
        if (iv)
            return
        iv = setInterval(() => {
            console.log('sending update ...', emulator.hideCadence ? '*** CADENCE OFF ***' : 'cadence on')
            if (paused)
                emulator.pause()
            else if  (simulateGlitch) {
                emulator.update({power:20, heartrate:Math.round(Math.random()*40+80), cadence:1})   
                simulateGlitch = false
            }
            else {
                const power = randomPower ? Math.round(Math.random()*100+50) : currentPower
                const speed = 20
                emulator.update({power, speed, heartrate:Math.round(Math.random()*40+80), cadence:currentCadence})
            }
        }, 1000)        
    }

    const startDirectConnect = () => {
        //start(address,port)
        getAddresses().forEach( n => {
            start(n.address,config.port)
        })

        const _interface = config.referer?.address??config.addresses?.[0]??config.host
        const instance = new Bonjour({interface:_interface} as any)

        //config.host = config.referer?.address??config.addresses?.[0]??config.host
        config.host = 'dcsim.local'
        // delete config.host
        // console.log('# Bonjour.publish:',JSON.stringify(config,null,2))
        instance.publish( config)
    }

    if (useBle) {
        startEmulator()
        await startBle(config.name, emulator.getServices(), advertised)
    }
    else {
        startDirectConnect()
    }

    listenKeyPresses( (key,event)=>{
        if (key === '0')  {
            currentCadence = 0
            currentPower = 0
            console.log( '\rSTOPPED PEDALLING')
        }
        if (key === 'p')  {
            paused = true
            console.log( '\rPAUSED')
        }
        if (key === 'g')  {
            simulateGlitch = true
            console.log( '\rSIMULATE GLITCH')
        }
        else if (key === 'r')  {

            paused = false
            emulator.resume()

            console.log( '\rRESUMED')
        }
        else if (key === 'c')  {
            emulator.hideCadence = !emulator.hideCadence
            console.log('\rcadence reporting', emulator.hideCadence ? 'OFF' : 'ON')
            // the terminal title stays visible while the output scrolls
            process.stdout.write(`\x1b]0;CADENCE ${emulator.hideCadence ? 'OFF' : 'ON'}\x07`)
        }
        else if (key === '#')  {            
            randomPower = !randomPower
            console.log('\rrandomPower',randomPower ? 'ON' : 'OFF')
        }
        else if (key==='+' && !randomPower) {
            currentPower += 5
            console.log('\rcurrentPower',currentPower)
        }
        else if (key==='-' && !randomPower) {
            currentPower = currentPower- 5
            if (currentPower<0)
                currentPower = 0
            console.log('\rcurrentPower',currentPower)    
        }
        else if (event.name==='left' || key==='2') {
            currentCadence  = event.shift ? Math.max(0,currentCadence-20) : Math.max(0,currentCadence-5)
            console.log('\rcurrentCadence',currentCadence)    

        }
        else if (event.name==='right' || key==='8') {
            currentCadence  = event.shift ? Math.max(0,currentCadence+20) : Math.max(0,currentCadence+5)
            console.log('\rcurrentCadence',currentCadence)    
        }
        
    })




}

const parseArgs = ()=> {
    const args = process.argv.slice(2);
    const configFile = args.find( a => !a.startsWith('--'))
    const useBle = args.includes('--ble')
    return {configFile, useBle}
}


main( parseArgs() )