'use strict';

require('./src/config/env').loadEnv();
const db = require('./src/config/db');

(async () => {
  const email = 'visoledev@gmail.com';
  const [users] = await db.pool.execute(
    `SELECT Id, Email, FullName, AuthProvider, GoogleSubjectId, EmailVerified, IsActive, Role,
            PasswordHash IS NOT NULL AS HasPassword,
            CHAR_LENGTH(IFNULL(PasswordHash,'')) AS PasswordLen,
            CreatedAt, LastLoginAt, UpdatedAt
     FROM Users WHERE LOWER(Email)=LOWER(?) LIMIT 5`,
    [email],
  );
  console.log('=== Users ===');
  console.log(JSON.stringify(users, null, 2));

  if (users[0]) {
    const uid = users[0].Id;
    const [pp] = await db.pool.execute(
      `SELECT UserId, ProfileCompleted, PhoneNumber,
              LEFT(IFNULL(ProfilePictureUrl,''), 80) AS ProfilePictureUrl
       FROM PatientProfile WHERE UserId=? LIMIT 1`,
      [uid],
    );
    console.log('=== PatientProfile ===');
    console.log(JSON.stringify(pp, null, 2));

    const tables = [
      ['AuthActivityLogs', 'Id, ActivityType, Description, CreatedAt'],
      ['AuthLogs', '*'],
      ['UserActivityLogs', '*'],
    ];
    for (const [table, cols] of tables) {
      try {
        const [rows] = await db.pool.execute(
          `SELECT ${cols} FROM ${table} WHERE UserId=? ORDER BY Id DESC LIMIT 15`,
          [uid],
        );
        console.log(`=== ${table} ===`);
        console.log(JSON.stringify(rows, null, 2));
        break;
      } catch (e) {
        console.log(`${table} unavailable: ${e.code || e.message}`);
      }
    }
  }

  const [near] = await db.pool.execute(
    `SELECT Id, Email, AuthProvider, GoogleSubjectId, IsActive, EmailVerified,
            PasswordHash IS NOT NULL AS HasPassword
     FROM Users
     WHERE Email LIKE '%visole%' OR Email LIKE '%visoledev%'
     LIMIT 20`,
  );
  console.log('=== Near matches ===');
  console.log(JSON.stringify(near, null, 2));

  await db.pool.end();
})().catch(async (e) => {
  console.error(e);
  try {
    await db.pool.end();
  } catch (_) {}
  process.exit(1);
});
