const mongoose = require('mongoose');

const checkInSessionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    status: {
      type: String,
      enum: ['pending', 'ok', 'emergency', 'expired'],
      default: 'pending',
    },
    resolutionReason: {
      type: String,
      enum: [
        null,
        'ok',
        'manual_emergency',
        'timeout_emergency',
        'activity',
        'activity_reset',
        'sleep_window',
        'suppressed',
        'user_logout',
        'token_expired',
      ],
      default: null,
    },
    responseDeadline: {
      type: Date,
      required: true,
    },
    responseDurationMs: {
      type: Number,
      default: null,
    },
    // Additive prompt-delivery window fields. Old sessions remain valid and
    // use the legacy responseDeadline fallback until they finish.
    promptedAt: {
      type: Date,
      default: null,
    },
    escalationDeadline: {
      type: Date,
      default: null,
    },
    resolvedAt: {
      type: Date,
    },
    // Evidence that resolved a pending session without a user tap.
    activityAt: {
      type: Date,
      default: null,
    },
    activitySource: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

const CheckInSession = mongoose.model('CheckInSession', checkInSessionSchema);

module.exports = CheckInSession;
