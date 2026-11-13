// Shared guard between the check-in UI and the foreground activity watcher.
//
// While the alarm UI is visible, or shortly after it was shown, the
// "app is in the foreground" signal is not evidence that the user is okay:
// the alarm itself launched HomeAlone. The worker can still detect real
// interactions and answered calls; it must not treat foreground as activity.

const ALARM_COOLDOWN_MS = 60 * 1000;

let checkInUiVisible = false;
let alarmShownUntilMs = 0;

export function setCheckInUiVisible(visible: boolean): void {
  checkInUiVisible = visible;
}

export function markCheckInAlertShown(atMs: number = Date.now()): void {
  alarmShownUntilMs = atMs + ALARM_COOLDOWN_MS;
}

export function isCheckInAlertActive(nowMs: number = Date.now()): boolean {
  return checkInUiVisible || nowMs < alarmShownUntilMs;
}

export function shouldSuppressForegroundActivity(nowMs: number = Date.now()): boolean {
  return isCheckInAlertActive(nowMs);
}

export function resetCheckInActivityGuardForTests(): void {
  checkInUiVisible = false;
  alarmShownUntilMs = 0;
}