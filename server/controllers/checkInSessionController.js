const CheckInSession = require('../models/CheckInSession');
const User = require('../models/User');
const { initiateEmergencyProtocol } = require('../services/emergencyProtocolService');
const { armCheckInWindowRespectingSleep } = require('../services/checkInWindowService');
const {
  clearCheckInSchedule,
  hasActiveSubscription,
} = require('../services/subscriptionAccessService');
const { buildUserResponse } = require('../services/userResponseService');
const { GRACE_PERIOD_MS } = require('../config/constants');
const {
  buildPromptDeadlines,
  getSessionEscalationDeadline,
} = require('../services/promptWindowService');

// Grace period (ms) added beyond responseDeadline before escalating to emergency.

exports.startSession = async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (!hasActiveSubscription(user)) {
      clearCheckInSchedule(user);
      await user.save();
      return res.status(402).json({
        message: 'An active subscription is required for HomeAlone monitoring.',
      });
    }

    // Reject if a pending session already exists (prevents duplicates)
    const existing = await CheckInSession.findOne({
      user: req.userId,
      status: 'pending',
    }).exec();

    if (existing) {
      return res.status(409).json({ message: 'A check-in is already in progress' });
    }

    const countdownMinutes = user.emergencyCountdownMinutes ?? 2;
    const now = new Date();
    const { responseDeadline, escalationDeadline } = buildPromptDeadlines(now, countdownMinutes);

    // Atomically claim the user slot to prevent the scheduler from creating a session
    // between our pending check and session creation.
    const claimed = await User.findOneAndUpdate(
      {
        _id: req.userId,
        checkInStatus: { $ne: 'pending' },
      },
      { $set: { checkInStatus: 'pending' } },
      { new: true },
    ).exec();

    if (!claimed) {
      return res.status(409).json({ message: 'A check-in is already being initialized' });
    }

    const session = await CheckInSession.create({
      user: user._id,
      status: 'pending',
      responseDeadline,
      responseDurationMs: countdownMinutes * 60 * 1000,
      promptedAt: null,
      escalationDeadline,
    });

    return res.status(201).json({
      session,
      countdownSeconds: Math.round((responseDeadline.getTime() - now.getTime()) / 1000),
    });
  } catch (error) {
    console.error('[checkInSessionController.startSession] error', error);
    return res.status(500).json({
      message: 'Error starting check-in session',
      error: error.message,
    });
  }
};

function buildResolution(session) {
  if (!session) {
    return null;
  }

  return {
    sessionId: session._id ? session._id.toString() : null,
    status: session.status,
    resolutionReason: session.resolutionReason || null,
    resolvedAt: session.resolvedAt || null,
  };
}

function buildActiveSessionResponse({ state, session, resolution, serverTime, nextCheckInAt = null }) {
  return {
    state,
    // Keep the legacy field exactly as before: active session or null.
    session: session || null,
    resolution: resolution || null,
    serverTime: (serverTime || new Date()).toISOString(),
    // Additive field used by newer clients to mirror the server's schedule.
    nextCheckInAt: nextCheckInAt || null,
  };
}

// Get the latest active check-in session (pending or fresh emergency) for the user.
exports.getActiveSession = async (req, res) => {
  try {
    let session = await CheckInSession.findOne({
      user: req.userId,
    })
      .sort({ createdAt: -1 })
      .exec();

    const now = new Date();
    const user = await User.findById(req.userId).exec();

    if (
      session &&
      ['pending', 'emergency'].includes(session.status) &&
      user &&
      !hasActiveSubscription(user, now)
    ) {
      session.status = 'expired';
      session.resolutionReason = 'suppressed';
      session.resolvedAt = now;
      await session.save();
      clearCheckInSchedule(user);
      await user.save();
      return res.status(200).json(
        buildActiveSessionResponse({
          state: 'resolved',
          session: null,
          resolution: buildResolution(session),
          serverTime: now,
          nextCheckInAt: user?.nextCheckInAt,
        }),
      );
    }

    if (!session) {
      return res.status(200).json(
        buildActiveSessionResponse({
          state: 'none',
          session: null,
          resolution: null,
          serverTime: now,
          nextCheckInAt: user?.nextCheckInAt,
        }),
      );
    }

    if (
      session.status === 'pending' &&
      now.getTime() >= getSessionEscalationDeadline(session).getTime()
    ) {
      await initiateEmergencyProtocol({
        sessionId: session._id,
        userId: req.userId,
        reason: 'get-active-session-timeout',
      });

      session = await CheckInSession.findById(session._id);
    }

    if (!session) {
      return res.status(200).json(
        buildActiveSessionResponse({
          state: 'none',
          session: null,
          resolution: null,
          serverTime: now,
          nextCheckInAt: user?.nextCheckInAt,
        }),
      );
    }

    if (session.status === 'pending') {
      // Include the effective legacy cutoff so clients never fall back to the
      // earlier response deadline when reading pre-migration sessions.
      session.escalationDeadline = getSessionEscalationDeadline(session);
      return res.status(200).json(
        buildActiveSessionResponse({
          state: 'pending',
          session,
          resolution: null,
          serverTime: now,
          nextCheckInAt: user?.nextCheckInAt,
        }),
      );
    }

    if (session.status === 'emergency') {
      return res.status(200).json(
        buildActiveSessionResponse({
          state: 'emergency',
          session,
          resolution: null,
          serverTime: now,
          nextCheckInAt: user?.nextCheckInAt,
        }),
      );
    }

    return res.status(200).json(
      buildActiveSessionResponse({
        state: 'resolved',
        session: null,
        resolution: buildResolution(session),
        serverTime: now,
        nextCheckInAt: user?.nextCheckInAt,
      }),
    );
  } catch (error) {
    console.error('[checkInSessionController.getActiveSession] error', error);
    return res.status(500).json({
      message: 'Error fetching active check-in session',
      error: error.message,
    });
  }
};

// Acknowledge that the client posted the prompt notification. This records
// delivery intent, not proof that Android displayed a full-screen activity.
exports.acknowledgePrompt = async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date();
    const user = await User.findById(req.userId).select('emergencyCountdownMinutes').exec();
    if (!user) return res.status(404).json({ message: 'User not found' });

    const session = await CheckInSession.findOne({ _id: id, user: req.userId }).exec();
    if (!session) return res.status(404).json({ message: 'Check-in session not found' });

    if (session.status !== 'pending') {
      return res.status(200).json({ ok: false, state: session.status, session });
    }

    const currentDeadline = getSessionEscalationDeadline(session);
    if (now.getTime() >= currentDeadline.getTime()) {
      await initiateEmergencyProtocol({
        sessionId: session._id,
        userId: req.userId,
        reason: 'prompt-acknowledgement-after-cutoff',
      });
      const latest = await CheckInSession.findById(session._id).exec();
      return res.status(200).json({
        ok: false,
        state: latest?.status || 'resolved',
        session: latest || null,
        serverTime: now.toISOString(),
      });
    }

    if (session.promptedAt) {
      return res.status(200).json({ ok: true, state: 'pending', session, serverTime: now.toISOString() });
    }

    const countdownMs = Math.max(
      60 * 1000,
      Number(session.responseDurationMs) || Math.max(1, Number(user.emergencyCountdownMinutes) || 2) * 60 * 1000,
    );
    const deadline = new Date(now.getTime() + countdownMs);
    const acked = await CheckInSession.findOneAndUpdate(
      {
        _id: id,
        user: req.userId,
        status: 'pending',
        promptedAt: null,
        $or: [
          { escalationDeadline: { $gt: now } },
          {
            escalationDeadline: null,
            $expr: { $gt: [{ $add: ['$responseDeadline', GRACE_PERIOD_MS] }, now] },
          },
        ],
      },
      {
        $set: {
          promptedAt: now,
          responseDeadline: deadline,
          escalationDeadline: deadline,
        },
      },
      { new: true },
    ).exec();

    if (acked) {
      return res.status(200).json({ ok: true, state: 'pending', session: acked, serverTime: now.toISOString() });
    }

    // Escalation or another acknowledgement may have won. Return its state;
    // never locally invent a new countdown.
    const latest = await CheckInSession.findOne({ _id: id, user: req.userId }).exec();
    if (latest?.status === 'pending' && now.getTime() >= getSessionEscalationDeadline(latest).getTime()) {
      await initiateEmergencyProtocol({
        sessionId: latest._id,
        userId: req.userId,
        reason: 'prompt-acknowledgement-race',
      });
    }
    const finalSession = await CheckInSession.findOne({ _id: id, user: req.userId }).exec();
    return res.status(200).json({
      ok: finalSession?.status === 'pending',
      state: finalSession?.status || 'resolved',
      session: finalSession || null,
      serverTime: now.toISOString(),
    });
  } catch (error) {
    console.error('[checkInSessionController.acknowledgePrompt] error', error);
    return res.status(500).json({ message: 'Error acknowledging check-in prompt' });
  }
};

// User confirms they are OK.
exports.respondOk = async (req, res) => {
  try {
    const { id } = req.params;

    const now = new Date();
    const session = await CheckInSession.findOneAndUpdate(
      { _id: id, user: req.userId, status: 'pending' },
      {
        $set: {
          status: 'ok',
          resolutionReason: 'ok',
          resolvedAt: now,
        },
      },
      { new: true },
    ).exec();
    if (!session) {
      const existingSession = await CheckInSession.findOne({ _id: id, user: req.userId }).exec();
      if (!existingSession) {
        return res.status(404).json({ message: 'Check-in session not found' });
      }
      return res.status(409).json({
        message: 'Session is not in a pending state',
        currentStatus: existingSession.status,
      });
    }

    const user = await User.findById(req.userId).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    user.lastCheckIn = now;
    user.checkInStatus = 'ok';
    user.isActive = true;

    let reconcile = false;
    try {
      if (hasActiveSubscription(user, now)) {
        // Schedule the next window and reset hard-deadline cap.
        armCheckInWindowRespectingSleep(user, now);
      } else {
        clearCheckInSchedule(user);
      }

      await user.save();
    } catch (saveError) {
      // The session transition is final. The scheduler reconciliation pass
      // will repair the user document on the next tick.
      reconcile = true;
      console.error(
        '[checkInSessionController.respondOk] user save failed after session transition',
        saveError,
      );
    }

    return res.status(200).json({ session, user: buildUserResponse(user, now), reconcile });
  } catch (error) {
    console.error('[checkInSessionController.respondOk] error', error);
    return res.status(500).json({
      message: 'Error responding to check-in',
      error: error.message,
    });
  }
};

// User indicates they are NOT OK, or app decides emergency after timeout.
exports.respondEmergency = async (req, res) => {
  try {
    const { id } = req.params;

    const session = await CheckInSession.findOne({ _id: id, user: req.userId });
    if (!session) {
      return res.status(404).json({ message: 'Check-in session not found' });
    }

    const result = await initiateEmergencyProtocol({
      sessionId: session._id,
      userId: req.userId,
      reason: 'manual-emergency',
      ignoreDeadline: true,
    });

    const updatedSession = result.session || session;
    const user =
      result.user ||
      (await User.findById(req.userId).select('-password'));

    return res.status(200).json({ session: updatedSession, user: buildUserResponse(user) });
  } catch (error) {
    console.error('[checkInSessionController.respondEmergency] error', error);
    return res.status(500).json({
      message: 'Error setting emergency status',
      error: error.message,
    });
  }
};
