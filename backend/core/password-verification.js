'use strict';

/**
 * Compare every candidate against the stored hash, including empty and
 * malformed candidates. This keeps protected-link failure paths from
 * skipping the expensive password check based on caller input.
 */
async function verifyStoredPassword(bcrypt, supplied, storedHash, { maxLength = 1024 } = {}) {
  if (!storedHash || !Number.isSafeInteger(maxLength) || maxLength < 1) return false;
  const validInput = typeof supplied === 'string' && supplied.length > 0 && supplied.length <= maxLength;
  const candidate = validInput ? supplied : '';
  const matches = await bcrypt.compare(candidate, storedHash);
  return validInput && matches === true;
}

module.exports = { verifyStoredPassword };
