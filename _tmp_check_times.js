'use strict';

const { loadEnv } = require('./src/config/env');
const { query, pool } = require('./src/config/db');

loadEnv();

function asDate(v) {
  if (v instanceof Date) return v;
  return new Date(v);
}

function pktIso(utcDate) {
  const pkt = new Date(utcDate.getTime() + 5 * 3600 * 1000);
  return pkt.toISOString().replace('Z', '+05:00');
}

async function main() {
  const now = await query(
    'SELECT UTC_TIMESTAMP() AS utc_now, NOW() AS db_now',
  );
  console.log('now', JSON.stringify(now[0], null, 2));

  const latest = await query(
    `SELECT SensorId, SequenceNumber, GlucoseValue, MeasurementTime, ReceivedAt, CreatedAt, Source
     FROM GlucoseMeasurements
     WHERE UserId = 1
       AND MeasurementTime >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 MINUTE)
     ORDER BY MeasurementTime DESC
     LIMIT 40`,
  );
  console.log('last_30m_count', latest.length);
  for (const r of latest) {
    const mt = asDate(r.MeasurementTime);
    const rt = asDate(r.ReceivedAt);
    const ct = asDate(r.CreatedAt);
    console.log(
      JSON.stringify({
        sensorId: r.SensorId,
        seq: r.SequenceNumber,
        mg: r.GlucoseValue,
        source: r.Source,
        measurementUTC: mt.toISOString(),
        measurementPKT: pktIso(mt),
        receivedUTC: rt.toISOString(),
        createdUTC: ct.toISOString(),
        recvMinusMeasSec: Math.round((rt - mt) / 1000),
        createdMinusMeasSec: Math.round((ct - mt) / 1000),
      }),
    );
  }

  const any = await query(
    `SELECT SensorId, SequenceNumber, GlucoseValue, MeasurementTime, ReceivedAt, CreatedAt, Source
     FROM GlucoseMeasurements
     WHERE UserId = 1
     ORDER BY CreatedAt DESC
     LIMIT 20`,
  );
  console.log('---latest_by_createdAt---');
  for (const r of any) {
    const mt = asDate(r.MeasurementTime);
    console.log(
      JSON.stringify({
        sensorId: r.SensorId,
        seq: r.SequenceNumber,
        mg: r.GlucoseValue,
        source: r.Source,
        measurementUTC: mt.toISOString(),
        measurementPKT: pktIso(mt),
        receivedUTC: asDate(r.ReceivedAt).toISOString(),
        createdUTC: asDate(r.CreatedAt).toISOString(),
      }),
    );
  }

  await pool.end();
}

main().catch(async (e) => {
  console.error(e);
  try {
    await pool.end();
  } catch (_) {}
  process.exit(1);
});
