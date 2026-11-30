/**
 * A sensor that also delivers heart rate repeats its last measurement (power, speed, cadence) with every heart rate
 * value. A measurement older than this must not be repeated, otherwise the ride would continue with outdated values
 */
export const MEASUREMENT_STALE_TIMEOUT = 3000

export type HeartRateValue = {
    heartrate?: number
    raw?: string
}

/**
 * Parses the value of the Heart Rate Measurement characteristic (0x2A37)
 *
 * Some devices only send the heart rate, i.e. a single byte without flags
 *
 * @returns the heart rate in bpm, undefined if there is no data
 * @throws if the data is shorter than announced by its flags
 */
export const parseHeartRate = (data: Buffer): number|undefined => {
    if (data.length===0)
        return undefined

    if (data.length===1)
        return data.readUInt8(0)

    const is16Bit = (data.readUInt8(0) & 0x1) !== 0
    return is16Bit ? data.readUInt16LE(1) : data.readUInt8(1)
}

/**
 * Keeps the last heart rate received from a sensor that primarily delivers other measurements
 */
export class HeartRateMeasurement {

    protected heartrate: number|undefined

    parse(buffer: Buffer): HeartRateValue {
        const data = Buffer.from(buffer)
        try {
            this.heartrate = parseHeartRate(data) ?? this.heartrate
        }
        catch {
            // malformed data - keep the last value, the raw data is part of the result
        }
        return {heartrate:this.heartrate, raw:`2a37:${data.toString('hex')}`}
    }

    getValue(): number|undefined {
        return this.heartrate
    }

    reset() {
        this.heartrate = undefined
    }
}

export const isMeasurementStale = (tsMeasurement: number|undefined): boolean => {
    return tsMeasurement===undefined || Date.now()-tsMeasurement > MEASUREMENT_STALE_TIMEOUT
}
