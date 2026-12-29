import axios from 'axios';
import { Logger } from 'homebridge';
import {
  DeviceStatus, hasWaterTank, isCoolModeEnabled, isDeviceActive, PanasonicSpecialStatus, PanasonicTargetOperationMode, ZoneStatus,
} from './deviceStatus';
import { PanasonicError, RequestBlockedError, TokenRejectedError } from './errors';
import { AGREEMENT_MESSAGE, BASE_PATH_ACC, PanasonicAuth, REQUEST_TIMEOUT } from './panasonicAuth';

export { PanasonicSpecialStatus, PanasonicTargetOperationMode };

const DEVICE_TYPE_HEAT_PUMP = '2';
// HomeKit shows a single zone, commands go to this one
const ZONE_ID = 1;

// Panasonic can reject a token it has only just issued, for a few seconds
const FRESH_TOKEN_MAX_AGE = 30 * 1000;
const FRESH_TOKEN_RETRY_DELAYS = [1000, 2000, 4000, 8000];

const BLOCK_BACKOFF_INITIAL = 60 * 1000;
const BLOCK_BACKOFF_MAX = 30 * 60 * 1000;

export async function wait(time: number) {
  return new Promise(resolve => setTimeout(resolve, time));
}

/** Panasonic also reports failures with status 200, so the body has to be checked as well. */
function checkResponse(status: number, data: any) {
  const messages: any[] = Array.isArray(data?.message) ? data.message : [data?.message];
  const text = messages
    .map(message => typeof message === 'string' ? message : message?.errorMessage)
    .filter(message => !!message)
    .join(', ');
  if (/Token expires|Missing Authentication Token/i.test(text)) {
    throw new TokenRejectedError(text, 401);
  }
  if (String(data?.code) === '4103') {
    throw new PanasonicError(AGREEMENT_MESSAGE);
  }
  if (status === 401 || status === 403) {
    throw new TokenRejectedError(`Request rejected with status ${status}`, status);
  }
  if (status === 429) {
    throw new RequestBlockedError('Too many requests (status 429)');
  }
  if (status < 200 || status >= 300 || text || data?.errorCode > 0) {
    const code = data?.code ?? data?.errorCode;
    throw new PanasonicError(`Request failed with status ${status}${code ? `, code ${code}` : ''}${text ? `: ${text}` : ''}`);
  }
}

function shift(value: ZoneStatus['heatSet'], offset: ZoneStatus['heatSet'], min: ZoneStatus['heatSet'], max: ZoneStatus['heatSet']) {
  if (typeof value !== 'number' || typeof offset !== 'number') {
    return value;
  }
  return Math.max(min ?? -Infinity, Math.min(max ?? Infinity, value + offset));
}

function negate(value: ZoneStatus['heatSet']) {
  return typeof value === 'number' ? -value : value;
}

/** The setpoints include the offset of the active preset: take out the old one, then add the new one. */
function applyPreset(zone: ZoneStatus, from: PanasonicSpecialStatus, to: PanasonicSpecialStatus) {
  const offsets = (preset: PanasonicSpecialStatus) => {
    switch (preset) {
      case PanasonicSpecialStatus.Eco:
        return { heat: zone.ecoHeat, cool: zone.ecoCool };
      case PanasonicSpecialStatus.Comfort:
        return { heat: zone.comfortHeat, cool: zone.comfortCool };
      default:
        return { heat: undefined, cool: undefined };
    }
  };
  const base = {
    heat: shift(zone.heatSet, negate(offsets(from).heat), zone.heatMin, zone.heatMax),
    cool: shift(zone.coolSet, negate(offsets(from).cool), zone.coolMin, zone.coolMax),
  };
  return {
    heatSet: shift(base.heat, offsets(to).heat, zone.heatMin, zone.heatMax),
    coolSet: shift(base.cool, offsets(to).cool, zone.coolMin, zone.coolMax),
  };
}

function setpoints({ heatSet, coolSet }: Pick<ZoneStatus, 'heatSet' | 'coolSet'>) {
  return {
    ...(typeof heatSet === 'number' ? { heatSet } : {}),
    ...(typeof coolSet === 'number' ? { coolSet } : {}),
  };
}

export class PanasonicApi {
  private readonly auth: PanasonicAuth;
  private readonly statuses: Record<string, DeviceStatus> = {};
  private commands: Promise<unknown> = Promise.resolve();
  private readonly notAnswering = new Set<string>();
  private blocks = 0;
  private blockedUntil = 0;

  constructor(username: string, password: string, private readonly log?: Logger) {
    this.auth = new PanasonicAuth(username, password, log);
  }

  async loadDevice() {
    const groups = await this.request('GET', '/device/group');
    const device = (groups?.groupList ?? [])
      .reduce((all, group) => all.concat(group.deviceList?.length ? group.deviceList : group.deviceIdList ?? []), [])
      .find(candidate => String(candidate?.deviceType) === DEVICE_TYPE_HEAT_PUMP);
    if (!device) {
      throw new PanasonicError('No Aquarea heat pump found in this Panasonic account');
    }
    const status = await this.loadDeviceDetails(device.deviceGuid);
    return {
      deviceId: device.deviceGuid as string,
      deviceName: (device.deviceName ?? 'Heat Pump') as string,
      isCoolModeEnabled: isCoolModeEnabled(status),
      hasWaterTank: hasWaterTank(status),
    };
  }

  async loadDeviceDetails(deviceId: string): Promise<DeviceStatus> {
    let data;
    try {
      data = await this.loadStatus(deviceId, true);
      if (this.notAnswering.delete(deviceId)) {
        this.log?.info('The heat pump is answering again');
      }
    } catch (e) {
      // Without an answer from the heat pump itself, use what the cloud knows. That is no help if we are not let in.
      if (!(e instanceof PanasonicError) || e instanceof TokenRejectedError || e instanceof RequestBlockedError
        || e.message === AGREEMENT_MESSAGE) {
        throw e;
      }
      data = await this.loadStatus(deviceId, false);
      const message = `Could not get the live status from the heat pump, using the last one Panasonic has: ${e}`;
      if (this.notAnswering.has(deviceId)) {
        this.log?.debug(message);
      } else {
        // Only once, not on every refresh
        this.notAnswering.add(deviceId);
        this.log?.warn(message);
      }
    }
    this.statuses[deviceId] = data;
    return data;
  }

  private async loadStatus(deviceId: string, live: boolean): Promise<DeviceStatus> {
    const data = await this.request('POST', '/remote/v1/app/common/transfer', {
      apiName: `/remote/v1/api/devices?gwid=${deviceId}&deviceDirect=${live ? 1 : 0}`,
      requestMethod: 'GET',
    });
    if (!data?.status?.zoneStatus?.length) {
      throw new PanasonicError('Device status is missing in the response');
    }
    return data.status;
  }

  async setSpecialStatus(deviceId: string, specialStatus: PanasonicSpecialStatus) {
    await this.command(deviceId, status => {
      const current = status.specialStatus ?? PanasonicSpecialStatus.None;
      if (current === specialStatus) {
        return undefined;
      }
      return {
        specialStatus,
        zoneStatus: status.zoneStatus.map(zone => ({
          zoneId: zone.zoneId,
          ...setpoints(applyPreset(zone, current, specialStatus)),
        })),
      };
    });
  }

  async setTankTargetHeat(deviceId: string, temperature: number) {
    await this.command(deviceId, () => ({ tankStatus: { heatSet: temperature } }));
  }

  async setZoneTemp(deviceId: string, temperature: number, type: 'cool' | 'heat') {
    await this.command(deviceId, () => ({ zoneStatus: [{ zoneId: ZONE_ID, [`${type}Set`]: temperature }] }));
  }

  async setOperationMode(deviceId: string, mode: PanasonicTargetOperationMode) {
    await this.command(deviceId, status => {
      const zoneStatus = status.zoneStatus.map(zone => ({
        zoneId: zone.zoneId,
        operationStatus: zone.zoneId === ZONE_ID ? Number(mode !== PanasonicTargetOperationMode.Off) : zone.operationStatus,
        ...setpoints(zone),
      }));
      const tankStatus = { operationStatus: status.tankStatus?.operationStatus ?? 0 };
      const isActive = tankStatus.operationStatus === 1 || zoneStatus.some(zone => zone.operationStatus === 1);
      return {
        // The mode is device-wide: while something else stays on, keep the current one instead of sending "off"
        operationMode: mode === PanasonicTargetOperationMode.Off && isActive ? this.currentMode(status) : mode,
        operationStatus: isActive ? 1 : 0,
        zoneStatus,
        tankStatus,
      };
    });
  }

  async setTankStatus(deviceId: string, isOn: boolean) {
    await this.command(deviceId, status => ({
      zoneStatus: status.zoneStatus.map(({ zoneId, operationStatus }) => ({ zoneId, operationStatus })),
      tankStatus: { operationStatus: isOn ? 1 : 0 },
    }));
  }

  private currentMode({ operationMode }: DeviceStatus) {
    switch (operationMode) {
      case 1:
        return PanasonicTargetOperationMode.Heating;
      case 2:
        return PanasonicTargetOperationMode.Cooling;
      case 3:
      case 4:
        return PanasonicTargetOperationMode.Auto;
      default:
        return PanasonicTargetOperationMode.Off;
    }
  }

  /**
   * Commands contain the state of the other zones and the tank, so they run one at a time, each based on the state the
   * previous one left behind.
   */
  private command(deviceId: string, build: (status: DeviceStatus) => Record<string, any> | undefined): Promise<void> {
    const run = async () => {
      const body = build(this.statuses[deviceId] ?? await this.loadDeviceDetails(deviceId));
      if (!body) {
        return;
      }
      await this.request('POST', '/remote/v1/app/common/transfer', {
        apiName: '/remote/v1/api/devices',
        requestMethod: 'POST',
        bodyParam: { gwid: deviceId, ...body },
      });
      this.remember(deviceId, body);
    };
    const result = this.commands.then(run);
    this.commands = result.catch(() => undefined);
    return result;
  }

  private remember(deviceId: string, body: Record<string, any>) {
    const status = this.statuses[deviceId];
    const updated: DeviceStatus = {
      ...status,
      zoneStatus: status.zoneStatus.map(zone => ({
        ...zone,
        ...body.zoneStatus?.find(({ zoneId }) => zoneId === zone.zoneId),
      })),
      tankStatus: status.tankStatus ? { ...status.tankStatus, ...body.tankStatus } : status.tankStatus,
      specialStatus: body.specialStatus ?? status.specialStatus,
    };
    const mode = {
      [PanasonicTargetOperationMode.Heating]: 1,
      [PanasonicTargetOperationMode.Cooling]: 2,
      [PanasonicTargetOperationMode.Auto]: 3,
    }[body.operationMode];
    if (mode !== undefined && body.operationMode !== this.currentMode(status)) {
      updated.operationMode = mode;
    }
    if (typeof status.operationStatus === 'number') {
      updated.operationStatus = isDeviceActive({ ...updated, operationStatus: undefined }) ? 1 : 0;
    }
    this.statuses[deviceId] = updated;
  }

  /** Send a request, dealing with an expired token and with Panasonic blocking us. */
  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
    const delays = [...FRESH_TOKEN_RETRY_DELAYS];
    let loggedInAgain = false;
    for (;;) {
      if (Date.now() < this.blockedUntil) {
        throw new RequestBlockedError(
          `Panasonic refused the last request, waiting until ${new Date(this.blockedUntil).toLocaleTimeString()}`);
      }
      const headers = await this.auth.getHeaders();
      const token = this.auth.token;
      try {
        const response = await axios({
          method,
          url: `${BASE_PATH_ACC}${path}`,
          headers,
          data: body,
          timeout: REQUEST_TIMEOUT,
          validateStatus: () => true,
        });
        checkResponse(response.status, response.data);
        this.blocks = 0;
        return response.data;
      } catch (e) {
        if (e instanceof RequestBlockedError) {
          this.block();
          throw e;
        }
        if (!(e instanceof TokenRejectedError)) {
          // axios errors carry the request including the token, so only pass on the message
          throw e instanceof PanasonicError ? e : new PanasonicError((e as Error).message);
        }
        if (this.auth.tokenAge < FRESH_TOKEN_MAX_AGE) {
          const delay = e.httpStatus === 403 ? undefined : delays.shift();
          if (delay === undefined) {
            // A new token does not help, neither does another login
            this.block();
            throw e;
          }
          await wait(delay);
          continue;
        }
        if (loggedInAgain) {
          this.block();
          throw e;
        }
        loggedInAgain = true;
        this.auth.invalidate(token);
      }
    }
  }

  private block() {
    const backoff = Math.min(BLOCK_BACKOFF_INITIAL * 2 ** this.blocks, BLOCK_BACKOFF_MAX);
    this.blocks++;
    this.blockedUntil = Date.now() + backoff;
    this.log?.warn(`Panasonic refused the request, not trying again for ${Math.round(backoff / 60000)} minute(s)`);
  }
}
