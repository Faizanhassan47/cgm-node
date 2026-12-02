'use strict';

const { query } = require('../config/db');
const pushService = require('../services/push.service');
const firebase = require('../services/firebase.service');

const WELLNESS_CHANNEL = 'wellness_reminders_channel_v2';
const URGENT_CHANNEL = 'cgm_urgent_channel';

let alertTimer = null;
let wellnessTimer = null;
let alertBusy = false;
let wellnessBusy = false;

/** Local wall-clock parts for a timezone (HH:mm + weekday 0=Sun). */
function localClock(timeZoneId) {
  const zone = timeZoneId || 'Asia/Karachi';
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(now);

  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));
  return {
    zone,
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour,
    minute,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    weekday: weekdayMap[get('weekday')] ?? 0,
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

function inQuietHours(clock, quietStart, quietEnd, enabled) {
  if (!enabled) return false;
  const start =
    Number(String(quietStart || '22:00').split(':')[0]) || 22;
  const end = Number(String(quietEnd || '07:00').split(':')[0]) || 7;
  const hour = clock.hour;
  return start > end
    ? hour >= start || hour < end
    : hour >= start && hour < end;
}

async function drainAlertQueue() {
  if (alertBusy) return;
  alertBusy = true;
  try {
    if (!firebase.isReady()) return;

    const items = await query(
      `SELECT q.Id AS QueueId, q.AlertId, q.RetryCount, a.Title, a.Message
       FROM AlertQueue q
       JOIN Alerts a ON a.Id = q.AlertId
       WHERE q.Status IN ('Pending','Failed')
         AND q.RetryCount < 3
         AND (q.NextAttemptAt IS NULL OR q.NextAttemptAt <= UTC_TIMESTAMP())
       ORDER BY q.CreatedAt
       LIMIT 25`,
    );

    for (const item of items) {
      const claim = await query(
        `UPDATE AlertQueue
         SET Status='Processing', ProcessingStartedAt=UTC_TIMESTAMP(),
             LeaseExpiresAt=DATE_ADD(UTC_TIMESTAMP(), INTERVAL 5 MINUTE),
             LeaseOwner='worker'
         WHERE Id=? AND Status IN ('Pending','Failed')`,
        [item.QueueId],
      );
      if (!claim.affectedRows) continue;

      const recipients = await query(
        `SELECT DISTINCT u.Id AS UserId
         FROM AlertRecipients r
         JOIN Users u ON u.Id = r.UserId
         WHERE r.AlertId=? AND u.IsActive=1`,
        [item.AlertId],
      );

      let ok = true;
      for (const r of recipients) {
        const result = await pushService.sendToUser(r.UserId, {
          title: item.Title || 'CGM Alert',
          body: item.Message || '',
          data: {
            type: 'glucose_alert',
            alertId: String(item.AlertId),
          },
          channelId: URGENT_CHANNEL,
          alertId: item.AlertId,
        });
        if (result.sent === 0 && result.failed > 0) ok = false;
      }

      const retry = Number(item.RetryCount) + 1;
      await query(
        `UPDATE AlertQueue
         SET RetryCount=?, Status=?, ProcessedAt=?, NextAttemptAt=?, ErrorMessage=?,
             ProcessingStartedAt=NULL, LeaseExpiresAt=NULL, LeaseOwner=NULL
         WHERE Id=?`,
        [
          retry,
          ok ? 'Completed' : retry >= 3 ? 'Failed' : 'Pending',
          ok ? new Date() : null,
          ok ? null : new Date(Date.now() + 2 ** retry * 60_000),
          ok ? null : 'One or more FCM deliveries failed.',
          item.QueueId,
        ],
      );
    }
  } catch (err) {
    console.warn('[FCM] alert queue error:', err.message || err);
  } finally {
    alertBusy = false;
  }
}

async function tickWellnessReminders() {
  if (wellnessBusy) return;
  wellnessBusy = true;
  try {
    // Run even when Firebase Admin is missing — push.service falls back to
    // WebSocket. Device-local scheduling in the Flutter app covers background.
    let settingsRows = [];
    try {
      settingsRows = await query(
        `SELECT * FROM WellnessReminderSettings
         WHERE MealEnabled=1 OR WaterEnabled=1`,
      );
    } catch {
      return;
    }

    for (const settings of settingsRows) {
      const userId = Number(settings.UserId);
      if (!userId) continue;

      const clock = localClock(settings.TimeZoneId || 'Asia/Karachi');
      if (
        inQuietHours(
          clock,
          settings.QuietStart,
          settings.QuietEnd,
          Boolean(settings.QuietHoursEnabled),
        )
      ) {
        continue;
      }

      // Meal reminders: fire when local HH:mm matches schedule.
      if (settings.MealEnabled) {
        let schedules = [];
        try {
          schedules = await query(
            `SELECT * FROM MealReminderSchedules
             WHERE UserId=? AND Enabled=1`,
            [userId],
          );
        } catch {
          schedules = [];
        }

        for (const schedule of schedules) {
          const reminderTime = String(schedule.ReminderTime || '').slice(0, 5);
          if (reminderTime !== clock.hhmm) continue;

          const days = String(schedule.DaysOfWeek || '0,1,2,3,4,5,6')
            .split(',')
            .map((d) => Number(d.trim()))
            .filter((d) => Number.isFinite(d));
          if (days.length && !days.includes(clock.weekday)) continue;

          const mealType = schedule.MealType || 'Meal';
          const name = schedule.CustomName || mealType;
          const kind = `meal:${String(mealType).toLowerCase()}`;
          const slotKey = `${clock.dateKey}T${clock.hhmm}`;
          const claimed = await pushService.claimMarkWellnessSlot(
            userId,
            kind,
            slotKey,
          );
          if (!claimed) continue;

          await pushService.sendToUser(userId, {
            title: `Time for ${name}`,
            body: 'Have you eaten? Log what you ate and carbs (g).',
            data: {
              type: 'wellness_meal',
              payload: `wellness:meal:${String(mealType).toLowerCase()}`,
              mealType: String(mealType),
            },
            channelId: WELLNESS_CHANNEL,
          });
        }
      }

      // Water reminders: every N minutes between 09:00 and 21:00 local.
      if (settings.WaterEnabled) {
        const interval = Math.min(
          720,
          Math.max(5, Number(settings.WaterIntervalMinutes || 120)),
        );
        const minuteOfDay = clock.hour * 60 + clock.minute;
        if (minuteOfDay < 9 * 60 || minuteOfDay > 21 * 60) continue;
        if ((minuteOfDay - 9 * 60) % interval !== 0) continue;

        const kind = 'water';
        const slotKey = `${clock.dateKey}T${clock.hhmm}`;
        const claimed = await pushService.claimMarkWellnessSlot(
          userId,
          kind,
          slotKey,
        );
        if (!claimed) continue;

        await pushService.sendToUser(userId, {
          title: 'Hydration reminder',
          body: 'Time to drink water. How much water did you drink?',
          data: {
            type: 'wellness_water',
            payload: 'wellness:water',
          },
          channelId: WELLNESS_CHANNEL,
        });
      }
    }
  } catch (err) {
    console.warn('[FCM] wellness tick error:', err.message || err);
  } finally {
    wellnessBusy = false;
  }
}

function startNotificationWorkers() {
  firebase.initFirebase();

  // Glucose alert queue — fast drain.
  alertTimer = setInterval(() => {
    void drainAlertQueue();
  }, 3_000);

  // Wellness meal/water — once per minute is enough for HH:mm matching.
  wellnessTimer = setInterval(() => {
    void tickWellnessReminders();
  }, 30_000);

  // Kick once at boot.
  void drainAlertQueue();
  void tickWellnessReminders();
  console.log('[Notify] Workers started (WebSocket primary, FCM optional)');
}

function stopNotificationWorkers() {
  if (alertTimer) clearInterval(alertTimer);
  if (wellnessTimer) clearInterval(wellnessTimer);
  alertTimer = null;
  wellnessTimer = null;
}

module.exports = {
  startNotificationWorkers,
  stopNotificationWorkers,
  drainAlertQueue,
  tickWellnessReminders,
};
