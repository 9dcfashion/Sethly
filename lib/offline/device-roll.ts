/**
 * D28: when a shop leaves composition, each billing tablet gets a successor registration with a
 * new bill series (migration 20261223060100). On its next online refresh the tablet takes it
 * over: it keeps its secret, adds ".r" (so the successor has its own key, and both the server
 * and the tablet can work it out again after a lost answer), and numbers new bills from the new
 * prefix. Bills already queued keep the old registration and sync into the old series.
 * Framework-free: used by the server action and by the till.
 */
import type { DeviceRecord } from "./types";

export interface DeviceRoll {
  device_id: string;
  prefix: string;
  fy: string;
  next: number;
}

/** The successor's secret, from the tablet's own. */
export function rolledDeviceKey(key: string): string {
  return `${key}.r`;
}

/** The tablet's record after taking over its successor (unchanged if it already did). */
export function applyRoll(device: DeviceRecord, roll: DeviceRoll): DeviceRecord {
  if (device.deviceId === roll.device_id) return device;
  return {
    ...device,
    deviceId: roll.device_id,
    key: rolledDeviceKey(device.key),
    prefix: roll.prefix,
    counters: { [roll.fy]: Math.max(1, Math.trunc(Number(roll.next) || 1)) },
    reservations: {},
  };
}
