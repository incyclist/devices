import { Service } from "./service.js"
import { TrainerModel } from "../trainer-model.js"
import {
    ZwiftTrainerControlPointCharacteristic,
    ZwiftTrainerMeasurementCharacteristic,
    ZwiftTrainerOptions,
    ZwiftTrainerResponseCharacteristic
} from "../characteristics/zwift-trainer.js"

/** the Zwift protocol of a trainer with virtual shifting, offered under the given service (e.g. FC82) */
export class ZwiftTrainerService extends Service {

    public measurement: ZwiftTrainerMeasurementCharacteristic

    constructor(uuid: string, model: TrainerModel, options?: ZwiftTrainerOptions) {
        const measurement = new ZwiftTrainerMeasurementCharacteristic()
        const response = new ZwiftTrainerResponseCharacteristic()
        const controlPoint = new ZwiftTrainerControlPointCharacteristic(model, measurement, response, options)

        super({ uuid, characteristics: [measurement, controlPoint, response] });

        this.measurement = measurement
    }
}
