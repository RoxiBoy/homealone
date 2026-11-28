const test = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateActivityEvent,
  normalizeActivityTimestamp,
} = require('../services/activityPolicyService');
const { normalizeSource } = require('../config/activityPolicy');

const NOW = new Date('2026-11-13T12:00:00.000Z');
const INTERVAL_MS = 2 * 60 * 60 * 1000;

function user(overrides = {}) {
  return {
    lastActivityEventAt: null,
    lastActivityEventId: null,
    ...overrides,
  };
}

test('missing activityAt falls back to now for legacy clients', () => {
  const result = normalizeActivityTimestamp(undefined, NOW);
  assert.equal(result.usedFallback, true);
  assert.equal(result.activityAt.getTime(), NOW.getTime());
});

test('activityAt more than 60 seconds in the future is rejected', () => {
  const result = normalizeActivityTimestamp(NOW.getTime() + 61_000, NOW);
  assert.equal(result.future, true);
});

test('activityAt within the 60 second skew is clamped to now', () => {
  const result = normalizeActivityTimestamp(NOW.getTime() + 30_000, NOW);
  assert.equal(result.clamped, true);
  assert.equal(result.activityAt.getTime(), NOW.getTime());
});

test('activityAt accepts ISO strings', () => {
  const result = normalizeActivityTimestamp('2026-11-13T11:59:00.000Z', NOW);
  assert.equal(result.activityAt.toISOString(), '2026-11-13T11:59:00.000Z');
});

test('malformed activityAt is invalid, not silently accepted', () => {
  const result = normalizeActivityTimestamp('not-a-date', NOW);
  assert.equal(result.invalid, true);
});

test('stale event cannot postpone a check-in', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: null,
    activityAt: new Date(NOW.getTime() - INTERVAL_MS),
    eventId: 'event-stale',
    source: 'app_interaction',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'stale');
});

test('a fresh event postpones when there is no pending session', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: null,
    activityAt: new Date(NOW.getTime() - 60_000),
    eventId: 'event-fresh',
    source: 'app_interaction',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'postponed');
});

test('duplicate eventId is rejected without touching state', () => {
  const result = evaluateActivityEvent({
    user: user({ lastActivityEventId: 'event-1' }),
    pendingSession: null,
    activityAt: new Date(NOW.getTime() - 60_000),
    eventId: 'event-1',
    source: 'app_interaction',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'duplicate');
});

test('older activity is out of order', () => {
  const result = evaluateActivityEvent({
    user: user({ lastActivityEventAt: new Date(NOW.getTime() - 30_000) }),
    pendingSession: null,
    activityAt: new Date(NOW.getTime() - 60_000),
    eventId: 'event-older',
    source: 'app_interaction',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'out_of_order');
});

test('app foreground cannot resolve an alarm it launched', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: { createdAt: new Date(NOW.getTime() - 60_000) },
    activityAt: NOW,
    eventId: 'fg-1',
    source: 'app_foreground',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'pending_checkin_active');
});

test('legacy-now source cannot resolve a pending session', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: { createdAt: new Date(NOW.getTime() - 60_000) },
    activityAt: NOW,
    eventId: 'legacy-1',
    source: 'legacy-now',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'pending_checkin_active');
});

test('event-backed activity inside the 15 minute lookback resolves a pending session', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: { createdAt: new Date(NOW.getTime() - 10 * 60 * 1000) },
    activityAt: new Date(NOW.getTime() - 12 * 60 * 1000),
    eventId: 'event-in-window',
    source: 'cellular_call',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'resolved_pending_activity');
});

test('activity after the check-in started cannot dismiss the prompt', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: { createdAt: new Date(NOW.getTime() - 60_000) },
    activityAt: NOW,
    eventId: 'unlock-after-alarm',
    source: 'device_unlock',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'activity-after-checkin-started');
});

test('activity exactly at check-in start cannot dismiss the prompt', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: { createdAt: NOW },
    activityAt: NOW,
    eventId: 'unlock-at-alarm',
    source: 'device_unlock',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'activity-after-checkin-started');
});

test('fresh activity older than 15 minutes but before the session can resolve it', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: { createdAt: new Date(NOW.getTime() - 10 * 60 * 1000) },
    activityAt: new Date(NOW.getTime() - 26 * 60 * 1000),
    eventId: 'event-too-old',
    source: 'app_interaction',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'resolved_pending_activity');
});

test('the lookback does not widen ordinary postponement', () => {
  const result = evaluateActivityEvent({
    user: user(),
    pendingSession: null,
    activityAt: new Date(NOW.getTime() - INTERVAL_MS - 1),
    eventId: 'event-old-no-pending',
    source: 'app_interaction',
    now: NOW,
    intervalMs: INTERVAL_MS,
  });
  assert.equal(result.decision, 'stale');
});

test('worker run labels do not satisfy the pending resolution allowlist', () => {
  assert.equal(normalizeSource('background-fetch:fast', { hasTimestamp: true }), 'app_interaction');
  assert.equal(normalizeSource('background-fetch:fast', { hasTimestamp: false }), 'legacy-now');
  assert.equal(normalizeSource('auth-foreground-tick', { hasTimestamp: true }), 'app_foreground');
  assert.equal(normalizeSource('cellular_call', { hasTimestamp: true }), 'cellular_call');
  assert.equal(normalizeSource(undefined, { forceActive: true, hasTimestamp: false }), 'legacy-now');
});
