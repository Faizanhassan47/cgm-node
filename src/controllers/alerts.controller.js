'use strict';

const alertsService = require('../services/alerts.service');

async function listAlerts(req, res) {
  res.json(await alertsService.listAlerts(req.user.sub, req.query || {}));
}

async function clearHistory(req, res) {
  res.json(await alertsService.clearHistory(req.user.sub));
}

async function markRead(req, res) {
  res.json(await alertsService.markRead(req.user.sub, req.params.id));
}

async function listRules(req, res) {
  res.json(await alertsService.listRules(req.user.sub));
}

async function createRule(req, res) {
  res.status(201).json(await alertsService.createRule(req.user.sub, req.body || {}));
}

async function updateRule(req, res) {
  res.json(
    await alertsService.updateRule(req.user.sub, Number(req.params.id), req.body || {}),
  );
}

async function deleteRule(req, res) {
  await alertsService.deleteRule(req.user.sub, Number(req.params.id));
  res.status(204).end();
}

module.exports = {
  listAlerts,
  clearHistory,
  markRead,
  listRules,
  createRule,
  updateRule,
  deleteRule,
};