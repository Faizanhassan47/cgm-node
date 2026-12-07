'use strict';

const { loadEnv } = require('./src/config/env');
const { query, pool } = require('./src/config/db');

loadEnv();

function pkt(d) {
  const x = d instanceof Date ? d : new Date(d);
  return new Date(x.getTime() + 5 * 3600 * 1000).toISOString().replace('Z', '+05');
}

async function main() {
  const now = await query('SELECT UTC_TIMESTAMP() AS utc_now');
  console.log('now', now[0]);

  const sensors = await query(
    `SELECT Id, SensorIdentifier, IsActive, Status, DeviceId
     FROM Sensors
     WHERE UserId=1
       AND (UPPER(REPLACE(SensorIdentifier,':','')) LIKE '%E278E7BD0693%'
            OR UPPER(SensorIdentifier) LIKE '%E278%')
     ORDER BY Id DESC`,
  );
  console.log('sensors', JSON.stringify(sensors, null, 2));

  const ids = sensors.map((s) => s.Id);
  if (ids.length) {
    const latest = await query(
      `SELECT SensorId, SequenceNumber, GlucoseValue, MeasurementTime, ReceivedAt, CreatedAt, Source
       FROM GlucoseMeasurements
       WHERE UserId=1 AND SensorId IN (${ids.map(() => '?').join(',')})
       ORDER BY MeasurementTime DESC
       LIMIT 20`,
      ids,
    );
    console.log('---by MeasurementTime for E278 sensors---');
    for (const r of latest) {
      console.log(
        JSON.stringify({
          sensorId: r.SensorId,
          seq: r.SequenceNumber,
          mg: r.GlucoseValue,
          src: r.Source,
          mtPKT: pkt(r.MeasurementTime),
          recvPKT: pkt(r.ReceivedAt),
          createdPKT: pkt(r.CreatedAt),
        }),
      );
    }
  }

  const any = await query(
    `SELECT SensorId, SequenceNumber, GlucoseValue, MeasurementTime, Source
     FROM GlucoseMeasurements
     WHERE UserId=1
     ORDER BY MeasurementTime DESC
     LIMIT 12`,
  );
  console.log('---user1 newest any sensor (what History API returns)---');
  for (const r of any) {
    console.log(
      JSON.stringify({
        sensorId: r.SensorId,
        seq: r.SequenceNumber,
        mg: r.GlucoseValue,
        src: r.Source,
        mtPKT: pkt(r.MeasurementTime),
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
