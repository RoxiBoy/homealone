const Reminder = require('../models/Reminder');
const { isValidTime, normalizeTimes } = require('../services/reminderScheduleService');

const REMINDER_TYPES = new Set(['Medicine', 'Checkup']);

function validateReminderPayload({ title, type, times, time, date }) {
  if (typeof title !== 'string' || !title.trim()) {
    return 'Reminder title is required';
  }

  if (!REMINDER_TYPES.has(type)) {
    return 'Reminder type must be Medicine or Checkup';
  }

  if (type === 'Medicine') {
    const normalizedTimes = normalizeTimes(times);
    if (!normalizedTimes || normalizedTimes.length === 0) {
      return 'Medicine reminders require at least one time in HH:mm format';
    }
    return null;
  }

  if (!date || Number.isNaN(new Date(date).getTime())) {
    return 'Checkup reminders require a valid date';
  }

  if (!isValidTime(time)) {
    return 'Checkup reminders require a time in HH:mm format';
  }

  return null;
}

// Get all reminders for a user
exports.getReminders = async (req, res) => {
  try {
    const reminders = await Reminder.find({
      user: req.userId,
      isActive: true,
    });

    res.status(200).json(reminders);
  } catch (error) {
    res.status(500).json({
      message: 'Error fetching reminders',
      error: error.message,
    });
  }
};

// Get a specific reminder
exports.getReminder = async (req, res) => {
  try {
    const reminder = await Reminder.findOne({
      _id: req.params.id,
      user: req.userId,
    });

    if (!reminder) {
      return res.status(404).json({ message: 'Reminder not found' });
    }

    res.status(200).json(reminder);
  } catch (error) {
    res.status(500).json({
      message: 'Error fetching reminder',
      error: error.message,
    });
  }
};

// Create a new reminder
exports.createReminder = async (req, res) => {
  try {
    const {
      title,
      type,
      dosage,
      times,
      time,
      date,
      address,
      notes,
    } = req.body;

    const validationError = validateReminderPayload({ title, type, times, time, date });
    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    const reminder = new Reminder({
      user: req.userId,
      title: title.trim(),
      type,
      dosage,
      times: type === 'Medicine' ? normalizeTimes(times) : undefined,
      time,
      date,
      address,
      notes,
    });

    await reminder.save();

    res.status(201).json(reminder);
  } catch (error) {
    res.status(500).json({
      message: 'Error creating reminder',
      error: error.message,
    });
  }
};

// Update a reminder
exports.updateReminder = async (req, res) => {
  try {
    const existing = await Reminder.findOne({
      _id: req.params.id,
      user: req.userId,
    });

    if (!existing) {
      return res.status(404).json({ message: 'Reminder not found' });
    }

    const {
      title,
      type,
      dosage,
      times,
      time,
      date,
      address,
      notes,
    } = req.body;

    const nextType = type !== undefined ? type : existing.type;
    const nextTitle = title !== undefined ? title : existing.title;
    const nextTimes = times !== undefined ? times : existing.times;
    const nextTime = time !== undefined ? time : existing.time;
    const nextDate = date !== undefined ? date : existing.date;

    const validationError = validateReminderPayload({
      title: nextTitle,
      type: nextType,
      times: nextTimes,
      time: nextTime,
      date: nextDate,
    });
    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    const update = {};
    if (title !== undefined) update.title = title.trim();
    if (type !== undefined) update.type = type;
    if (dosage !== undefined) update.dosage = dosage;
    if (address !== undefined) update.address = address;
    if (notes !== undefined) update.notes = notes;
    if (time !== undefined) update.time = time;
    if (date !== undefined) update.date = date || null;
    if (times !== undefined || nextType === 'Medicine') {
      update.times = normalizeTimes(nextTimes);
    }

    const reminder = await Reminder.findOneAndUpdate(
      { _id: req.params.id, user: req.userId },
      update,
      { new: true, runValidators: true }
    );

    res.status(200).json(reminder);
  } catch (error) {
    res.status(500).json({
      message: 'Error updating reminder',
      error: error.message,
    });
  }
};

// Delete a reminder (soft delete)
exports.deleteReminder = async (req, res) => {
  try {
    const reminder = await Reminder.findOneAndUpdate(
      { _id: req.params.id, user: req.userId },
      { isActive: false },
      { new: true }
    );

    if (!reminder) {
      return res.status(404).json({ message: 'Reminder not found' });
    }

    res.status(200).json({ message: 'Reminder deleted successfully' });
  } catch (error) {
    res.status(500).json({
      message: 'Error deleting reminder',
      error: error.message,
    });
  }
};