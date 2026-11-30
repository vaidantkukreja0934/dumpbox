'use strict';

/** Shared account-password length policy (first-run setup, admin and API paths). */
const MIN_ACCOUNT_PASSWORD_LENGTH = 8;
const MAX_ACCOUNT_PASSWORD_LENGTH = 1024;

function accountPasswordError(value) {
  if (typeof value !== 'string' || value.length < MIN_ACCOUNT_PASSWORD_LENGTH || value.length > MAX_ACCOUNT_PASSWORD_LENGTH) {
    return `Password must be ${MIN_ACCOUNT_PASSWORD_LENGTH}–${MAX_ACCOUNT_PASSWORD_LENGTH} characters long`;
  }
  return null;
}

module.exports = { MIN_ACCOUNT_PASSWORD_LENGTH, MAX_ACCOUNT_PASSWORD_LENGTH, accountPasswordError };
