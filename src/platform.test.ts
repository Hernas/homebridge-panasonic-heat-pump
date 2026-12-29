import { Characteristic, Service } from 'hap-nodejs';
import { PanasonicHeatPumpHomebridgePlatform } from './platform';

describe('refresh time', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [5, 60, true],
    [59, 60, true],
    [60, 60, false],
    [300, 300, false],
    [undefined, 60, false],
    ['5', 60, true],
    ['invalid', 60, false],
  ])('%p is used as %p seconds', async (refreshTime, expected, warns) => {
    const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const api = { hap: { Service, Characteristic, uuid: { generate: (id: string) => id } }, on: jest.fn() };
    const platform = new PanasonicHeatPumpHomebridgePlatform(
      log as never, { platform: 'test', email: 'me@example.com', password: 'secret', refreshTime }, api as never);
    jest.spyOn(platform.panasonicApi!, 'loadDeviceDetails').mockRejectedValue(new Error('offline'));
    const timer = jest.spyOn(global, 'setTimeout').mockReturnValue(0 as never);

    await platform.updateReadings('pump');

    expect(timer).toHaveBeenCalledTimes(1);
    expect(timer).toHaveBeenCalledWith(expect.any(Function), expected * 1000);
    expect(log.warn).toHaveBeenCalledTimes(warns ? 1 : 0);
  });
});
