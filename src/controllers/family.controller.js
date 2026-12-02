'use strict';

const familyService = require('../services/family.service');

async function getFamily(req, res) {
  res.json(await familyService.getFamily(req.user.sub));
}

async function members(req, res) {
  res.json(await familyService.members(req.user.sub));
}

async function create(req, res) {
  res.json(await familyService.create(req.user.sub));
}

async function join(req, res) {
  res.json(await familyService.join(req.user.sub, req.body || {}));
}

async function leave(req, res) {
  res.json(await familyService.leave(req.user.sub));
}

async function deleteFamily(req, res) {
  res.json(await familyService.deleteFamily(req.user.sub));
}

async function setThresholds(req, res) {
  res.json(await familyService.setThresholds(req.user.sub, req.body || {}));
}

async function setAlerts(req, res) {
  res.json(
    await familyService.setAlerts(
      req.user.sub,
      Number(req.params.targetUserId),
      req.body || {},
    ),
  );
}

async function setRole(req, res) {
  res.json(
    await familyService.setRole(
      req.user.sub,
      Number(req.params.targetUserId),
      req.body || {},
    ),
  );
}

async function removeMember(req, res) {
  await familyService.removeMember(req.user.sub, Number(req.params.targetUserId));
  res.status(204).end();
}

async function notify(req, res) {
  res.json(await familyService.notify(req.user.sub));
}

async function weeklyReport(req, res) {
  res.json(await familyService.report(req.user.sub));
}

async function memberReport(req, res) {
  res.json(
    await familyService.memberReport(req.user.sub, Number(req.params.targetUserId)),
  );
}

module.exports = {
  getFamily,
  members,
  create,
  join,
  leave,
  deleteFamily,
  setThresholds,
  setAlerts,
  setRole,
  removeMember,
  notify,
  weeklyReport,
  memberReport,
};