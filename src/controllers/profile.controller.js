'use strict';

const multer = require('multer');
const profileService = require('../services/profile.service');
const storage = require('../services/storage.service');
const { HttpError } = require('../middlewares/errors');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype || '');
    if (!ok) {
      cb(new Error('Only image uploads are allowed.'));
      return;
    }
    cb(null, true);
  },
});

async function getProfile(req, res) {
  res.json(await profileService.getProfile(req.user.sub));
}

async function updateProfile(req, res) {
  res.json(await profileService.updateProfile(req.user.sub, req.body || {}));
}

async function uploadPicture(req, res) {
  if (req.body?.profilePictureUrl) {
    res.json(
      await profileService.setPictureUrl(
        req.user.sub,
        String(req.body.profilePictureUrl),
      ),
    );
    return;
  }
  if (!req.file?.buffer?.length) {
    throw new HttpError(400, 'No file provided for upload.');
  }
  if (!storage.isReady()) {
    throw new HttpError(
      501,
      'Image upload storage is not configured. Check IDRIVE_* env vars.',
    );
  }

  const key = await storage.uploadAvatar(req.user.sub, req.file.buffer, {
    contentType: req.file.mimetype,
    filename: req.file.originalname,
  });
  res.json(await profileService.setPictureUrl(req.user.sub, key));
}

/** Stream the current user's avatar (app loads this with Bearer token). */
async function getPicture(req, res) {
  const key = await profileService.getStoredAvatarKey(req.user.sub);
  if (!key) {
    throw new HttpError(404, 'No profile picture.');
  }
  const file = await storage.getObjectBuffer(key);
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(file.buffer);
}

module.exports = {
  upload,
  getProfile,
  updateProfile,
  uploadPicture,
  getPicture,
};
