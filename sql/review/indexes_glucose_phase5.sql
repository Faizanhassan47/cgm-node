-- =============================================================================
-- REVIEW ONLY — do not apply without EXPLAIN evidence + maintenance window.
-- Rollback notes included per statement.
-- =============================================================================

-- Existing (verified earlier):
--   GlucoseMeasurements PRIMARY KEY (SensorId, MeasurementTime)
--   GlucoseMeasurements UNIQUE uq_glucose_sensor_seq (SensorId, SequenceNumber)
--   GlucoseMeasurements KEY idx_glucose_user_time (UserId, MeasurementTime)
--   Sensors KEY idx_sensors_user_active (UserId, IsActive)

-- Candidate: covering resolveSensor active fallback (if EXPLAIN shows filesort):
-- ALTER TABLE Sensors
--   ADD INDEX IX_Sensors_User_Active_Started (UserId, IsActive, StartedAt);
-- Rollback: ALTER TABLE Sensors DROP INDEX IX_Sensors_User_Active_Started;

-- Candidate: alert dedup window (UserId, AlertType, AlertTime) — verify existing first:
-- SHOW INDEX FROM Alerts;
-- ALTER TABLE Alerts
--   ADD INDEX IX_Alerts_User_Type_Time (UserId, AlertType, AlertTime);
-- Rollback: ALTER TABLE Alerts DROP INDEX IX_Alerts_User_Type_Time;

-- Do NOT add redundant (SensorId, SequenceNumber) non-unique if UNIQUE already exists.
