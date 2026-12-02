'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const { publishNotification } = require('../websocket/glucoseHub');

function toMysqlDatetime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function presentSettings(row) {
  if (!row) return null;
  return {
    id: row.Id,
    userId: row.UserId,
    mealEnabled: Boolean(row.MealEnabled),
    waterEnabled: Boolean(row.WaterEnabled),
    waterIntervalMinutes: Number(row.WaterIntervalMinutes ?? 120),
    dailyWaterGoalMl:
      row.DailyWaterGoalMl == null ? null : Number(row.DailyWaterGoalMl),
    quietHoursEnabled: Boolean(row.QuietHoursEnabled),
    quietStart: row.QuietStart || '22:00',
    quietEnd: row.QuietEnd || '07:00',
    timeZoneId: row.TimeZoneId || 'Asia/Karachi',
    createdAt: row.CreatedAt,
    updatedAt: row.UpdatedAt,
  };
}

function presentSchedule(row) {
  if (!row) return null;
  return {
    id: row.Id,
    userId: row.UserId,
    mealType: row.MealType,
    customName: row.CustomName,
    reminderTime: row.ReminderTime,
    daysOfWeek: row.DaysOfWeek || '0,1,2,3,4,5,6',
    enabled: Boolean(row.Enabled),
    createdAt: row.CreatedAt,
    updatedAt: row.UpdatedAt,
  };
}

function presentMeal(row) {
  if (!row) return null;
  return {
    id: row.Id,
    userId: row.UserId,
    mealType: row.MealType,
    foodDescription: row.FoodDescription,
    carbohydratesGrams:
      row.CarbohydratesGrams == null ? null : Number(row.CarbohydratesGrams),
    photoUrl: row.PhotoUrl,
    notes: row.Notes,
    occurredAtUtc: row.OccurredAtUtc,
    clientEventId: row.ClientEventId,
    deletedAt: row.DeletedAt,
    createdAt: row.CreatedAt,
    updatedAt: row.UpdatedAt,
  };
}

function presentWater(row) {
  if (!row) return null;
  return {
    id: row.Id,
    userId: row.UserId,
    amountMl: Number(row.AmountMl),
    occurredAtUtc: row.OccurredAtUtc,
    clientEventId: row.ClientEventId,
    deletedAt: row.DeletedAt,
    createdAt: row.CreatedAt,
    updatedAt: row.UpdatedAt,
  };
}

function presentActivity(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.PayloadJson || '{}');
  } catch {
    payload = {};
  }
  return {
    id: row.Id,
    userId: row.UserId,
    eventType: row.EventType,
    payload,
    occurredAtUtc: row.OccurredAtUtc,
    clientEventId: row.ClientEventId,
    createdAt: row.CreatedAt,
  };
}

async function getOrCreateSettings(userId) {
  const rows = await query(
    'SELECT * FROM WellnessReminderSettings WHERE UserId=? LIMIT 1',
    [userId],
  );
  if (rows.length) return rows[0];
  await query(
    `INSERT INTO WellnessReminderSettings
      (UserId, MealEnabled, WaterEnabled, WaterIntervalMinutes, QuietHoursEnabled, QuietStart, QuietEnd, TimeZoneId, CreatedAt)
     VALUES (?, 1, 1, 120, 1, '22:00', '07:00', 'Asia/Karachi', UTC_TIMESTAMP())`,
    [userId],
  );
  const created = await query(
    'SELECT * FROM WellnessReminderSettings WHERE UserId=? LIMIT 1',
    [userId],
  );
  return created[0];
}

async function listEnabledSchedules(userId) {
  return query(
    'SELECT * FROM MealReminderSchedules WHERE UserId=? AND Enabled=1 ORDER BY ReminderTime ASC, Id ASC',
    [userId],
  );
}

async function seedDefaultSchedules(userId) {
  const defaults = [
    ['Breakfast', '08:00'],
    ['Lunch', '13:00'],
    ['Dinner', '19:30'],
  ];
  for (const [mealType, reminderTime] of defaults) {
    await query(
      `INSERT INTO MealReminderSchedules
        (UserId, MealType, ReminderTime, DaysOfWeek, Enabled, CreatedAt)
       VALUES (?, ?, ?, '0,1,2,3,4,5,6', 1, UTC_TIMESTAMP())`,
      [userId, mealType, reminderTime],
    );
  }
}

async function reminders(userId) {
  const settings = await getOrCreateSettings(userId);
  let schedules = await listEnabledSchedules(userId);
  if (!schedules.length) {
    await seedDefaultSchedules(userId);
    schedules = await listEnabledSchedules(userId);
  }
  return {
    settings: presentSettings(settings),
    schedules: schedules.map(presentSchedule),
  };
}

async function updateReminders(userId, body) {
  await getOrCreateSettings(userId);
  const current = await getOrCreateSettings(userId);

  const mealEnabled =
    body.mealEnabled != null ? (body.mealEnabled ? 1 : 0) : current.MealEnabled;
  const waterEnabled =
    body.waterEnabled != null
      ? body.waterEnabled
        ? 1
        : 0
      : current.WaterEnabled;
  let waterIntervalMinutes =
    body.waterIntervalMinutes != null
      ? Number(body.waterIntervalMinutes)
      : Number(current.WaterIntervalMinutes ?? 120);
  if (
    !Number.isFinite(waterIntervalMinutes) ||
    waterIntervalMinutes < 5 ||
    waterIntervalMinutes > 720
  ) {
    throw new HttpError(400, 'Interval must be between 5 and 720 minutes.');
  }
  let dailyWaterGoalMl =
    body.dailyWaterGoalMl !== undefined
      ? body.dailyWaterGoalMl == null || body.dailyWaterGoalMl === ''
        ? null
        : Number(body.dailyWaterGoalMl)
      : current.DailyWaterGoalMl;
  if (
    dailyWaterGoalMl != null &&
    (!Number.isFinite(dailyWaterGoalMl) ||
      dailyWaterGoalMl < 0 ||
      dailyWaterGoalMl > 20000)
  ) {
    throw new HttpError(400, 'Daily goal must be between 0 and 20,000 mL.');
  }
  const quietHoursEnabled =
    body.quietHoursEnabled != null
      ? body.quietHoursEnabled
        ? 1
        : 0
      : current.QuietHoursEnabled;
  const quietStart =
    body.quietStart != null
      ? String(body.quietStart).slice(0, 5)
      : current.QuietStart || '22:00';
  const quietEnd =
    body.quietEnd != null
      ? String(body.quietEnd).slice(0, 5)
      : current.QuietEnd || '07:00';
  const timeZoneId =
    body.timeZoneId != null
      ? String(body.timeZoneId).slice(0, 80)
      : current.TimeZoneId || 'Asia/Karachi';

  await query(
    `UPDATE WellnessReminderSettings SET
      MealEnabled=?, WaterEnabled=?, WaterIntervalMinutes=?, DailyWaterGoalMl=?,
      QuietHoursEnabled=?, QuietStart=?, QuietEnd=?, TimeZoneId=?, UpdatedAt=UTC_TIMESTAMP()
     WHERE UserId=?`,
    [
      mealEnabled,
      waterEnabled,
      waterIntervalMinutes,
      dailyWaterGoalMl,
      quietHoursEnabled,
      quietStart,
      quietEnd,
      timeZoneId,
      userId,
    ],
  );

  const settings = await getOrCreateSettings(userId);
  const schedules = await listEnabledSchedules(userId);
  return {
    settings: presentSettings(settings),
    schedules: schedules.map(presentSchedule),
  };
}

async function saveSchedule(userId, body) {
  const mealType = String(body.mealType || '').trim();
  const reminderTime = String(body.reminderTime || '').trim();
  if (!mealType || mealType.length > 40) {
    throw new HttpError(400, 'mealType is required.');
  }
  if (!/^\d{2}:\d{2}$/.test(reminderTime)) {
    throw new HttpError(400, 'reminderTime must be HH:mm.');
  }
  const customName =
    body.customName != null
      ? String(body.customName).trim().slice(0, 100) || null
      : null;
  const daysOfWeek = String(body.daysOfWeek || '0,1,2,3,4,5,6').slice(0, 20);
  const enabled = body.enabled === false ? 0 : 1;

  const result = await query(
    `INSERT INTO MealReminderSchedules
      (UserId, MealType, CustomName, ReminderTime, DaysOfWeek, Enabled, CreatedAt)
     VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [userId, mealType, customName, reminderTime, daysOfWeek, enabled],
  );
  const rows = await query(
    'SELECT * FROM MealReminderSchedules WHERE Id=? AND UserId=? LIMIT 1',
    [result.insertId, userId],
  );
  return presentSchedule(rows[0]);
}

async function updateSchedule(userId, id, body) {
  const rows = await query(
    'SELECT * FROM MealReminderSchedules WHERE Id=? AND UserId=? LIMIT 1',
    [id, userId],
  );
  if (!rows.length) throw new HttpError(404, 'Reminder schedule not found.');
  const current = rows[0];

  const mealType =
    body.mealType != null
      ? String(body.mealType).trim().slice(0, 40)
      : current.MealType;
  const reminderTime =
    body.reminderTime != null
      ? String(body.reminderTime).trim()
      : current.ReminderTime;
  if (body.reminderTime != null && !/^\d{2}:\d{2}$/.test(reminderTime)) {
    throw new HttpError(400, 'reminderTime must be HH:mm.');
  }
  const customName =
    body.customName !== undefined
      ? body.customName == null
        ? null
        : String(body.customName).trim().slice(0, 100) || null
      : current.CustomName;
  const daysOfWeek =
    body.daysOfWeek != null
      ? String(body.daysOfWeek).slice(0, 20)
      : current.DaysOfWeek;
  const enabled =
    body.enabled != null ? (body.enabled ? 1 : 0) : current.Enabled;

  await query(
    `UPDATE MealReminderSchedules SET
      MealType=?, CustomName=?, ReminderTime=?, DaysOfWeek=?, Enabled=?, UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=?`,
    [mealType, customName, reminderTime, daysOfWeek, enabled, id, userId],
  );
  const updated = await query(
    'SELECT * FROM MealReminderSchedules WHERE Id=? AND UserId=? LIMIT 1',
    [id, userId],
  );
  return presentSchedule(updated[0]);
}

async function deleteSchedule(userId, id) {
  const result = await query(
    'DELETE FROM MealReminderSchedules WHERE Id=? AND UserId=?',
    [id, userId],
  );
  if (!result.affectedRows) {
    throw new HttpError(404, 'Reminder schedule not found.');
  }
  return { message: 'Reminder schedule deleted.' };
}

async function today(userId, startUtc, endUtc) {
  const end = endUtc ? new Date(endUtc) : new Date();
  const start = startUtc
    ? new Date(startUtc)
    : new Date(end.getTime() - 86400000);
  const startSql = toMysqlDatetime(start);
  const endSql = toMysqlDatetime(end);

  const [meals, water] = await Promise.all([
    query(
      `SELECT * FROM MealLogs
       WHERE UserId=? AND DeletedAt IS NULL AND OccurredAtUtc BETWEEN ? AND ?
       ORDER BY OccurredAtUtc ASC`,
      [userId, startSql, endSql],
    ),
    query(
      `SELECT * FROM WaterIntakeLogs
       WHERE UserId=? AND DeletedAt IS NULL AND OccurredAtUtc BETWEEN ? AND ?
       ORDER BY OccurredAtUtc ASC`,
      [userId, startSql, endSql],
    ),
  ]);

  return {
    meals: meals.map(presentMeal),
    water: water.map(presentWater),
    waterMl: water.reduce((sum, row) => sum + Number(row.AmountMl || 0), 0),
  };
}

async function addMeal(userId, body) {
  const clientEventId = String(body.clientEventId || '').trim();
  if (!clientEventId) throw new HttpError(400, 'clientEventId is required.');
  const existing = await query(
    'SELECT * FROM MealLogs WHERE UserId=? AND ClientEventId=? LIMIT 1',
    [userId, clientEventId],
  );
  if (existing.length) return presentMeal(existing[0]);

  const mealType = String(body.mealType || '').trim();
  const foodDescription = String(body.foodDescription || '').trim();
  const occurredAtUtc = toMysqlDatetime(body.occurredAtUtc);
  if (!mealType || !foodDescription || !occurredAtUtc) {
    throw new HttpError(400, 'mealType, foodDescription and occurredAtUtc are required.');
  }

  const result = await query(
    `INSERT INTO MealLogs
      (UserId, MealType, FoodDescription, CarbohydratesGrams, PhotoUrl, Notes, OccurredAtUtc, ClientEventId, CreatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [
      userId,
      mealType.slice(0, 40),
      foodDescription,
      body.carbohydratesGrams == null ? null : Number(body.carbohydratesGrams),
      body.photoUrl || null,
      body.notes || null,
      occurredAtUtc,
      clientEventId.slice(0, 100),
    ],
  );
  const rows = await query(
    'SELECT * FROM MealLogs WHERE Id=? AND UserId=? LIMIT 1',
    [result.insertId, userId],
  );
  const meal = presentMeal(rows[0]);
  publishNotification([userId], {
    id: `wellness:meal:${meal.id}`,
    type: 'wellness_meal_logged',
    alertType: 'WellnessMeal',
    title: 'Meal logged',
    message: `${meal.mealType}: ${meal.foodDescription}`,
    mealId: meal.id,
    timestamp: new Date().toISOString(),
    isRead: false,
    severity: 'Warning',
  });
  return meal;
}

async function listMeals(userId, from, to, page = 1, pageSize = 50) {
  const take = Math.min(100, Math.max(1, Number(pageSize) || 50));
  const pageNum = Math.max(1, Number(page) || 1);
  const offset = (pageNum - 1) * take;
  const args = [userId];
  let where = 'UserId=? AND DeletedAt IS NULL';
  if (from && to) {
    where += ' AND OccurredAtUtc BETWEEN ? AND ?';
    args.push(toMysqlDatetime(from), toMysqlDatetime(to));
  }
  const countRows = await query(
    `SELECT COUNT(*) AS total FROM MealLogs WHERE ${where}`,
    args,
  );
  const total = Number(countRows[0]?.total || 0);
  const items = await query(
    `SELECT * FROM MealLogs WHERE ${where}
     ORDER BY OccurredAtUtc DESC LIMIT ? OFFSET ?`,
    [...args, take, offset],
  );
  return {
    items: items.map(presentMeal),
    total,
    page: pageNum,
    pageSize: take,
    totalPages: Math.max(1, Math.ceil(total / take)),
  };
}

async function updateMeal(userId, id, body) {
  const rows = await query(
    'SELECT * FROM MealLogs WHERE Id=? AND UserId=? AND DeletedAt IS NULL LIMIT 1',
    [id, userId],
  );
  if (!rows.length) throw new HttpError(404, 'Meal not found.');
  const current = rows[0];
  const mealType =
    body.mealType != null
      ? String(body.mealType).trim().slice(0, 40)
      : current.MealType;
  const foodDescription =
    body.foodDescription != null
      ? String(body.foodDescription).trim()
      : current.FoodDescription;
  const carbohydratesGrams =
    body.carbohydratesGrams !== undefined
      ? body.carbohydratesGrams == null
        ? null
        : Number(body.carbohydratesGrams)
      : current.CarbohydratesGrams;
  const notes =
    body.notes !== undefined ? body.notes || null : current.Notes;
  const occurredAtUtc =
    body.occurredAtUtc != null
      ? toMysqlDatetime(body.occurredAtUtc)
      : toMysqlDatetime(current.OccurredAtUtc);

  await query(
    `UPDATE MealLogs SET
      MealType=?, FoodDescription=?, CarbohydratesGrams=?, Notes=?, OccurredAtUtc=?, UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=?`,
    [mealType, foodDescription, carbohydratesGrams, notes, occurredAtUtc, id, userId],
  );
  const updated = await query(
    'SELECT * FROM MealLogs WHERE Id=? AND UserId=? LIMIT 1',
    [id, userId],
  );
  return presentMeal(updated[0]);
}

async function deleteMeal(userId, id) {
  const result = await query(
    `UPDATE MealLogs SET DeletedAt=UTC_TIMESTAMP(), UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=? AND DeletedAt IS NULL`,
    [id, userId],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Meal not found.');
}

async function addWater(userId, body) {
  const clientEventId = String(body.clientEventId || '').trim();
  if (!clientEventId) throw new HttpError(400, 'clientEventId is required.');
  const existing = await query(
    'SELECT * FROM WaterIntakeLogs WHERE UserId=? AND ClientEventId=? LIMIT 1',
    [userId, clientEventId],
  );
  if (existing.length) return presentWater(existing[0]);

  const amountMl = Number(body.amountMl);
  const occurredAtUtc = toMysqlDatetime(body.occurredAtUtc);
  if (!Number.isFinite(amountMl) || amountMl < 1 || amountMl > 10000) {
    throw new HttpError(400, 'amountMl must be between 1 and 10000.');
  }
  if (!occurredAtUtc) throw new HttpError(400, 'occurredAtUtc is required.');

  const result = await query(
    `INSERT INTO WaterIntakeLogs
      (UserId, AmountMl, OccurredAtUtc, ClientEventId, CreatedAt)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP())`,
    [userId, amountMl, occurredAtUtc, clientEventId.slice(0, 100)],
  );
  const rows = await query(
    'SELECT * FROM WaterIntakeLogs WHERE Id=? AND UserId=? LIMIT 1',
    [result.insertId, userId],
  );
  const water = presentWater(rows[0]);
  publishNotification([userId], {
    id: `wellness:water:${water.id}`,
    type: 'wellness_water_logged',
    alertType: 'WellnessWater',
    title: 'Water logged',
    message: `${water.amountMl} mL logged`,
    waterId: water.id,
    amountMl: water.amountMl,
    timestamp: new Date().toISOString(),
    isRead: false,
    severity: 'Warning',
  });
  return water;
}

async function listWater(userId, from, to) {
  const args = [userId];
  let sql =
    'SELECT * FROM WaterIntakeLogs WHERE UserId=? AND DeletedAt IS NULL';
  if (from && to) {
    sql += ' AND OccurredAtUtc BETWEEN ? AND ?';
    args.push(toMysqlDatetime(from), toMysqlDatetime(to));
  }
  sql += ' ORDER BY OccurredAtUtc DESC';
  const rows = await query(sql, args);
  return rows.map(presentWater);
}

async function deleteWater(userId, id) {
  const result = await query(
    `UPDATE WaterIntakeLogs SET DeletedAt=UTC_TIMESTAMP(), UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=? AND DeletedAt IS NULL`,
    [id, userId],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Water entry not found.');
}

function normalizeActivity(eventType, raw = {}) {
  const text = (key, max = 200) => {
    const value = raw[key];
    if (typeof value !== 'string' || !value.trim()) return '';
    return value.trim().slice(0, max);
  };
  const num = (key) => {
    const value = raw[key];
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  };

  if (eventType === 'meal') {
    const mealType = text('mealType', 40).toLowerCase();
    if (!['breakfast', 'lunch', 'dinner', 'snack'].includes(mealType)) {
      throw new HttpError(400, 'Choose breakfast, lunch, dinner, or snack.');
    }
    const foodItems = text('foodItems', 2000);
    if (!foodItems) throw new HttpError(400, 'Add the food items.');
    const carbs = num('carbohydratesGrams');
    if (carbs != null && (carbs < 0 || carbs > 1000)) {
      throw new HttpError(400, 'Carbohydrates must be between 0 and 1000 g.');
    }
    return { mealType, foodItems, carbohydratesGrams: carbs };
  }

  if (eventType === 'insulin') {
    const name = text('name', 80);
    const insulinType = text('insulinType', 40);
    const doseUnits = num('doseUnits');
    if (!name || !insulinType) {
      throw new HttpError(400, 'Insulin name and type are required.');
    }
    if (doseUnits == null || doseUnits <= 0 || doseUnits > 200) {
      throw new HttpError(400, 'Dose must be between 0 and 200 units.');
    }
    const concentration = num('concentrationUPerMl');
    const result = { name, insulinType, doseUnits };
    if (concentration != null && concentration > 0) {
      result.concentrationUPerMl = concentration;
      result.volumeMl = Math.round((doseUnits / concentration) * 1000) / 1000;
    }
    return result;
  }

  if (eventType === 'exercise') {
    const activity = text('activity', 40).toLowerCase();
    if (!['walking', 'running', 'cycling', 'gym'].includes(activity)) {
      throw new HttpError(400, 'Choose walking, running, cycling, or gym.');
    }
    const durationMinutes = num('durationMinutes');
    const intensity = text('intensity', 20).toLowerCase();
    if (
      durationMinutes == null ||
      durationMinutes <= 0 ||
      durationMinutes > 1440
    ) {
      throw new HttpError(400, 'Duration must be between 1 and 1440 minutes.');
    }
    if (!['low', 'moderate', 'high'].includes(intensity)) {
      throw new HttpError(400, 'Choose low, moderate, or high intensity.');
    }
    return { activity, durationMinutes, intensity };
  }

  const category = text('category', 40).toLowerCase();
  if (!['medication', 'sleep', 'stress', 'illness', 'note'].includes(category)) {
    throw new HttpError(400, 'Choose medication, sleep, stress, illness, or a note.');
  }
  const notes = text('notes', 2000);
  if (!notes) throw new HttpError(400, 'Add a note for this activity.');
  return { category, notes };
}

async function listActivities(userId, from, to) {
  const args = [userId];
  let sql =
    'SELECT * FROM DailyActivityLogs WHERE UserId=? AND DeletedAt IS NULL';
  if (from && to) {
    sql += ' AND OccurredAtUtc BETWEEN ? AND ?';
    args.push(toMysqlDatetime(from), toMysqlDatetime(to));
  }
  sql += ' ORDER BY OccurredAtUtc DESC';
  const rows = await query(sql, args);
  return rows.map(presentActivity);
}

async function addActivity(userId, body) {
  const clientEventId = String(body.clientEventId || '').trim();
  const eventType = String(body.eventType || '').trim();
  if (!clientEventId) throw new HttpError(400, 'clientEventId is required.');
  if (!['meal', 'insulin', 'exercise', 'other'].includes(eventType)) {
    throw new HttpError(400, 'Invalid eventType.');
  }
  const existing = await query(
    'SELECT * FROM DailyActivityLogs WHERE UserId=? AND ClientEventId=? LIMIT 1',
    [userId, clientEventId],
  );
  if (existing.length) return presentActivity(existing[0]);

  const occurredAtUtc = toMysqlDatetime(body.occurredAtUtc);
  if (!occurredAtUtc) throw new HttpError(400, 'occurredAtUtc is required.');
  const payload = normalizeActivity(eventType, body.payload || {});

  const result = await query(
    `INSERT INTO DailyActivityLogs
      (UserId, EventType, PayloadJson, OccurredAtUtc, ClientEventId, CreatedAt)
     VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [
      userId,
      eventType,
      JSON.stringify(payload),
      occurredAtUtc,
      clientEventId.slice(0, 100),
    ],
  );
  const rows = await query(
    'SELECT * FROM DailyActivityLogs WHERE Id=? AND UserId=? LIMIT 1',
    [result.insertId, userId],
  );
  return presentActivity(rows[0]);
}

async function deleteActivity(userId, id) {
  const result = await query(
    `UPDATE DailyActivityLogs SET DeletedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=? AND DeletedAt IS NULL`,
    [id, userId],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Activity not found.');
}

async function mealGlucose(userId, id) {
  const meals = await query(
    'SELECT * FROM MealLogs WHERE Id=? AND UserId=? AND DeletedAt IS NULL LIMIT 1',
    [id, userId],
  );
  if (!meals.length) throw new HttpError(404, 'Meal not found.');
  const meal = meals[0];
  const occurred = new Date(meal.OccurredAtUtc);
  const from = new Date(occurred.getTime() - 30 * 60000);
  const to = new Date(occurred.getTime() + 180 * 60000);
  const readings = await query(
    `SELECT SensorId, MeasurementTime, GlucoseValue, SequenceNumber
     FROM GlucoseMeasurements
     WHERE UserId=? AND MeasurementTime BETWEEN ? AND ?
     ORDER BY MeasurementTime ASC`,
    [userId, toMysqlDatetime(from), toMysqlDatetime(to)],
  );
  if (!readings.length) {
    return {
      meal: presentMeal(meal),
      readings: [],
      analysis: null,
      message: 'Not enough glucose data to analyze this meal.',
    };
  }
  const values = readings
    .map((r) => Number(r.GlucoseValue))
    .filter(Number.isFinite);
  const baseline = values[0];
  const peak = Math.max(...values);
  return {
    meal: presentMeal(meal),
    readings: readings.map((r) => ({
      sensorId: r.SensorId,
      measurementTime: r.MeasurementTime,
      glucoseValue: r.GlucoseValue == null ? null : Number(r.GlucoseValue),
      sequenceNumber: r.SequenceNumber,
    })),
    analysis: {
      baseline,
      peak,
      delta: peak - baseline,
      from,
      to,
    },
  };
}

module.exports = {
  reminders,
  updateReminders,
  saveSchedule,
  updateSchedule,
  deleteSchedule,
  today,
  addMeal,
  listMeals,
  updateMeal,
  deleteMeal,
  addWater,
  listWater,
  deleteWater,
  listActivities,
  addActivity,
  deleteActivity,
  mealGlucose,
};
