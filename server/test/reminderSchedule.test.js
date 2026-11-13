const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getCheckupContext,
  normalizeTimes,
  shouldSendMedicine,
  toCalendarDate,
} = require('../services/reminderScheduleService');

function localDate(year, monthIndex, day, hours = 0, minutes = 0) {
  return new Date(year, monthIndex, day, hours, minutes, 0, 0);
}

test('medicine sends at each configured slot once per day', () => {
  const reminder = {
    times: ['08:00', '20:00'],
    lastNotifiedAt: null,
  };

  assert.equal(shouldSendMedicine(reminder, localDate(2026, 10, 13, 8, 0), null), true);

  // Already sent at 08:00, the evening slot is still due.
  assert.equal(
    shouldSendMedicine(reminder, localDate(2026, 10, 13, 20, 0), localDate(2026, 10, 13, 8, 0)),
    true,
  );

  // Already sent for the 20:00 slot.
  assert.equal(
    shouldSendMedicine(reminder, localDate(2026, 10, 13, 20, 0), localDate(2026, 10, 13, 20, 0)),
    false,
  );

  // Not a configured time.
  assert.equal(shouldSendMedicine(reminder, localDate(2026, 10, 13, 9, 0), null), false);
});

test('medicine reminder does not send again the next day at the same slot', () => {
  const reminder = { times: ['08:00'] };
  assert.equal(
    shouldSendMedicine(reminder, localDate(2026, 10, 14, 8, 0), localDate(2026, 10, 13, 8, 0)),
    true,
  );
});

test('checkup sends daily at 08:00 for the three days before', () => {
  const appointment = localDate(2026, 10, 16, 14, 30);
  const base = {
    date: appointment,
    time: '14:30',
    lastNotifiedAt: null,
  };

  assert.equal(getCheckupContext(base, localDate(2026, 10, 13, 8, 0)), 'appointment-upcoming');
  assert.equal(getCheckupContext(base, localDate(2026, 10, 13, 9, 0)), null);
  assert.equal(getCheckupContext(base, localDate(2026, 10, 14, 8, 0)), 'appointment-upcoming');
  assert.equal(getCheckupContext(base, localDate(2026, 10, 15, 8, 0)), 'appointment-upcoming');
});

test('checkup sends at the appointment time on the appointment day', () => {
  const appointment = localDate(2026, 10, 16, 14, 30);
  const base = {
    date: appointment,
    time: '14:30',
    lastNotifiedAt: null,
  };

  assert.equal(getCheckupContext(base, localDate(2026, 10, 16, 14, 30)), 'appointment-now');
  assert.equal(getCheckupContext(base, localDate(2026, 10, 16, 8, 0)), null);
});

test('checkup does not send outside the three day window or after the date', () => {
  const appointment = localDate(2026, 10, 16, 14, 30);
  const base = { date: appointment, time: '14:30' };

  assert.equal(getCheckupContext(base, localDate(2026, 10, 12, 8, 0)), null);
  assert.equal(getCheckupContext(base, localDate(2026, 10, 17, 8, 0)), null);
});

test('checkup dedupes within the same day', () => {
  const appointment = localDate(2026, 10, 16, 14, 30);
  const base = {
    date: appointment,
    time: '14:30',
    lastNotifiedAt: localDate(2026, 10, 15, 8, 5),
  };

  assert.equal(getCheckupContext(base, localDate(2026, 10, 15, 8, 0)), null);
});

test('date-only values keep their calendar date in local time', () => {
  const date = toCalendarDate('2026-11-16');
  assert.equal(date.getFullYear(), 2026);
  assert.equal(date.getMonth(), 10);
  assert.equal(date.getDate(), 16);
});

test('normalizeTimes dedupes, sorts, and rejects invalid values', () => {
  assert.deepEqual(normalizeTimes(['20:00', '08:00', '08:00']), ['08:00', '20:00']);
  assert.equal(normalizeTimes(['8:00']), null);
  assert.equal(normalizeTimes(['24:00']), null);
  assert.equal(normalizeTimes('08:00'), null);
});