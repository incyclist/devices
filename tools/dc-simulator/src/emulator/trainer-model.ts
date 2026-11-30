import { HubCommand } from 'incyclist-devices'

export interface TrainerModelConfig {
    riderWeight?: number            // kg
    bikeWeight?: number             // kg
    defaultGearRatio?: number       // ratio that applies while the trainer is not controlled via the Zwift protocol
    wheelCircumference?: number     // m
    maxPower?: number               // W
}

export type TrainerControl = 'none' | 'fec' | 'zwift'

const GRAVITY = 9.81

/**
 * Behaviour of a smart trainer that implements virtual shifting: the power the rider has to produce at the
 * current cadence depends on the virtual gear and the simulation parameters (or on the target power in ERG mode).
 * The last command wins, regardless of whether it was received via FE-C or via the Zwift protocol
 */
export class TrainerModel {

    public control: TrainerControl = 'none'
    public slope = 0                // %
    public gearRatio: number
    public targetPower: number | undefined
    public crr = 0.004
    public cwa = 0.51               // kg/m
    public wind = 0                 // m/s, positive is headwind
    public riderWeight: number
    public bikeWeight: number

    protected defaultGearRatio: number
    protected wheelCircumference: number
    protected maxPower: number

    constructor(config: TrainerModelConfig = {}) {
        const { riderWeight = 75, bikeWeight = 10, defaultGearRatio = 2.4, wheelCircumference = 2.096, maxPower = 2200 } = config

        this.riderWeight = riderWeight
        this.bikeWeight = bikeWeight
        this.defaultGearRatio = defaultGearRatio
        this.gearRatio = defaultGearRatio
        this.wheelCircumference = wheelCircumference
        this.maxPower = maxPower
    }

    /** speed of the virtual bike in km/h */
    speed(cadence: number): number {
        return cadence / 60 * this.gearRatio * this.wheelCircumference * 3.6
    }

    /** power in W that is required to keep the given cadence */
    power(cadence: number): number {
        if (cadence <= 0)
            return 0

        if (this.targetPower !== undefined)
            return this.targetPower

        const v = this.speed(cadence) / 3.6
        const mass = this.riderWeight + this.bikeWeight
        const angle = Math.atan(this.slope / 100)
        const airSpeed = v + this.wind

        const gravity = mass * GRAVITY * Math.sin(angle)
        const rolling = mass * GRAVITY * Math.cos(angle) * this.crr
        const air = 0.5 * this.cwa * airSpeed * Math.abs(airSpeed)
        const power = Math.round((gravity + rolling + air) * v)

        return Math.min(this.maxPower, Math.max(0, power))
    }

    applyHubCommand(command: HubCommand) {
        this.setControl('zwift')

        const { powerTarget, simulation, physical } = command
        if (powerTarget !== undefined)
            this.targetPower = powerTarget

        if (simulation) {
            this.targetPower = undefined
            if (simulation.inclineX100 !== undefined) this.slope = simulation.inclineX100 / 100
            if (simulation.crrx100000 !== undefined) this.crr = simulation.crrx100000 / 100000
            if (simulation.cWax10000 !== undefined) this.cwa = simulation.cWax10000 / 10000
            if (simulation.windx100 !== undefined) this.wind = simulation.windx100 / 100
        }

        if (physical) {
            if (physical.gearRatioX10000 !== undefined) this.gearRatio = physical.gearRatioX10000 / 10000
            if (physical.riderWeightx100 !== undefined) this.riderWeight = physical.riderWeightx100 / 100
            if (physical.bikeWeightx100 !== undefined) this.bikeWeight = physical.bikeWeightx100 / 100
        }
    }

    /** processes an FE-C data page (page number and 7 data bytes) */
    applyFecPage(page: Buffer) {
        switch (page.readUInt8(0)) {
            case 0x31:  // target power
                this.setControl('fec')
                this.targetPower = page.readUInt16LE(6) / 4
                break
            case 0x33:  // track resistance
                this.setControl('fec')
                this.targetPower = undefined
                this.slope = page.readUInt16LE(5) === 0xFFFF ? 0 : Math.round(page.readUInt16LE(5) - 20000) / 100
                if (page.readUInt8(7) !== 0xFF) this.crr = page.readUInt8(7) * 0.00005
                break
            case 0x37:  // user configuration, does not change who controls the trainer
                if (page.readUInt16LE(1) !== 0xFFFF) this.riderWeight = page.readUInt16LE(1) / 100
                this.bikeWeight = ((page.readUInt8(4) >> 4) | (page.readUInt8(5) << 4)) / 20
                break
            default:
                console.log('# trainer: FE-C page ignored', page.toString('hex'))
        }
    }

    describe(cadence: number): string {
        const target = this.targetPower === undefined
            ? `slope ${this.slope.toFixed(1)}%`
            : `target ${this.targetPower}W`
        return `control:${this.control} gear ratio:${this.gearRatio.toFixed(2)} ${target} cadence:${cadence} speed:${this.speed(cadence).toFixed(1)}km/h power:${this.power(cadence)}W`
    }

    protected setControl(control: TrainerControl) {
        if (this.control === control)
            return

        console.log(`# trainer: control changed from ${this.control} to ${control}`)
        // virtual gears only exist while the trainer is controlled via the Zwift protocol
        if (control !== 'zwift')
            this.gearRatio = this.defaultGearRatio
        this.control = control
    }
}
