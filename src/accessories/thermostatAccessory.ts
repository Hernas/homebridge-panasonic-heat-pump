import { Service, PlatformAccessory } from 'homebridge';
import { PanasonicApi, PanasonicSpecialStatus, PanasonicTargetOperationMode } from '../api/panasonicApi';

import { getTemperatureDelta } from '../api/deviceStatus';
import { PanasonicHeatPumpHomebridgePlatform } from '../platform';
import { DeviceContext, DeviceDetails } from '../types';
import { parsePanasonicDetails } from '../utils/parsePanasonicDetails';
import { Accessory } from './accessory';

export class ThermostatAccessory extends Accessory<DeviceContext> {
  private service: Service;
  private tankService: Service | undefined;
  private ecoModeService: Service | undefined;
  private comfortModeService: Service | undefined;
  private readonly isCoolModeEnabled: boolean;
  private readonly hasWaterTank: boolean;
  private pendingCommands = 0;

  constructor(
    platform: PanasonicHeatPumpHomebridgePlatform,
    accessory: PlatformAccessory<DeviceContext>,
    panasonicApi: PanasonicApi,
  ) {
    super(platform, accessory, panasonicApi);
    this.isCoolModeEnabled = this.accessory.context.device.isCoolModeEnabled;
    this.hasWaterTank = this.accessory.context.device.hasWaterTank;
    // set accessory information
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Panasonic')
      .setCharacteristic(this.platform.Characteristic.Model, 'Aquarea')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.accessory.UUID);

    // FLOOR
    this.service = this.accessory.getService('Floor Heating')
      || this.accessory.addService(this.platform.Service.Thermostat, 'Floor Heating', 'floorheating');

    this.service.setCharacteristic(this.platform.Characteristic.Name, 'Floor Heating');
    this.service.getCharacteristic(this.platform.Characteristic.CurrentTemperature).setProps({
      minValue: 0,
      maxValue: 100,
      minStep: 1,
    });
    this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
      .onSet(this.onTargetHeatingCollingStateSet.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature)
      .onSet(this.onTargetTemperatureSet.bind(this));


    this.setupTankService();

    // Remove old existing temp sensor
    const existingTempSensor = this.accessory.getService('Outdoor');
    if(existingTempSensor) {
      this.accessory.removeService(existingTempSensor);
    }

    // Eco Mode
    if (this.platform.config.enableEcoModeSwitch) {
      this.ecoModeService = this.accessory.getService('Eco Mode') ||
        this.accessory.addService(this.platform.Service.Switch, 'Eco Mode', 'eco-mode');
      this.ecoModeService.getCharacteristic(this.platform.Characteristic.On).onSet(this.onEcoModeSet.bind(this));
    } else {
      const existingEcoMode = this.accessory.getService('Eco Mode');
      if (existingEcoMode) {
        this.accessory.removeService(existingEcoMode);
      }
    }


    // Comfort Mode
    if (this.platform.config.enableComfortModeSwitch) {
      this.comfortModeService = this.accessory.getService('Comfort Mode') ||
        this.accessory.addService(this.platform.Service.Switch, 'Comfort Mode', 'comfort-mode');
      this.comfortModeService.getCharacteristic(this.platform.Characteristic.On).onSet(this.onComfortModeSet.bind(this));
    } else {
      const existingComfortMode = this.accessory.getService('Comfort Mode');
      if (existingComfortMode) {
        this.accessory.removeService(existingComfortMode);
      }
    }

  }

  /**
   * Send a command without waiting for it: HomeKit gives up on a request after a few seconds, which is less than
   * Panasonic can take. When the last command is done, show the state it left behind. That also resets what HomeKit
   * shows if a command failed.
   */
  private send(description: string, command: (deviceId: string) => Promise<void>) {
    const deviceId = this.accessory.context.device.uniqueId;
    const run = async () => {
      this.pendingCommands++;
      try {
        await command(deviceId);
      } catch (e) {
        this.platform.log.error(`Could not set ${description}[${deviceId}]: ${e}`);
      } finally {
        this.pendingCommands--;
      }
      const status = this.panasonicApi.getStatus(deviceId);
      if (this.pendingCommands === 0 && status) {
        this.onUpdateDetails(parsePanasonicDetails(status, this.platform.Characteristic));
      }
    };
    run().catch(e => this.platform.log.error(`Could not show the new state[${deviceId}]: ${e}`));
  }

  private setSpecialStatus(specialStatus: PanasonicSpecialStatus) {
    this.send(`special status ${PanasonicSpecialStatus[specialStatus]}`,
      deviceId => this.panasonicApi.setSpecialStatus(deviceId, specialStatus));
  }

  async onComfortModeSet(value) {
    this.setSpecialStatus(value ? PanasonicSpecialStatus.Comfort : PanasonicSpecialStatus.None);
    if (value) {
      this.ecoModeService?.getCharacteristic(this.platform.Characteristic.On).updateValue(false);
    }
  }

  async onEcoModeSet(value) {
    this.setSpecialStatus(value ? PanasonicSpecialStatus.Eco : PanasonicSpecialStatus.None);
    if (value) {
      this.comfortModeService?.getCharacteristic(this.platform.Characteristic.On).updateValue(false);
    }
  }

  async onTargetTemperatureSet(temp: unknown) {
    const temperature = parseInt(temp as string);
    this.send(`target temperature ${temperature}`, deviceId => this.panasonicApi.setTargetTemp(deviceId, temperature));
  }

  async onTargetHeatingCollingStateSet(state: unknown) {
    let operationMode = (() => {
      switch (state) {
        case this.platform.Characteristic.TargetHeatingCoolingState.COOL:
          return PanasonicTargetOperationMode.Cooling;
        case this.platform.Characteristic.TargetHeatingCoolingState.HEAT:
          return PanasonicTargetOperationMode.Heating;
        case this.platform.Characteristic.TargetHeatingCoolingState.AUTO:
          return PanasonicTargetOperationMode.Auto;
        default:
        case this.platform.Characteristic.TargetHeatingCoolingState.OFF:
          return PanasonicTargetOperationMode.Off;
      }
    })();

    // In case of having water tank, we have to control only specific ZONE and operationMode
    if (!this.isCoolModeEnabled && (operationMode === PanasonicTargetOperationMode.Cooling)) {
      operationMode = PanasonicTargetOperationMode.Off;
      this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
        .updateValue(this.platform.Characteristic.TargetHeatingCoolingState.OFF);
    }
    if (!this.isCoolModeEnabled && (operationMode === PanasonicTargetOperationMode.Auto)) {
      operationMode = PanasonicTargetOperationMode.Heating;
      this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
        .updateValue(this.platform.Characteristic.TargetHeatingCoolingState.HEAT);
    }
    this.send(`operation mode ${PanasonicTargetOperationMode[operationMode]}`,
      deviceId => this.panasonicApi.setOperationMode(deviceId, operationMode));
  }

  private setTankStatus(isOn: boolean) {
    this.send(`water tank ${isOn ? 'on' : 'off'}`, deviceId => this.panasonicApi.setTankStatus(deviceId, isOn));
  }

  async onUpdateDetails(readings: DeviceDetails) {
    super.onUpdateDetails(readings);
    const {
      temperatureNow, tankTemperatureNow, tankTemperatureSet, tankHeatingCoolingState, isActive, ecoModeIsActive,
      comfortModeIsActive, tankTemperatureMax, tankTemperatureMin, tankTargetHeatingCoolingState, heatingCoolingState,
      targetHeatingCoolingState,
    } = readings;
    this.service.getCharacteristic(this.platform.Characteristic.CurrentTemperature).updateValue(temperatureNow);
    this.service.getCharacteristic(this.platform.Characteristic.Active).updateValue(isActive);
    this.service.getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState).updateValue(heatingCoolingState);
    this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState).updateValue(targetHeatingCoolingState);

    const currentTemp = this.updateTargetTemperaturePropsAndReturnCurrentTemp(readings);
    this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature).updateValue(currentTemp);

    if (this.tankService) {
      this.tankService.getCharacteristic(this.platform.Characteristic.TargetTemperature).setProps({
        minValue: tankTemperatureMin,
        maxValue: tankTemperatureMax,
        minStep: 1,
      }).updateValue(tankTemperatureSet);
      this.tankService.getCharacteristic(this.platform.Characteristic.CurrentTemperature).updateValue(tankTemperatureNow);
      this.tankService.getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState).updateValue(tankHeatingCoolingState);
      this.tankService.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
        .updateValue(tankTargetHeatingCoolingState);
    }

    this.ecoModeService?.getCharacteristic(this.platform.Characteristic.On).updateValue(ecoModeIsActive);
    this.comfortModeService?.getCharacteristic(this.platform.Characteristic.On).updateValue(comfortModeIsActive);
  }

  private updateTargetTemperaturePropsAndReturnCurrentTemp({ targetTempMin, targetTempMax, targetTempSet, temperatureNow }: DeviceDetails) {
    if(targetTempMin === undefined || targetTempMax === undefined || targetTempSet === undefined) {
      this.platform.log.error(
        `updateTargetTemperaturePropsAndReturnCurrentTemp got wrong readings:  
        ${JSON.stringify({ targetTempMin, targetTempMax, targetTempSet, temperatureNow })}
        `);
      return 100; // fake big value to indicate the issue in homekit
    }

    const temperatureDelta = getTemperatureDelta(targetTempMin);
    const tempMin = targetTempMin + temperatureDelta;
    const tempMax = targetTempMax + temperatureDelta;
    const tempCurrent = targetTempSet + temperatureDelta;
    this.platform.log.debug(`Updating TargetTemperature of Floor Heater: ${JSON.stringify({
      minValue: tempMin,
      maxValue: tempMax,
      minStep: 1,
    })}`);
    this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature).setProps({
      minValue: tempMin,
      maxValue: tempMax,
      minStep: 1,
    });
    return tempCurrent;
  }


  private setupTankService() {
    if (this.tankService !== undefined) {
      return;
    }
    if (!this.hasWaterTank) {
      const existingTankService = this.accessory.getService('Water');
      if (existingTankService) {
        this.accessory.removeService(existingTankService);
        this.tankService = undefined;
      }
      return;
    }
    // Water
    this.tankService = this.accessory.getService('Water')
      || this.accessory.addService(this.platform.Service.Thermostat, 'Water', 'water');
    this.tankService.setCharacteristic(this.platform.Characteristic.Name, 'Water');
    this.tankService.getCharacteristic(this.platform.Characteristic.TargetTemperature).onSet(async (temp: unknown) => {
      this.send(`tank temperature ${temp}`, deviceId => this.panasonicApi.setTankTargetHeat(deviceId, temp as number));
    });
    // The tank can only be on or off
    this.tankService.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState).setProps({
      validValues: [
        this.platform.Characteristic.TargetHeatingCoolingState.OFF,
        this.platform.Characteristic.TargetHeatingCoolingState.HEAT,
      ],
    }).onSet(async (state: unknown) => {
      if (!this.tankService) {
        return;
      }
      if (state === this.platform.Characteristic.TargetHeatingCoolingState.OFF ||
        state === this.platform.Characteristic.TargetHeatingCoolingState.COOL) {
        // turn off water heating
        this.tankService.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
          .updateValue(this.platform.Characteristic.TargetHeatingCoolingState.OFF);
        this.setTankStatus(false);
        return;
      }
      // turn on water heating
      this.tankService.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
        .updateValue(this.platform.Characteristic.TargetHeatingCoolingState.HEAT);
      this.setTankStatus(true);
    });
    this.tankService.getCharacteristic(this.platform.Characteristic.CurrentTemperature).setProps({
      minValue: 0,
      maxValue: 100,
      minStep: 1,
    });
  }
}
