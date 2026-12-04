-- =============================================================================
-- PENDING APPROVAL — DO NOT RUN without explicit operator approval + backup.
-- Generated from read-only inventory (docs/LT_PHASE3_INVENTORY.json).
-- Target (Hostinger test DB): u683352784_cgmVisole @ srv2092.hstgr.io
-- Synthetic cohort: Users.Email LIKE 'lt_phase3_%@loadtest.local'
-- Verified Id range: 1244 .. 11243 (10,000 users)
-- Counts at inventory time:
--   users=10000, profiles=10000, devices=10000, sensors=10000,
--   glucoseMeasurements=3040, alerts=0, alertRecipients=0,
--   families=0, familyMembers=0, notificationEndpoints=0
-- =============================================================================

START TRANSACTION;

-- Dependent rows first (FK-safe order).
DELETE gm FROM GlucoseMeasurements gm
INNER JOIN Users u ON u.Id = gm.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE ar FROM AlertRecipients ar
INNER JOIN Users u ON u.Id = ar.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE a FROM Alerts a
INNER JOIN Users u ON u.Id = a.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE s FROM Sensors s
INNER JOIN Users u ON u.Id = s.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE d FROM CGMDevices d
INNER JOIN Users u ON u.Id = d.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE p FROM PatientProfile p
INNER JOIN Users u ON u.Id = p.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE fm FROM FamilyMembers fm
INNER JOIN Users u ON u.Id = fm.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE f FROM Families f
INNER JOIN Users u ON u.Id = f.OwnerUserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

DELETE ne FROM NotificationEndpoints ne
INNER JOIN Users u ON u.Id = ne.UserId
WHERE u.Email LIKE 'lt_phase3_%@loadtest.local';

-- Optional: notification outbox / queue tables if present (ignore missing).
-- DELETE no FROM NotificationOutbox no ...

DELETE FROM Users
WHERE Email LIKE 'lt_phase3_%@loadtest.local'
  AND Id BETWEEN 1244 AND 11243;

-- Verify before COMMIT:
-- SELECT COUNT(*) FROM Users WHERE Email LIKE 'lt_phase3_%@loadtest.local';
-- Expect 0. Existing non-synthetic users must remain untouched.

-- COMMIT;   -- uncomment only after approval + backup
ROLLBACK;    -- default: dry-run safe if someone executes the file accidentally
