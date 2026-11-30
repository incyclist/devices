import { Characteristic } from "./characteristic.js";
import { StaticCharacteristicConfig, TValue } from "../types.js";

/**
 * A characteristic that is fully defined by the simulator configuration (e.g. a vendor specific one): it can be
 * discovered and read, writes are acknowledged and ignored, and it never sends any notification
 */
export class StaticCharacteristic extends Characteristic<TValue> {

    constructor({uuid, properties, value}: StaticCharacteristicConfig) {
        const readable = properties.includes('read')
        super({
            uuid,
            properties,
            value: readable ? Buffer.from(value??'', 'hex') : null,
            descriptors: []
        });
        this.description = uuid;
    }

    notify(): void {
        // there is nothing to notify
    }

    write(_data: Buffer, _offset: number, _withoutResponse: boolean, callback: (success: boolean) => void): void {
        callback(true)
    }
}
