const { GRACE_PERIOD_MS } = require('../config/constants');

const DEFAULT_PROMPT_DELIVERY_GRACE_MS = 2 * 60 * 1000;
const configuredGraceMs = Number(
  process.env.CHECKIN_PROMPT_DELIVERY_GRACE_MS ?? process.env.CHECKIN_PROMPT_DISPLAY_GRACE_MS,
);
const PROMPT_DELIVERY_GRACE_MS =
  Number.isFinite(configuredGraceMs) && configuredGraceMs >= 0
    ? configuredGraceMs
    : DEFAULT_PROMPT_DELIVERY_GRACE_MS;

function buildPromptDeadlines(createdAt, countdownMinutes) {
  const createdMs = new Date(createdAt).getTime();
  const countdownMs = Math.max(1, Number(countdownMinutes) || 2) * 60 * 1000;
  const responseDeadline = new Date(createdMs + countdownMs);
  return {
    responseDeadline,
    escalationDeadline: new Date(responseDeadline.getTime() + PROMPT_DELIVERY_GRACE_MS),
  };
}

function getSessionEscalationDeadline(session) {
  if (session?.escalationDeadline) {
    return new Date(session.escalationDeadline);
  }
  const responseMs = new Date(session?.responseDeadline || 0).getTime();
  return new Date(responseMs + GRACE_PERIOD_MS);
}

module.exports = {
  DEFAULT_PROMPT_DELIVERY_GRACE_MS,
  PROMPT_DELIVERY_GRACE_MS,
  buildPromptDeadlines,
  getSessionEscalationDeadline,
};
