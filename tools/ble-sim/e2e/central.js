'use strict'
// End-to-end check: a real BLE central (noble, adapter A) talks to the simulator (adapter B, via BlueZ).
//   node e2e/central.js --sim-hci 1 --central-hci 0
// Verifies: advertising, connect, bike data notifications, control point request/response,
// then a stall: no more notifications and the control point write stays unanswered; resume recovers.
const { spawn } = require('node:child_process')
const path = require('node:path')

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d }
const simHci = arg('--sim-hci', '1')
const centralHci = arg('--central-hci', '0')
process.env.NOBLE_HCI_DEVICE_ID = centralHci

function loadNoble() {
    for (const c of ['@stoprocent/noble', path.join(__dirname, '../../../node_modules/@stoprocent/noble')]) {
        try { return require(c) } catch { /* next */ }
    }
    throw new Error('@stoprocent/noble not found')
}
const noble = loadNoble()
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, info = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${info}`) }

async function main() {
    const sim = spawn('python3', [path.join(__dirname, '../simulate.py'), '--hci', simHci, '--name', 'Stall E2E SIM'], { stdio: ['pipe', 'pipe', 'inherit'] })
    let simLog = ''
    sim.stdout.on('data', d => { simLog += d; process.stdout.write('   [sim] ' + d) })
    const cmd = (c) => sim.stdin.write(c + '\n')
    const stop = async () => { try { cmd('quit') } catch {} await sleep(300); sim.kill() }

    try {
        for (let i = 0; i < 50 && !simLog.includes('advertising as'); i++) await sleep(200)
        check('simulator advertises', simLog.includes('advertising as'))

        await noble.waitForPoweredOnAsync(5000)
        const found = new Promise((resolve) => noble.on('discover', p => { if (p.advertisement?.localName === 'Stall E2E SIM') resolve(p) }))
        await noble.startScanningAsync([], false)
        const peripheral = await Promise.race([found, sleep(15000).then(() => undefined)])
        await noble.stopScanningAsync()
        check('central discovers the simulator', !!peripheral)
        if (!peripheral) return

        await peripheral.connectAsync()
        check('central connects', peripheral.state === 'connected')
        await sleep(1500)
        const { characteristics } = await peripheral.discoverSomeServicesAndCharacteristicsAsync(['1826'], ['2ad2', '2ad9', '2acc'])
        const byUuid = Object.fromEntries(characteristics.map(c => [c.uuid, c]))
        check('FTMS characteristics found', !!(byUuid['2ad2'] && byUuid['2ad9'] && byUuid['2acc']), Object.keys(byUuid).join(','))

        const feature = await byUuid['2acc'].readAsync()
        check('feature characteristic readable', feature.length === 8)

        let dataCount = 0
        byUuid['2ad2'].on('data', () => { dataCount++ })
        await byUuid['2ad2'].subscribeAsync()
        const indications = []
        byUuid['2ad9'].on('data', d => indications.push(d.toString('hex')))
        await byUuid['2ad9'].subscribeAsync()

        await sleep(3500)
        check('bike data notifications arrive (~1/s)', dataCount >= 2, `count=${dataCount}`)

        await byUuid['2ad9'].writeAsync(Buffer.from([0x00]), false)
        await byUuid['2ad9'].writeAsync(Buffer.from([0x05, 0x9a, 0x00]), false)
        await sleep(500)
        check('control point answers request control + target power', indications.includes('800001') && indications.includes('800501'), indications.join(','))

        // ---- stall
        cmd('stall')
        await sleep(1500)
        const before = dataCount
        const indBefore = indications.length
        await sleep(3500)
        check('stalled: no more bike data', dataCount === before, `before=${before} after=${dataCount}`)
        let answered = false
        const pending = byUuid['2ad9'].writeAsync(Buffer.from([0x05, 0xc8, 0x00]), false).then(() => { answered = true }, () => { answered = true })
        await sleep(4000)
        check('stalled: control point write stays unanswered', !answered && indications.length === indBefore)

        // ---- resume
        cmd('resume')
        await sleep(3500)
        check('resumed: bike data flows again', dataCount > before, `count=${dataCount}`)
        void pending
        await peripheral.disconnectAsync().catch(() => {})
    }
    finally {
        await stop()
    }
}

main().catch(e => { console.log('ERROR', e?.message ?? e, e?.stack ?? ''); results.push(false) }).finally(() => {
    console.log(results.every(Boolean) && results.length ? '\nALL PASSED' : '\nFAILED')
    process.exit(results.every(Boolean) && results.length ? 0 : 1)
})
