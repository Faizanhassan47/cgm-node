'use strict';

const express = require('express');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler, HttpError } = require('../middlewares/errors');
const phoneHardware = require('../services/phone-hardware.service');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.post(
  '/log',
  asyncHandler(async (req, res) => {
    const userId = req.user?.id ?? req.user?.sub;
    if (!userId) throw new HttpError(401, 'Unauthorized.');
    res.json(await phoneHardware.logPhoneHardware(userId, req.body || {}));
  }),
);

module.exports = router;
