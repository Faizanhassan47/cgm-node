'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const storage = require('./storage.service');

async function load(userId, { requireActive = true } = {}) {
  const users = await query('SELECT * FROM Users WHERE Id=? LIMIT 1', [userId]);
  if (!users.length || (requireActive && !users[0].IsActive)) {
    throw new HttpError(404, 'User not found.');
  }
  let profiles = await query('SELECT * FROM PatientProfile WHERE UserId=? LIMIT 1', [userId]);
  if (!profiles.length) {
    await query(
      `INSERT INTO PatientProfile(UserId,PreferredGlucoseUnit,Language,Theme,ProfileCompleted,CreatedAt)
       VALUES(?,'mg/dL','English','System',0,UTC_TIMESTAMP())`,
      [userId],
    );
    profiles = await query('SELECT * FROM PatientProfile WHERE UserId=? LIMIT 1', [userId]);
  }
  return { user: users[0], profile: profiles[0] };
}

function resolveAvatarKey(user, profile) {
  // Prefer any avatars/ key from profile or user (uploaded custom image).
  for (const candidate of [profile.ProfilePictureUrl, user.ProfilePictureUrl]) {
    const key = storage.uploadedAvatarKey(candidate);
    if (key) return key;
  }
  return null;
}

function resolveExternalPhotoUrl(user, profile) {
  for (const candidate of [profile.ProfilePictureUrl, user.ProfilePictureUrl]) {
    const url = String(candidate || '').trim();
    if (url.startsWith('https://') || url.startsWith('http://')) {
      // Skip temporary signed iDrive URLs — only keep stable Google/etc photos.
      if (storage.uploadedAvatarKey(url)) continue;
      return url;
    }
  }
  return null;
}

async function view(user, profile) {
  const avatarKey = resolveAvatarKey(user, profile);
  // Custom upload wins; otherwise show Google (or other) account photo.
  const profilePictureUrl = avatarKey
    ? await storage.getDisplayUrl(avatarKey)
    : resolveExternalPhotoUrl(user, profile);

  return {
    id: user.Id,
    fullName: user.FullName,
    email: user.Email,
    role: String(user.Role || 'User'),
    authProvider: user.AuthProvider || 'Email',
    hasPassword: Boolean(user.PasswordHash),
    emailVerified: Boolean(user.EmailVerified),
    isActive: Boolean(user.IsActive),
    phoneNumber: profile.PhoneNumber,
    dateOfBirth: profile.DateOfBirth,
    gender: profile.Gender,
    profilePictureUrl,
    hasProfilePicture: Boolean(profilePictureUrl),
    hasCustomProfilePicture: Boolean(avatarKey),
    preferredGlucoseUnit: profile.PreferredGlucoseUnit || 'mg/dL',
    language: profile.Language || 'English',
    theme: profile.Theme || 'System',
    profileCompleted: Boolean(profile.ProfileCompleted),
    targetLow: Number(profile.TargetLow ?? 80),
    targetHigh: Number(profile.TargetHigh ?? 130),
    urgentLowThreshold: Number(profile.UrgentLowThreshold ?? 55),
    urgentHighThreshold: Number(profile.UrgentHighThreshold ?? 250),
    bedTime: profile.BedTime || '22:00',
    wakeTime: profile.WakeTime || '07:00',
    nightLowThreshold: Number(profile.NightLowThreshold ?? 70),
    nightHighThreshold: Number(profile.NightHighThreshold ?? 160),
    nightAlertsEnabled: Boolean(profile.NightAlertsEnabled ?? true),
    pushNotificationsEnabled: Boolean(profile.PushNotificationsEnabled ?? true),
    criticalGlucoseAlertsEnabled: Boolean(profile.CriticalGlucoseAlertsEnabled ?? true),
    referralCode: user.ReferralCode || '',
  };
}

async function getProfile(userId) {
  const { user, profile } = await load(userId);
  return view(user, profile);
}

async function updateProfile(userId, body, opts) {
  const { user, profile } = await load(userId, opts);
  const fullName = String(body.fullName || user.FullName).trim();
  if (!fullName) throw new HttpError(400, 'fullName is required.');

  await query(
    `UPDATE PatientProfile SET
      PhoneNumber=?, DateOfBirth=?, Gender=?,
      PreferredGlucoseUnit=?, Theme=?, Language=?,
      TargetLow=?, TargetHigh=?, UrgentLowThreshold=?, UrgentHighThreshold=?,
      BedTime=?, WakeTime=?, NightLowThreshold=?, NightHighThreshold=?,
      NightAlertsEnabled=?, PushNotificationsEnabled=?, CriticalGlucoseAlertsEnabled=?,
      ProfileCompleted=1, UpdatedAt=UTC_TIMESTAMP()
     WHERE UserId=?`,
    [
      body.phoneNumber !== undefined ? String(body.phoneNumber || '').trim() || null : profile.PhoneNumber,
      body.dateOfBirth !== undefined ? body.dateOfBirth || null : profile.DateOfBirth,
      body.gender !== undefined ? body.gender || null : profile.Gender,
      body.preferredGlucoseUnit || profile.PreferredGlucoseUnit || 'mg/dL',
      body.theme || profile.Theme || 'System',
      body.language || profile.Language || 'English',
      body.targetLow != null ? body.targetLow : Number(profile.TargetLow ?? 80),
      body.targetHigh != null ? body.targetHigh : Number(profile.TargetHigh ?? 130),
      body.urgentLowThreshold != null ? body.urgentLowThreshold : Number(profile.UrgentLowThreshold ?? 55),
      body.urgentHighThreshold != null
        ? body.urgentHighThreshold
        : Number(profile.UrgentHighThreshold ?? 250),
      body.bedTime || profile.BedTime || '22:00',
      body.wakeTime || profile.WakeTime || '07:00',
      body.nightLowThreshold != null ? body.nightLowThreshold : Number(profile.NightLowThreshold ?? 70),
      body.nightHighThreshold != null
        ? body.nightHighThreshold
        : Number(profile.NightHighThreshold ?? 160),
      body.nightAlertsEnabled != null ? (body.nightAlertsEnabled ? 1 : 0) : profile.NightAlertsEnabled ?? 1,
      body.pushNotificationsEnabled != null
        ? body.pushNotificationsEnabled
          ? 1
          : 0
        : profile.PushNotificationsEnabled ?? 1,
      body.criticalGlucoseAlertsEnabled != null
        ? body.criticalGlucoseAlertsEnabled
          ? 1
          : 0
        : profile.CriticalGlucoseAlertsEnabled ?? 1,
      userId,
    ],
  );

  if (body.profilePictureUrl !== undefined) {
    const url = String(body.profilePictureUrl || '');
    const allowed =
      !url ||
      url.startsWith('avatars/') ||
      url.startsWith('http://') ||
      url.startsWith('https://');
    const stored = !url ? null : url.startsWith('http') ? profile.ProfilePictureUrl : url;
    if (allowed) {
      await query(
        'UPDATE PatientProfile SET ProfilePictureUrl=? WHERE UserId=?',
        [stored, userId],
      );
      await query('UPDATE Users SET ProfilePictureUrl=? WHERE Id=?', [stored, userId]);
    }
  }

  await query('UPDATE Users SET FullName=?, UpdatedAt=UTC_TIMESTAMP() WHERE Id=?', [
    fullName,
    userId,
  ]);

  return getProfile(userId);
}

async function setPictureUrl(userId, pictureUrl) {
  const key = storage.uploadedAvatarKey(pictureUrl) || String(pictureUrl || '').trim();
  if (!key || (!key.startsWith('avatars/') && !key.startsWith('http'))) {
    throw new HttpError(400, 'Invalid profile picture value.');
  }
  // Persist object key when possible (not a temporary signed URL).
  const stored = key.startsWith('avatars/') ? key : storage.uploadedAvatarKey(key) || key;
  await query(
    'UPDATE PatientProfile SET ProfilePictureUrl=?, UpdatedAt=UTC_TIMESTAMP() WHERE UserId=?',
    [stored, userId],
  );
  await query(
    'UPDATE Users SET ProfilePictureUrl=?, UpdatedAt=UTC_TIMESTAMP() WHERE Id=?',
    [stored, userId],
  );
  const profile = await getProfile(userId);
  return {
    profilePictureUrl: profile.profilePictureUrl,
    profile,
  };
}

async function getStoredAvatarKey(userId) {
  const { user, profile } = await load(userId);
  return resolveAvatarKey(user, profile);
}

module.exports = {
  getProfile,
  updateProfile,
  setPictureUrl,
  getStoredAvatarKey,
};
