const User = require('../models/User');
const Friend = require('../models/Friend');
const { sendTestNotification } = require('../services/pushService');
const CheckInSession = require('../models/CheckInSession');
const {
  armCheckInWindowRespectingSleep,
  getIntervalMs,
} = require('../services/checkInWindowService');
const {
  getEffectiveDndState,
  resolveTimezone,
  getNextLocalHourDate,
} = require('../services/sleepWindowService');
const { buildUserResponse } = require('../services/userResponseService');
const { getUserDashboardStats } = require('../services/statsService');
const {
  applyReferralCode: applyReferralCodeService,
  buildReferralPayload,
  ensureReferralCode,
} = require('../services/referralService');
const {
  clearCheckInSchedule,
  hasActiveSubscription,
} = require('../services/subscriptionAccessService');
const { DECISIONS, normalizeSource } = require('../config/activityPolicy');
const {
  evaluateActivityEvent,
  normalizeActivityTimestamp,
} = require('../services/activityPolicyService');

// Get user profile
exports.getProfile = async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('-password');
    
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    await ensureReferralCode(user);
    
    res.status(200).json(buildUserResponse(user));
  } catch (error) {
    res.status(500).json({
      message: 'Error fetching user profile',
      error: error.message,
    });
  }
};

exports.getDashboard = async (req, res, next) => {
  try {
    const user = await User.findById(req.userId).exec();
    if (user) {
      await ensureReferralCode(user);
    }

    const dashboard = await getUserDashboardStats(req.userId);

    if (!dashboard) {
      return res.status(404).json({ message: 'User not found' });
    }

    return res.status(200).json(dashboard);
  } catch (error) {
    return next(error);
  }
};

exports.getReferralStatus = async (req, res) => {
  try {
    const user = await User.findById(req.userId).exec();

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    await ensureReferralCode(user);

    return res.status(200).json({
      referral: buildReferralPayload(user),
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching referral status',
      error: error.message,
    });
  }
};

exports.applyReferralCode = async (req, res) => {
  try {
    const code = req.body?.code;
    const user = await applyReferralCodeService({
      userId: req.userId,
      code,
    });

    return res.status(200).json({
      message: 'Referral code applied successfully',
      referral: buildReferralPayload(user),
    });
  } catch (error) {
    const statusCode = Number(error?.statusCode) || 500;
    return res.status(statusCode).json({
      message: error.message || 'Error applying referral code',
    });
  }
};

// Update user profile
exports.updateProfile = async (req, res) => {
  try {
    const { name, email, phone, age } = req.body;
    
    // Check if email is already taken by another user
    if (email) {
      const existingUser = await User.findOne({ 
        email, 
        _id: { $ne: req.userId } 
      });
      
      if (existingUser) {
        return res.status(400).json({ message: 'Email already in use' });
      }
    }
    
    const updatedUser = await User.findByIdAndUpdate(
      req.userId,
      { name, email, phone, age },
      { new: true, runValidators: true }
    ).select('-password');
    
    if (!updatedUser) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    res.status(200).json(buildUserResponse(updatedUser));
  } catch (error) {
    res.status(500).json({
      message: 'Error updating user profile',
      error: error.message,
    });
  }
};

exports.updateOnboarding = async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user.onboardingComplete === true) {
      return res.status(200).json(buildUserResponse(user));
    }

    if (req.body?.complete === true) {
      user.onboardingComplete = true;
      user.onboardingStep = 13;
    } else {
      const step = Number(req.body?.step);
      if (!Number.isInteger(step) || step < 4 || step > 13) {
        return res.status(400).json({ message: 'Onboarding step must be between 4 and 13' });
      }
      user.onboardingStep = step;
    }

    await user.save();
    return res.status(200).json(buildUserResponse(user));
  } catch (error) {
    return res.status(500).json({
      message: 'Error updating onboarding progress',
      error: error.message,
    });
  }
};

// Register or update the user's device FCM token
exports.updateDeviceToken = async (req, res) => {
  try {
    const { fcmToken } = req.body;

    const user = await User.findById(req.userId).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    user.fcmToken = fcmToken || null;
    await user.save();

    return res.status(200).json({ message: 'Device token updated' });
  } catch (error) {
    return res.status(500).json({
      message: 'Error updating device token',
      error: error.message,
    });
  }
};

// Update last check-in time
exports.updateCheckIn = async (req, res) => {
  try {
    const { timestamp } = req.body;
    const lastCheckIn = timestamp ? new Date(timestamp) : new Date();
    
    const user = await User.findByIdAndUpdate(
      req.userId,
      { 
        lastCheckIn,
        checkInStatus: 'ok' 
      },
      { new: true }
    ).select('-password');
    
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    res.status(200).json({
      message: 'Check-in updated successfully',
      lastCheckIn: user.lastCheckIn,
    });
  } catch (error) {
    res.status(500).json({
      message: 'Error updating check-in',
      error: error.message,
    });
  }
};

async function resolveLatestPendingSession(userId) {
  return CheckInSession.findOne({
    user: userId,
    status: 'pending',
  })
    .sort({ createdAt: -1 })
    .exec();
}

async function cancelPendingSession(userId, now, reason) {
  const pending = await resolveLatestPendingSession(userId);
  if (!pending) {
    return null;
  }

  pending.status = 'expired';
  pending.resolutionReason = reason === 'suppressed' ? 'suppressed' : 'sleep_window';
  pending.resolvedAt = now;
  await pending.save();
  return pending;
}

// Update check-in settings (interval, countdown, DND, sleep timer)
exports.updateSettings = async (req, res) => {
  try {
    const {
      checkInIntervalHours,
      emergencyCountdownMinutes,
      dnd,
      sleepTimerEnabled,
      sleepStartHour,
      sleepEndHour,
      sleepTimezone,
    } = req.body;

    const user = await User.findById(req.userId).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const wasDndEnabled = user.dnd === true;
    const sleepConfigurationChanged =
      (typeof sleepTimerEnabled === 'boolean' && sleepTimerEnabled !== user.sleepTimerEnabled) ||
      (Number.isInteger(sleepStartHour) && sleepStartHour !== user.sleepStartHour) ||
      (Number.isInteger(sleepEndHour) && sleepEndHour !== user.sleepEndHour) ||
      (typeof sleepTimezone === 'string' && resolveTimezone(sleepTimezone) !== user.sleepTimezone);

    if (typeof checkInIntervalHours === 'number') {
      user.checkInIntervalHours = checkInIntervalHours;
    }
    if (typeof emergencyCountdownMinutes === 'number') {
      user.emergencyCountdownMinutes = emergencyCountdownMinutes;
    }
    if (typeof sleepTimerEnabled === 'boolean') {
      user.sleepTimerEnabled = sleepTimerEnabled;
    }
    if (Number.isInteger(sleepStartHour) && sleepStartHour >= 0 && sleepStartHour <= 23) {
      user.sleepStartHour = sleepStartHour;
    }
    if (Number.isInteger(sleepEndHour) && sleepEndHour >= 0 && sleepEndHour <= 23) {
      user.sleepEndHour = sleepEndHour;
    }
    if (typeof sleepTimezone === 'string') {
      user.sleepTimezone = resolveTimezone(sleepTimezone);
    }
    if (typeof dnd === 'boolean') {
      user.dnd = dnd;
      if (!dnd) {
        user.dndUntil = null;
      } else if (!wasDndEnabled || !user.dndUntil || sleepConfigurationChanged) {
        user.dndUntil = getNextLocalHourDate(
          new Date(),
          user.sleepTimezone,
          user.sleepTimerEnabled === true ? user.sleepEndHour : 7,
        );
      }
    } else if (user.dnd === true && sleepConfigurationChanged) {
      user.dndUntil = getNextLocalHourDate(
        new Date(),
        user.sleepTimezone,
        user.sleepTimerEnabled === true ? user.sleepEndHour : 7,
      );
    }

    // If the user is not in an emergency, schedule (or disable) the next check-in.
    if (!hasActiveSubscription(user)) {
      user.checkInStatus = 'ok';
      await cancelPendingSession(req.userId, new Date(), 'suppressed');
      clearCheckInSchedule(user);
    } else if (user.checkInStatus !== 'emergency') {
      const now = new Date();
      const effectiveState = getEffectiveDndState(user, now);

      if (effectiveState.effectiveDnd === true) {
        // DND means: no check-in sessions / pushes should be produced.
        user.checkInStatus = 'ok';
        await cancelPendingSession(req.userId, now, effectiveState.dndReason || 'suppressed');

        if (effectiveState.dndReason === 'manual') {
          user.nextCheckInAt = null;
          user.checkInHardDeadlineAt = null;
        } else {
          armCheckInWindowRespectingSleep(user, now);
        }
      } else {
        armCheckInWindowRespectingSleep(user, now);
      }
    }

    await user.save();

    res.status(200).json(buildUserResponse(user));
  } catch (error) {
    res.status(500).json({
      message: 'Error updating settings',
      error: error.message,
    });
  }
};

// Legacy activity state endpoint (still available for clients).
exports.updateActivity = async (req, res) => {
  try {
    const { isActive } = req.body;

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ message: 'isActive must be a boolean' });
    }

    const user = await User.findById(req.userId).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const now = new Date();
    user.isActive = isActive;
    user.lastActiveAt = now;
    user.lastConnectionAt = now;

    await user.save();

    return res.status(200).json({
      ok: true,
      dnd: user.dnd,
      effectiveDnd: getEffectiveDndState(user, now).effectiveDnd,
      dndReason: getEffectiveDndState(user, now).dndReason,
      isActive: user.isActive,
      lastActiveAt: user.lastActiveAt,
      nextCheckInAt: user.nextCheckInAt,
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Error updating activity state',
      error: error.message,
    });
  }
};

function buildActivityResetResponse({
  ok,
  ignored = false,
  reason = null,
  decision,
  requestId,
  eventId = null,
  user = null,
  session = null,
  reconcile = false,
  serverTime = new Date(),
}) {
  return {
    ok,
    ignored,
    reason,
    decision,
    requestId,
    eventId: eventId || null,
    serverTime: serverTime.toISOString(),
    // Only mirror a schedule we actually read from the database. Early
    // validation failures have no user snapshot; sending null there would make
    // the client cancel its silent probe even though the server schedule is
    // still intact.
    ...(user
      ? {
          nextCheckInAt: user.nextCheckInAt || null,
          hardDeadlineAt: user.checkInHardDeadlineAt || null,
        }
      : {}),
    reconcile: reconcile === true,
    session,
  };
}

function buildSessionSummary(session) {
  if (!session) {
    return null;
  }

  return {
    id: session._id ? session._id.toString() : null,
    status: session.status,
    resolutionReason: session.resolutionReason || null,
    resolvedAt: session.resolvedAt || null,
  };
}

// Reset/snooze the active check-in window when recent device usage is detected.
// Backend remains source-of-truth and enforces a hard deadline cap.
exports.resetCheckInWindow = async (req, res) => {
  const requestId =
    typeof req.body?.requestId === 'string' && req.body.requestId
      ? req.body.requestId
      : `srv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const logPrefix = `[userController.resetCheckInWindow][${requestId}]`;

  try {
    const {
      packageName,
      totalTimeInForeground,
      polledAt,
      forceActive,
      source,
      trigger,
      activityAt,
      eventId,
      clientStateVersion,
    } = req.body || {};
    const now = new Date();
    const normalized = normalizeActivityTimestamp(activityAt, now);
    const normalizedSource = normalizeSource(source, {
      forceActive: forceActive === true,
      hasTimestamp: activityAt != null && activityAt !== '',
    });

    console.log(
      `${logPrefix} start userId=${req.userId} source=${normalizedSource} trigger=${
        trigger || 'unknown'
      } packageName=${packageName || 'unknown'} forceActive=${Boolean(
        forceActive,
      )} now=${now.toISOString()} activityAt=${
        normalized.activityAt ? normalized.activityAt.toISOString() : 'n/a'
      } eventId=${eventId || 'n/a'} polledAt=${
        typeof polledAt === 'number' ? new Date(polledAt).toISOString() : 'n/a'
      } totalTimeInForeground=${
        typeof totalTimeInForeground === 'number' ? totalTimeInForeground : 'n/a'
      }`,
    );

    if (normalized.invalid) {
      console.log(`${logPrefix} ignore reason=invalid-timestamp rawActivityAt=${activityAt}`);
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'invalid-timestamp',
          decision: 'invalid_timestamp',
          requestId,
          eventId,
          serverTime: now,
        }),
      );
    }

    if (normalized.future) {
      console.log(
        `${logPrefix} ignore reason=future-timestamp activityAt=${normalized.activityAt.toISOString()} skewMs=${
          normalized.activityAt.getTime() - now.getTime()
        }`,
      );
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'future-timestamp',
          decision: 'future_timestamp',
          requestId,
          eventId,
          serverTime: now,
        }),
      );
    }

    if (normalized.usedFallback) {
      console.warn(
        `${logPrefix} activityAt missing; using server time (legacy client, source=${normalizedSource})`,
      );
    }

    const user = await User.findById(req.userId).select('-password');
    if (!user) {
      console.log(`${logPrefix} abort reason=user-not-found`);
      return res.status(404).json({ message: 'User not found', requestId });
    }

    const effectiveState = getEffectiveDndState(user, now);

    console.log(
      `${logPrefix} userState checkInStatus=${user.checkInStatus} dnd=${user.dnd} effectiveDnd=${effectiveState.effectiveDnd} dndReason=${effectiveState.dndReason || 'none'} nextCheckInAt=${
        user.nextCheckInAt ? user.nextCheckInAt.toISOString() : 'null'
      } hardDeadlineAt=${user.checkInHardDeadlineAt ? user.checkInHardDeadlineAt.toISOString() : 'null'}`,
    );

    if (effectiveState.effectiveDnd === true) {
      console.log(`${logPrefix} ignore reason=${effectiveState.dndReason || 'dnd-enabled'}`);
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: effectiveState.dndReason || 'dnd-enabled',
          decision: 'dnd',
          requestId,
          eventId,
          user,
          serverTime: now,
        }),
      );
    }

    if (!hasActiveSubscription(user, now)) {
      clearCheckInSchedule(user);
      await user.save();
      console.log(`${logPrefix} ignore reason=subscription-required`);
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'subscription-required',
          decision: 'subscription_required',
          requestId,
          eventId,
          user,
          serverTime: now,
        }),
      );
    }

    if (user.checkInStatus === 'emergency') {
      console.log(`${logPrefix} ignore reason=user-in-emergency`);
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'user-in-emergency',
          decision: 'user_in_emergency',
          requestId,
          eventId,
          user,
          serverTime: now,
        }),
      );
    }

    const intervalMs = getIntervalMs(user.checkInIntervalHours);
    if (!intervalMs) {
      console.log(
        `${logPrefix} abort reason=invalid-checkin-interval checkInIntervalHours=${user.checkInIntervalHours}`,
      );
      return res.status(400).json({ message: 'Invalid check-in interval', requestId });
    }
    console.log(
      `${logPrefix} interval computed intervalMs=${intervalMs} checkInIntervalHours=${user.checkInIntervalHours}`,
    );

    const latestSession = await CheckInSession.findOne({
      user: req.userId,
    })
      .sort({ createdAt: -1 })
      .exec();

    // If escalation won the race but the follow-up user save failed, the
    // user document can still say "pending" while the session is already
    // "emergency". Activity must never pull that user back to "ok".
    if (latestSession && latestSession.status === 'emergency') {
      console.log(
        `${logPrefix} ignore reason=already-escalated sessionId=${latestSession._id.toString()}`,
      );
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'already-escalated',
          decision: 'already_escalated',
          requestId,
          eventId,
          user,
          session: buildSessionSummary(latestSession),
          serverTime: now,
        }),
      );
    }

    const pending =
      latestSession && latestSession.status === 'pending' ? latestSession : null;

    const evaluation = evaluateActivityEvent({
      user,
      pendingSession: pending,
      activityAt: normalized.activityAt,
      eventId,
      source: normalizedSource,
      now,
      intervalMs,
    });

    console.log(
      `${logPrefix} evaluation decision=${evaluation.decision} activityAt=${evaluation.activityAt.toISOString()} pendingSessionId=${
        pending ? pending._id.toString() : 'none'
      }`,
    );

    // Only clients that understand the additive state/resolution response may
    // cause a pending session to be resolved by activity. This keeps older
    // app builds on their previous behavior during a staged rollout.
    if (
      evaluation.decision === 'resolved_pending_activity' &&
      (!Number.isFinite(Number(clientStateVersion)) || Number(clientStateVersion) < 2)
    ) {
      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'client-state-upgrade-required',
          decision: 'client_state_upgrade_required',
          requestId,
          eventId,
          user,
          session: buildSessionSummary(pending),
          serverTime: now,
        }),
      );
    }

    if (evaluation.decision !== 'postponed' && evaluation.decision !== 'resolved_pending_activity') {
      const reasonByDecision = {
        stale: 'stale-activity',
        duplicate: 'duplicate-activity',
        out_of_order: 'out-of-order-activity',
        [DECISIONS.ACTIVITY_AFTER_CHECKIN_STARTED]: DECISIONS.ACTIVITY_AFTER_CHECKIN_STARTED,
        pending_checkin_active: 'pending-checkin-active',
        invalid_timestamp: 'invalid-timestamp',
      };

      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: reasonByDecision[evaluation.decision] || evaluation.decision,
          decision: evaluation.decision,
          requestId,
          eventId,
          user,
          serverTime: now,
        }),
      );
    }

    if (evaluation.decision === 'resolved_pending_activity') {
      // Competing conditional transition: escalation uses the same
      // `status: 'pending'` shape, so only one of them can win.
      const resolved = await CheckInSession.findOneAndUpdate(
        { _id: pending._id, user: req.userId, status: 'pending' },
        {
          $set: {
            status: 'ok',
            resolutionReason: 'activity',
            resolvedAt: now,
            activityAt: normalized.activityAt,
            activitySource: normalizedSource,
          },
        },
        { new: true },
      ).exec();

      if (!resolved) {
        const latest = await CheckInSession.findById(pending._id).exec();
        if (latest && latest.status === 'emergency') {
          console.log(
            `${logPrefix} ignore reason=already-escalated sessionId=${pending._id.toString()}`,
          );
          return res.status(200).json(
            buildActivityResetResponse({
              ok: false,
              ignored: true,
              reason: 'already-escalated',
              decision: 'already_escalated',
              requestId,
              eventId,
              user,
              session: buildSessionSummary(latest),
              serverTime: now,
            }),
          );
        }

        console.log(
          `${logPrefix} ignore reason=pending-checkin-active sessionId=${pending._id.toString()} currentStatus=${
            latest ? latest.status : 'missing'
          }`,
        );
        return res.status(200).json(
          buildActivityResetResponse({
            ok: false,
            ignored: true,
            reason: 'pending-checkin-active',
            decision: 'pending_checkin_active',
            requestId,
            eventId,
            user,
            session: buildSessionSummary(latest || pending),
            serverTime: now,
          }),
        );
      }

      user.checkInStatus = 'ok';
      user.lastCheckIn = now;
      user.lastActivityEventAt = normalized.activityAt;
      user.lastActivityEventId = eventId || null;
      user.isActive = true;
      user.lastActiveAt = now;
      user.lastConnectionAt = now;

      let reconcile = false;
      try {
        if (hasActiveSubscription(user, now)) {
          armCheckInWindowRespectingSleep(user, new Date(normalized.activityAt));
        } else {
          clearCheckInSchedule(user);
        }
        await user.save();
      } catch (saveError) {
        // The session transition is final. The scheduler reconciliation pass
        // repairs the user document within the next tick.
        reconcile = true;
        console.error(
          `${logPrefix} user-save-failed after pending resolution sessionId=${resolved._id.toString()}`,
          saveError,
        );
      }

      console.log(
        `${logPrefix} success decision=resolved_pending_activity sessionId=${resolved._id.toString()} nextCheckInAt=${
          user.nextCheckInAt ? user.nextCheckInAt.toISOString() : 'null'
        } hardDeadlineAt=${
          user.checkInHardDeadlineAt ? user.checkInHardDeadlineAt.toISOString() : 'null'
        } reconcile=${reconcile}`,
      );

      return res.status(200).json(
        buildActivityResetResponse({
          ok: true,
          decision: 'resolved_pending_activity',
          requestId,
          eventId,
          user,
          session: buildSessionSummary(resolved),
          reconcile,
          serverTime: now,
        }),
      );
    }

    const previousNextCheckInAt = user.nextCheckInAt ? new Date(user.nextCheckInAt) : null;
    const schedule = armCheckInWindowRespectingSleep(
      user,
      new Date(normalized.activityAt),
    );
    if (!schedule) {
      return res.status(400).json({ message: 'Invalid check-in interval', requestId });
    }

    // The scheduler claims a due user by changing checkInStatus to pending.
    // This conditional update makes activity and scheduler claims mutually
    // exclusive. It also prevents concurrent, older activity from replacing a
    // newer accepted event.
    const activityUpdateFilter = {
      _id: req.userId,
      checkInStatus: { $nin: ['pending', 'emergency'] },
      dnd: { $ne: true },
      checkInIntervalHours: user.checkInIntervalHours,
      $or: [
        { lastActivityEventAt: null },
        { lastActivityEventAt: { $exists: false } },
        { lastActivityEventAt: { $lt: normalized.activityAt } },
      ],
    };
    if (eventId) {
      activityUpdateFilter.lastActivityEventId = { $ne: eventId };
    }

    const updatedUser = await User.findOneAndUpdate(
      activityUpdateFilter,
      {
        $set: {
          nextCheckInAt: schedule.nextCheckInAt,
          checkInHardDeadlineAt: schedule.checkInHardDeadlineAt,
          isActive: true,
          lastActiveAt: now,
          lastConnectionAt: now,
          lastActivityEventAt: normalized.activityAt,
          lastActivityEventId: eventId || null,
        },
      },
      { new: true },
    ).exec();

    if (!updatedUser) {
      const [latestUser, latestSession] = await Promise.all([
        User.findById(req.userId).select('-password').exec(),
        CheckInSession.findOne({ user: req.userId }).sort({ createdAt: -1 }).exec(),
      ]);

      if (!latestUser) {
        return res.status(404).json({ message: 'User not found', requestId });
      }

      if (latestSession?.status === 'emergency' || latestUser?.checkInStatus === 'emergency') {
        return res.status(200).json(
          buildActivityResetResponse({
            ok: false,
            ignored: true,
            reason: 'already-escalated',
            decision: 'already_escalated',
            requestId,
            eventId,
            user: latestUser,
            session: buildSessionSummary(latestSession),
            serverTime: now,
          }),
        );
      }

      if (latestUser && getEffectiveDndState(latestUser, now).effectiveDnd) {
        return res.status(200).json(
          buildActivityResetResponse({
            ok: false,
            ignored: true,
            reason: 'dnd',
            decision: 'dnd',
            requestId,
            eventId,
            user: latestUser,
            serverTime: now,
          }),
        );
      }

      // The scheduler may have claimed the user milliseconds before inserting
      // its CheckInSession. Keep the event in the worker outbox so a later run
      // can resolve the session instead of losing the activity evidence.
      if (
        latestUser?.checkInStatus === 'pending' ||
        latestSession?.status === 'pending'
      ) {
        return res.status(200).json(
          buildActivityResetResponse({
            ok: false,
            ignored: true,
            reason: 'pending-session-initializing',
            decision: 'pending_session_initializing',
            requestId,
            eventId,
            user: latestUser,
            session: buildSessionSummary(latestSession),
            serverTime: now,
          }),
        );
      }

      const latestEvaluation = evaluateActivityEvent({
        user: latestUser,
        pendingSession: null,
        activityAt: normalized.activityAt,
        eventId,
        source: normalizedSource,
        now,
        intervalMs: getIntervalMs(latestUser?.checkInIntervalHours),
      });
      if (['duplicate', 'out_of_order', 'stale'].includes(latestEvaluation.decision)) {
        return res.status(200).json(
          buildActivityResetResponse({
            ok: false,
            ignored: true,
            reason: latestEvaluation.decision.replace(/_/g, '-'),
            decision: latestEvaluation.decision,
            requestId,
            eventId,
            user: latestUser,
            serverTime: now,
          }),
        );
      }

      return res.status(200).json(
        buildActivityResetResponse({
          ok: false,
          ignored: true,
          reason: 'activity-update-raced',
          decision: 'activity_update_raced',
          requestId,
          eventId,
          user: latestUser,
          serverTime: now,
        }),
      );
    }

    console.log(
      `${logPrefix} success decision=postponed nextCheckInAtUpdated from=${
        previousNextCheckInAt ? previousNextCheckInAt.toISOString() : 'null'
      } to=${updatedUser.nextCheckInAt.toISOString()} hardDeadlineAt=${
        updatedUser.checkInHardDeadlineAt ? updatedUser.checkInHardDeadlineAt.toISOString() : 'null'
      }`,
    );

    return res.status(200).json(
      buildActivityResetResponse({
        ok: true,
        decision: 'postponed',
        requestId,
        eventId,
        user: updatedUser,
        serverTime: now,
      }),
    );
  } catch (error) {
    console.error(`${logPrefix} error`, error);
    return res.status(500).json({
      message: 'Error resetting check-in window',
      error: error.message,
      requestId,
    });
  }
};

// Update check-in status
exports.updateCheckInStatus = async (req, res) => {
  try {
    const { status, lastCheckIn } = req.body;
    
    const user = await User.findByIdAndUpdate(
      req.userId,
      { 
        checkInStatus: status,
        ...(lastCheckIn && { lastCheckIn: new Date(lastCheckIn) })
      },
      { new: true }
    ).select('-password');
    
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    if (status === 'emergency') {
      // If status is 'emergency', get priority 1 contact
      const priorityContact = await Friend.findOne({
        user: req.userId,
        priority: 1,
      });
      
      if (priorityContact) {
        // In a real implementation, this would trigger an SMS or call to the contact
        console.log(`EMERGENCY: Contacting ${priorityContact.name} at ${priorityContact.phone}`);
      }
    } else if (status === 'ok') {
      // Clearing emergency: expire the latest emergency check-in session, if any.
      const latestEmergency = await CheckInSession.findOne({
        user: req.userId,
        status: 'emergency',
      })
        .sort({ createdAt: -1 })
        .exec();

      if (latestEmergency) {
        latestEmergency.status = 'expired';
        latestEmergency.resolvedAt = new Date();
        await latestEmergency.save();
        console.log(
          '[userController.updateCheckInStatus] Cleared emergency session',
          latestEmergency._id.toString(),
          'for user',
          user._id.toString(),
        );
      }

      if (hasActiveSubscription(user)) {
        armCheckInWindowRespectingSleep(user, new Date());
      } else {
        clearCheckInSchedule(user);
      }
      await user.save();
    }
    
    res.status(200).json({
      message: 'Check-in status updated successfully',
      status: user.checkInStatus,
    });
  } catch (error) {
    res.status(500).json({
      message: 'Error updating check-in status',
      error: error.message,
    });
  }
};

// Send a simple test FCM notification to the current user
exports.sendTestNotification = async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('-password');

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (!hasActiveSubscription(user)) {
      return res.status(402).json({
        message: 'An active subscription is required to send HomeAlone notifications.',
      });
    }

    const result = await sendTestNotification(user);

    if (!result?.ok) {
      const status = result?.status || 500;
      return res.status(status).json({
        message: 'Failed to send test notification',
        reason: result?.reason,
        ...(result?.body ? { fcmResponse: result.body } : {}),
        ...(result?.error ? { error: result.error } : {}),
      });
    }

    return res.status(200).json({ message: 'Test notification request accepted' });
  } catch (error) {
    return res.status(500).json({
      message: 'Error sending test notification',
      error: error.message,
    });
  }
};
