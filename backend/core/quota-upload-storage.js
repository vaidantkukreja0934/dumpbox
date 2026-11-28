'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { reserveUserQuota, releaseQuotaReservation } = require('./quota');

function createQuotaUploadStorage({ db, root }) {
  const storageRoot = path.resolve(root);
  function releaseRequestReservations(req) {
    if (req._dumpboxQuotaReservationsReleased) return;
    req._dumpboxQuotaReservationsReleased = true;
    for (const item of req._dumpboxQuotaReservations || []) {
      releaseQuotaReservation(db, item.id, item.userId);
    }
  }

  return {
    _handleFile(req, file, callback) {
      const userId = Number(req.session?.user?.id || req.uploadRequest?.user_id);
      if (!Number.isSafeInteger(userId) || userId < 1) {
        return callback(Object.assign(new Error('Upload owner is unavailable'), { status: 401 }));
      }

      let destination;
      let bytes = 0;
      let reservedCapacity = 0;
      req._dumpboxQuotaReservations ||= [];
      try {
        destination = path.join(storageRoot, `${Date.now()}-${crypto.randomBytes(18).toString('hex')}${path.extname(file.originalname).slice(0, 32)}`);
        if (!req._dumpboxQuotaCleanupRegistered && req.res) {
          req._dumpboxQuotaCleanupRegistered = true;
          req.res.once('finish', () => releaseRequestReservations(req));
          req.res.once('close', () => releaseRequestReservations(req));
        }
      } catch (error) {
        return callback(error);
      }

      const reserveBeforeWrite = new Transform({
        transform(chunk, _encoding, done) {
          const nextSize = bytes + chunk.length;
          if (!Number.isSafeInteger(nextSize)) return done(Object.assign(new Error('File is too large'), { status: 413 }));
          if (nextSize > reservedCapacity) {
            const needed = nextSize - reservedCapacity;
            try {
              const add = reserveUserQuota(db, userId, needed, { operation: 'multipart-upload' });
              req._dumpboxQuotaReservations.push({ id: add.id, userId });
              reservedCapacity += needed;
              bytes = nextSize;
              done(null, chunk);
            } catch (error) {
              done(error);
            }
            return;
          }
          bytes = nextSize;
          done(null, chunk);
        }
      });

      pipeline(file.stream, reserveBeforeWrite, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
        .then(() => callback(null, {
          destination: storageRoot,
          filename: path.basename(destination),
          path: destination,
          size: bytes,
          quotaReservationId: req._dumpboxQuotaReservations[0]?.id ?? null,
          quotaReservationUserId: userId
        }))
        .catch(error => {
          try { fs.rmSync(destination, { force: true }); } catch {}
          releaseRequestReservations(req);
          callback(error);
        });
    },

    _removeFile(req, file, callback) {
      const done = error => {
        if (file.quotaReservationId) releaseQuotaReservation(db, file.quotaReservationId, file.quotaReservationUserId);
        callback(error);
      };
      if (!file.path) return done(null);
      fs.rm(file.path, { force: true }, done);
    }
  };
}

module.exports = { createQuotaUploadStorage };
