import { NativeModules, Platform } from 'react-native';

export type UsageSnapshot = {
  packageName: string;
  lastTimeUsed: number;
  totalTimeInForeground: number;
  hasUsageAccess: boolean;
};

export type CallState = 'idle' | 'ringing' | 'offhook';
export type CallMode = 'in_call' | 'in_communication' | 'ringtone' | 'normal';

export type CallStateSnapshot = {
  state: CallState;
  mode: CallMode;
};

export type CallEvent = {
  eventId: string;
  eventAt: number;
  kind: 'answered' | 'outgoing';
};

export type UsageActivityEvent = {
  activityAt: number;
  source: 'device_unlock' | 'app_interaction';
};

type UsageNativeModule = {
  hasUsageAccess: () => Promise<boolean>;
  openUsageAccessSettings: () => void;
  getMostRecentForegroundUsage: () => Promise<UsageSnapshot>;
  getRecentForegroundUsage: (limit: number) => Promise<UsageSnapshot[]>;
  getForegroundUsageWithTime: () => Promise<UsageSnapshot>;
  getRecentActivityEvents: (startAtMs: number, endAtMs: number) => Promise<UsageActivityEvent[]>;
  getCurrentCallState: () => Promise<CallStateSnapshot>;
  consumeCallEvents: () => Promise<CallEvent[]>;
  canScheduleExactAlarms?: () => Promise<boolean>;
  openExactAlarmSettings?: () => void;
  canUseFullScreenIntent?: () => Promise<boolean>;
  openFullScreenIntentSettings?: () => void;
};

const usageModule: UsageNativeModule | null =
  Platform.OS === 'android' ? (NativeModules.UsageModule as UsageNativeModule) : null;

export function hasUsageModule(): boolean {
  const available = !!usageModule;
  if (!available) {
    console.log('[usageStats] UsageModule unavailable on this platform/build');
  }
  return available;
}

export async function hasUsageAccess(): Promise<boolean> {
  if (!usageModule) return false;
  try {
    const allowed = await usageModule.hasUsageAccess();
    console.log(`[usageStats] hasUsageAccess=${allowed}`);
    return allowed;
  } catch (error) {
    console.log('[usageStats] hasUsageAccess failed', error);
    return false;
  }
}

export function openUsageAccessSettings(): void {
  if (!usageModule) return;
  usageModule.openUsageAccessSettings();
}

export async function getMostRecentForegroundUsage(): Promise<UsageSnapshot | null> {
  if (!usageModule) return null;
  try {
    const snapshot = await usageModule.getMostRecentForegroundUsage();
    console.log('[usageStats] recent foreground snapshot available=', !!snapshot?.lastTimeUsed);
    return snapshot;
  } catch (error) {
    console.log('[usageStats] getMostRecentForegroundUsage failed', error);
    return null;
  }
}

export async function getRecentForegroundUsage(limit = 3): Promise<UsageSnapshot[]> {
  if (!usageModule) return [];
  try {
    const recent = await usageModule.getRecentForegroundUsage(limit);
    console.log('[usageStats] recent foreground snapshots count=', recent?.length || 0);
    return Array.isArray(recent) ? recent : [];
  } catch (error) {
    console.log('[usageStats] getRecentForegroundUsage failed', error);
    return [];
  }
}

export async function getForegroundUsageWithTime(): Promise<UsageSnapshot | null> {
  if (!usageModule) return null;
  try {
    const snapshot = await usageModule.getForegroundUsageWithTime();
    console.log('[usageStats] foreground usage snapshot available=', !!snapshot?.lastTimeUsed);
    return snapshot;
  } catch (error) {
    console.log('[usageStats] getForegroundUsageWithTime failed', error);
    return null;
  }
}

export async function getRecentActivityEvents(
  startAtMs: number,
  endAtMs: number,
): Promise<UsageActivityEvent[]> {
  if (!usageModule?.getRecentActivityEvents) return [];
  try {
    const events = await usageModule.getRecentActivityEvents(startAtMs, endAtMs);
    return Array.isArray(events)
      ? events.filter(
          event =>
            Number.isFinite(event?.activityAt) &&
            (event.source === 'device_unlock' || event.source === 'app_interaction'),
        )
      : [];
  } catch (error) {
    console.log('[usageStats] getRecentActivityEvents failed', error);
    return [];
  }
}

export async function canScheduleExactAlarms(): Promise<boolean> {
  if (!usageModule?.canScheduleExactAlarms) return false;
  try {
    return await usageModule.canScheduleExactAlarms();
  } catch (error) {
    console.log('[usageStats] exact-alarm permission check failed', error);
    return false;
  }
}

export function openExactAlarmSettings(): void {
  try {
    usageModule?.openExactAlarmSettings?.();
  } catch (error) {
    console.log('[usageStats] failed to open exact-alarm settings', error);
  }
}

export async function canUseFullScreenIntent(): Promise<boolean> {
  if (!usageModule?.canUseFullScreenIntent) return false;
  try {
    return await usageModule.canUseFullScreenIntent();
  } catch (error) {
    console.log('[usageStats] full-screen intent check failed', error);
    return false;
  }
}

export function openFullScreenIntentSettings(): void {
  try {
    usageModule?.openFullScreenIntentSettings?.();
  } catch (error) {
    console.log('[usageStats] failed to open full-screen intent settings', error);
  }
}

export async function getCurrentCallState(): Promise<CallStateSnapshot | null> {
  if (!usageModule?.getCurrentCallState) return null;
  try {
    const snapshot = await usageModule.getCurrentCallState();
    console.log('[usageStats] callState', JSON.stringify(snapshot || {}));
    return snapshot;
  } catch (error) {
    console.log('[usageStats] getCurrentCallState failed', error);
    return null;
  }
}

export async function consumeCallEvents(): Promise<CallEvent[]> {
  if (!usageModule?.consumeCallEvents) return [];
  try {
    const events = await usageModule.consumeCallEvents();
    if (Array.isArray(events) && events.length > 0) {
      console.log('[usageStats] callEvents', JSON.stringify(events));
    }
    return Array.isArray(events) ? events : [];
  } catch (error) {
    console.log('[usageStats] consumeCallEvents failed', error);
    return [];
  }
}

export async function isDeviceActiveFromUsage(thresholdMs: number): Promise<boolean> {
  const snapshot = await getMostRecentForegroundUsage();
  if (!snapshot || !snapshot.lastTimeUsed) return false;

  const myPackage = 'com.homealone';

  if (snapshot.packageName === myPackage) {
    return false;
  }

  const now = Date.now();
  return now - snapshot.lastTimeUsed < thresholdMs;
}
