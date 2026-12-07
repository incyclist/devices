import { StaticCharacteristic } from "../characteristics/static-characteristic.js";
import { StaticServiceConfig } from "../types.js";
import { Service } from "./service.js";

/**
 * Adds the services of the simulator configuration. Characteristics of a service that is already emulated are
 * added to that service, all other services are created as static services
 */
export const addStaticServices = (services: Service[], configs: StaticServiceConfig[]): Service[] => {
    const result = [...services]

    configs.forEach( ({uuid, characteristics}) => {
        const added = characteristics.map( c => new StaticCharacteristic(c))
        const existing = result.find( s => s.uuid.toUpperCase()===uuid.toUpperCase())

        if (existing)
            existing.characteristics.push(...added)
        else
            result.push(new Service({uuid, characteristics: added}))
    })

    return result
}
