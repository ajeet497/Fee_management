
const BREVO_API_URL = "https://api.brevo.com/v3";

async function sendEmail({ to, subject, text, html }) {
  const apiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.BREVO_SENDER_EMAIL;

  if (!apiKey || !senderEmail) {
    throw new Error("Brevo API key or sender email is missing.");
  }

  const response = await fetch(`${BREVO_API_URL}/smtp/email`, {
    method: "POST",
    headers: {
      "api-key": apiKey,
      "accept": "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sender: {
        name: "School Management System",
        email: senderEmail,
      },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      `Brevo API error (${response.status}): ${JSON.stringify(result)}`
    );
  }

  return {
    accepted: [to],
    rejected: [],
    messageId: result.messageId,
  };
}

async function verifySmtpConnection() {
  const response = await fetch(`${BREVO_API_URL}/account`, {
    headers: {
      "api-key": process.env.BREVO_API_KEY,
      "accept": "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(`Brevo API verification failed: ${response.status}`);
  }

  return true;
}

module.exports = {
  sendEmail,
  verifySmtpConnection,
};
