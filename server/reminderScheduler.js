const Reminder = require('./models/Reminder');
const { sendReminderNotification } = require('./services/pushService');
const { hasActiveSubscription } = require('./services/subscriptionAccessService');
const { getEffectiveDndState } = require('./services/sleepWindowService');
const {
  addLocalDays,
  formatHHmm,
  getCheckupContext,
  shouldSendMedicine,
  startOfLocalDay,
} = require('./services/reminderScheduleService');

const SCHEDULER_INTERVAL_MS = 60_000;
const ACTIVE_STATE_FRESH_MS = 2 * 60 * 1000;

function shouldNotifyUser(user, now) {
  if (!user) {
    return false;
  }

  if (!hasActiveSubscription(user, now)) {
    return false;
  }

  if (getEffectiveDndState(user, now).effectiveDnd) {
    return false;
  }

  // While the app is genuinely in the foreground the user is already engaged;
  // avoid stacking a reminder on top of the app they are using.
  if (user.isActive === true && user.lastActiveAt) {
    const lastActiveAt = new Date(user.lastActiveAt);
    if (
      !Number.isNaN(lastActiveAt.getTime()) &&
      now.getTime() - lastActiveAt.getTime() <= ACTIVE_STATE_FRESH_MS
    ) {
      return false;
    }
  }

  return true;
}

async function schedulerTick() {
  const now = new Date();
  const todayStart = startOfLocalDay(now);
  // Widen the query by a day on each side: date-only values are stored at UTC
  // midnight, which can land on the previous local day. The pure helper below
  // applies the exact 0-3 day window.
  const queryStart = addLocalDays(todayStart, -1);
  const queryEnd = addLocalDays(todayStart, 4);
  queryEnd.setHours(23, 59, 59, 999);

  try {
    // --- Medicine Reminders ---
    // Fetch reminders that have a time matching now, then check the per-slot
    // dedupe in JS. A single daily lastNotifiedAt cannot support multiple
    // times per day on its own, so the slot start is used for comparison.
    const medicineReminders = await Reminder.find({
      type: 'Medicine',
      isActive: true,
      times: { $in: [formatHHmm(now)] },
    })
      .populate('user')
      .exec();

    for (const reminder of medicineReminders) {
      try {
        if (!shouldSendMedicine(reminder, now)) {
          continue;
        }
        if (!shouldNotifyUser(reminder.user, now)) {
          continue;
        }

        await sendReminderNotification(reminder.user, reminder, 'medicine');
        reminder.lastNotifiedAt = now;
        await reminder.save();
        console.log(
          '[ReminderScheduler] Sent medicine reminder',
          reminder._id.toString(),
          'for user',
          reminder.user._id.toString(),
        );
      } catch (err) {
        console.error(
          '[ReminderScheduler] Error processing medicine reminder',
          reminder._id.toString(),
          err,
        );
      }
    }

    // --- Checkup Reminders ---
    const checkupReminders = await Reminder.find({
      type: 'Checkup',
      isActive: true,
      date: { $gte: queryStart, $lte: queryEnd },
    })
      .populate('user')
      .exec();

    for (const reminder of checkupReminders) {
      try {
        const context = getCheckupContext(reminder, now);
        if (!context) {
          continue;
        }
        if (!shouldNotifyUser(reminder.user, now)) {
          continue;
        }

        await sendReminderNotification(reminder.user, reminder, context);
        reminder.lastNotifiedAt = now;
        await reminder.save();
        console.log(
          '[ReminderScheduler] Sent checkup reminder',
          reminder._id.toString(),
          'context',
          context,
          'for user',
          reminder.user._id.toString(),
        );
      } catch (err) {
        console.error(
          '[ReminderScheduler] Error processing checkup reminder',
          reminder._id.toString(),
          err,
        );
      }
    }
  } catch (err) {
    console.error('[ReminderScheduler] Error in schedulerTick', err);
  }
}

function startReminderScheduler() {
  console.log('[ReminderScheduler] Starting scheduler aligned to minute boundaries');

  // Align each run to the top of the minute. A drifting setInterval can skip a
  // configured "HH:mm" slot entirely, which for a medicine reminder means a
  // missed dose notification.
  const scheduleNextTick = () => {
    const now = new Date();
    const msIntoMinute = now.getSeconds() * 1000 + now.getMilliseconds();
    const delay = Math.max(1000, SCHEDULER_INTERVAL_MS - msIntoMinute);

    setTimeout(async () => {
      try {
        await schedulerTick();
      } finally {
        scheduleNextTick();
      }
    }, delay);
  };

  scheduleNextTick();
}

module.exports = {
  schedulerTick,
  startReminderScheduler,
};