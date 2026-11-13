const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../models/User');
const CheckInSession = require('../models/CheckInSession');
const {
  armCheckInWindowRespectingSleep,
  getHardDeadlineMs,
} = require('../services/checkInWindowService');
const { buildUserResponse } = require('../services/userResponseService');
const { ensureReferralCode, sanitizeReferralCode } = require('../services/referralService');
const { getNextLocalHourDate } = require('../services/sleepWindowService');
const { sendPasswordResetCode } = require('../services/brevoEmailService');
const { isValidPassword, PASSWORD_POLICY_MESSAGE } = require('../services/passwordPolicy');
const {
  clearCheckInSchedule,
  hasActiveSubscription,
} = require('../services/subscriptionAccessService');
const {
  getAuthSessionExpiresAt,
  getJwtExpiresIn,
} = require('../services/authSessionService');

// Register a new user
exports.register = async (req, res) => {
  try {
    const {
      username,
      password,
      name,
      email,
      phone,
      age,
      referralCode: rawReferralCode,
    } = req.body || {};

    const cleanUsername = String(username || '').trim();
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').trim();
    const numericAge = Number(age);
    const referralCode = sanitizeReferralCode(rawReferralCode);
    const hasReferralInput =
      typeof rawReferralCode === 'string' && rawReferralCode.trim().length > 0;

    if (!cleanUsername || !password || !cleanName || !cleanEmail || !cleanPhone || !Number.isFinite(numericAge) || numericAge <= 0) {
      return res.status(400).json({
        message: 'Missing or invalid registration fields',
      });
    }

    if (!isValidPassword(password)) {
      return res.status(400).json({ message: PASSWORD_POLICY_MESSAGE });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Enter a valid email address' });
    }

    // Check if user already exists
    const existingUser = await User.findOne({ 
      $or: [{ username: cleanUsername }, { email: cleanEmail }],
    });
    
    if (existingUser) {
      return res.status(400).json({ 
        message: 'Username or email already exists' 
      });
    }

    if (hasReferralInput && !referralCode) {
      return res.status(400).json({
        message: 'Referral code is invalid',
      });
    }

    let referrer = null;
    if (referralCode) {
      referrer = await User.findOne({ referralCode }).select('_id').exec();
      if (!referrer) {
        return res.status(400).json({
          message: 'Referral code is invalid',
        });
      }
    }

    // Create new user
    const user = new User({
      username: cleanUsername,
      password,
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      age: numericAge,
      referredBy: referrer ? referrer._id : null,
      onboardingComplete: false,
      onboardingStep: 4,
    });

    await user.save();

    if (referrer) {
      await User.updateOne(
        { _id: referrer._id },
        { $inc: { 'referralStats.signups': 1 } },
      ).exec();
    }

    res.status(201).json({
      message: 'User registered successfully',
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        message: 'An account with those details already exists',
      });
    }
    res.status(500).json({
      message: 'Error registering user',
      error: error.message,
    });
  }
};

// Login user
exports.login = async (req, res) => {
  try {
    const { username, password } = req.body;
    const loginId = String(username || '').trim();
    console.log(`Trying login for: ${loginId}`)

    // Find user
    const user = await User.findOne({
      $or: [{ username: loginId }, { email: loginId.toLowerCase() }],
    });
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    // Check password
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const now = new Date();
    user.loggedOutAt = null;
    user.authSessionExpiresAt = getAuthSessionExpiresAt(now);
    user.authTokenVersion = Number(user.authTokenVersion || 0);
    user.lastConnectionAt = now;
    if (user.dnd === true && user.dndUntil && user.dndUntil <= now) {
      user.dnd = false;
      user.dndUntil = null;
    } else if (user.dnd === true && !user.dndUntil) {
      user.dndUntil = getNextLocalHourDate(
        now,
        user.sleepTimezone,
        user.sleepTimerEnabled === true ? user.sleepEndHour : 7,
      );
    }

    // Ensure the user has a nextCheckInAt scheduled (server-driven timer)
    try {
      await ensureReferralCode(user);

      if (!hasActiveSubscription(user)) {
        clearCheckInSchedule(user);
        await user.save();
      } else if (user.checkInStatus !== 'emergency' && user.dnd !== true) {
        // If nothing scheduled yet or the scheduled time is in the past, schedule a new one.
        if (!user.nextCheckInAt || user.nextCheckInAt <= now) {
          const result = armCheckInWindowRespectingSleep(user, now);
          if (result) {
            await user.save();
            console.log(
              '[authController.login] Scheduled nextCheckInAt for user',
              user._id.toString(),
              'at',
              result.nextCheckInAt.toISOString(),
            );
          }
        } else if (!user.checkInHardDeadlineAt) {
          user.checkInHardDeadlineAt = new Date(user.nextCheckInAt.getTime() + getHardDeadlineMs());
          await user.save();
        }
      }
    } catch (scheduleErr) {
      console.warn('[authController.login] Failed to schedule nextCheckInAt on login', scheduleErr);
    }

    if (user.isModified()) {
      await user.save();
    }

    // Generate JWT token
    const token = jwt.sign(
      { 
        id: user._id,
        username: user.username,
        name: user.name,
        email: user.email,
        role: user.role || 'user',
        tokenVersion: Number(user.authTokenVersion || 0),
      },
      process.env.JWT_SECRET,
      { expiresIn: getJwtExpiresIn() }
    );

    // Return user info and token
    res.status(200).json({
        token,
        user: buildUserResponse(user),
    });
    } catch (error) {
        res.status(500).json({
        message: 'Error logging in',
        error: error.message,
        });
    }
};

exports.requestPasswordReset = async (req, res) => {
  const genericResponse = {
    message: 'If an account exists for that email, a password reset code has been sent.',
  };

  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(200).json(genericResponse);
    }

    const user = await User.findOne({ email }).exec();
    if (!user) {
      return res.status(200).json(genericResponse);
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    user.passwordResetCodeHash = crypto.createHash('sha256').update(code).digest('hex');
    user.passwordResetExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await user.save();

    const delivery = await sendPasswordResetCode(user.name, user.email, code);
    if (!delivery.ok) {
      console.warn('[authController.requestPasswordReset] Reset code email was not delivered', delivery.reason);
    }

    return res.status(200).json(genericResponse);
  } catch (error) {
    console.error('[authController.requestPasswordReset] error', error);
    return res.status(200).json(genericResponse);
  }
};

exports.confirmPasswordReset = async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const password = req.body?.password;

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ message: 'The reset code or email is invalid or expired.' });
    }
    if (!isValidPassword(password)) {
      return res.status(400).json({ message: PASSWORD_POLICY_MESSAGE });
    }

    const now = new Date();
    const submittedHash = crypto.createHash('sha256').update(code).digest('hex');
    const user = await User.findOneAndUpdate(
      {
        email,
        passwordResetCodeHash: submittedHash,
        passwordResetExpiresAt: { $gt: now },
      },
      {
        $set: {
          passwordResetCodeHash: null,
          passwordResetExpiresAt: null,
        },
      },
      { new: true },
    ).exec();
    if (!user) {
      return res.status(400).json({ message: 'The reset code or email is invalid or expired.' });
    }

    const pendingSession = await CheckInSession.findOne({ user: user._id, status: 'pending' })
      .sort({ createdAt: -1 })
      .exec();
    if (pendingSession) {
      pendingSession.status = 'expired';
      pendingSession.resolutionReason = 'user_logout';
      pendingSession.resolvedAt = new Date();
      await pendingSession.save();
    }

    user.password = password;
    user.authTokenVersion = Number(user.authTokenVersion || 0) + 1;
    user.authSessionExpiresAt = null;
    user.loggedOutAt = new Date();
    user.fcmToken = null;
    user.isActive = false;
    clearCheckInSchedule(user);
    await user.save();

    return res.status(200).json({ message: 'Password updated. Please log in with your new password.' });
  } catch (error) {
    console.error('[authController.confirmPasswordReset] error', error);
    return res.status(500).json({ message: 'Could not reset the password right now. Please try again.' });
  }
};

// Logout user — clears server-side session state so the scheduler stops and push tokens are removed.
exports.logout = async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const now = new Date();

    // Expire any pending check-in session
    const pendingSession = await CheckInSession.findOne({
      user: user._id,
      status: 'pending',
    })
      .sort({ createdAt: -1 })
      .exec();

    if (pendingSession) {
      pendingSession.status = 'expired';
      pendingSession.resolutionReason = 'user_logout';
      pendingSession.resolvedAt = now;
      await pendingSession.save();
    }

    // Clear scheduling and push state so the scheduler won't fire new check-ins
    user.authTokenVersion = Number(user.authTokenVersion || 0) + 1;
    user.authSessionExpiresAt = null;
    user.loggedOutAt = now;
    user.nextCheckInAt = null;
    user.checkInHardDeadlineAt = null;
    user.checkInStatus = 'ok';
    user.isActive = false;
    user.lastActiveAt = null;
    user.fcmToken = null;

    await user.save();

    return res.status(200).json({ message: 'Logged out successfully' });
  } catch (error) {
    return res.status(500).json({
      message: 'Error logging out',
      error: error.message,
    });
  }
};
