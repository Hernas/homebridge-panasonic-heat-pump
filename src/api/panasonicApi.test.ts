import axios from 'axios';
import qs from 'querystring';
import { example1 } from '../utils/examplePanasonicData/example1';
import { PanasonicApi, PanasonicSpecialStatus, PanasonicTargetOperationMode } from './panasonicApi';
import { buildHeaders, parseHiddenInputs } from './panasonicAuth';

jest.mock('axios');

const AUTH = 'https://authglb.digital.panasonic.com';
const ACC = 'https://accsmart.panasonic.com';
const REDIRECT = 'panasonic-iot-cfc://authglb.digital.panasonic.com/android/com.panasonic.ACCsmart/callback';
const TRANSFER = `POST ${ACC}/remote/v1/app/common/transfer`;

type Reply = { status: number; data?: any; headers?: any };

describe('PanasonicApi', () => {
  let now: number;
  let requests: { key: string; config: any }[];
  let overrides: Record<string, (config: any) => Reply | undefined>;
  let status: any;
  let api: PanasonicApi;

  const sent = (key: string) => requests.filter(request => request.key === key).map(({ config }) => config);
  const commands = () => sent(TRANSFER).filter(({ data }) => data.requestMethod === 'POST').map(({ data }) => data.bodyParam);
  const logins = () => sent(`POST ${AUTH}/usernamepassword/login`).length;

  const defaults: Record<string, (config: any) => Reply> = {
    [`GET ${AUTH}/authorize`]: () => ({
      status: 302, headers: { 'location': '/login?state=st4te', 'set-cookie': ['did=1; Path=/', 'auth0=a; Path=/'] },
    }),
    [`GET ${AUTH}/login`]: () => ({ status: 200, headers: { 'set-cookie': ['_csrf=t0ken; Path=/'] } }),
    [`POST ${AUTH}/usernamepassword/login`]: () => ({
      status: 200,
      data: '<form><input type="hidden" name="wctx" value="{&#34;a&#34;:&#34;b&#34;}"><input type="submit" name="x" value="y"></form>',
    }),
    [`POST ${AUTH}/login/callback`]: () => ({ status: 302, headers: { location: '/authorize/resume?state=2' } }),
    [`GET ${AUTH}/authorize/resume`]: () => ({ status: 302, headers: { location: `${REDIRECT}?code=c0de&state=3` } }),
    [`POST ${AUTH}/oauth/token`]: () => ({
      status: 200, data: { access_token: `access${requests.length}`, refresh_token: 'refresh', expires_in: 86400, scope: 'all' },
    }),
    [`POST ${ACC}/auth/v2/login`]: ({ headers }) => headers['x-user-authorization-v2'] === 'Bearer version-check'
      ? { status: 401, data: { code: headers['x-app-version'] === '5.1.0' ? 4100 : 4106 } }
      : { status: 200, data: { clientId: 'client' } },
    [`GET ${ACC}/device/group`]: () => ({
      status: 200,
      data: { groupList: [{ deviceList: [{ deviceType: '1', deviceGuid: 'ac' }] },
        { deviceIdList: [{ deviceType: '2', deviceGuid: 'pump', deviceName: 'House' }] }] },
    }),
    [TRANSFER]: ({ data }) => ({ status: 200, data: data.requestMethod === 'GET' ? { status: JSON.parse(JSON.stringify(status)) } : {} }),
  };

  beforeEach(() => {
    now = Date.parse('2026-01-01T00:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    requests = [];
    overrides = {};
    status = JSON.parse(JSON.stringify(example1));
    (axios as unknown as jest.Mock).mockImplementation(async (config) => {
      const { origin, pathname } = new URL(config.url);
      const key = `${config.method} ${origin}${pathname}`;
      requests.push({ key, config });
      return { headers: {}, ...(await overrides[key]?.(config) ?? defaults[key](config)) };
    });
    (axios.get as jest.Mock).mockImplementation(async (url) => {
      if (url.includes('play.google.com')) {
        throw new Error('offline');
      }
      return { data: { results: [{ version: '9.9.9' }] } };
    });
    api = new PanasonicApi('me@example.com', 'secret');
  });

  afterEach(() => jest.restoreAllMocks());

  it('logs in and finds the heat pump', async () => {
    await expect(api.loadDevice()).resolves.toEqual({
      deviceId: 'pump', deviceName: 'House', isCoolModeEnabled: true, hasWaterTank: true,
    });

    const [login] = sent(`POST ${AUTH}/usernamepassword/login`);
    expect(login.data).toMatchObject({ username: 'me@example.com', password: 'secret', _csrf: 't0ken', state: 'st4te' });
    expect(login.headers.Cookie).toBe('did=1; auth0=a; _csrf=t0ken');
    expect(qs.parse(sent(`POST ${AUTH}/login/callback`)[0].data)).toEqual({ wctx: '{"a":"b"}' });
    expect(sent(`POST ${AUTH}/oauth/token`)[0].data).toMatchObject({ code: 'c0de', grant_type: 'authorization_code' });
    // 9.9.9 from the App Store is rejected, 5.1.0 is accepted
    expect(sent(`GET ${ACC}/device/group`)[0].headers).toMatchObject({ 'x-app-version': '5.1.0', 'x-client-id': 'client' });
  });

  it('logs in once for simultaneous requests', async () => {
    await Promise.all([api.loadDeviceDetails('pump'), api.loadDeviceDetails('pump')]);
    expect(logins()).toBe(1);
  });

  it('renews an expired token without the password', async () => {
    await api.loadDeviceDetails('pump');
    now += 86400 * 1000;
    await api.loadDeviceDetails('pump');
    expect(logins()).toBe(1);
    expect(sent(`POST ${AUTH}/oauth/token`)[1].data).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh' });
  });

  it('uses the password again when the refresh token is rejected', async () => {
    await api.loadDeviceDetails('pump');
    now += 86400 * 1000;
    overrides[`POST ${AUTH}/oauth/token`] = ({ data }) => data.grant_type === 'refresh_token' ? { status: 403 } : undefined;
    await api.loadDeviceDetails('pump');
    expect(logins()).toBe(2);
  });

  it('replaces a rejected token and repeats the request', async () => {
    await api.loadDeviceDetails('pump');
    now += 60 * 1000;
    const rejected = sent(TRANSFER)[0].headers['x-user-authorization-v2'];
    overrides[TRANSFER] = ({ headers }) => headers['x-user-authorization-v2'] === rejected
      ? { status: 401, data: { code: 4100, message: 'Token expires' } } : undefined;
    await expect(api.loadDeviceDetails('pump')).resolves.toEqual(status);
    expect(sent(`POST ${AUTH}/oauth/token`)).toHaveLength(2);
  });

  it('does not repeat a failed login right away', async () => {
    overrides[`POST ${AUTH}/usernamepassword/login`] = () => ({ status: 401 });
    await expect(api.loadDevice()).rejects.toThrow('rejected the email or password');
    await expect(api.loadDevice()).rejects.toThrow('rejected the email or password');
    expect(logins()).toBe(1);
    now += 61 * 1000;
    await expect(api.loadDevice()).rejects.toThrow();
    expect(logins()).toBe(2);
    now += 61 * 1000;
    await expect(api.loadDevice()).rejects.toThrow();
    expect(logins()).toBe(2);
  });

  it('explains multi-factor authentication', async () => {
    overrides[`GET ${AUTH}/authorize/resume`] = () => ({ status: 302, headers: { location: '/mf?state=x' } });
    await expect(api.loadDevice()).rejects.toThrow('multi-factor');
  });

  it('never follows the login to another host', async () => {
    overrides[`GET ${AUTH}/authorize`] = () => ({ status: 302, headers: { location: 'https://example.com/login' } });
    await expect(api.loadDevice()).rejects.toThrow('unexpected host');
    expect(logins()).toBe(0);
  });

  it('stops sending requests while it is blocked', async () => {
    await api.loadDeviceDetails('pump');
    overrides[TRANSFER] = () => ({ status: 403, data: '<html>' });
    await expect(api.loadDeviceDetails('pump')).rejects.toThrow('403');
    const count = requests.length;
    await expect(api.loadDeviceDetails('pump')).rejects.toThrow('waiting until');
    expect(requests).toHaveLength(count);
  });

  it('falls back to the cached status', async () => {
    overrides[TRANSFER] = ({ data }) => data.apiName.endsWith('deviceDirect=1') ? { status: 500 } : undefined;
    await expect(api.loadDeviceDetails('pump')).resolves.toEqual(status);
  });

  it('warns once when the heat pump stops answering, and says when it is back', async () => {
    const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn() };
    api = new PanasonicApi('me@example.com', 'secret', log as any);
    const offline = ({ data }) => data.apiName.endsWith('deviceDirect=1') ? { status: 500 } : undefined;
    const back = () => log.info.mock.calls.filter(([message]) => message === 'The heat pump is answering again').length;

    overrides[TRANSFER] = offline;
    await api.loadDeviceDetails('pump');
    await api.loadDeviceDetails('pump');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain('Could not get the live status');
    expect(back()).toBe(0);

    delete overrides[TRANSFER];
    await api.loadDeviceDetails('pump');
    await api.loadDeviceDetails('pump');
    expect(back()).toBe(1);

    overrides[TRANSFER] = offline;
    await api.loadDeviceDetails('pump');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('explains that new terms have to be accepted', async () => {
    overrides[TRANSFER] = () => ({ status: 200, data: { code: 4103, message: 'agreement' } });
    await expect(api.loadDeviceDetails('pump')).rejects.toThrow('accept them');
  });

  it('keeps the mode while the tank stays on, and turns everything off after that', async () => {
    await Promise.all([
      api.setOperationMode('pump', PanasonicTargetOperationMode.Off),
      api.setTankStatus('pump', false),
      api.setOperationMode('pump', PanasonicTargetOperationMode.Off),
      api.setOperationMode('pump', PanasonicTargetOperationMode.Cooling),
    ]);
    const [heatingOff, tankOff, allOff, cooling] = commands();
    expect(heatingOff).toEqual({
      gwid: 'pump',
      operationMode: PanasonicTargetOperationMode.Heating,
      operationStatus: 1,
      zoneStatus: [
        { zoneId: 1, operationStatus: 0, heatSet: -5, coolSet: -1 },
        { zoneId: 2, operationStatus: 0, heatSet: 0, coolSet: 0 },
      ],
      tankStatus: { operationStatus: 1 },
    });
    expect(tankOff).toEqual({
      gwid: 'pump',
      zoneStatus: [{ zoneId: 1, operationStatus: 0 }, { zoneId: 2, operationStatus: 0 }],
      tankStatus: { operationStatus: 0 },
    });
    expect(allOff).toMatchObject({ operationMode: 0, operationStatus: 0, tankStatus: { operationStatus: 0 } });
    expect(cooling).toMatchObject({ operationMode: 3, operationStatus: 1, zoneStatus: [{ operationStatus: 1 }, { operationStatus: 0 }] });
  });

  it('sets temperatures', async () => {
    await api.setTargetTemp('pump', 18);
    await api.setTankTargetHeat('pump', 48);
    expect(commands()).toEqual([
      { gwid: 'pump', zoneStatus: [{ zoneId: 1, heatSet: -2 }] },
      { gwid: 'pump', tankStatus: { heatSet: 48 } },
    ]);
  });

  it('does not undo changes made elsewhere', async () => {
    await api.loadDeviceDetails('pump');
    status.tankStatus.operationStatus = 0;
    status.zoneStatus[0].heatSet = 3;
    now += 30 * 1000;
    await api.setOperationMode('pump', PanasonicTargetOperationMode.Heating);
    expect(commands()[0]).toMatchObject({ tankStatus: { operationStatus: 0 }, zoneStatus: [{ heatSet: 3 }, {}] });
  });

  it('does not let a slow refresh overwrite a command', async () => {
    await api.loadDeviceDetails('pump');
    const before = JSON.parse(JSON.stringify(status));
    let answer: (reply: Reply) => void = () => undefined;
    overrides[TRANSFER] = () => new Promise<Reply>(resolve => answer = resolve) as never;
    const refresh = api.loadDeviceDetails('pump');
    await new Promise(setImmediate);
    delete overrides[TRANSFER];
    await api.setTankStatus('pump', false);
    answer({ status: 200, data: { status: before } });
    await expect(refresh).resolves.toMatchObject({ tankStatus: { operationStatus: 0 } });
    await api.setOperationMode('pump', PanasonicTargetOperationMode.Off);
    expect(commands()[1]).toMatchObject({ operationStatus: 0, tankStatus: { operationStatus: 0 } });
  });

  it('does not trust the heat pump right after a command', async () => {
    await api.setTankStatus('pump', false);
    await expect(api.loadDeviceDetails('pump')).resolves.toMatchObject({ tankStatus: { operationStatus: 0 } });
    now += 11 * 1000;
    await expect(api.loadDeviceDetails('pump')).resolves.toMatchObject({ tankStatus: { operationStatus: 1 } });
  });

  it('uses the setpoint of the mode selected just before', async () => {
    Object.assign(status.zoneStatus[0], { heatMin: -5, heatMax: 5, coolSet: 20, coolMin: 5, coolMax: 30 });
    await Promise.all([
      api.setOperationMode('pump', PanasonicTargetOperationMode.Cooling),
      api.setTargetTemp('pump', 22),
    ]);
    expect(commands()[1]).toEqual({ gwid: 'pump', zoneStatus: [{ zoneId: 1, coolSet: 22 }] });
  });

  it('returns to the original setpoint after a preset hit the limit', async () => {
    status.zoneStatus = [{ zoneId: 1, operationStatus: 1, temperatureNow: 21, heatSet: 3, heatMin: -5, heatMax: 5,
      ecoHeat: -5, comfortHeat: 5 }];
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.Comfort);
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.Eco);
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.None);
    expect(commands().map(({ zoneStatus }) => zoneStatus[0].heatSet)).toEqual([5, -2, 3]);
    // A setpoint changed while the preset is on counts
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.Comfort);
    await api.setTargetTemp('pump', 24);
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.None);
    expect(commands().slice(-1)[0].zoneStatus[0].heatSet).toBe(-1);
  });

  it('is not blocked when another request already replaced the token', async () => {
    await api.loadDeviceDetails('pump');
    now += 60 * 1000;
    const rejected = sent(TRANSFER)[0].headers['x-user-authorization-v2'];
    let rejectSecond: (reply: Reply) => void = () => undefined;
    let count = 0;
    overrides[TRANSFER] = ({ headers }) => {
      if (headers['x-user-authorization-v2'] !== rejected) {
        return undefined;
      }
      return ++count === 1 ? { status: 403 } : new Promise<Reply>(resolve => rejectSecond = resolve) as never;
    };
    const first = api.loadDeviceDetails('pump');
    const second = api.loadDeviceDetails('pump');
    await first;
    expect(count).toBe(2);
    rejectSecond({ status: 403 });
    await expect(second).resolves.toEqual(status);
  });

  it('recovers soon after a network outage', async () => {
    overrides[`GET ${AUTH}/authorize`] = () => {
      throw new Error('ENOTFOUND');
    };
    for (let i = 0; i < 6; i++) {
      await expect(api.loadDevice()).rejects.toThrow('Could not reach Panasonic: ENOTFOUND');
      now += 31 * 1000;
    }
    overrides = {};
    await expect(api.loadDevice()).resolves.toMatchObject({ deviceId: 'pump' });
  });

  it('retries when a new token is not accepted yet', async () => {
    jest.spyOn(global, 'setTimeout').mockImplementation((callback => setImmediate(callback)) as never);
    let rejections = 2;
    overrides[`POST ${ACC}/auth/v2/login`] = ({ headers }) =>
      headers['x-user-authorization-v2'] !== 'Bearer version-check' && rejections-- > 0
        ? { status: 401, data: { code: 4100, message: 'Token expires' } } : undefined;
    await expect(api.loadDevice()).resolves.toMatchObject({ deviceId: 'pump' });
    expect(logins()).toBe(1);
  });

  it('moves the setpoints along with the preset', async () => {
    status.zoneStatus = [{ zoneId: 1, operationStatus: 1, temperatureNow: 21, heatSet: 22, heatMin: 10, heatMax: 30,
      ecoHeat: -3, comfortHeat: 2 }];
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.Eco);
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.Eco);
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.Comfort);
    await api.setSpecialStatus('pump', PanasonicSpecialStatus.None);
    const sentPresets = commands().map(({ specialStatus, zoneStatus }) => [specialStatus, zoneStatus[0].heatSet]);
    expect(sentPresets).toEqual([[1, 19], [2, 24], [0, 22]]);
  });

  it('reports a failed command and carries on', async () => {
    await api.loadDeviceDetails('pump');
    overrides[TRANSFER] = () => ({ status: 200, data: { message: [{ errorCode: '5', errorMessage: 'nope' }] } });
    await expect(api.setTankTargetHeat('pump', 48)).rejects.toThrow('nope');
    overrides = {};
    await api.setTankTargetHeat('pump', 49);
    expect(commands()).toHaveLength(2);
  });
});

describe('panasonicAuth helpers', () => {
  it('parses hidden inputs', () => {
    const html = '<INPUT value=\'a>b\' type="hidden" name="x"/><input type="hidden" name="y" value="">';
    expect(parseHiddenInputs(html)).toEqual({ x: 'a>b', y: '' });
  });

  it('builds the api key', () => {
    // Reference value calculated with aioaquarea-ng
    expect(buildHeaders('token', '5.1.0', undefined, new Date(2026, 0, 2, 3, 4, 5))['x-cfc-api-key']).toBe('7f7770494cfc0e83588e748b24481cb9673ef6748412ca7ad6d7085dab82c4fa3d9');
  });
});
