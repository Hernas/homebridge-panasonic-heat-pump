export enum PanasonicSpecialStatus {
  None = 0,
  Eco = 1,
  Comfort = 2
}

/** Values used to change the mode. The status reports it differently, see `operationMode` below. */
export enum PanasonicTargetOperationMode {
  Off = 0,
  Heating = 2,
  Cooling = 3,
  Auto = 8
}

type MaybeNumber = number | null | undefined;

export interface ZoneStatus {
  zoneId: number;
  operationStatus: number;
  temperatureNow?: number | null;
  heatSet?: MaybeNumber;
  heatMin?: MaybeNumber;
  heatMax?: MaybeNumber;
  coolSet?: MaybeNumber;
  coolMin?: MaybeNumber;
  coolMax?: MaybeNumber;
  // Offsets that are already part of heatSet/coolSet while the preset is active
  ecoHeat?: MaybeNumber;
  ecoCool?: MaybeNumber;
  comfortHeat?: MaybeNumber;
  comfortCool?: MaybeNumber;
}

export interface TankStatus {
  operationStatus: number;
  temperatureNow?: number | null;
  heatSet: number;
  heatMin: number;
  heatMax: number;
}

/** The `status` object of `/remote/v1/api/devices` (only what the plugin uses). */
export interface DeviceStatus {
  /** 1 heat, 2 cool, 3 auto (heating), 4 auto (cooling). Keeps the last mode while everything is off. */
  operationMode: number;
  /** Usually absent: use `isDeviceActive`. */
  operationStatus?: number | null;
  /** 0 idle, 1 zones, 2 tank */
  direction: number;
  outdoorNow: number;
  specialStatus?: PanasonicSpecialStatus | null;
  coolMode?: number | null;
  tank?: number | null;
  tankStatus?: TankStatus | null;
  zoneStatus: ZoneStatus[];
}

// Shown in HomeKit for a heating curve offset of 0
const CURVE_OFFSET_CENTER = 20;

/**
 * With a heating curve the target is an offset (-5 to +5) instead of a temperature. HomeKit does not support negative
 * values, so show it around a typical room temperature: 20 is no offset, 21 is +1.
 */
export function getTemperatureDelta(targetTempMin: MaybeNumber): number {
  return typeof targetTempMin === 'number' && targetTempMin < 0 ? CURVE_OFFSET_CENTER : 0;
}

/** The zone whose temperatures are shown in HomeKit. */
export function getDisplayedZone(status: DeviceStatus): ZoneStatus {
  return status.zoneStatus.find(zone => typeof zone.temperatureNow === 'number') ?? status.zoneStatus[0];
}

/** Which of the setpoints is in use. */
export function getTempType({ operationMode }: Pick<DeviceStatus, 'operationMode'>): 'heat' | 'cool' {
  return operationMode === 2 || operationMode === 4 ? 'cool' : 'heat';
}

/** The device as a whole is on while any zone or the tank is on. */
export function isDeviceActive(status: DeviceStatus): boolean {
  if (status.operationStatus !== undefined && status.operationStatus !== null) {
    return status.operationStatus === 1;
  }
  return status.zoneStatus.some(zone => zone.operationStatus === 1) || status.tankStatus?.operationStatus === 1;
}

export function hasWaterTank(status: DeviceStatus): boolean {
  const hasTankStatus = !!status.tankStatus && Object.keys(status.tankStatus).length > 0;
  return hasTankStatus && (status.tank === undefined || status.tank === null || status.tank !== 0);
}

export function isCoolModeEnabled(status: DeviceStatus): boolean {
  if (status.coolMode !== undefined && status.coolMode !== null) {
    return status.coolMode !== 0;
  }
  const zone = status.zoneStatus[0];
  return typeof zone?.coolMin === 'number' && typeof zone?.coolMax === 'number';
}
