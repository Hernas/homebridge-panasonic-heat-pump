import { Characteristic } from 'homebridge';
import { DeviceStatus, isDeviceActive, PanasonicSpecialStatus } from '../api/deviceStatus';
import { DeviceDetails } from '../types';

export function parsePanasonicDetails(details: DeviceStatus, characteristic: typeof Characteristic): DeviceDetails {

  const operationalZone = details.zoneStatus.find(z => typeof z.temperatureNow === 'number') ?? details.zoneStatus[0];
  const temperatureNow = operationalZone.temperatureNow as number;

  const isActive = isDeviceActive(details);
  const direction = details.direction;
  const isWholeHeaterOff = !isActive || operationalZone.operationStatus === 0;

  // What is currently being heated (so if both water tank and heater are on, what is currently being provided with heat)
  const isHeatingOn = direction === 1;
  const isTankOn = direction === 2;

  // if you need to return an error to show the device as "Not Responding" in the Home app:
  // throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  const operationMode = details.operationMode;
  const heatingCoolingState = (() => {
    if(!isHeatingOn || isWholeHeaterOff) {
      return characteristic.CurrentHeatingCoolingState.OFF;
    }
    if(operationMode === 1) {
      return characteristic.CurrentHeatingCoolingState.HEAT;
    }
    if(operationMode === 2) {
      return characteristic.CurrentHeatingCoolingState.COOL;
    }
    if(operationMode === 3) {
      // AUTO
      return characteristic.CurrentHeatingCoolingState.HEAT;
    }
    if(operationMode === 4) {
      // AUTO
      return characteristic.CurrentHeatingCoolingState.COOL;
    }
    return characteristic.CurrentHeatingCoolingState.OFF;
  })();
  const targetHeatingCoolingState = (() => {
    if(isWholeHeaterOff) {
      return characteristic.TargetHeatingCoolingState.OFF;
    }
    switch (operationMode) {
      case 1:
        return characteristic.TargetHeatingCoolingState.HEAT;
      case 2:
        return characteristic.TargetHeatingCoolingState.COOL;
      case 3:
      case 4:
        return characteristic.TargetHeatingCoolingState.AUTO;
    }
    return characteristic.TargetHeatingCoolingState.OFF;
  })();
  const ecoModeIsActive = details.specialStatus === PanasonicSpecialStatus.Eco;
  const comfortModeIsActive = details.specialStatus === PanasonicSpecialStatus.Comfort;
  const outdoorTemperatureNow = details.outdoorNow;
  // Without a tank these are undefined, but then there is no accessory to show them either
  const tankTemperatureSet = details.tankStatus?.heatSet as number;
  const tankTemperatureNow = details.tankStatus?.temperatureNow ?? tankTemperatureSet;
  const tankIsActive = details.tankStatus?.operationStatus === 1;
  const tankHeatingCoolingState = (() => {
    if (!isTankOn || !isActive || !tankIsActive) {
      return characteristic.CurrentHeatingCoolingState.OFF;
    }
    return characteristic.CurrentHeatingCoolingState.HEAT;
  })();
  const tankTargetHeatingCoolingState = (() => {
    if (!tankIsActive || !isActive) {
      return characteristic.TargetHeatingCoolingState.OFF;
    }
    return characteristic.TargetHeatingCoolingState.HEAT;
  })();


  const tempType: 'heat' | 'cool' = (() => {
    if(operationMode === 1 || operationMode === 3) {

      return 'heat';
    }
    if(operationMode === 2 || operationMode === 4) {
      return 'cool';
    }
    return 'heat';
  })();

  return {
    temperatureNow,
    heatingCoolingState,
    targetHeatingCoolingState,
    outdoorTemperatureNow,
    tankTemperatureNow,
    tankTemperatureSet,
    tankHeatingCoolingState,
    tankTargetHeatingCoolingState,
    isActive,
    ecoModeIsActive,
    comfortModeIsActive,
    tankTemperatureMax: details.tankStatus?.heatMax as number,
    tankTemperatureMin: details.tankStatus?.heatMin as number,
    // Already includes the offset of the eco or comfort mode
    targetTempSet: operationalZone[`${tempType}Set`] as number,
    targetTempMin: operationalZone[`${tempType}Min`] as number,
    targetTempMax: operationalZone[`${tempType}Max`] as number,
    tempType,
  };
}
