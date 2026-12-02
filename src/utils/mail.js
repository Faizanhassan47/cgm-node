'use strict';

const nodemailer = require('nodemailer');

function smtp() {
  const port = Number(process.env.SMTP_PORT || 465);
  const ssl =
    String(process.env.SMTP_SSL || '').toLowerCase() === 'true' || port === 465;
  return {
    host: process.env.SMTP_HOST || '',
    port,
    secure: ssl,
    tlsInsecure: String(process.env.SMTP_TLS_INSECURE || '').toLowerCase() === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    fromEmail: String(process.env.SMTP_FROM_EMAIL || 'cgm@gms-world.co').replace(
      /^['"]|['"]$/g,
      '',
    ),
    fromName: String(process.env.SMTP_FROM_NAME || 'Circle CGM').replace(/^['"]|['"]$/g, ''),
  };
}

function isConfigured() {
  const s = smtp();
  return Boolean(s.host && s.user && s.pass);
}

function transporter() {
  const s = smtp();
  return nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: { user: s.user, pass: s.pass },
    tls: {
      rejectUnauthorized: !s.tlsInsecure,
      servername: s.host,
    },
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 12_000,
  });
}

async function sendMail({ to, subject, text, html }) {
  if (!isConfigured()) {
    console.warn(`[MAIL] SMTP not configured - skipped email to ${to}: ${subject}`);
    return false;
  }
  const s = smtp();
  const fromName = s.fromName.replace(/"/g, '');
  await transporter().sendMail({
    from: `"${fromName}" <${s.fromEmail}>`,
    to,
    subject,
    text,
    html,
  });
  console.log(`[MAIL] Sent to ${to}: ${subject}`);
  return true;
}

async function sendVerificationOtp(fullName, email, otp) {
  const subject = `${otp} is your Circle verification code`;
  const text =
    `Hello ${fullName},\n\nYour Circle email verification code is: ${otp}\n\n` +
    `This 6-digit code expires in 15 minutes. Never share it with anyone.\n` +
    `If you did not create a Circle account, ignore this email.\n\nBest regards,\nCircle Support`;
  try {
    await sendMail({ to: email, subject, text });
  } catch (err) {
    console.error(`[MAIL] Verification failed for ${email}:`, err.message || err);
  }
}

async function sendPasswordResetOtp(email, otp) {
  const subject = `${otp} is your Circle password reset code`;
  const text =
    `Hello,\n\nYour Circle password reset code is: ${otp}\n\n` +
    `This 6-digit verification code expires in 15 minutes. Never share it with anyone.\n` +
    `If you did not request a password reset, please ignore this email.\n\nBest regards,\nCircle Support`;
  try {
    await sendMail({ to: email, subject, text });
  } catch (err) {
    console.error(`[MAIL] Password reset failed for ${email}:`, err.message || err);
  }
}

module.exports = {
  isConfigured,
  sendMail,
  sendVerificationOtp,
  sendPasswordResetOtp,
};