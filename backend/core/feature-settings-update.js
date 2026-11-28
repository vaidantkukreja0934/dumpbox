'use strict';

function createFeatureSettingsUpdater({ db, audit, settings, journal } = {}) {
  if (!db || !audit || typeof audit.record !== 'function' || !settings ||
      typeof settings.preparePartial !== 'function' || typeof settings.snapshot !== 'function' || typeof settings.replace !== 'function' ||
      !journal || typeof journal.prepare !== 'function' || typeof journal.recover !== 'function') {
    throw new TypeError('Feature settings updates need database, audit, settings, and recovery services');
  }

  function update(req, patch) {
    journal.recover();
    const before = settings.snapshot();
    const after = settings.preparePartial(patch);
    const keys = Object.keys(patch).sort();
    const journalKeys = [...keys, 'updatedAt'];
    const operationId = journal.prepare({
      beforeSettings: before,
      afterSettings: after,
      keys: journalKeys,
      requestId: req.requestId
    });
    let settingsWritten = false;
    try {
      db.transaction(() => {
        audit.record(req, {
          action: 'admin.settings.features.update',
          targetType: 'settings',
          targetId: keys.join(','),
          result: 'success'
        });
        settingsWritten = true;
        settings.replace(after);
      }).immediate();
    } catch (error) {
      if (settingsWritten) {
        try { settings.replace(before); }
        catch (rollbackError) {
          error.rollbackError = rollbackError;
          console.error('[DumpBox feature settings] Rollback failed:', String(rollbackError.message || rollbackError).slice(0, 200));
        }
      }
      if (!error.rollbackError) {
        try { journal.clear(operationId); }
        catch (journalError) {
          error.journalError = journalError;
          console.error('[DumpBox feature settings] Recovery journal cleanup failed:', String(journalError.message || journalError).slice(0, 200));
        }
      }
      throw error;
    }

    try { journal.clear(operationId); }
    catch (error) {
      // The audit and settings commit succeeded. Startup or the next update
      // recovers this journal by checking the matching committed audit event.
      console.error('[DumpBox feature settings] Committed recovery journal cleanup deferred:', String(error.message || error).slice(0, 200));
    }
    return settings.get();
  }

  return Object.freeze({ update });
}

module.exports = { createFeatureSettingsUpdater };
