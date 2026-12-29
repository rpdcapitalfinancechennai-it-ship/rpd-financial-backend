'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS, FD } = h;

// The receipt download routes of FD and Loan (GET /api/fd/:id/pdf and /api/loan/:id/pdf) send the receipt and then
// call doc.save(). Mongoose checks the WHOLE record on save, so a certificate log that could not pass the checks would
// break every receipt download of that record. These tests prove it cannot.
//
// The receipt PDF is saved under receipts/ by those routes (that is how they always worked). To leave at most one file
// per type behind, and never to touch a real receipt, the test records get a receipt number that no real record has.
const TEST_RECEIPT = { fd: 'RPD/FD/TEST-NDC-RECEIPT', loan: 'RPD/L/TEST-NDC-RECEIPT' };

// The exact, fixed paths the receipt routes save those two test PDFs to (same safe-name rule the routes use:
// '/' becomes '-'). Known and fixed on purpose: the after hook below must delete only these two files, never
// anything else under receipts/.
const TEST_RECEIPT_PATHS = Object.fromEntries(
  KINDS.map((k) => [k.kind, path.join(h.RECEIPTS_DIR, k.kind, `${TEST_RECEIPT[k.kind].replace(/\//g, '-')}.pdf`)])
);

const LOG_FIELDS = ['action', 'after', 'at', 'before', 'by', 'byId', 'certificateNo', 'loanFullyRepaid'];

module.exports = function receiptsAndModelSuite() {
  describe('receipt downloads and the model', () => {
    // The two test PDFs above are written into the real, statically-served receipts/ folder. Once this suite no
    // longer needs them, remove them (and only them), so they do not sit there until the next run overwrites them.
    after(() => {
      for (const file of Object.values(TEST_RECEIPT_PATHS)) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      }
    });

    for (const k of KINDS) {
      it(`${k.name}: the receipt download still works with a certificate, after an edit, after a delete, and with log lines of any shape`, async () => {
        const record = await k.make();
        const id = record._id;
        await h.collectionOf(k).updateOne({ _id: h.objectId(id) }, { $set: { receiptNo: TEST_RECEIPT[k.kind] } });

        const receipt = async (when) => {
          const saved = (await h.rawRecord(k, id)).downloads.length;
          const reply = await h.api('GET', `/api/${k.kind}/${id}/pdf`, { raw: true });
          assert.equal(reply.status, 200, when);
          assert.equal(reply.headers.get('content-type'), 'application/pdf', when);
          // The route saves the record after it started sending: if the save is refused, the download list does not grow.
          await h.eventually(async () => (await h.rawRecord(k, id)).downloads.length === saved + 1, `the receipt download to be saved (${when})`);
        };

        const number = (await h.issue(k, id)).certificateNo;
        await receipt('with a certificate and its log line');
        await h.edit(k, id, number, {});
        await receipt('after an edit');
        await h.remove(k, id, number);
        await receipt('after a delete');

        // Lines of any shape, as an older or a damaged log could hold them: a receipt must still be saved.
        await h.collectionOf(k).updateOne(
          { _id: h.objectId(id) },
          { $push: { certificateLog: { $each: [{}, { action: 'something else' }, { certificateNo: 5, before: { anything: [1, { deep: true }] } }] } } }
        );
        h.handWrittenLogs.add(String(id));
        await receipt('with log lines of any shape');

        const log = (await h.rawRecord(k, id)).certificateLog;
        assert.equal(log.length, 6, 'the receipt saves did not change the log');
        assert.deepEqual(log.slice(0, 3).map((line) => line.action), ['issued', 'edited', 'deleted']);
      });
    }

    it('a receipt saved from a copy that was loaded BEFORE the first log line does not wipe that line', async () => {
      // The receipt route loads a record, makes the PDF and saves. If a certificate is issued in between, the save must
      // not write back an empty log. This is why certificateLog has no empty-list default.
      const FDModel = require('../../models/FD');
      const id = await h.insertLegacy(FD); // an older record: it has no log at all
      const stale = await FDModel.findById(id);
      const number = (await h.issue(FD, id)).certificateNo;

      stale.downloads.push({ at: new Date(), filePath: 'receipts/fd/stale.pdf' });
      await stale.save(); // what the receipt route does

      const raw = await h.rawRecord(FD, id);
      assert.equal(raw.certificateNo, number, 'the certificate is still there');
      assert.equal(raw.certificateLog.length, 1, 'and so is its log line');
      assert.equal(raw.certificateLog[0].action, 'issued');
      assert.equal(raw.downloads.length, 1, 'the receipt download was saved');
    });

    it('certificateLog is defined once for both record types: the same fields, none of them required, and no ids', () => {
      const models = { FD: require('../../models/FD'), Loan: require('../../models/loan') };
      for (const [name, model] of Object.entries(models)) {
        const logPath = model.schema.path('certificateLog');
        assert.ok(logPath, `${name} has a certificateLog`);
        const sub = logPath.schema;
        assert.deepEqual(Object.keys(sub.paths).sort(), LOG_FIELDS, `${name}: the fields of a log line`);
        assert.equal(sub.options._id, false, `${name}: a log line has no id of its own`);
        for (const [field, type] of Object.entries(sub.paths)) assert.ok(!type.isRequired, `${name}: ${field} is not required`);
        // the legacy fields stay in the schema, read-only
        assert.ok(model.schema.path('certificateHistory'), `${name}: certificateHistory stays`);
        assert.ok(model.schema.path('certificateReissuedFrom'), `${name}: certificateReissuedFrom stays`);
      }
    });

    it('the schema the receipts use is unchanged: every download still has a time and a file path', () => {
      // The certificate no longer saves a file, so it logs only the time. The receipts (FD, Loan) still log both.
      for (const [name, model] of Object.entries({ FD: require('../../models/FD'), Loan: require('../../models/loan') })) {
        const fields = Object.keys(model.schema.path('downloads').schema.paths);
        assert.ok(fields.includes('at') && fields.includes('filePath'), `${name}: downloads hold ${fields.join(', ')}`);
      }
    });

    for (const k of KINDS) {
      it(`${k.name}: certificateNo has a unique, sparse index: two records cannot share a number, any number of records may have none`, async () => {
        const index = await h.eventually(async () => {
          const indexes = await h.collectionOf(k).indexes();
          return indexes.find((entry) => Object.keys(entry.key).length === 1 && entry.key.certificateNo === 1);
        }, 'the certificateNo index');
        assert.equal(index.unique, true, 'unique');
        assert.equal(index.sparse, true, 'sparse');

        const number = `${k.prefix}DUPLICATE-${process.pid}`; // not a number, so the number scan ignores it
        await h.insertLegacyCertificate(k, number);
        await assert.rejects(h.insertLegacyCertificate(k, number), (error) => error.code === 11000);
        await h.insertLegacy(k); // sparse: records without a number do not collide
        await h.insertLegacy(k);
      });
    }
  });
};
