'use strict';

const { loadEnv } = require('./src/config/env');
const { query, pool } = require('./src/config/db');

loadEnv();

function pkt(d) {
  const x = d instanceof Date ? d : new Date(d);
  return new Date(x.getTime() + 5 * 3600 * 1000)
    .toISOString()
    .replace('Z', '+05');
}

async function main() {
  const now = await query('SELECT UTC_TIMESTAMP() AS utc_now');
  console.log('now', now[0].utc_now, pkt(now[0].utc_now));

  const sensors = await query(
    `SELECT Id, SensorIdentifier, IsActive, Status FROM Sensors WHERE UserId=1 ORDER BY Id DESC LIMIT 8`,
  );
  console.log('sensors', JSON.stringify(sensors));

  const any = await query(
    `SELECT SensorId, SequenceNumber, GlucoseValue, MeasurementTime, ReceivedAt, Source, CreatedAt
     FROM GlucoseMeasurements
     WHERE UserId=1
     ORDER BY CreatedAt DESC
     LIMIT 20`,
  );
  console.log('by CreatedAt');
  for (const r of any) {
    console.log(
      JSON.stringify({
        sensorId: r.SensorId,
        seq: r.SequenceNumber,
        mg: r.GlucoseValue,
        src: r.Source,
        mt: pkt(r.MeasurementTime),
        created: pkt(r.CreatedAt),
      }),
    );
  }

  const byMt = await query(
    `SELECT SensorId, SequenceNumber, GlucoseValue, MeasurementTime, Source
     FROM GlucoseMeasurements
     WHERE UserId=1
     ORDER BY MeasurementTime DESC
     LIMIT 20`,
  );
  console.log('by MeasurementTime');
  for (const r of byMt) {
    console.log(
      JSON.stringify({
        sensorId: r.SensorId,
        seq: r.SequenceNumber,
        mg: r.GlucoseValue,
        src: r.Source,
        mt: pkt(r.MeasurementTime),
      }),
    );
  }

  const c22 = await query(
    `SELECT COUNT(*) AS c FROM GlucoseMeasurements WHERE UserId=1 AND SensorId=22`,
  );
  console.log('count sensor22', c22[0]);

  await pool.end();
}

main().catch(async (e) => {
  console.error(e);
  try {
    await pool.end();
  } catch (_) {}
  process.exit(1);
});
