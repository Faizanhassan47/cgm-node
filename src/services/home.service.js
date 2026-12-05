'use strict';

const glucoseService = require('./glucose.service');
const wellnessService = require('./wellness.service');
const sensorSessions = require('./sensor-sessions.service');
const sensorsService = require('./sensors.service');

function errMessage(err) {
  if (!err) return 'Unknown error';
  if (err.status === 404) return null; // missing session/sensor is normal
  return err.message || String(err);
}

/**
 * Aggregated Home payload — one HTTP round-trip for Flutter Home open.
 * Reuses existing service functions (no internal HTTP).
 */
async function dashboard(userId, query = {}) {
  const hours = Math.min(48, Math.max(1, Number(query.hours) || 24));
  const pageSize = Math.min(50, Math.max(1, Number(query.pageSize) || 50));
  const errors = {};

  const [sensorSession, activeSensor, latest, history, today, reminders] =
    await Promise.all([
      sensorSessions.currentSession(userId).catch((e) => {
        const m = errMessage(e);
        if (m) errors.sensorSession = m;
        return null;
      }),
      sensorsService.active(userId).catch((e) => {
        const m = errMessage(e);
        if (m) errors.activeSensor = m;
        return null;
      }),
      glucoseService.latest(userId, {}).catch((e) => {
        errors.latest = errMessage(e) || 'latest failed';
        return null;
      }),
      glucoseService
        .history(userId, { hours, page: 1, pageSize })
        .catch((e) => {
          errors.history = errMessage(e) || 'history failed';
          return { items: [], page: 1, pageSize, totalCount: 0, hasMore: false };
        }),
      wellnessService.today(userId).catch((e) => {
        errors.wellnessToday = errMessage(e) || 'today failed';
        return { meals: [], water: [], waterMl: 0 };
      }),
      wellnessService.reminders(userId).catch((e) => {
        errors.reminders = errMessage(e) || 'reminders failed';
        return { reminders: [], schedules: [] };
      }),
    ]);

  return {
    success: true,
    data: {
      sensorSession,
      activeSensor,
      glucose: {
        latestReading: latest,
        history: history?.items || [],
        page: history?.page ?? 1,
        pageSize: history?.pageSize ?? pageSize,
        totalCount: history?.totalCount ?? 0,
        hasMore: history?.hasMore === true,
        hours,
      },
      wellness: {
        today,
        reminders,
      },
      fetchedAt: new Date().toISOString(),
    },
    errors,
  };
}

module.exports = { dashboard };
