const { twilio, getTwilioClient } = require('./twilioClient');

const getFromNumber = () => process.env.TWILIO_VOICE_PHONE_NO || process.env.TWILIO_PHONE_NO;

const buildEmergencyCallTwiml = ({ userName, recipientName }) => {
  const response = new twilio.twiml.VoiceResponse();

  const greeting = recipientName ? `Hello ${recipientName}. ` : '';
  const message =
    `${greeting}This is an automated alert from HomeAlone. ` +
    `Your friend ${userName} has not responded to an alarm they set for themselves. ` +
    `Please check on them as soon as possible.`;

  response.say({ voice: 'alice', language: 'en-US' }, message);
  response.pause({ length: 1 });
  response.say({ voice: 'alice', language: 'en-US' }, `Repeating. ${message}`);

  return response.toString();
};

const placeEmergencyCall = async (userName, toPhoneNumber, recipientName) => {
  const twilioClient = getTwilioClient();
  const from = getFromNumber();

  if (!twilioClient || !from) {
    console.log('[voiceCallService] Twilio Voice not configured - skipping call');
    return { ok: false, reason: 'twilio-not-configured' };
  }

  try {
    const twiml = buildEmergencyCallTwiml({ userName, recipientName });

    const call = await twilioClient.calls.create({
      to: toPhoneNumber,
      from,
      twiml,
    });

    console.log(
      `[voiceCallService] Call placed (sid=${call.sid}) for user ${userName} to contact ${toPhoneNumber}`,
    );

    return { ok: true, sid: call.sid };
  } catch (err) {
    console.error(`[voiceCallService] Error placing emergency call: ${err}`);
    return { ok: false, reason: 'call-error', error: err?.message || String(err) };
  }
};

const placeEmergencyContactTestCall = async (userName, toPhoneNumber, recipientName) => {
  const twilioClient = getTwilioClient();
  const from = getFromNumber();

  if (!twilioClient || !from) {
    console.log('[voiceCallService] Twilio Voice not configured - skipping contact test call');
    return { ok: false, reason: 'twilio-not-configured' };
  }

  try {
    const response = new twilio.twiml.VoiceResponse();
    const message =
      `You have been nominated to be the HomeAlone Emergency Contact of ${userName}. ` +
      `Please confirm with ${userName} now that you understand that HomeAlone may call, SMS and email you ` +
      'when HomeAlone has detected unusual inactivity, and that you will attempt to follow the instructions provided at the time. ' +
      `If you do not agree to be the Emergency Contact for ${userName}, please contact ${userName} and ask them to remove you from their HomeAlone App.`;
    response.say({ voice: 'alice', language: 'en-US' }, recipientName ? `Hello ${recipientName}. ${message}` : message);

    const call = await twilioClient.calls.create({
      to: toPhoneNumber,
      from,
      twiml: response.toString(),
    });
    return { ok: true, sid: call.sid };
  } catch (err) {
    console.error(`[voiceCallService] Error placing contact test call: ${err}`);
    return { ok: false, reason: 'call-error', error: err?.message || String(err) };
  }
};

module.exports = {
  placeEmergencyCall,
  buildEmergencyCallTwiml,
  placeEmergencyContactTestCall,
};
