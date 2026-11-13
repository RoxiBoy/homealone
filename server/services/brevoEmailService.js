const createEmailBody = (senderName, receiverName) => {
  return `
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>HomeAlone Check-In</title>
      </head>
      <body style="margin:0; padding:0; font-family: Arial, Helvetica, sans-serif; background-color:#f4f6f8;">
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td align="center" style="padding: 24px;">
              <table width="100%" max-width="600px" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:8px; overflow:hidden;">
                
                <!-- Header -->
                <tr>
                  <td style="background:#e53935; color:#ffffff; padding:20px; text-align:center;">
                    <h1 style="margin:0; font-size:22px;">HomeAlone Alert</h1>
                  </td>
                </tr>

                <!-- Body -->
                <tr>
                  <td style="padding:24px; color:#333333;">
                    <p style="font-size:16px; line-height:1.5;">
                      Hi ${receiverName},
                    </p>

                    <p style="font-size:16px; line-height:1.5;">
                      <strong>${senderName}</strong> has not responded to a check-in alarm they set for themselves using <strong>HomeAlone</strong>.
                    </p>

                    <p style="font-size:16px; line-height:1.5;">
                      This message means they may not be okay and could need support.
                    </p>

                    <p style="font-size:16px; line-height:1.5;">
                      Please check on them as soon as possible.
                    </p>

                    <hr style="border:none; border-top:1px solid #dddddd; margin:24px 0;" />

                    <p style="font-size:14px; color:#666666;">
                      If you believe this is an immediate emergency and cannot reach them,
                      consider contacting local emergency services.
                    </p>
                  </td>
                </tr>

                <!-- Footer -->
                <tr>
                  <td style="background:#f0f0f0; padding:16px; text-align:center; font-size:12px; color:#777777;">
                    Sent via HomeAlone • Check-in alert system
                  </td>
                </tr>

              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `;
};


const sendEmail = async (senderName, receiverName, receiverEmail) => {

    const emailBody = createEmailBody(senderName, receiverName) 

    try {

        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                "accept": "application/json",
                "content-type": "application/json",
                "api-key": process.env.BREVO_API_KEY 
            },
            body: JSON.stringify({
                sender: {
                    name: "HomeAlone",
                    email: "saurab.developer@gmail.com"
                },
                to : [
                    {
                        name: receiverName,
                        email: receiverEmail
                    }
                ],
                subject: `HomeAlone alert for ${senderName}`,
                htmlContent: emailBody
            })
        })

        const data = await response.json()

        console.log(`Email sent successfully to email ${receiverEmail}: ${data}`)
        console.log(`[sendEmail] Brevo response:`, JSON.stringify(data, null, 2));
        return {
            ok: true,
            data,
        };
        
    } catch(err) {

        console.log(`Error sending emergency email: ${err}`)
        return {
            ok: false,
            reason: 'send-error',
            error: err?.message || String(err),
        };

    }

}

function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[character]));
}

async function sendBrevoEmail({ receiverName, receiverEmail, subject, text }) {
    if (!process.env.BREVO_API_KEY) {
        return { ok: false, reason: 'brevo-not-configured' };
    }

    try {
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                accept: 'application/json',
                'content-type': 'application/json',
                'api-key': process.env.BREVO_API_KEY,
            },
            body: JSON.stringify({
                sender: { name: 'HomeAlone', email: 'saurab.developer@gmail.com' },
                to: [{ name: receiverName || '', email: receiverEmail }],
                subject,
                textContent: text,
                htmlContent: `<p>${escapeHtml(text).replace(/\n/g, '<br />')}</p>`,
            }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            return { ok: false, reason: 'brevo-error', status: response.status, data };
        }
        return { ok: true, data };
    } catch (error) {
        console.error('[brevoEmailService] Error sending transactional email', error);
        return { ok: false, reason: 'send-error', error: error?.message || String(error) };
    }
}

async function sendPasswordResetCode(receiverName, receiverEmail, code) {
    return sendBrevoEmail({
        receiverName,
        receiverEmail,
        subject: 'Your HomeAlone password reset code',
        text: `Your HomeAlone password reset code is ${code}. It expires in 15 minutes. If you did not request this, you can ignore this email.`,
    });
}

async function sendEmergencyContactTestEmail(userName, receiverName, receiverEmail) {
    return sendBrevoEmail({
        receiverName,
        receiverEmail,
        subject: `HomeAlone emergency contact test for ${userName}`,
        text: `You have been nominated to be the HomeAlone Emergency Contact of ${userName}. Please confirm with ${userName} now that you understand that HomeAlone may call, SMS and email you when HomeAlone has detected unusual inactivity, and that you will attempt to follow the instructions provided at the time. If you do not agree to be the Emergency Contact for ${userName} please contact ${userName} and ask them to remove you from their HomeAlone App.`,
    });
}

async function sendConnectivityAlertEmail(userName, receiverName, receiverEmail) {
    return sendBrevoEmail({
        receiverName,
        receiverEmail,
        subject: `HomeAlone has not connected for ${userName}`,
        text: `HomeAlone has not received a connection from ${userName}'s app for 24 hours. Please contact ${userName} and ask them to open HomeAlone and confirm that monitoring is running.`,
    });
}


module.exports = {
    sendEmail,
    sendPasswordResetCode,
    sendEmergencyContactTestEmail,
    sendConnectivityAlertEmail,
}


