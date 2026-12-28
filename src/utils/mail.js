'use strict';

const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

const MAIL_ROOT = path.join(__dirname, '..', '..', 'mail');
const TEMPLATE_DIR = path.join(MAIL_ROOT, 'templates');
const ASSET_DIR = path.join(MAIL_ROOT, 'assets');
const OTP_EXPIRES_MINUTES = 15;
const DASHBOARD_WEB_URL = 'https://circle-dashboard.gms-world.com';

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
    requireTLS: !ssl && (port === 587 || port === 25),
    tlsInsecure:
      String(process.env.SMTP_TLS_INSECURE || '').toLowerCase() === 'true',
    user: stripQuotes(process.env.SMTP_USER),
    pass: stripQuotes(process.env.SMTP_PASS),
    fromEmail: stripQuotes(process.env.SMTP_FROM_EMAIL || 'cgm@gms-world.co'),
    fromName: stripQuotes(process.env.SMTP_FROM_NAME || 'Circle CGM'),
  };
}

function hostnameOf(value) {
  try {
    const raw = stripQuotes(value);
    if (!raw) return '';
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return url.hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Reset emails must open the Circle dashboard, never the marketing site. */
function dashboardWebUrl() {
  const configured = stripQuotes(process.env.PUBLIC_WEB_URL).replace(/\/$/, '');
  if (hostnameOf(configured) === 'circle-dashboard.gms-world.com') {
    return configured.replace(/\/reset-password$/i, '');
  }
  return DASHBOARD_WEB_URL;
}

function siteLinks() {
  const web = dashboardWebUrl();
  return {
    webUrl: web,
    appUrl: stripQuotes(process.env.APP_DEEP_LINK || process.env.PUBLIC_APP_URL) || web,
    privacyUrl: stripQuotes(process.env.PRIVACY_URL) || `${web}/privacy`,
    supportUrl: stripQuotes(process.env.SUPPORT_URL) || `${web}/support`,
  };
}

function buildPasswordResetUrl(token) {
  return `${dashboardWebUrl()}/reset-password?token=${encodeURIComponent(token)}`;
}

function isConfigured() {
  const s = smtp();
  return Boolean(s.host && s.user && s.pass);
}

let sharedTransporter = null;
let sharedTransporterKey = '';
const templateCache = new Map();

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

function loadTemplate(name) {
  if (templateCache.has(name)) return templateCache.get(name);
  const file = path.join(TEMPLATE_DIR, name);
  const html = fs.readFileSync(file, 'utf8');
  templateCache.set(name, html);
  return html;
}

function otpBoxesHtml(otp) {
  const digits = String(otp || '')
    .replace(/\D/g, '')
    .padEnd(6, '·')
    .slice(0, 6)
    .split('');
  const cells = digits
    .map(
      (d) =>
        `<td style="padding:0 4px;"><div style="width:40px;height:48px;line-height:48px;text-align:center;background:#ffffff;border:1px solid #f0c4bf;border-radius:10px;font-size:22px;font-weight:700;color:#111111;font-family:Arial,Helvetica,sans-serif;">${d}</div></td>`,
    )
    .join('');
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto;"><tr>${cells}</tr></table>`;
}

function fillTemplate(html, vars) {
  let out = html;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`{{${key}}}`).join(String(value ?? ''));
  }
  return out;
}

function brandAttachments() {
  const attachments = [];
  const logo = path.join(ASSET_DIR, 'circle_logo.png');
  const mark = path.join(ASSET_DIR, 'circle_mark.png');
  if (fs.existsSync(logo)) {
    attachments.push({
      filename: 'circle_logo.png',
      path: logo,
      cid: 'circle_logo',
      contentDisposition: 'inline',
    });
  }
  // Prefer mark when reasonably small; oversized PNGs (700KB+) hurt deliverability.
  let markPath = logo;
  if (fs.existsSync(mark)) {
    const size = fs.statSync(mark).size;
    markPath = size <= 200_000 ? mark : logo;
  }
  if (fs.existsSync(markPath)) {
    attachments.push({
      filename: 'circle_mark.png',
      path: markPath,
      cid: 'circle_mark',
      contentDisposition: 'inline',
    });
  }
  return attachments;
}

async function sendMail({ to, subject, text, html, attachments }) {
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
      attachments: attachments || undefined,
    });
    console.log(
      `[MAIL] Sent to ${to}: ${subject}` +
        (info && info.messageId ? ` (id=${info.messageId})` : ''),
    );
    return true;
  } catch (err) {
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

function commonVars(extra = {}) {
  const links = siteLinks();
  return {
    YEAR: String(new Date().getUTCFullYear()),
    EXPIRES_MINUTES: String(OTP_EXPIRES_MINUTES),
    PRIVACY_URL: links.privacyUrl,
    SUPPORT_URL: links.supportUrl,
    APP_URL: links.appUrl,
    ...extra,
  };
}

async function sendVerificationOtp(fullName, email, otp) {
  const subject = `${otp} is your Circle verification code`;
  const text =
    `Hello ${fullName},\n\nYour Circle email verification code is: ${otp}\n\n` +
    `This 6-digit code expires in ${OTP_EXPIRES_MINUTES} minutes. Never share it with anyone.\n` +
    `If you did not create a Circle account, ignore this email.\n\nBest regards,\nCircle Support`;
  const html = fillTemplate(loadTemplate('verify-email.html'), commonVars({
    OTP_BOXES: otpBoxesHtml(otp),
  }));
  try {
    const sent = await sendMail({
      to: email,
      subject,
      text,
      html,
      attachments: brandAttachments(),
    });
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

async function sendPasswordResetLink(email, resetUrl) {
  const subject = 'Reset your Circle password';
  const text =
    `Hello,\n\nUse the Reset password button in this email to choose a new Circle password.\n\n` +
    `This link expires in ${OTP_EXPIRES_MINUTES} minutes. If you did not request a password reset, please ignore this email.\n\nBest regards,\nCircle Support`;
  const html = fillTemplate(loadTemplate('password-reset-link.html'), commonVars({
    RESET_URL: resetUrl,
  }));
  try {
    const sent = await sendMail({
      to: email,
      subject,
      text,
      html,
      attachments: brandAttachments(),
    });
    if (!sent) {
      console.error(
        `[MAIL] Password-reset link for ${email} was not sent (SMTP not configured).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(
      `[MAIL] Password reset link failed for ${email}:`,
      err.message || err,
    );
    return false;
  }
}

async function sendPasswordResetOtp(email, otp) {
  const subject = `${otp} is your Circle password reset code`;
  const text =
    `Hello,\n\nYour Circle password reset code is: ${otp}\n\n` +
    `This 6-digit verification code expires in ${OTP_EXPIRES_MINUTES} minutes. Never share it with anyone.\n` +
    `If you did not request a password reset, please ignore this email.\n\nBest regards,\nCircle Support`;
  const html = fillTemplate(loadTemplate('password-reset.html'), commonVars({
    OTP_BOXES: otpBoxesHtml(otp),
  }));
  try {
    const sent = await sendMail({
      to: email,
      subject,
      text,
      html,
      attachments: brandAttachments(),
    });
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

async function sendWelcomeEmail(fullName, email) {
  const name = String(fullName || '').trim();
  const subject = 'Welcome to Circle';
  const text =
    `Welcome to Circle${name ? `, ${name}` : ''}!\n\n` +
    `Your account is ready. Open the Circle app to connect your CGM sensor, ` +
    `monitor glucose trends, set alerts, and join your Family Circle.\n\n` +
    `Thank you for being part of Circle.\n\nBest regards,\nCircle Support`;
  const html = fillTemplate(
    loadTemplate('welcome.html'),
    commonVars({
      NAME_SUFFIX: name ? `, ${name.split(/\s+/)[0]}` : '',
    }),
  );
  try {
    const sent = await sendMail({
      to: email,
      subject,
      text,
      html,
      attachments: brandAttachments(),
    });
    if (!sent) {
      console.error(
        `[MAIL] Welcome email for ${email} was not sent (SMTP not configured).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(`[MAIL] Welcome email failed for ${email}:`, err.message || err);
    return false;
  }
}

async function sendFamilyCodeEmail(fullName, email, familyCode) {
  const name = String(fullName || '').trim();
  const code = String(familyCode || '').trim();
  const subject = 'Your Circle Family invite code';
  const text =
    `Hello${name ? ` ${name.split(/\s+/)[0]}` : ''},\n\n` +
    `Your Family Circle is ready. Share this invite code with caregivers:\n\n` +
    `${code}\n\n` +
    `Anyone with this code can join your circle in the Circle app.\n\n` +
    `Best regards,\nCircle Support`;
  const html = fillTemplate(
    loadTemplate('family-code.html'),
    commonVars({
      NAME_SUFFIX: name ? `, ${name.split(/\s+/)[0]}` : '',
      FAMILY_CODE: code,
    }),
  );
  try {
    const sent = await sendMail({
      to: email,
      subject,
      text,
      html,
      attachments: brandAttachments(),
    });
    if (!sent) {
      console.error(
        `[MAIL] Family-code email for ${email} was not sent (SMTP not configured).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(`[MAIL] Family-code email failed for ${email}:`, err.message || err);
    return false;
  }
}

async function sendSensorUnpairOtp(email, otp) {
  const subject = `${otp} is your Circle sensor removal code`;
  const text =
    `Hello,\n\nYour Circle sensor removal verification code is: ${otp}\n\n` +
    `This 6-digit code expires in ${OTP_EXPIRES_MINUTES} minutes. Never share it with anyone.\n` +
    `If you did not request permanent sensor unpair, ignore this email.\n\nBest regards,\nCircle Support`;
  const html = fillTemplate(loadTemplate('sensor-unpair.html'), commonVars({
    OTP_BOXES: otpBoxesHtml(otp),
  }));
  try {
    const sent = await sendMail({
      to: email,
      subject,
      text,
      html,
      attachments: brandAttachments(),
    });
    if (!sent) {
      console.error(
        `[MAIL] Sensor-unpair OTP for ${email} was not sent (SMTP not configured).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(`[MAIL] Sensor-unpair OTP failed for ${email}:`, err.message || err);
    return false;
  }
}

module.exports = {
  isConfigured,
  sendMail,
  sendVerificationOtp,
  sendPasswordResetOtp,
  sendPasswordResetLink,
  buildPasswordResetUrl,
  sendWelcomeEmail,
  sendFamilyCodeEmail,
  sendSensorUnpairOtp,
};
