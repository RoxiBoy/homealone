// Central policy for activity-driven check-in postponement.
//
// These values are deliberately conservative and are expected to be tuned on
// real devices. Keep them named so the rules stay auditable.

const DEFAULT_FUTURE_SKEW_MS = 60 * 1000; // 60 seconds
const DEFAULT_PENDING_LOOKBACK_MS = 15 * 60 * 1000; // 15 minutes

function readPositiveNumber(envName, fallback) {
  const raw = Number(process.env[envName]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

const FUTURE_SKEW_MS = readPositiveNumber('ACTIVITY_FUTURE_SKEW_MS', DEFAULT_FUTURE_SKEW_MS);
const PENDING_LOOKBACK_MS = readPositiveNumber(
  'ACTIVITY_PENDING_LOOKBACK_MS',
  DEFAULT_PENDING_LOOKBACK_MS,
);

// Evidence types that are strong enough to close a pending check-in.
// `app_foreground` is only "the app is open", which an alarm can cause by
// launching HomeAlone, so it must never resolve a pending session.
const PENDING_RESOLUTION_SOURCES = Object.freeze([
  'app_interaction',
  'device_unlock',
  'cellular_call',
  'alarm_in_call_check',
]);

const EVENT_SOURCES = Object.freeze([
  ...PENDING_RESOLUTION_SOURCES,
  'app_foreground',
  'legacy-now',
]);

const DECISIONS = Object.freeze({
  POSTPONED: 'postponed',
  RESOLVED_PENDING_ACTIVITY: 'resolved_pending_activity',
  DUPLICATE: 'duplicate',
  OUT_OF_ORDER: 'out_of_order',
  STALE: 'stale',
  FUTURE_TIMESTAMP: 'future_timestamp',
  INVALID_TIMESTAMP: 'invalid_timestamp',
  ALREADY_ESCALATED: 'already_escalated',
  PENDING_CHECKIN_ACTIVE: 'pending_checkin_active',
  DND: 'dnd',
  SUBSCRIPTION_REQUIRED: 'subscription_required',
  USER_IN_EMERGENCY: 'user_in_emergency',
});

function isPendingResolutionSource(source) {
  return PENDING_RESOLUTION_SOURCES.includes(source);
}

// Resolve the evidence source sent by the client. Older builds only send a
// worker/run label (or nothing), so map those to non-evidence sources rather
// than letting a run label satisfy the pending-resolution allowlist.
function normalizeSource(rawSource, { forceActive = false, hasTimestamp = false } = {}) {
  if (typeof rawSource === 'string' && rawSource.trim()) {
    const source = rawSource.trim();
    if (EVENT_SOURCES.includes(source)) {
      return source;
    }

    if (source.startsWith('background-fetch') || source.startsWith('headless')) {
      return hasTimestamp ? 'app_interaction' : 'legacy-now';
    }

    if (source === 'auth-foreground-tick') {
      return 'app_foreground';
    }

    return source;
  }

  if (!hasTimestamp) {
    return 'legacy-now';
  }

  return forceActive ? 'app_foreground' : 'app_interaction';
}

module.exports = {
  DECISIONS,
  DEFAULT_FUTURE_SKEW_MS,
  DEFAULT_PENDING_LOOKBACK_MS,
  EVENT_SOURCES,
  FUTURE_SKEW_MS,
  PENDING_LOOKBACK_MS,
  PENDING_RESOLUTION_SOURCES,
  isPendingResolutionSource,
  normalizeSource,
};