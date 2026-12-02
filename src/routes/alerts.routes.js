'use strict';

const express = require('express');
const ctrl = require('../controllers/alerts.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const alertsRouter = express.Router();
alertsRouter.use(requireAuth, requireActiveUser);
alertsRouter.get('/', asyncHandler(ctrl.listAlerts));
alertsRouter.delete('/history', asyncHandler(ctrl.clearHistory));
alertsRouter.put('/:id/read', asyncHandler(ctrl.markRead));

const rulesRouter = express.Router();
rulesRouter.use(requireAuth, requireActiveUser);
rulesRouter.get('/', asyncHandler(ctrl.listRules));
rulesRouter.post('/', asyncHandler(ctrl.createRule));
rulesRouter.put('/:id', asyncHandler(ctrl.updateRule));
rulesRouter.delete('/:id', asyncHandler(ctrl.deleteRule));

module.exports = { alertsRouter, rulesRouter };