'use strict';

const wellnessService = require('../services/wellness.service');

async function reminders(req, res) {
  res.json(await wellnessService.reminders(req.user.sub));
}

async function updateReminders(req, res) {
  res.json(await wellnessService.updateReminders(req.user.sub, req.body || {}));
}

async function createSchedule(req, res) {
  res
    .status(201)
    .json(await wellnessService.saveSchedule(req.user.sub, req.body || {}));
}

async function updateSchedule(req, res) {
  res.json(
    await wellnessService.updateSchedule(
      req.user.sub,
      Number(req.params.id),
      req.body || {},
    ),
  );
}

async function deleteSchedule(req, res) {
  res.json(
    await wellnessService.deleteSchedule(req.user.sub, Number(req.params.id)),
  );
}

async function today(req, res) {
  res.json(
    await wellnessService.today(
      req.user.sub,
      req.query.startUtc,
      req.query.endUtc,
    ),
  );
}

async function createMeal(req, res) {
  res
    .status(201)
    .json(await wellnessService.addMeal(req.user.sub, req.body || {}));
}

async function listMeals(req, res) {
  res.json(
    await wellnessService.listMeals(
      req.user.sub,
      req.query.from,
      req.query.to,
      req.query.page,
      req.query.pageSize,
    ),
  );
}

async function updateMeal(req, res) {
  res.json(
    await wellnessService.updateMeal(
      req.user.sub,
      Number(req.params.id),
      req.body || {},
    ),
  );
}

async function deleteMeal(req, res) {
  await wellnessService.deleteMeal(req.user.sub, Number(req.params.id));
  res.status(204).end();
}

async function mealGlucose(req, res) {
  res.json(
    await wellnessService.mealGlucose(req.user.sub, Number(req.params.id)),
  );
}

async function createWater(req, res) {
  res
    .status(201)
    .json(await wellnessService.addWater(req.user.sub, req.body || {}));
}

async function listWater(req, res) {
  res.json(
    await wellnessService.listWater(
      req.user.sub,
      req.query.from,
      req.query.to,
    ),
  );
}

async function deleteWater(req, res) {
  await wellnessService.deleteWater(req.user.sub, Number(req.params.id));
  res.status(204).end();
}

async function listActivities(req, res) {
  res.json(
    await wellnessService.listActivities(
      req.user.sub,
      req.query.from,
      req.query.to,
    ),
  );
}

async function createActivity(req, res) {
  res
    .status(201)
    .json(await wellnessService.addActivity(req.user.sub, req.body || {}));
}

async function deleteActivity(req, res) {
  await wellnessService.deleteActivity(req.user.sub, Number(req.params.id));
  res.status(204).end();
}

module.exports = {
  reminders,
  updateReminders,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  today,
  createMeal,
  listMeals,
  updateMeal,
  deleteMeal,
  mealGlucose,
  createWater,
  listWater,
  deleteWater,
  listActivities,
  createActivity,
  deleteActivity,
};
