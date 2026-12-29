'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

const withoutCertificate = ({ certificateLog, updatedAt, certificateNo, closureDate, closureAmount, certificateIssuedAt, certificateReissuedFrom, ...rest }) => rest;

module.exports = function deleteSuite() {
  describe('delete (soft delete)', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('answers 200 with a view that has no certificate; the PDF answers 400 and the report row has no number', async () => {
          const { id, number } = await h.makeIssued(k, { address: 'Delete Street, Chennai' });
          const reply = await h.removeReply(k, id, number);
          assert.equal(reply.status, 200, reply.text);
          const view = reply.json;
          assert.equal(view.certificateNo, null);
          assert.equal(view.closureDate, null);
          assert.equal(view.current, null);
          assert.equal(view.record.id, id);
          assert.equal(view.suggestedAddress, 'Delete Street, Chennai', 'the record keeps its address');
          h.assertNoStaffData(reply.text, 'the delete reply');

          const again = (await h.viewReply(k, id)).json;
          assert.equal(again.certificateNo, null);
          assert.equal(again.current, null);

          const pdf = await h.pdfReply(k, id);
          assert.equal(pdf.status, 400);
          assert.equal(typeof JSON.parse(pdf.bytes.toString()).error, 'string');

          const row = await h.reportRow(k, id);
          assert.equal('certificateNo' in row, false);
          assert.equal('closureDate' in row, false);
        });

        it('keeps the record, and puts a full copy of the certificate in the log in the same step', async () => {
          const { id, number } = await h.makeIssued(k, { address: 'Copy Street, Chennai', closureAmount: '123456.75' });
          const issued = await h.rawRecord(k, id);
          const t0 = Date.now();
          const reply = await h.removeReply(k, id, number);
          const t1 = Date.now();
          assert.equal(reply.status, 200, reply.text);

          const raw = await h.rawRecord(k, id);
          for (const field of h.REMOVED_BY_A_DELETE) assert.equal(raw[field], undefined, `${field} is removed from the record`);
          assert.deepEqual(h.plain(withoutCertificate(raw)), h.plain(withoutCertificate(issued)), 'everything else on the record is as it was');
          assert.equal((raw.certificateHistory || []).length, (issued.certificateHistory || []).length, 'the legacy history is untouched');

          assert.equal(raw.certificateLog.length, 2);
          assert.deepEqual(h.plain(raw.certificateLog[0]), h.plain(issued.certificateLog[0]), 'the earlier line is untouched');
          const line = raw.certificateLog[1];
          assert.equal(line.action, 'deleted');
          assert.equal(line.certificateNo, number);
          assert.equal(line.by, h.STAFF_EMAIL);
          assert.equal(line.byId, h.state.staff.id);
          assert.ok(line.at >= new Date(t0) && line.at <= new Date(t1), 'the time of the delete');
          assert.equal(line.after, undefined);
          assert.deepEqual(h.plain(line.before), {
            certificateNo: number,
            closureDate: '2026-12-01T00:00:00.000Z',
            closureAmount: 123456.75,
            certificateIssuedAt: h.plain(issued.certificateIssuedAt),
            certificateReissuedFrom: null,
            address: 'Copy Street, Chennai',
          });
        });

        it('needs the number the screen shows: missing is 400, a wrong one is 409, and nothing changes', async () => {
          const first = await h.makeIssued(k);
          const second = await h.makeIssued(k);
          const saved = h.plain(await h.rawRecord(k, first.id));
          for (const missing of [undefined, '', '   ']) {
            const reply = await h.removeReply(k, first.id, missing);
            assert.equal(reply.status, 400, `certificateNo ${JSON.stringify(missing)}: ${reply.text}`);
          }
          for (const wrong of [`${k.prefix}1`, second.number]) {
            const reply = await h.removeReply(k, first.id, wrong);
            assert.equal(reply.status, 409, `${wrong}: ${reply.text}`);
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, first.id)), saved);
        });

        it('reads the number from the query string, not from the body', async () => {
          const { id, number } = await h.makeIssued(k);
          const onlyInBody = await h.api('DELETE', h.base(k, id), { body: { certificateNo: number } });
          assert.equal(onlyInBody.status, 400, onlyInBody.text);
          assert.equal((await h.viewReply(k, id)).json.certificateNo, number, 'still there');

          const both = await h.api('DELETE', `${h.base(k, id)}?certificateNo=${encodeURIComponent(number)}`, { body: { certificateNo: `${k.prefix}1` } });
          assert.equal(both.status, 200, both.text);
        });

        it('a number given twice, or as a list, is refused with 400', async () => {
          const { id, number } = await h.makeIssued(k);
          const encoded = encodeURIComponent(number);
          for (const query of [`certificateNo=${encoded}&certificateNo=${encoded}`, `certificateNo[]=${encoded}`, `certificateNo[a]=${encoded}`]) {
            const reply = await h.api('DELETE', `${h.base(k, id)}?${query}`);
            assert.equal(reply.status, 400, `${query}: ${reply.text}`);
          }
          assert.equal((await h.viewReply(k, id)).json.certificateNo, number, 'still there');
        });

        it('answers 404 for an unknown or malformed id, for a record without a certificate, and when deleted twice', async () => {
          const never = await k.make();
          const { id, number } = await h.makeIssued(k);
          await h.remove(k, id, number);
          for (const [label, target] of [['unknown id', h.UNKNOWN_ID], ['malformed id', h.MALFORMED_ID], ['no certificate yet', never._id], ['deleted twice', id]]) {
            const reply = await h.removeReply(k, target, number);
            assert.equal(reply.status, 404, `${label}: ${reply.text}`);
          }
          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['issued', 'deleted'], 'the second delete wrote no line');
        });

        it('checks in this order: record 404, certificate 404, missing number 400, wrong number 409', async () => {
          const never = await k.make();
          const { id } = await h.makeIssued(k);

          // Nothing to delete: the number is missing too, and still the answer is 404.
          for (const [label, target] of [['an unknown id', h.UNKNOWN_ID], ['a malformed id', h.MALFORMED_ID], ['no certificate', never._id]]) {
            const reply = await h.removeReply(k, target, undefined);
            assert.equal(reply.status, 404, `${label}: ${reply.text}`);
          }
          // A certificate exists: a missing number is a 400, a wrong one a 409.
          assert.equal((await h.removeReply(k, id, undefined)).status, 400);
          assert.equal((await h.removeReply(k, id, `${k.prefix}1`)).status, 409);
          assert.deepEqual((await h.logOf(k, id)).map((line) => line.action), ['issued'], 'no refused delete wrote a log line');
        });

        it('2 deletes at once write exactly one log line: one is answered 200, the other 404', async () => {
          const { id, number } = await h.makeIssued(k);
          const replies = await h.together(2, () => h.removeReply(k, id, number));
          assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 404], replies.map((reply) => reply.text).join('\n'));
          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['issued', 'deleted']);
          assert.equal(h.replayLog(log), null);
        });

        it('4 deletes at once still write exactly one log line', async () => {
          const { id, number } = await h.makeIssued(k);
          const replies = await h.together(4, () => h.removeReply(k, id, number));
          assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 404, 404, 404]);
          assert.deepEqual((await h.logOf(k, id)).map((line) => line.action), ['issued', 'deleted']);
        });

        it('the same record can be certified again: a new, higher number, and the deleted number stays in the log', async () => {
          const { id, number } = await h.makeIssued(k);
          await h.remove(k, id, number);
          const again = await h.issueReply(k, id);
          assert.equal(again.status, 201, again.text);
          assert.ok(h.sequenceOf(again.json.certificateNo) > h.sequenceOf(number));
          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['issued', 'deleted', 'issued']);
          assert.equal(log[1].certificateNo, number);
          assert.equal(log[2].certificateNo, again.json.certificateNo);
          h.assertRecordMatchesLog(await h.rawRecord(k, id), h.replayLog(log));
        });

        it('a delete does not need a body and ignores one', async () => {
          const { id, number } = await h.makeIssued(k);
          const reply = await h.api('DELETE', `${h.base(k, id)}?certificateNo=${encodeURIComponent(number)}`, { body: { anything: true, by: 'forged@example.com' } });
          assert.equal(reply.status, 200, reply.text);
          assert.equal((await h.logOf(k, id)).at(-1).by, h.STAFF_EMAIL);
        });
      });
    }
  });
};
