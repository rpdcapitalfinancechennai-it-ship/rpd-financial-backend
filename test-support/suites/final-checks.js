'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

// Registered LAST: these tests judge everything the other suites left in the database and on disk.
module.exports = function finalChecksSuite() {
  describe('after the whole run', () => {
    it('every certificate log in the database fits together, and each record holds exactly what its log says', async () => {
      let checked = 0;
      for (const k of KINDS) {
        const cursor = h.collectionOf(k).find({ 'certificateLog.0': { $exists: true } });
        for await (const record of cursor) {
          if (h.handWrittenLogs.has(String(record._id))) continue; // a log written by hand in a test
          const label = `${k.name} ${record[k.numberField]}`;
          h.assertRecordMatchesLog(record, h.replayLog(record.certificateLog, label), label);
          checked += 1;
        }
      }
      const needed = h.state.partialRun ? 1 : 50; // a whole run leaves plenty to judge; a pass over nothing proves nothing
      assert.ok(checked >= needed, `only ${checked} records with a log were found: the other suites did not run?`);
    });

    it('no certificate number was ever issued twice, and no number belongs to two records', async () => {
      for (const k of KINDS) {
        const owner = new Map(); // number -> the record that has it (current, in its log or in its legacy history)
        const issuedNumbers = [];
        // Only real certificate numbers count (the type's prefix and digits). Lines of any shape that tests wrote by hand
        // (a number that is a plain 5, "not a number") are not numbers: the number scan ignores them too.
        const isNumber = (value) => typeof value === 'string' && value.startsWith(k.prefix) && /^[0-9]+$/.test(value.slice(k.prefix.length));
        const cursor = h.collectionOf(k).find({}, { projection: { certificateNo: 1, certificateLog: 1, certificateHistory: 1 } });
        for await (const record of cursor) {
          const id = String(record._id);
          const own = new Set(
            [record.certificateNo, ...(record.certificateLog || []).map((line) => line.certificateNo), ...(record.certificateHistory || []).map((old) => old.certificateNo)].filter(isNumber)
          );
          for (const number of own) {
            assert.ok(!owner.has(number) || owner.get(number) === id, `${k.name}: the number ${number} belongs to two records`);
            owner.set(number, id);
          }
          for (const line of record.certificateLog || []) if (line.action === 'issued') issuedNumbers.push(line.certificateNo);
        }
        assert.equal(new Set(issuedNumbers).size, issuedNumbers.length, `${k.name}: a number was issued twice`);
        const needed = h.state.partialRun ? 1 : 20;
        assert.ok(issuedNumbers.length >= needed, `${k.name}: only ${issuedNumbers.length} issued lines were found`);
      }
    });

    it('no PDF that existed before this run was deleted or changed', () => {
      // The receipt test's own two PDFs (receipts-and-model.js) no longer need a special case here: that
      // suite deletes them itself, in an `after` hook, once it no longer needs them, so by the time this runs
      // (registered last) they are back to not existing at all, same as before the whole run started.
      const start = h.state.receiptsAtStart;
      const now = h.receiptsSnapshot();
      for (const [file, stamp] of start) {
        assert.ok(now.has(file), `receipts/${file} was removed`);
        assert.equal(now.get(file), stamp, `receipts/${file} was changed`);
      }
      // and the certificate routes added nothing: no suite should leave behind a file that was not there before
      for (const file of now.keys()) {
        assert.ok(start.has(file), `receipts/${file} is a new file that no test should have written`);
      }
    });

    it('the server printed no error during the whole run', () => {
      assert.deepEqual(h.state.serverErrors, []);
    });
  });
};
