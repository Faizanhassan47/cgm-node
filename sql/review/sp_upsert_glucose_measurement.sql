-- =============================================================================
-- Hostinger staging — single round-trip glucose upsert
-- Apply: mysql < this file  (or scripts/apply-sp-glucose-upsert.js)
-- Rollback: DROP PROCEDURE IF EXISTS sp_upsert_glucose_measurement;
-- =============================================================================

DROP PROCEDURE IF EXISTS sp_upsert_glucose_measurement;

DELIMITER $$

CREATE PROCEDURE sp_upsert_glucose_measurement(
  IN p_user_id INT UNSIGNED,
  IN p_sensor_id INT UNSIGNED,
  IN p_measurement_time DATETIME(3),
  IN p_sequence_number INT UNSIGNED,
  IN p_glucose_value DECIMAL(10,2),
  IN p_battery_mv INT,
  IN p_temp_c DECIMAL(10,2),
  IN p_we1 DECIMAL(12,4),
  IN p_received_at DATETIME(3),
  IN p_source VARCHAR(20)
)
BEGIN
  DECLARE v_id INT UNSIGNED DEFAULT NULL;
  DECLARE v_device INT UNSIGNED DEFAULT NULL;
  DECLARE v_started DATETIME DEFAULT NULL;
  DECLARE v_expires DATETIME DEFAULT NULL;
  DECLARE v_last DATETIME DEFAULT NULL;
  DECLARE v_status VARCHAR(32) DEFAULT 'OK';

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    ROLLBACK;
    RESIGNAL;
  END;

  START TRANSACTION;

  SELECT Id, DeviceId, StartedAt, ExpiresAt, LastReadingAt
    INTO v_id, v_device, v_started, v_expires, v_last
  FROM Sensors
  WHERE Id = p_sensor_id AND UserId = p_user_id
  LIMIT 1
  FOR UPDATE;

  IF v_id IS NULL THEN
    SET v_status = 'SENSOR_NOT_FOUND';
    ROLLBACK;
  ELSEIF v_started IS NOT NULL AND p_measurement_time < v_started THEN
    SET v_status = 'BEFORE_START';
    ROLLBACK;
  ELSEIF v_expires IS NOT NULL AND p_measurement_time > v_expires THEN
    SET v_status = 'AFTER_EXPIRY';
    ROLLBACK;
  ELSE
    INSERT INTO GlucoseMeasurements (
      SensorId, MeasurementTime, UserId, DeviceId, SequenceNumber, GlucoseValue,
      BatteryVoltageMv, DeviceTemperatureC, WE1CurrentNa, IsSynced, CreatedAt,
      ReceivedAt, Source
    ) VALUES (
      p_sensor_id, p_measurement_time, p_user_id, v_device, p_sequence_number,
      p_glucose_value, p_battery_mv, p_temp_c, p_we1, 1, UTC_TIMESTAMP(),
      p_received_at, p_source
    )
    ON DUPLICATE KEY UPDATE
      GlucoseValue = VALUES(GlucoseValue),
      BatteryVoltageMv = VALUES(BatteryVoltageMv),
      DeviceTemperatureC = VALUES(DeviceTemperatureC),
      WE1CurrentNa = VALUES(WE1CurrentNa),
      SequenceNumber = COALESCE(VALUES(SequenceNumber), SequenceNumber),
      IsSynced = 1,
      ReceivedAt = COALESCE(VALUES(ReceivedAt), ReceivedAt),
      Source = COALESCE(VALUES(Source), Source);

    IF v_last IS NULL OR v_last < p_measurement_time THEN
      UPDATE Sensors
      SET LastReadingAt = p_measurement_time
      WHERE Id = p_sensor_id AND UserId = p_user_id;
    END IF;

    COMMIT;
  END IF;

  SELECT v_status AS status, v_device AS deviceId,
         v_started AS startedAt, v_expires AS expiresAt;
END $$

DELIMITER ;
