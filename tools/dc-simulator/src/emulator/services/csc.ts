import { CscMeasurementCharacteristic } from '../characteristics/csc-measurement-characteristic.js';
import { CscFeatureCharacteristic, TCscFeature } from '../characteristics/csc-feature-characteristic.js';
import { Service } from './service.js';

/**
 * which data the sensor puts into its measurements.
 * Some sensors announce wheel AND crank support in the CSC Feature characteristic,
 * but only ever send one of them (e.g. cadence-only sensors like the CAD70)
 */
export type CscMeasurementMode = 'both' | 'wheel' | 'crank'

export interface CscOptions {
  features?: TCscFeature          // CSC Feature flags; default: wheel and crank
  measurement?: CscMeasurementMode  // default: 'wheel' (as before this option existed)
}

export class CyclingSpeedCadenceService extends Service {
  public cscMeasurement;
  public cscFeature;
  public measurementMode: CscMeasurementMode;

  constructor(options: CscOptions = {}) {
    const measurement = new CscMeasurementCharacteristic();
    const feature = new CscFeatureCharacteristic(options.features);

    super({
      uuid: '1816',
      characteristics: [
        feature,
        measurement
      ]
    });

    this.cscMeasurement = measurement;
    this.cscFeature = feature;
    this.measurementMode = options.measurement ?? 'wheel';
  }
}
