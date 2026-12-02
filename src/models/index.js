'use strict';

/**
 * Lightweight model helpers (raw MySQL — no ORM).
 * Services use config/db.query for SQL; this file documents core tables.
 */
const TABLES = {
  users: 'Users',
  profiles: 'PatientProfile',
  devices: 'CGMDevices',
  sensors: 'Sensors',
  glucose: 'GlucoseMeasurements',
  families: 'Families',
  familyMembers: 'FamilyMembers',
  alerts: 'Alerts',
  alertRecipients: 'AlertRecipients',
  alertRules: 'AlertRules',
  wellnessReminderSettings: 'WellnessReminderSettings',
  mealReminderSchedules: 'MealReminderSchedules',
  mealLogs: 'MealLogs',
  waterIntakeLogs: 'WaterIntakeLogs',
  dailyActivityLogs: 'DailyActivityLogs',
};

module.exports = { TABLES };