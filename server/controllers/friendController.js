const Friend = require("../models/Friend");
const User = require("../models/User");
const { sendCustomSms } = require('../services/smsService');
const { placeEmergencyContactTestCall } = require('../services/voiceCallService');
const { sendEmergencyContactTestEmail } = require('../services/brevoEmailService');
// Get all friends for a user
exports.getFriends = async (req, res) => {
  try {
    const friends = await Friend.find({ user: req.userId }).sort("priority");
    console.log(`Friends found: ${friends}`)
    res.status(200).json(friends);
  } catch (error) {
    res.status(500).json({
      message: "Error fetching friends",
      error: error.message,
    });
  }
};

exports.addFriend = async (req, res) => {
  try {
    const { name, countryCode, phone, email, relationship, priority } = req.body;

    // Limit to 3 friends per user
    const friendCount = await Friend.countDocuments({ user: req.userId });
    if (friendCount >= 3) {
      return res.status(400).json({ message: "Maximum of 3 friends allowed" });
    }

    if (Number.isInteger(priority) && priority >= 1 && priority <= 3) {
      const existingFriendWithPriority = await Friend.findOne({ user: req.userId, priority }).exec();
      if (existingFriendWithPriority) {
        return res.status(400).json({ message: `Priority ${priority} is already assigned to another contact` });
      }
    }

    const usedPriorities = await Friend.find({ user: req.userId }).select('priority').lean().exec();
    const nextPriority = [1, 2, 3].find(
      (candidate) => !usedPriorities.some((friend) => friend.priority === candidate),
    ) || 3;
    const resolvedPriority = Number.isInteger(priority) && priority >= 1 && priority <= 3
      ? priority
      : nextPriority;

    const friend = new Friend({
      user: req.userId,
      name,
      countryCode,
      phone,
      email,
      relationship,
      priority: resolvedPriority,
    });

    await friend.save(); // Save friend in DB

    res.status(201).json(friend);
  } catch (error) {
    console.log("[FriendController] addFriend error", error.message);
    res.status(500).json({
      message: "Error adding friend",
      error: error.message,
    });
  }
}; // Update a friend
exports.updateFriend = async (req, res) => {
  try {
    const { name, countryCode, phone, email, relationship, priority } = req.body;

    // Check if priority is already assigned to another friend
    if (priority) {
      const existingFriendWithPriority = await Friend.findOne({
        user: req.userId,
        priority,
        _id: { $ne: req.params.id },
      });

      if (existingFriendWithPriority) {
        // Swap priorities
        const currentFriend = await Friend.findOne({
          _id: req.params.id,
          user: req.userId,
        });

        if (currentFriend) {
          await Friend.findByIdAndUpdate(existingFriendWithPriority._id, {
            priority: currentFriend.priority,
          });
        }
      }
    }

    const updates = { name, countryCode, phone, email, relationship };
    if (Number.isInteger(priority) && priority >= 1 && priority <= 3) {
      updates.priority = priority;
    }

    const friend = await Friend.findOneAndUpdate(
      { _id: req.params.id, user: req.userId },
      updates,
      { new: true, runValidators: true }
    );

    if (!friend) {
      return res.status(404).json({ message: "Friend not found" });
    }

    res.status(200).json(friend);
  } catch (error) {
    res.status(500).json({
      message: "Error updating friend",
      error: error.message,
    });
  }
};

async function claimContactTestAttempt(userId, now = new Date()) {
  const windowLengthMs = 24 * 60 * 60 * 1000;
  const cutoff = new Date(now.getTime() - windowLengthMs);
  const updated = await User.findOneAndUpdate(
    {
      _id: userId,
      $expr: {
        $lt: [
          {
            $size: {
              $filter: {
                input: { $ifNull: ['$contactTestAttemptTimestamps', []] },
                as: 'attemptAt',
                cond: { $gt: ['$$attemptAt', cutoff] },
              },
            },
          },
          3,
        ],
      },
    },
    {
      // Keep a bounded history; the latest ten timestamps are more than
      // enough to evaluate a three-per-rolling-day quota.
      $push: {
        contactTestAttemptTimestamps: {
          $each: [now],
          $slice: -10,
        },
      },
    },
    { new: true, projection: 'contactTestAttemptTimestamps' },
  ).exec();

  if (updated) {
    const recentCount = (updated.contactTestAttemptTimestamps || [])
      .filter((attemptAt) => new Date(attemptAt).getTime() > cutoff.getTime()).length;
    return {
      ok: true,
      attempts: recentCount,
      remaining: Math.max(0, 3 - recentCount),
    };
  }

  const user = await User.findById(userId)
    .select('contactTestAttemptTimestamps')
    .lean()
    .exec();
  if (!user) {
    return { ok: false, reason: 'user-not-found' };
  }

  const recentAttempts = (user.contactTestAttemptTimestamps || [])
    .map((attemptAt) => new Date(attemptAt))
    .filter((attemptAt) => attemptAt.getTime() > cutoff.getTime())
    .sort((a, b) => a.getTime() - b.getTime());
  const oldestRecentAttempt = recentAttempts[0];

  return {
    ok: false,
    reason: 'daily-limit',
    remaining: 0,
    resetsAt: oldestRecentAttempt
      ? new Date(oldestRecentAttempt.getTime() + windowLengthMs)
      : new Date(now.getTime() + windowLengthMs),
  };
}

exports.testFriend = async (req, res) => {
  try {
    const [contact, user] = await Promise.all([
      Friend.findOne({ _id: req.params.id, user: req.userId }).exec(),
      User.findById(req.userId).select('name username').exec(),
    ]);

    if (!contact) {
      return res.status(404).json({ message: 'Emergency contact not found' });
    }
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    if (!contact.phone || !contact.email) {
      return res.status(400).json({ message: 'A contact phone number and email are required for the test.' });
    }

    const quota = await claimContactTestAttempt(req.userId);
    if (!quota.ok) {
      return res.status(429).json({
        message: 'You can test emergency contacts three times in each 24-hour period.',
        attemptsRemaining: quota.remaining,
        resetsAt: quota.resetsAt,
      });
    }

    const userName = user.name || user.username || 'HomeAlone user';
    const phoneNumber = `${contact.countryCode || ''}${contact.phone}`;
    const smsMessage =
      `You have been nominated to be the HomeAlone Emergency Contact of ${userName}. ` +
      `Please confirm with ${userName} now that you understand that HomeAlone may call, SMS and email you when HomeAlone has detected unusual inactivity, and that you will attempt to follow the instructions provided at the time. ` +
      `If you do not agree to be the Emergency Contact for ${userName} please contact ${userName} and ask them to remove you from their HomeAlone App.`;

    const [sms, call, email] = await Promise.all([
      sendCustomSms(smsMessage, phoneNumber),
      placeEmergencyContactTestCall(userName, phoneNumber, contact.name),
      sendEmergencyContactTestEmail(userName, contact.name, contact.email),
    ]);

    return res.status(200).json({
      message: 'Emergency contact test attempts completed',
      channels: { sms, call, email },
      attemptsRemaining: quota.remaining,
    });
  } catch (error) {
    console.error('[FriendController] testFriend error', error);
    return res.status(500).json({ message: 'Could not send emergency contact test messages' });
  }
};

// Delete a friend
exports.deleteFriend = async (req, res) => {
  try {
    const friend = await Friend.findOneAndDelete({
      _id: req.params.id,
      user: req.userId,
    });

    if (!friend) {
      return res.status(404).json({ message: "Friend not found" });
    }

    res.status(200).json({ message: "Friend deleted successfully" });
  } catch (error) {
    res.status(500).json({
      message: "Error deleting friend",
      error: error.message,
    });
  }
};
