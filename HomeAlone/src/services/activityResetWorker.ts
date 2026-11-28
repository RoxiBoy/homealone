import AsyncStorage from '@react-native-async-storage/async-storage';
import BackgroundFetch, { HeadlessEvent } from 'react-native-background-fetch';
import { Platform } from 'react-native';
import { apiFetch } from '../config/api';
import { emitCheckInPush } from './checkInEvents';
import {
  CallEvent,
  UsageSnapshot,
  consumeCallEvents,
  canScheduleExactAlarms,
  getCurrentCallState,
  getForegroundUsageWithTime,
  getRecentActivityEvents,
  getRecentForegroundUsage,
  hasUsageAccess,
  hasUsageModule,
  openUsageAccessSettings,
} from './usageStats';

const AUTH_TOKEN_KEY = '@homealone/token';
const USAGE_ACCESS_PROMPTED_KEY = '@homealone/usage-access-prompted';
const LAST_USAGE_RESET_KEY = '@homealone/last-usage-reset-ms';
const FG_SNAPSHOT_KEY = '@homealone/last-foreground-snapshot';
const PENDING_EVENT_KEY = '@homealone/pending-activity-event';
const FAST_TASK_ID = 'homealone-activity-reset-fast';
const CHECKIN_PROBE_TASK_ID = 'homealone-checkin-probe';
const CHECKIN_PROBE_AT_KEY = '@homealone/checkin-probe-at';
const USAGE_EVENT_CURSOR_KEY = '@homealone/usage-event-cursor';
const AUTH_USER_KEY = '@homealone/user';
const BACKGROUND_MIN_GAP_MS = 45 * 1000;
const ATTEMPT_INFLIGHT_TIMEOUT_MS = 15 * 1000;
const CURSOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EVENT_CURSOR_OVERLAP_MS = 2 * 60 * 1000;
const OWN_PACKAGE = 'com.homealone';
const NOISE_PACKAGE_PATTERNS = [
  'launcher',
  'systemui',
  'keyguard',
  'permissioncontroller',
  'com.google.android.gms',
  'com.google.android.gsf',
];

let workerConfigured = false;
let workerConfigurationPromise: Promise<void> | null = null;
let probeScheduleQueue: Promise<void> = Promise.resolve();
let probeScheduleVersion = 0;
let lastBackgroundAttemptAtMs = 0;
let attemptInFlight = false;
let attemptInFlightStartedAtMs = 0;

async function setLastUsageResetMs(value: number | null): Promise<void> {
  try {
    if (value == null) {
      await AsyncStorage.removeItem(LAST_USAGE_RESET_KEY);
    } else {
      await AsyncStorage.setItem(LAST_USAGE_RESET_KEY, String(value));
    }
  } catch (e) {
    console.log('[activityResetWorker] failed to persist last usage reset', e);
  }
}

async function getConfiguredIntervalMs(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(AUTH_USER_KEY);
    const user = raw ? JSON.parse(raw) : null;
    const hours = Number(user?.checkInIntervalHours);
    return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : 2 * 60 * 60 * 1000;
  } catch {
    return 2 * 60 * 60 * 1000;
  }
}

type ForegroundSnapshot = {
  packageName: string;
  lastTimeUsed: number;
  totalTimeInForeground: number;
  polledAt: number;
};

let fgSnapshotCache: ForegroundSnapshot | null = null;
let fgSnapshotLoaded = false;

async function getLastForegroundSnapshot(): Promise<ForegroundSnapshot | null> {
  if (fgSnapshotLoaded) return fgSnapshotCache;
  try {
    const raw = await AsyncStorage.getItem(FG_SNAPSHOT_KEY);
    fgSnapshotCache = raw ? (JSON.parse(raw) as ForegroundSnapshot) : null;
  } catch (e) {
    console.log('[activityResetWorker] failed to read foreground snapshot', e);
    fgSnapshotCache = null;
  } finally {
    fgSnapshotLoaded = true;
  }
  return fgSnapshotCache;
}

async function setLastForegroundSnapshot(value: ForegroundSnapshot | null): Promise<void> {
  fgSnapshotCache = value;
  fgSnapshotLoaded = true;
  try {
    if (value == null) {
      await AsyncStorage.removeItem(FG_SNAPSHOT_KEY);
    } else {
      await AsyncStorage.setItem(FG_SNAPSHOT_KEY, JSON.stringify(value));
    }
  } catch (e) {
    console.log('[activityResetWorker] failed to persist foreground snapshot', e);
  }
}

type PendingActivityEvent = {
  eventId: string;
  activityAt: number;
  source: string;
  trigger: string;
  packageName?: string;
  totalTimeInForeground?: number;
  polledAt: number;
};

let pendingEventCache: PendingActivityEvent | null = null;
let pendingEventLoaded = false;

async function getPendingActivityEvent(): Promise<PendingActivityEvent | null> {
  if (pendingEventLoaded) return pendingEventCache;
  try {
    const raw = await AsyncStorage.getItem(PENDING_EVENT_KEY);
    pendingEventCache = raw ? (JSON.parse(raw) as PendingActivityEvent) : null;
  } catch (e) {
    console.log('[activityResetWorker] failed to read pending activity event', e);
    pendingEventCache = null;
  } finally {
    pendingEventLoaded = true;
  }
  return pendingEventCache;
}

async function setPendingActivityEvent(value: PendingActivityEvent | null): Promise<void> {
  pendingEventCache = value;
  pendingEventLoaded = true;
  try {
    if (value == null) {
      await AsyncStorage.removeItem(PENDING_EVENT_KEY);
    } else {
      await AsyncStorage.setItem(PENDING_EVENT_KEY, JSON.stringify(value));
    }
  } catch (e) {
    console.log('[activityResetWorker] failed to persist pending activity event', e);
  }
}

type ResetResponse = {
  ok?: boolean;
  ignored?: boolean;
  reason?: string | null;
  decision?: string;
  nextCheckInAt?: string | null;
  hardDeadlineAt?: string | null;
  requestId?: string;
  eventId?: string | null;
  reconcile?: boolean;
};

function shouldRetryServerDecision(response: ResetResponse | undefined): boolean {
  return (
    response?.decision === 'pending_session_initializing' ||
    response?.decision === 'activity_update_raced'
  );
}

type ActivityCandidate = {
  eventId: string;
  activityAt: number;
  source: string;
  packageName?: string;
  totalTimeInForeground?: number;
};

export type ActivityResetResult = {
  active: boolean;
  resetSent: boolean;
  reason?: string;
  attemptId?: string;
  serverReason?: string;
  decision?: string;
  nextCheckInAt?: string | null;
};

export type RunActivityResetOptions = {
  tokenOverride?: string;
  forceActive?: boolean;
  /** What started this worker run (foreground tick, background fetch, alarm). */
  trigger?: string;
  /** @deprecated Use trigger. Kept for compatibility with older callers. */
  source?: string;
};

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8);
}

function isNoisePackage(packageName: string | undefined): boolean {
  const pkg = (packageName || '').toLowerCase();
  if (!pkg || pkg === OWN_PACKAGE) return true;
  return NOISE_PACKAGE_PATTERNS.some(pattern => pkg.includes(pattern));
}

async function chooseForegroundSnapshot(primary: UsageSnapshot | null): Promise<UsageSnapshot | null> {
  if (primary && !isNoisePackage(primary.packageName)) {
    return primary;
  }

  // The launcher/system UI is foregrounded, but the user may have just used a
  // real app. Fall back to the most recent non-noise entry.
  const recent = await getRecentForegroundUsage(3);
  const candidates = recent.filter(entry => entry && entry.packageName && !isNoisePackage(entry.packageName));
  if (candidates.length === 0) {
    return primary;
  }

  return candidates.reduce((newest, entry) =>
    (entry.lastTimeUsed || 0) > (newest.lastTimeUsed || 0) ? entry : newest,
  );
}

function makeAppCandidate(snapshot: UsageSnapshot, activityAt: number): ActivityCandidate {
  return {
    eventId: `app_interaction-${activityAt}`,
    activityAt,
    source: 'app_interaction',
  };
}

function newestCallEvent(events: CallEvent[]): CallEvent | null {
  if (!events.length) return null;
  return events.reduce((newest, event) => (event.eventAt > newest.eventAt ? event : newest));
}

async function sendActivityEvent(
  event: PendingActivityEvent,
  token: string,
  requestId: string,
): Promise<ResetResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12_000);

  try {
    return await apiFetch<ResetResponse>('/users/check-in-reset', {
      method: 'POST',
      token,
      signal: controller.signal,
      body: JSON.stringify({
        requestId,
        clientStateVersion: 2,
        eventId: event.eventId,
        activityAt: event.activityAt,
        source: event.source,
        trigger: event.trigger,
        polledAt: event.polledAt,
      }),
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function handleServerResponse(response: ResetResponse | undefined): Promise<void> {
  if (response && Object.prototype.hasOwnProperty.call(response, 'nextCheckInAt')) {
    await scheduleNextCheckInProbe(response.nextCheckInAt || null);
    try {
      const rawUser = await AsyncStorage.getItem(AUTH_USER_KEY);
      if (rawUser) {
        const user = JSON.parse(rawUser);
        user.nextCheckInAt = response.nextCheckInAt || null;
        await AsyncStorage.setItem(AUTH_USER_KEY, JSON.stringify(user));
      }
    } catch (error) {
      console.log('[activityResetWorker] failed to persist server check-in time', error);
    }
  }

  if (!shouldRetryServerDecision(response) && (response?.ok === true || response?.ignored === true)) {
    await setLastUsageResetMs(Date.now());
  }

  if (response?.decision === 'resolved_pending_activity') {
    // Let CheckInContext know a pending prompt can be dismissed. Routine
    // postponement deliberately stays silent.
    emitCheckInPush();
  }
}

async function sendCandidate(
  candidate: ActivityCandidate,
  token: string,
  trigger: string,
  attemptId: string,
): Promise<ActivityResetResult> {
  const pendingEvent: PendingActivityEvent = {
    ...candidate,
    trigger,
    polledAt: Date.now(),
  };

  // Persist before the network call so a crash or failed request can retry the
  // same eventId instead of losing the evidence.
  await setPendingActivityEvent(pendingEvent);

  console.log(
    `[activityResetWorker][${attemptId}] sending /users/check-in-reset`,
    JSON.stringify({ eventId: pendingEvent.eventId, activityAt: pendingEvent.activityAt, source: pendingEvent.source, trigger: pendingEvent.trigger }),
  );

  try {
    const response = await sendActivityEvent(pendingEvent, token, attemptId);
    if (!shouldRetryServerDecision(response)) {
      await setPendingActivityEvent(null);
    }
    await handleServerResponse(response);

    console.log(
      `[activityResetWorker][${attemptId}] /users/check-in-reset response`,
      JSON.stringify(response),
    );

    return {
      active: true,
      resetSent: response?.ok === true,
      reason: response?.decision || response?.reason || undefined,
      attemptId,
      serverReason: response?.reason || undefined,
      decision: response?.decision,
      nextCheckInAt: response?.nextCheckInAt,
    };
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      console.log(`[activityResetWorker][${attemptId}] /users/check-in-reset aborted`);
    }
    console.log(
      `[activityResetWorker][${attemptId}] /users/check-in-reset failed; event queued for retry`,
      error?.message || String(error),
    );
    // Keep the pending event so the next run retries the same eventId.
    return { active: true, resetSent: false, reason: 'network-error', attemptId };
  }
}

async function flushPendingEvent(token: string, attemptId: string): Promise<ActivityResetResult | null> {
  const pending = await getPendingActivityEvent();
  if (!pending) return null;

  console.log(
    `[activityResetWorker][${attemptId}] retrying pending event`,
    JSON.stringify({ eventId: pending.eventId, activityAt: pending.activityAt, source: pending.source, trigger: pending.trigger }),
  );

  try {
    const response = await sendActivityEvent(pending, token, attemptId);
    if (!shouldRetryServerDecision(response)) {
      await setPendingActivityEvent(null);
    }
    await handleServerResponse(response);

    return {
      active: true,
      resetSent: response?.ok === true,
      reason: response?.decision || response?.reason || undefined,
      attemptId,
      serverReason: response?.reason || undefined,
      decision: response?.decision,
      nextCheckInAt: response?.nextCheckInAt,
    };
  } catch (error: any) {
    console.log(
      `[activityResetWorker][${attemptId}] pending event retry failed`,
      error?.message || String(error),
    );
    return { active: true, resetSent: false, reason: 'network-error', attemptId };
  }
}

export async function runActivityResetCheck(
  options: RunActivityResetOptions = {},
): Promise<ActivityResetResult> {
  const {
    tokenOverride,
    forceActive = false,
    trigger = options.source || 'unknown',
  } = options;
  const attemptId = `ar-${Date.now()}-${randomSuffix()}`;
  console.log(`[activityResetWorker][${attemptId}] start trigger=${trigger} forceActive=${forceActive}`);

  const isBackgroundSource = trigger.startsWith('background-fetch:') || trigger.startsWith('headless:');

  if (isBackgroundSource) {
    const nowMs = Date.now();
    if (lastBackgroundAttemptAtMs && nowMs - lastBackgroundAttemptAtMs < BACKGROUND_MIN_GAP_MS) {
      console.log(
        `[activityResetWorker][${attemptId}] skip reason=background-throttled gapMs=${
          nowMs - lastBackgroundAttemptAtMs
        } minGapMs=${BACKGROUND_MIN_GAP_MS}`,
      );
      return { active: false, resetSent: false, reason: 'background-throttled', attemptId };
    }
    lastBackgroundAttemptAtMs = nowMs;
  }

  if (attemptInFlight) {
    const nowMs = Date.now();
    if (attemptInFlightStartedAtMs && nowMs - attemptInFlightStartedAtMs > ATTEMPT_INFLIGHT_TIMEOUT_MS) {
      console.log(
        `[activityResetWorker][${attemptId}] clearing stale attempt-in-flight ageMs=${
          nowMs - attemptInFlightStartedAtMs
        } timeoutMs=${ATTEMPT_INFLIGHT_TIMEOUT_MS}`,
      );
      attemptInFlight = false;
      attemptInFlightStartedAtMs = 0;
    }
  }

  if (attemptInFlight) {
    console.log(`[activityResetWorker][${attemptId}] skip reason=attempt-in-flight`);
    return { active: false, resetSent: false, reason: 'attempt-in-flight', attemptId };
  }
  attemptInFlight = true;
  attemptInFlightStartedAtMs = Date.now();

  try {
    const token = tokenOverride || (await AsyncStorage.getItem(AUTH_TOKEN_KEY));
    if (!token) {
      console.log(`[activityResetWorker][${attemptId}] abort reason=no-token`);
      return { active: false, resetSent: false, reason: 'no-token', attemptId };
    }

    // A failed request from a previous run takes priority. Retrying the same
    // eventId preserves idempotence on the server.
    const flushed = await flushPendingEvent(token, attemptId);
    if (flushed) {
      return flushed;
    }

    const nowMs = Date.now();
    const candidates: ActivityCandidate[] = [];
    const moduleAvailable = hasUsageModule();
    let permissionGranted = false;
    let snapshot: UsageSnapshot | null = null;

    if (moduleAvailable) {
      permissionGranted = await hasUsageAccess();
      console.log(`[activityResetWorker][${attemptId}] usageAccessGranted=${permissionGranted}`);

      if (permissionGranted) {
        try {
          const configuredIntervalMs = await getConfiguredIntervalMs();
          const rawCursor = Number(await AsyncStorage.getItem(USAGE_EVENT_CURSOR_KEY));
          const cursorValid = Number.isFinite(rawCursor) && rawCursor > 0 && nowMs - rawCursor <= CURSOR_MAX_AGE_MS;
          const intervalStart = nowMs - Math.min(configuredIntervalMs, CURSOR_MAX_AGE_MS);
          const startAt = cursorValid
            ? Math.max(intervalStart, rawCursor - EVENT_CURSOR_OVERLAP_MS)
            : intervalStart;
          const usageEvents = await getRecentActivityEvents(startAt, nowMs);
          const newestUsage = usageEvents
            .filter(event => event.activityAt <= nowMs && event.activityAt + configuredIntervalMs > nowMs)
            .reduce<(typeof usageEvents)[number] | null>(
              (newest, event) => (!newest || event.activityAt > newest.activityAt ? event : newest),
              null,
            );
          await AsyncStorage.setItem(USAGE_EVENT_CURSOR_KEY, String(nowMs));
          if (newestUsage) {
            candidates.push({
              eventId: `${newestUsage.source}-${newestUsage.activityAt}`,
              activityAt: newestUsage.activityAt,
              source: newestUsage.source,
            });
          }
        } catch (error: any) {
          console.log(`[activityResetWorker][${attemptId}] usage event query failed`, error?.message || error);
        }

        const primary = await getForegroundUsageWithTime();
        snapshot = await chooseForegroundSnapshot(primary);
        const prevSnapshot = await getLastForegroundSnapshot();

        const cursorStale =
          !prevSnapshot ||
          !Number.isFinite(prevSnapshot.polledAt) ||
          nowMs - prevSnapshot.polledAt > CURSOR_MAX_AGE_MS;

        if (snapshot?.packageName) {
          const snapshotLastTimeUsed = Number(snapshot.lastTimeUsed) || 0;
          const snapshotTotalTime = Number(snapshot.totalTimeInForeground) || 0;

          // Always persist the cursor, including for rejected/noise events, so
          // the same event is not replayed on every run.
          await setLastForegroundSnapshot({
            packageName: snapshot.packageName,
            lastTimeUsed: snapshotLastTimeUsed,
            totalTimeInForeground: snapshotTotalTime,
            polledAt: nowMs,
          });

          if (cursorStale) {
            // Bootstrap: there is no trustworthy previous cursor, so do not
            // report old history as fresh activity.
            console.log(`[activityResetWorker][${attemptId}] bootstrap cursor saved; no event reported`);
          } else if (prevSnapshot && !isNoisePackage(snapshot.packageName)) {
            const prevLastTimeUsed = Number(prevSnapshot.lastTimeUsed) || 0;
            const prevTotalTime = Number(prevSnapshot.totalTimeInForeground) || 0;
            const packageChanged = prevSnapshot.packageName !== snapshot.packageName;

            if (packageChanged) {
              candidates.push(
                makeAppCandidate(snapshot, snapshotLastTimeUsed || nowMs),
              );
              console.log(`[activityResetWorker][${attemptId}] app-switch activity detected`);
            } else if (snapshotLastTimeUsed > prevLastTimeUsed) {
              candidates.push(makeAppCandidate(snapshot, snapshotLastTimeUsed));
              console.log(`[activityResetWorker][${attemptId}] lastTimeUsed advanced`);
            } else if (snapshotTotalTime > prevTotalTime) {
              candidates.push(makeAppCandidate(snapshot, nowMs));
              console.log(
                `[activityResetWorker][${attemptId}] foreground time advanced ${prevTotalTime} -> ${snapshotTotalTime}`,
              );
            }
          }
        } else {
          console.log(`[activityResetWorker][${attemptId}] no foreground usage snapshot available`);
        }
      }
    }

    const callEvents = await consumeCallEvents();
    const newestCall = newestCallEvent(callEvents);
    if (newestCall) {
      candidates.push({
        eventId: newestCall.eventId,
        activityAt: newestCall.eventAt,
        source: 'cellular_call',
      });
      console.log(
        `[activityResetWorker][${attemptId}] call event ${newestCall.kind} at ${new Date(
          newestCall.eventAt,
        ).toISOString()}`,
      );
    }

    if (forceActive) {
      candidates.push({
        eventId: `fg-${nowMs}-${randomSuffix()}`,
        activityAt: nowMs,
        source: 'app_foreground',
      });
    }

    if (candidates.length === 0) {
      let reason = 'idle';
      if (!moduleAvailable) {
        reason = 'usage-module-unavailable';
      } else if (!permissionGranted) {
        reason = 'usage-access-not-granted';
      } else if (!snapshot) {
        reason = 'no-usage-snapshot';
      }
      console.log(`[activityResetWorker][${attemptId}] abort reason=${reason}`);
      return { active: false, resetSent: false, reason, attemptId };
    }

    const chosen = candidates.reduce((newest, candidate) =>
      candidate.activityAt > newest.activityAt ? candidate : newest,
    );

    console.log(
      `[activityResetWorker][${attemptId}] chosen event source=${chosen.source} activityAt=${new Date(
        chosen.activityAt,
      ).toISOString()} eventId=${chosen.eventId} candidates=${candidates.length}`,
    );

    return await sendCandidate(chosen, token, trigger, attemptId);
  } finally {
    attemptInFlight = false;
    attemptInFlightStartedAtMs = 0;
  }
}

/**
 * Alarm-time corroboration: when the check-in prompt appears, an active call
 * means the user is likely mid-call rather than unresponsive. A consumed
 * answered/outgoing call event is equally valid evidence.
 */
export async function runAlarmInCallCheck(
  options: { tokenOverride?: string; sessionStartedAt?: string | number } = {},
): Promise<ActivityResetResult> {
  const attemptId = `alarm-${Date.now()}-${randomSuffix()}`;

  try {
    const token = options.tokenOverride || (await AsyncStorage.getItem(AUTH_TOKEN_KEY));
    if (!token) {
      return { active: false, resetSent: false, reason: 'no-token', attemptId };
    }

    const nowMs = Date.now();
    const sessionStartedAtMs = options.sessionStartedAt
      ? new Date(options.sessionStartedAt).getTime()
      : NaN;
    let candidate: ActivityCandidate | null = null;
    const intervalMs = await getConfiguredIntervalMs();
    // Use the configured freshness window. The server accepts fresh evidence
    // from before the session started and rejects activity at/after that fence.
    const usageLookbackMs = Math.min(intervalMs, CURSOR_MAX_AGE_MS);
    const recentUsage = await getRecentActivityEvents(nowMs - usageLookbackMs, nowMs);
    const newestUsage = recentUsage
      .filter(
        event =>
          event.activityAt + intervalMs > nowMs &&
          (!Number.isFinite(sessionStartedAtMs) || event.activityAt < sessionStartedAtMs),
      )
      .reduce<(typeof recentUsage)[number] | null>(
        (newest, event) => (!newest || event.activityAt > newest.activityAt ? event : newest),
        null,
      );
    if (newestUsage) {
      candidate = {
        eventId: `${newestUsage.source}-${newestUsage.activityAt}`,
        activityAt: newestUsage.activityAt,
        source: newestUsage.source,
      };
    }

    const callState = await getCurrentCallState();
    const events = await consumeCallEvents();
    const eligibleCall = newestCallEvent(
      events.filter(
        event => !Number.isFinite(sessionStartedAtMs) || event.eventAt < sessionStartedAtMs,
      ),
    );

    if (callState?.state === 'offhook' && eligibleCall) {
      const callCandidate: ActivityCandidate = {
        eventId: eligibleCall.eventId,
        activityAt: eligibleCall.eventAt,
        source: 'alarm_in_call_check',
      };
      if (!candidate || callCandidate.activityAt > candidate.activityAt) candidate = callCandidate;
      console.log(
        `[activityResetWorker][${attemptId}] alarm-time call state=offhook audioMode=${callState.mode} eventAt=${new Date(eligibleCall.eventAt).toISOString()}`,
      );
    } else if (callState?.state === 'offhook') {
      // Current call state has no trustworthy start timestamp. Do not stamp it
      // with "now": a call started while opening the alarm could then cancel it.
      console.log(
        `[activityResetWorker][${attemptId}] alarm-time call state=offhook without timestamp; not using as activity`,
      );
    } else if (eligibleCall) {
      const callCandidate: ActivityCandidate = {
        eventId: eligibleCall.eventId,
        activityAt: eligibleCall.eventAt,
        source: 'alarm_in_call_check',
      };
      if (!candidate || callCandidate.activityAt > candidate.activityAt) candidate = callCandidate;
      console.log(
        `[activityResetWorker][${attemptId}] alarm-time call event ${eligibleCall.kind} at ${new Date(
          eligibleCall.eventAt,
        ).toISOString()}`,
      );
    }

    if (!candidate) {
      return { active: false, resetSent: false, reason: 'not-in-call', attemptId };
    }

    return await sendCandidate(candidate, token, 'alarm', attemptId);
  } catch (error: any) {
    console.log(`[activityResetWorker][${attemptId}] alarm check failed`, error?.message || error);
    return { active: false, resetSent: false, reason: 'alarm-check-failed', attemptId };
  }
}

async function configureActivityResetWorkerInternal(): Promise<void> {
  console.log('[activityResetWorker] configure start');
  try {
    await BackgroundFetch.configure(
      {
        minimumFetchInterval: 15,
        stopOnTerminate: false,
        startOnBoot: true,
        enableHeadless: true,
        requiredNetworkType: BackgroundFetch.NETWORK_TYPE_ANY,
      },
      async taskId => {
        console.log(`[activityResetWorker] BackgroundFetch event taskId=${taskId}`);
        try {
          const result = await runActivityResetCheck({
            trigger: taskId === CHECKIN_PROBE_TASK_ID ? 'checkin-probe' : `background-fetch:${taskId}`,
          });
          if (
            taskId === CHECKIN_PROBE_TASK_ID &&
            (result.reason === 'attempt-in-flight' || result.reason === 'background-throttled')
          ) {
            // The recurring activity worker can overlap the one-shot probe.
            // Retry once shortly after it yields so the due-window probe isn't lost.
            await BackgroundFetch.scheduleTask({
              taskId: CHECKIN_PROBE_TASK_ID,
              delay: 5000,
              periodic: false,
              startOnBoot: true,
              stopOnTerminate: false,
              enableHeadless: true,
              requiredNetworkType: BackgroundFetch.NETWORK_TYPE_NONE,
            });
          }
        } finally {
          BackgroundFetch.finish(taskId);
        }
      },
      taskId => {
        console.log(`[activityResetWorker] BackgroundFetch timeout taskId=${taskId}`);
        BackgroundFetch.finish(taskId);
      },
    );

    // Add a faster alarm-based task on Android to reduce inactivity-detection lag.
    // This does not bypass all OS throttling, but improves cadence over the default fetch window.
    await BackgroundFetch.scheduleTask({
      taskId: FAST_TASK_ID,
      delay: 60 * 1000,
      periodic: true,
      forceAlarmManager: true,
      stopOnTerminate: false,
      enableHeadless: true,
      requiredNetworkType: BackgroundFetch.NETWORK_TYPE_ANY,
    });
    console.log(
      `[activityResetWorker] configure success minimumFetchInterval=15 fastTaskId=${FAST_TASK_ID} delayMs=60000`,
    );
    await BackgroundFetch.start();
    console.log('[activityResetWorker] BackgroundFetch started');
  } catch (error) {
    console.log('[activityResetWorker] Failed to configure background fetch', error);
  }
}

export function configureActivityResetWorker(): Promise<void> {
  if (!workerConfigurationPromise) {
    workerConfigured = true;
    workerConfigurationPromise = configureActivityResetWorkerInternal();
  } else if (workerConfigured) {
    console.log('[activityResetWorker] configure skipped (already configured)');
  }
  return workerConfigurationPromise;
}

/** Mirror the authoritative server deadline with one silent Android probe. */
export function scheduleNextCheckInProbe(nextCheckInAt: string | null): Promise<void> {
  const version = ++probeScheduleVersion;
  const operation = probeScheduleQueue.then(async () => {
    if (Platform.OS !== 'android') return;
    try {
      if (nextCheckInAt) await configureActivityResetWorker();
      await BackgroundFetch.stop(CHECKIN_PROBE_TASK_ID);
      if (version !== probeScheduleVersion || !nextCheckInAt) {
        await AsyncStorage.removeItem(CHECKIN_PROBE_AT_KEY);
        return;
      }

      const dueAt = new Date(nextCheckInAt).getTime();
      if (!Number.isFinite(dueAt)) {
        await AsyncStorage.removeItem(CHECKIN_PROBE_AT_KEY);
        return;
      }

      const exactAccess = await canScheduleExactAlarms();
      if (version !== probeScheduleVersion) return;
      const leadMs = exactAccess ? 60_000 : 5 * 60_000;
      const probeAt = Math.max(Date.now() + 1000, dueAt - leadMs);
      await AsyncStorage.setItem(CHECKIN_PROBE_AT_KEY, String(probeAt));
      const scheduled = await BackgroundFetch.scheduleTask({
        taskId: CHECKIN_PROBE_TASK_ID,
        delay: Math.max(1000, probeAt - Date.now()),
        periodic: false,
        forceAlarmManager: exactAccess,
        startOnBoot: true,
        stopOnTerminate: false,
        enableHeadless: true,
        requiredNetworkType: BackgroundFetch.NETWORK_TYPE_NONE,
      });
      console.log(`[activityResetWorker] check-in probe scheduled exact=${exactAccess} leadMs=${leadMs} scheduled=${scheduled}`);
      if (version !== probeScheduleVersion) await BackgroundFetch.stop(CHECKIN_PROBE_TASK_ID);
    } catch (error: any) {
      console.log('[activityResetWorker] failed to schedule check-in probe', error?.message || error);
    }
  });
  probeScheduleQueue = operation.catch(() => {});
  return operation;
}

export function clearCheckInProbe(): Promise<void> {
  return scheduleNextCheckInProbe(null);
}

export async function ensureUsageAccessOrPrompt(): Promise<void> {
  if (!hasUsageModule()) {
    console.log('[activityResetWorker] ensureUsageAccessOrPrompt skipped (usage module unavailable)');
    return;
  }
  const allowed = await hasUsageAccess();
  if (!allowed) {
    console.log('[activityResetWorker] usage access missing');
    const prompted = await AsyncStorage.getItem(USAGE_ACCESS_PROMPTED_KEY);
    if (prompted === '1') {
      console.log('[activityResetWorker] usage settings prompt already shown before; skipping');
      return;
    }
    await AsyncStorage.setItem(USAGE_ACCESS_PROMPTED_KEY, '1');
    console.log('[activityResetWorker] opening Android usage access settings');
    openUsageAccessSettings();
  } else {
    console.log('[activityResetWorker] usage access already granted');
    await AsyncStorage.removeItem(USAGE_ACCESS_PROMPTED_KEY);
  }
}

export const activityResetHeadlessTask = async (event: HeadlessEvent) => {
  const { taskId, timeout } = event;
  console.log(`[activityResetWorker] headless task received taskId=${taskId} timeout=${timeout}`);

  if (timeout) {
    BackgroundFetch.finish(taskId);
    return;
  }

  try {
    await runActivityResetCheck({
      trigger: taskId === CHECKIN_PROBE_TASK_ID ? 'checkin-probe' : `headless:${taskId}`,
    });
  } finally {
    BackgroundFetch.finish(taskId);
    console.log(`[activityResetWorker] headless task finished taskId=${taskId}`);
  }
};
