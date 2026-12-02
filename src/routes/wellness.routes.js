'use strict';

const express = require('express');
const ctrl = require('../controllers/wellness.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.get('/reminders', asyncHandler(ctrl.reminders));
router.put('/reminders', asyncHandler(ctrl.updateReminders));

router.post('/reminder-schedules', asyncHandler(ctrl.createSchedule));
router.patch('/reminder-schedules/:id', asyncHandler(ctrl.updateSchedule));
router.delete('/reminder-schedules/:id', asyncHandler(ctrl.deleteSchedule));

router.get('/today', asyncHandler(ctrl.today));

router.post('/meals', asyncHandler(ctrl.createMeal));
router.get('/meals', asyncHandler(ctrl.listMeals));
router.patch('/meals/:id', asyncHandler(ctrl.updateMeal));
router.delete('/meals/:id', asyncHandler(ctrl.deleteMeal));
router.get('/meal-glucose/:id', asyncHandler(ctrl.mealGlucose));

router.post('/water', asyncHandler(ctrl.createWater));
router.get('/water', asyncHandler(ctrl.listWater));
router.delete('/water/:id', asyncHandler(ctrl.deleteWater));

router.get('/activities', asyncHandler(ctrl.listActivities));
router.post('/activities', asyncHandler(ctrl.createActivity));
router.delete('/activities/:id', asyncHandler(ctrl.deleteActivity));

module.exports = router;
