const {
  DECISIONS,
  FUTURE_SKEW_MS,
  isPendingResolutionSource,
} = require('../config/activityPolicy');

/**
 * Coerce a client-supplied activity timestamp to epoch milliseconds.
 * Accepts numbers, numeric strings, and ISO date strings. Returns null when
 * the value cannot be interpreted.
 */
function coerceEpochMs(value) {
  if (value == null || value === '') {
    return null;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : NaN;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      return numeric;
    }

    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }

    return NaN;
  }

  return NaN;
}

/**
 * Normalize a raw activity timestamp against server time.
 *
 * Rules:
 * - missing/legacy value -> fall back to now (legacy clients keep working)
 * - more than FUTURE_SKEW_MS ahead -> reject
 * - slightly ahead -> clamp to now
 * - otherwise accept as-is
 */
function normalizeActivityTimestamp(rawActivityAt, now = new Date()) {
  const nowMs = now.getTime();
  const parsedMs = coerceEpochMs(rawActivityAt);

  if (parsedMs == null) {
    return {
      activityAt: new Date(nowMs),
      usedFallback: true,
      clamped: false,
    };
  }

  if (!Number.isFinite(parsedMs)) {
    return { invalid: true };
  }

  if (parsedMs > nowMs + FUTURE_SKEW_MS) {
    return {
      future: true,
      activityAt: new Date(parsedMs),
    };
  }

  if (parsedMs > nowMs) {
    return {
      activityAt: new Date(nowMs),
      usedFallback: false,
      clamped: true,
      rawActivityAt: new Date(parsedMs),
    };
  }

  return {
    activityAt: new Date(parsedMs),
    usedFallback: false,
    clamped: false,
  };
}

/**
 * Decide what an activity event should do. This is pure so it can be unit
 * tested without a database.
 *
 * Freshness uses the configured check-in interval for both scheduled
 * postponement and pending-session resolution. A pending session adds a
 * strict upper time fence: activity at or after session creation cannot
 * dismiss the alarm.
 *
 * @returns {{decision: string, activityAt: Date}}
 */
function evaluateActivityEvent({
  user,
  pendingSession,
  activityAt,
  eventId,
  source,
  now = new Date(),
  intervalMs,
}) {
  const activityMs = activityAt instanceof Date ? activityAt.getTime() : Number(activityAt);
  const nowMs = now.getTime();

  if (!Number.isFinite(activityMs)) {
    return { decision: 'invalid_timestamp', activityAt };
  }

  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return { decision: 'invalid_timestamp', activityAt };
  }

  // Ordinary staleness: the event can no longer produce a future deadline.
  if (activityMs + intervalMs <= nowMs) {
    return { decision: 'stale', activityAt };
  }

  if (eventId && user?.lastActivityEventId && String(eventId) === String(user.lastActivityEventId)) {
    return { decision: 'duplicate', activityAt };
  }

  const lastEventMs = user?.lastActivityEventAt
    ? new Date(user.lastActivityEventAt).getTime()
    : null;
  if (Number.isFinite(lastEventMs) && activityMs <= lastEventMs) {
    return { decision: 'out_of_order', activityAt };
  }

  if (pendingSession) {
    if (!isPendingResolutionSource(source)) {
      // The app being open is not evidence that the user is okay. An alarm
      // can launch HomeAlone, so this must not resolve its own check-in.
      return { decision: 'pending_checkin_active', activityAt };
    }

    const pendingCreatedMs = pendingSession.createdAt
      ? new Date(pendingSession.createdAt).getTime()
      : nowMs;

    if (Number.isFinite(pendingCreatedMs) && activityMs >= pendingCreatedMs) {
      // Activity after the check-in started can be caused by unlocking the
      // phone to answer the alarm. It is not evidence that should cancel it.
      return { decision: DECISIONS.ACTIVITY_AFTER_CHECKIN_STARTED, activityAt };
    }

    return { decision: 'resolved_pending_activity', activityAt };
  }

  return { decision: 'postponed', activityAt };
}

module.exports = {
  coerceEpochMs,
  evaluateActivityEvent,
  normalizeActivityTimestamp,
};
