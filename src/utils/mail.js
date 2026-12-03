'use strict';

const nodemailer = require('nodemailer');

function stripQuotes(value) {
  return String(value || '').replace(/^['"]|['"]$/g, '').trim();
}

function smtp() {
  const port = Number(process.env.SMTP_PORT || 465);
  const ssl =
    String(process.env.SMTP_SSL || '').toLowerCase() === 'true' || port === 465;
  return {
    host: stripQuotes(process.env.SMTP_HOST),
    port,
    secure: ssl,
    // Port 587 expects STARTTLS; require it so we never send AUTH in cleartext.
    requireTLS: !ssl && (port === 587 || port === 25),
    tlsInsecure: String(process.env.SMTP_TLS_INSECURE || '').toLowerCase() === 'true',
    user: stripQuotes(process.env.SMTP_USER),
    pass: stripQuotes(process.env.SMTP_PASS),
    fromEmail: stripQuotes(process.env.SMTP_FROM_EMAIL || 'cgm@gms-world.co'),
    fromName: stripQuotes(process.env.SMTP_FROM_NAME || 'Circle CGM'),
  };
}

function isConfigured() {
  const s = smtp();
  return Boolean(s.host && s.user && s.pass);
}

let sharedTransporter = null;
let sharedTransporterKey = '';

function transporter() {
  const s = smtp();
  const key = `${s.host}|${s.port}|${s.secure}|${s.user}|${s.pass}|${s.tlsInsecure}`;
  if (sharedTransporter && sharedTransporterKey === key) {
    return sharedTransporter;
  }

  sharedTransporter = nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    requireTLS: s.requireTLS,
    auth: { user: s.user, pass: s.pass },
    tls: {
      rejectUnauthorized: !s.tlsInsecure,
      servername: s.host,
    },
    // iPage/cloudfilter SMTP can be slow on first TLS handshake.
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 30_000,
    pool: true,
    maxConnections: 2,
    maxMessages: 20,
  });
  sharedTransporterKey = key;
  return sharedTransporter;
}

async function sendMail({ to, subject, text, html }) {
  if (!isConfigured()) {
    console.warn(`[MAIL] SMTP not configured - skipped email to ${to}: ${subject}`);
    return false;
  }
  const s = smtp();
  const fromName = s.fromName.replace(/"/g, '');
  try {
    const info = await transporter().sendMail({
      from: `"${fromName}" <${s.fromEmail}>`,
      to,
      subject,
      text,
      html,
    });
    console.log(
      `[MAIL] Sent to ${to}: ${subject}` +
        (info && info.messageId ? ` (id=${info.messageId})` : ''),
    );
    return true;
  } catch (err) {
    // Drop pooled transport so the next send gets a fresh connection.
    try {
      sharedTransporter?.close?.();
    } catch {
      /* ignore */
    }
    sharedTransporter = null;
    sharedTransporterKey = '';
    throw err;
  }
}

async function sendVerificationOtp(fullName, email, otp) {
  const subject = `${otp} is your Circle verification code`;
  const text =
    `Hello ${fullName},\n\nYour Circle email verification code is: ${otp}\n\n` +
    `This 6-digit code expires in 15 minutes. Never share it with anyone.\n` +
    `If you did not create a Circle account, ignore this email.\n\nBest regards,\nCircle Support`;
  try {
    const sent = await sendMail({ to: email, subject, text });
    if (!sent) {
      console.error(
        `[MAIL] Verification OTP for ${email} was not sent (SMTP not configured).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(`[MAIL] Verification failed for ${email}:`, err.message || err);
    return false;
  }
}

async function sendPasswordResetOtp(email, otp) {
  const subject = `${otp} is your Circle password reset code`;
  const text =
    `Hello,\n\nYour Circle password reset code is: ${otp}\n\n` +
    `This 6-digit verification code expires in 15 minutes. Never share it with anyone.\n` +
    `If you did not request a password reset, please ignore this email.\n\nBest regards,\nCircle Support`;
  try {
    const sent = await sendMail({ to: email, subject, text });
    if (!sent) {
      console.error(
        `[MAIL] Password-reset OTP for ${email} was not sent (SMTP not configured).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(`[MAIL] Password reset failed for ${email}:`, err.message || err);
    return false;
  }
}

module.exports = {
  isConfigured,
  sendMail,
  sendVerificationOtp,
  sendPasswordResetOtp,
};
