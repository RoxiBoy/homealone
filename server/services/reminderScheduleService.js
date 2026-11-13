// Pure scheduling helpers for reminders. Keeping these separate makes the
// time-window logic testable without a database or a running scheduler.

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const UPCOMING_APPOINTMENT_TRIGGER = '08:00';
const CHECKUP_ADVANCE_DAYS = 3;

function pad(n) {
  return String(n).padStart(2, '0');
}

function formatHHmm(date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function startOfLocalDay(date = new Date()) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

// A date-only value (for example "2026-11-16") is parsed by JavaScript as UTC
// midnight. In timezones behind UTC that becomes the previous local day, which
// would shift every checkup by one day. Treat UTC-midnight values as calendar
// dates in local time.
function toCalendarDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const isUtcMidnight =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  if (isUtcMidnight) {
    return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  }

  return date;
}

function addLocalDays(date, days) {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

function getSlotStart(now, hhmm) {
  const [hours, minutes] = hhmm.split(':').map(Number);
  const slot = new Date(now);
  slot.setHours(hours, minutes, 0, 0);
  return slot;
}

function isSameLocalDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function calendarDayDiff(from, to) {
  const fromStart = startOfLocalDay(from).getTime();
  const toStart = startOfLocalDay(to).getTime();
  return Math.round((toStart - fromStart) / (24 * 60 * 60 * 1000));
}

function isValidTime(value) {
  return typeof value === 'string' && TIME_PATTERN.test(value.trim());
}

function normalizeTimes(times) {
  if (!Array.isArray(times)) {
    return null;
  }

  const normalized = times
    .filter(value => typeof value === 'string')
    .map(value => value.trim())
    .filter(Boolean);

  if (normalized.some(value => !isValidTime(value))) {
    return null;
  }

  return Array.from(new Set(normalized)).sort();
}

/**
 * A medicine reminder is due when the current "HH:mm" is one of its configured
 * times and it has not already been sent for this time slot today.
 */
function shouldSendMedicine(reminder, now = new Date(), lastNotifiedAt = reminder?.lastNotifiedAt) {
  const times = Array.isArray(reminder?.times) ? reminder.times : [];
  const currentTime = formatHHmm(now);

  if (!times.includes(currentTime)) {
    return false;
  }

  if (!lastNotifiedAt) {
    return true;
  }

  const notifiedAt = new Date(lastNotifiedAt);
  if (Number.isNaN(notifiedAt.getTime())) {
    return true;
  }

  const slotStart = getSlotStart(now, currentTime);
  return notifiedAt.getTime() < slotStart.getTime();
}

/**
 * Returns the notification context for a checkup, or null when it is not due.
 *
 * - appointment day at the appointment time -> `appointment-now`
 * - 1-3 days before at 08:00 -> `appointment-upcoming`
 */
function getCheckupContext(reminder, now = new Date(), lastNotifiedAt = reminder?.lastNotifiedAt) {
  if (!reminder?.date || !isValidTime(reminder.time)) {
    return null;
  }

  const appointmentDate = toCalendarDate(reminder.date);
  if (!appointmentDate) {
    return null;
  }

  const daysAhead = calendarDayDiff(now, appointmentDate);
  if (daysAhead < 0 || daysAhead > CHECKUP_ADVANCE_DAYS) {
    return null;
  }

  const currentTime = formatHHmm(now);

  if (lastNotifiedAt) {
    const notifiedAt = new Date(lastNotifiedAt);
    if (!Number.isNaN(notifiedAt.getTime())) {
      const slotStart = getSlotStart(now, currentTime);
      if (notifiedAt.getTime() >= slotStart.getTime()) {
        return null;
      }
    }
  }

  if (daysAhead === 0) {
    return currentTime === reminder.time ? 'appointment-now' : null;
  }

  return currentTime === UPCOMING_APPOINTMENT_TRIGGER ? 'appointment-upcoming' : null;
}

module.exports = {
  CHECKUP_ADVANCE_DAYS,
  UPCOMING_APPOINTMENT_TRIGGER,
  addLocalDays,
  calendarDayDiff,
  formatHHmm,
  getCheckupContext,
  getSlotStart,
  isSameLocalDay,
  isValidTime,
  normalizeTimes,
  shouldSendMedicine,
  startOfLocalDay,
  toCalendarDate,
};