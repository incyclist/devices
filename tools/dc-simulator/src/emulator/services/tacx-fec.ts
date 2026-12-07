import { Service } from "./service.js"
import { TrainerModel } from "../trainer-model.js"
import { TacxFecControlCharacteristic, TacxFecDataCharacteristic } from "../characteristics/tacx-fec.js"

export const TACX_FEC_SERVICE = '6E40FEC1-B5A3-F393-E0A9-E50E24DCCA9E'

/** FE-C over BLE, as offered by Tacx trainers */
export class TacxFecService extends Service {

    public data: TacxFecDataCharacteristic

    constructor(model: TrainerModel) {
        const data = new TacxFecDataCharacteristic()
        const control = new TacxFecControlCharacteristic(model)

        super({ uuid: TACX_FEC_SERVICE, characteristics: [data, control] });

        this.data = data
    }
}
