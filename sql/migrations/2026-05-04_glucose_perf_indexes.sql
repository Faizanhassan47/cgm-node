-- CGM glucose write-path index review
-- DO NOT run against production without approval / backup.
-- Review with: SHOW INDEX FROM Sensors; EXPLAIN ...

-- Helpful for resolveSensor active fallback / listing:
--   WHERE UserId=? AND IsActive=1 AND Status<>'Expired' ORDER BY StartedAt DESC
-- Existing idx_sensors_user_active (UserId, IsActive) — StartedAt not covered.
ALTER TABLE Sensors
  ADD INDEX IX_Sensors_User_Active_Started (UserId, IsActive, StartedAt);

-- Optional cleanup (duplicate of UNIQUE uq_glucose_sensor_seq):
-- ALTER TABLE GlucoseMeasurements DROP INDEX idx_glucose_sensor_sequence;

-- Already present (verified):
--   GlucoseMeasurements PRIMARY KEY (SensorId, MeasurementTime)
--   GlucoseMeasurements UNIQUE uq_glucose_sensor_seq (SensorId, SequenceNumber)
--   GlucoseMeasurements KEY idx_glucose_user_time (UserId, MeasurementTime)
--   PatientProfile typically keyed by UserId (verify before adding)
