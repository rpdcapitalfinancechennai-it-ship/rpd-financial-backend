'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

// The report (GET /api/report) selects a fixed list of fields. The certificate adds only its number and closure date.
const ALLOWED_ROW_KEYS = ['_id', 'accountNo', 'chitGroup', 'closureDate', 'certificateNo', 'createdAt', 'downloads', 'loanNo', 'receiptNo'];

module.exports = function reportSuite() {
  describe('the report row of a record', () => {
    for (const k of KINDS) {
      it(`${k.name}: follows issue, edit, delete and a new issue`, async () => {
        const record = await k.make();
        const id = record._id;
        const hasCertificate = (row) => 'certificateNo' in row || 'closureDate' in row;

        let row = await h.reportRow(k, id);
        assert.equal(hasCertificate(row), false, 'before any certificate');
        assert.equal(row.receiptNo, record.receiptNo);
        assert.equal(row[k.numberField], record[k.numberField]);

        const issued = await h.issue(k, id);
        row = await h.reportRow(k, id);
        assert.equal(row.certificateNo, issued.certificateNo, 'after issue');
        assert.equal(row.closureDate, '2026-12-01T00:00:00.000Z');

        await h.edit(k, id, issued.certificateNo, { closureDate: '2026-12-07', closureAmount: '120000' });
        row = await h.reportRow(k, id);
        assert.equal(row.certificateNo, issued.certificateNo, 'after edit: the same number');
        assert.equal(row.closureDate, '2026-12-07T00:00:00.000Z', 'after edit: the new date');

        await h.remove(k, id, issued.certificateNo);
        row = await h.reportRow(k, id);
        assert.equal(hasCertificate(row), false, 'after delete: no number and no closure date');
        assert.equal(row.receiptNo, record.receiptNo, 'the record itself is still in the report');

        const again = await h.issue(k, id);
        row = await h.reportRow(k, id);
        assert.equal(row.certificateNo, again.certificateNo, 'after a new issue: the new number');
        assert.ok(h.sequenceOf(again.certificateNo) > h.sequenceOf(issued.certificateNo));
        assert.equal(row.closureDate, '2026-12-01T00:00:00.000Z');
      });

      it(`${k.name}: every row holds only the fields the report selects (no log, no history, no e-mail)`, async () => {
        await h.makeIssued(k);
        const reply = await h.api('GET', `/api/report?type=${k.reportType}&start=2000-01-01&end=2100-01-01`);
        assert.equal(reply.status, 200);
        assert.ok(reply.json.length > 0);
        for (const row of reply.json) {
          for (const key of Object.keys(row)) assert.ok(ALLOWED_ROW_KEYS.includes(key), `unexpected field "${key}" in a report row`);
        }
        h.assertNoStaffData(reply.text, 'the report');
      });
    }
  });
};
