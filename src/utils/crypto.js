'use strict';

const { pbkdf2, randomBytes, timingSafeEqual } = require('crypto');
const { promisify } = require('util');

const pbkdf2Async = promisify(pbkdf2);
const PBKDF2_ITERATIONS = 100_000;

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await pbkdf2Async(password, salt, PBKDF2_ITERATIONS, 32, 'sha256');
  return `${salt.toString('base64')}.${derived.toString('base64')}`;
}

async function verifyPassword(password, encoded) {
  if (!encoded) return false;
  const [saltText, hashText, ...rest] = String(encoded).split('.');
  if (!saltText || !hashText || rest.length) return false;
  const expected = Buffer.from(hashText, 'base64');
  const actual = await pbkdf2Async(
    password,
    Buffer.from(saltText, 'base64'),
    PBKDF2_ITERATIONS,
    32,
    'sha256',
  );
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function makeOtp() {
  return String((randomBytes(4).readUInt32BE(0) % 900000) + 100000);
}

function makeReferralCode() {
  return randomBytes(8).toString('hex').toUpperCase();
}

function makeToken() {
  return randomBytes(32).toString('hex');
}

module.exports = {
  hashPassword,
  verifyPassword,
  makeOtp,
  makeReferralCode,
  makeToken,
};