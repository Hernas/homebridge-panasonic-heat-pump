import { Accessory, Characteristic, Service, uuid } from 'hap-nodejs';
import { example1 } from '../utils/examplePanasonicData/example1';
import { parsePanasonicDetails } from '../utils/parsePanasonicDetails';
import { ThermostatAccessory } from './thermostatAccessory';

const { TargetHeatingCoolingState, TargetTemperature } = Characteristic;

describe('ThermostatAccessory', () => {
  const setup = (zone = {}) => {
    const api = { setZoneTemp: jest.fn(), setTankStatus: jest.fn() };
    const log = { debug: jest.fn(), error: jest.fn() };
    const accessory: any = new Accessory('House', uuid.generate('pump'));
    accessory.context = { device: { uniqueId: 'pump', isCoolModeEnabled: true, hasWaterTank: true } };
    const thermostat = new ThermostatAccessory({ Service, Characteristic, log, config: {} } as any, accessory, api as any);
    const status = { ...example1, zoneStatus: [{ ...example1.zoneStatus[0], ...zone }] };
    thermostat.onUpdateDetails(parsePanasonicDetails(status, Characteristic as any));
    const get = (service: string, type: any) => accessory.getService(service).getCharacteristic(type);
    return { api, log, get };
  };

  it('shows a heating curve offset around 20 degrees', async () => {
    const { api, get } = setup({ heatSet: 0 });
    const target = get('Floor Heating', TargetTemperature);
    expect(target.props).toMatchObject({ minValue: 15, maxValue: 25 });
    expect(target.value).toBe(20);
    await target.handleSetRequest(21);
    await target.handleSetRequest(15);
    expect(api.setZoneTemp.mock.calls).toEqual([['pump', 1, 'heat'], ['pump', -5, 'heat']]);
  });

  it('leaves real temperatures alone', async () => {
    const { api, get } = setup({ heatSet: 22, heatMin: 10, heatMax: 30 });
    const target = get('Floor Heating', TargetTemperature);
    expect(target.props).toMatchObject({ minValue: 10, maxValue: 30 });
    expect(target.value).toBe(22);
    await target.handleSetRequest(23);
    expect(api.setZoneTemp).toHaveBeenCalledWith('pump', 23, 'heat');
  });

  it('offers only off and heat for the tank', async () => {
    const { api, get } = setup();
    const mode = get('Water', TargetHeatingCoolingState);
    expect(mode.props.validValues).toEqual([TargetHeatingCoolingState.OFF, TargetHeatingCoolingState.HEAT]);
    expect(mode.value).toBe(TargetHeatingCoolingState.HEAT);
    await mode.handleSetRequest(TargetHeatingCoolingState.OFF);
    await mode.handleSetRequest(TargetHeatingCoolingState.HEAT);
    expect(api.setTankStatus.mock.calls).toEqual([['pump', false], ['pump', true]]);
    // The floor heating keeps all modes
    expect(get('Floor Heating', TargetHeatingCoolingState).props.validValues).toEqual([0, 1, 2, 3]);
  });
});
