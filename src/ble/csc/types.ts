import { BleDeviceData } from "../base/types.js";

export interface CSCData extends BleDeviceData  {
    speed?: number,     // m/s
    cadence?: number,
    heartrate?: number,
    raw?: string;
}