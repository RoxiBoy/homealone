const User = require('../models/User');
const CheckInSession = require('../models/CheckInSession');
const { armCheckInWindowRespectingSleep } = require('./checkInWindowService');
const { clearCheckInSchedule, hasActiveSubscription } = require('./subscriptionAccessService');
const { isMonitoringSessionActive } = require('./authSessionService');

// Only repair sessions that ended recently. An ancient session must not
// resurrect a schedule.
const RECONCILE_WINDOW_MS = 60 * 60 * 1000;
const MAX_RECONCILE_USERS = 100;

/**
 * Repair the case where a check-in session transition succeeded but the
 * follow-up user save failed (activity reset or respondOk). The session is the
 * source of truth; the user document is derived, so we only ever move the user
 * forward from `pending` to `ok`.
 */
async function reconcileResolvedCheckIns(now = new Date()) {
  const cutoff = new Date(now.getTime() - RECONCILE_WINDOW_MS);

  const users = await User.find({
    checkInStatus: 'pending',
  })
    .limit(MAX_RECONCILE_USERS)
    .exec();

  let repaired = 0;

  for (const user of users) {
    try {
      const hasPendingSession = await CheckInSession.exists({
        user: user._id,
        status: 'pending',
      });

      if (hasPendingSession) {
        continue;
      }

      const latestSession = await CheckInSession.findOne({
        user: user._id,
        status: { $in: ['ok', 'expired'] },
        resolvedAt: { $gte: cutoff },
      })
        .sort({ resolvedAt: -1 })
        .exec();

      if (!latestSession) {
        continue;
      }

      user.checkInStatus = 'ok';

      if (hasActiveSubscription(user, now) && isMonitoringSessionActive(user, now)) {
        armCheckInWindowRespectingSleep(user, latestSession.resolvedAt || now);
      } else {
        clearCheckInSchedule(user);
      }

      await user.save();
      repaired += 1;
      console.log(
        '[checkInReconciliation] repaired user',
        user._id.toString(),
        'from session',
        latestSession._id.toString(),
        'status',
        latestSession.status,
        'reason',
        latestSession.resolutionReason || 'none',
      );
    } catch (error) {
      console.error(
        '[checkInReconciliation] failed to reconcile user',
        user._id.toString(),
        error,
      );
    }
  }

  return repaired;
}

module.exports = {
  MAX_RECONCILE_USERS,
  RECONCILE_WINDOW_MS,
  reconcileResolvedCheckIns,
};