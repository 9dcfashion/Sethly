/**
 * Whether the billing screen has a bill in progress, for the outlet picker in the POS top bar
 * (a different part of the page). Switching outlets with an empty screen needs no question
 * (D19 re-run: one extra tap for nothing). Client-side module state; false on the server.
 */
let inProgress = false;

export function setBillInProgress(value: boolean): void {
  inProgress = value;
}

export function billInProgress(): boolean {
  return inProgress;
}
