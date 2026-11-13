const User = require('../models/User');
const Friend = require('../models/Friend');
const { sendCustomSms } = require('./smsService');
const { sendConnectivityAlertEmail } = require('./brevoEmailService');
const { hasActiveSubscription } = require('./subscriptionAccessService');
const { isMonitoringSessionActive } = require('./authSessionService');

const CONNECTION_ALERT_AFTER_MS = 24 * 60 * 60 * 1000;

async function sendStaleConnectionAlerts(now = new Date()) {
  const cutoff = new Date(now.getTime() - CONNECTION_ALERT_AFTER_MS);
  const candidates = await User.find({
    loggedOutAt: null,
    checkInStatus: { $ne: 'emergency' },
    $and: [
      {
        $or: [
          { authSessionExpiresAt: null },
          { authSessionExpiresAt: { $gt: now } },
        ],
      },
      {
        $or: [
          { lastConnectionAt: { $ne: null, $lte: cutoff } },
          { lastConnectionAt: null, lastActiveAt: { $lte: cutoff } },
          { lastConnectionAt: null, lastActiveAt: null, createdAt: { $lte: cutoff } },
        ],
      },
    ],
  }).exec();

  for (const user of candidates) {
    try {
      if (!hasActiveSubscription(user, now) || !isMonitoringSessionActive(user, now)) {
        continue;
      }

      const outageSince = user.lastConnectionAt || user.lastActiveAt || user.createdAt;
      if (!outageSince || new Date(outageSince) > cutoff) {
        continue;
      }

      const currentConnectionQuery = user.lastConnectionAt
        ? { lastConnectionAt: outageSince }
        : user.lastActiveAt
          ? { lastConnectionAt: null, lastActiveAt: outageSince }
          : { lastConnectionAt: null, lastActiveAt: null, createdAt: outageSince };

      // Claim this outage atomically so overlapping scheduler ticks cannot
      // notify the same contact more than once for one period offline.
      const claimed = await User.findOneAndUpdate(
        {
          _id: user._id,
          lastConnectivityAlertFor: { $ne: outageSince },
          ...currentConnectionQuery,
        },
        {
          $set: {
            lastConnectivityAlertFor: outageSince,
            lastConnectivityAlertAt: now,
          },
        },
        { new: true },
      ).exec();

      if (!claimed) {
        continue;
      }

      const contact = await Friend.findOne({ user: user._id, priority: 1 })
        .sort({ createdAt: 1 })
        .exec() || await Friend.findOne({ user: user._id }).sort({ createdAt: 1 }).exec();

      if (!contact) {
        console.warn('[connectivityAlertService] No emergency contact for stale account', user._id.toString());
        continue;
      }

      const userName = user.name || user.username || 'HomeAlone user';
      const fullPhoneNumber = `${contact.countryCode || ''}${contact.phone || ''}`;
      const message =
        `HomeAlone has not received a connection from ${userName}'s app for 24 hours. ` +
        `Please contact ${userName} and ask them to open HomeAlone and confirm that monitoring is running.`;

      const sms = contact.phone
        ? await sendCustomSms(message, fullPhoneNumber)
        : { ok: false, reason: 'missing-phone' };
      const email = contact.email
        ? await sendConnectivityAlertEmail(userName, contact.name, contact.email)
        : { ok: false, reason: 'missing-email' };

      console.log(
        '[connectivityAlertService] 24-hour no-connection notice attempted for user',
        user._id.toString(),
        'contact',
        contact._id.toString(),
        'sms',
        sms.ok ? 'sent' : sms.reason,
        'email',
        email.ok ? 'sent' : email.reason,
      );
    } catch (error) {
      console.error('[connectivityAlertService] Failed processing stale account', user._id.toString(), error);
    }
  }
}

module.exports = {
  CONNECTION_ALERT_AFTER_MS,
  sendStaleConnectionAlerts,
};
