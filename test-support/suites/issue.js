'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');
const { CLOSURE_CASES, CLOSURE_OK, assertFieldError } = require('../cases');

const { KINDS, FD } = h;

const VIEW_KEYS = ['certificateNo', 'closureDate', 'current', 'labels', 'limits', 'record', 'suggestedAddress'];
const CURRENT_KEYS = ['address', 'certificateNo', 'closureAmount', 'closureDate', 'issuedAt'];
const LABEL_KEYS = ['address', 'amount', 'amountNoun', 'date', 'dateNoun', 'recordNumber', 'startNoun', 'title'];
const RECORD_KEYS = { fd: ['id', 'name', 'number', 'receiptNo', 'startDate'], loan: ['id', 'loanAmount', 'name', 'number', 'receiptNo', 'startDate'] };
const CONFIRM_TEXT = 'I confirm this loan is fully repaid and the balance is zero';

module.exports = function issueSuite() {
  describe('issue', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('issues a certificate and answers 201 with the view', async () => {
          const record = await k.make();
          const before = await h.highestIn(k);
          const reply = await h.issueReply(k, record._id);
          assert.equal(reply.status, 201, reply.text);
          const view = reply.json;
          assert.equal(view.certificateNo, `${k.prefix}${before + 1}`, 'the next number is the highest so far + 1');
          assert.equal(view.current.certificateNo, view.certificateNo);
          assert.equal(view.current.closureAmount, 112000);
          assert.equal(view.current.address, h.DEFAULT_ADDRESS);
          assert.equal(view.closureDate, '2026-12-01T00:00:00.000Z');
          assert.equal(view.current.closureDate, '2026-12-01T00:00:00.000Z');
          assert.ok(!Number.isNaN(Date.parse(view.current.issuedAt)));
          assert.equal(view.record.id, record._id);
          assert.equal(view.record.receiptNo, record.receiptNo);
          assert.equal(view.record.number, record[k.numberField]);
          assert.equal(view.record.name, record.name);
          assert.equal(view.record.startDate, '2025-12-01T00:00:00.000Z');
          assert.equal(view.labels.date, k.dateLabel);
        });

        it('the view has exactly the agreed fields: no history, no reason limits, no log, no staff e-mail', async () => {
          const record = await k.make();
          const issued = await h.issueReply(k, record._id);
          const none = await h.viewReply(k, (await k.make())._id);
          const labelKeys = (k === h.LOAN ? [...LABEL_KEYS, 'confirmRepaid'] : LABEL_KEYS).slice().sort();
          for (const [name, view] of [['after issue', issued.json], ['before issue', none.json]]) {
            assert.deepEqual(Object.keys(view).sort(), VIEW_KEYS, `${name}: top level`);
            assert.deepEqual(Object.keys(view.record).sort(), RECORD_KEYS[k.kind], `${name}: record`);
            assert.deepEqual(Object.keys(view.labels).sort(), labelKeys, `${name}: labels`);
            assert.deepEqual(view.limits, { amountMax: 100000000000, addressMax: 250 }, `${name}: limits`);
          }
          assert.deepEqual(Object.keys(issued.json.current).sort(), CURRENT_KEYS);
          assert.equal(none.json.current, null);
          assert.equal(none.json.certificateNo, null);
          h.assertNoStaffData(issued.text, 'the issue reply');
          h.assertNoStaffData(none.text, 'the view');
        });

        it('a Loan view carries the loan amount and the confirmation text; an FD view carries neither', async () => {
          const record = await k.make();
          const view = (await h.viewReply(k, record._id)).json;
          if (k === h.LOAN) {
            assert.equal(view.record.loanAmount, 100000);
            assert.equal(view.labels.confirmRepaid, CONFIRM_TEXT);
          } else {
            assert.equal('loanAmount' in view.record, false);
            assert.equal('confirmRepaid' in view.labels, false);
          }
        });

        it('is locked: a second request changes nothing and answers 200', async () => {
          const { id, number } = await h.makeIssued(k);
          const saved = h.plain(await h.rawRecord(k, id));
          const second = await h.issueReply(k, id, { closureAmount: '999', closureDate: '2026-12-09', address: 'Somewhere else' });
          assert.equal(second.status, 200);
          assert.equal(second.json.certificateNo, number);
          assert.equal(second.json.current.closureAmount, 112000);
          assert.equal(second.json.current.address, h.DEFAULT_ADDRESS);
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved, 'nothing was written');
          assert.equal((await h.logOf(k, id)).length, 1, 'no second issued line');
        });

        it('5 requests together for one record issue exactly one certificate', async () => {
          const record = await k.make();
          const replies = await h.together(5, () => h.issueReply(k, record._id));
          assert.equal(replies.filter((r) => r.status === 201).length, 1);
          assert.equal(replies.filter((r) => r.status === 200).length, 4);
          assert.equal(new Set(replies.map((r) => r.json.certificateNo)).size, 1);
          const log = await h.logOf(k, record._id);
          assert.deepEqual(log.map((line) => line.action), ['issued'], 'exactly one issued line');
        });

        it('5 requests together for 5 records give the next 5 numbers, each once', async () => {
          const records = [];
          for (let i = 0; i < 5; i += 1) records.push(await k.make()); // one by one: creating a record is not made for simultaneous requests
          const before = await h.highestIn(k);
          const replies = await h.together(5, (i) => h.issueReply(k, records[i]._id));
          assert.deepEqual(replies.map((r) => r.status), [201, 201, 201, 201, 201]);
          const numbers = replies.map((r) => h.sequenceOf(r.json.certificateNo)).sort((a, b) => a - b);
          assert.deepEqual(numbers, [1, 2, 3, 4, 5].map((n) => before + n));
        });

        it('numbers follow the order of issue, not the order the records were made', async () => {
          const [a, b, c] = [await k.make(), await k.make(), await k.make()];
          const before = await h.highestIn(k);
          const nc = await h.issue(k, c._id);
          const nb = await h.issue(k, b._id);
          const na = await h.issue(k, a._id);
          assert.deepEqual([nc, nb, na].map((v) => h.sequenceOf(v.certificateNo)), [before + 1, before + 2, before + 3]);
        });

        it('answers 404 for an unknown or malformed id', async () => {
          for (const id of [h.UNKNOWN_ID, h.MALFORMED_ID]) {
            assert.equal((await h.issueReply(k, id)).status, 404, `POST ${id}`);
            assert.equal((await h.viewReply(k, id)).status, 404, `GET ${id}`);
            assert.equal((await h.pdfReply(k, id)).status, 404, `PDF ${id}`);
          }
        });

        it('shows each wrong field next to its field (400 with fields) and saves nothing', async () => {
          const record = await k.make();
          const saved = h.plain(await h.rawRecord(k, record._id));
          const highest = await h.highestIn(k);
          const cases = [...CLOSURE_CASES, [{ address: 'x'.repeat(251) }, 'address']];
          for (const [over, field] of cases) {
            const reply = await h.issueReply(k, record._id, over);
            assertFieldError(reply, field, JSON.stringify(over));
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, record._id)), saved, 'the failed tries wrote nothing');
          assert.equal(await h.highestIn(k), highest, 'the failed tries used no number');
          assert.equal((await h.viewReply(k, record._id)).json.current, null);
        });

        it('shows every wrong field at once', async () => {
          const record = await k.make();
          const reply = await h.issueReply(k, record._id, { closureDate: 'x', closureAmount: '-1', address: 'x'.repeat(251) });
          assert.equal(reply.status, 400);
          assert.deepEqual(Object.keys(reply.json.fields).sort(), ['address', 'closureAmount', 'closureDate']);
        });

        it('says "settlement date / loan date" for a loan and "closure date / deposit date" for an FD', async () => {
          const record = await k.make();
          const reply = await h.issueReply(k, record._id, { closureDate: '2025-11-30' });
          assert.equal(reply.status, 400);
          assert.match(reply.json.fields.closureDate, new RegExp(`${k.dateNoun} cannot be before the ${k.startNoun}`));
        });

        for (const [over, what, expected] of CLOSURE_OK) {
          it(`accepts ${what}`, async () => {
            const record = await k.make();
            const reply = await h.issueReply(k, record._id, over);
            assert.equal(reply.status, 201, reply.text);
            for (const [field, value] of Object.entries(expected)) assert.equal(reply.json.current[field], value, field);
          });
        }

        it('cleans the address: line breaks and extra spaces become single spaces', async () => {
          const record = await k.make();
          const reply = await h.issueReply(k, record._id, { address: '  12  Main\nStreet\t Chennai  ' });
          assert.equal(reply.json.current.address, '12 Main Street Chennai');
        });

        it('accepts an address of exactly 250 characters', async () => {
          const record = await k.make();
          const reply = await h.issueReply(k, record._id, { address: 'A'.repeat(250) });
          assert.equal(reply.status, 201, reply.text);
          assert.equal(reply.json.current.address.length, 250);
        });

        it('keeps the saved address when none is typed, and has none when there is none', async () => {
          const saved = await k.make();
          await h.collectionOf(k).updateOne({ _id: h.objectId(saved._id) }, { $set: { address: 'Saved Address' } });
          const withSaved = await h.issueReply(k, saved._id, { address: '' });
          assert.equal(withSaved.json.current.address, 'Saved Address');

          const none = await k.make();
          const without = await h.issueReply(k, none._id, { address: undefined });
          assert.equal(without.status, 201);
          assert.equal(without.json.current.address, undefined);
          assert.equal(without.json.suggestedAddress, '');
        });

        it('ignores every field it does not use: a body cannot set the number, the log or the history', async () => {
          const record = await k.make();
          const before = await h.highestIn(k);
          const saved = h.plain(await h.rawRecord(k, record._id));
          const forged = {
            certificateNo: `${k.prefix}99999`,
            certificateIssuedAt: '2020-01-01T00:00:00.000Z',
            certificateReissuedFrom: `${k.prefix}1`,
            certificateLog: [{ action: 'deleted', by: 'forged@example.com', certificateNo: `${k.prefix}99999` }],
            certificateHistory: [{ certificateNo: `${k.prefix}88888`, cancelledAt: '2020-01-01', cancelReason: 'forged' }],
            receiptNo: 'RPD/FORGED/1',
            name: 'Forged Name',
            downloads: [{ at: '2020-01-01', filePath: '/etc/passwd' }],
            by: 'forged@example.com',
            byId: 'forged',
            reason: 'because',
          };
          const reply = await h.issueReply(k, record._id, forged);
          assert.equal(reply.status, 201, reply.text);
          assert.equal(reply.json.certificateNo, `${k.prefix}${before + 1}`);
          const raw = await h.rawRecord(k, record._id);
          assert.equal(raw.name, saved.name);
          assert.equal(raw.receiptNo, saved.receiptNo);
          assert.deepEqual(h.plain(raw.certificateHistory), saved.certificateHistory);
          assert.deepEqual(h.plain(raw.downloads), saved.downloads);
          assert.equal(raw.certificateReissuedFrom, undefined);
          assert.equal(raw.certificateLog.length, 1);
          assert.equal(raw.certificateLog[0].by, h.STAFF_EMAIL);
          assert.equal(raw.certificateLog[0].certificateNo, `${k.prefix}${before + 1}`);
        });

        it('answers 400 with fields when the request has no usable body', async () => {
          const record = await k.make();
          const reply = await h.api('POST', h.base(k, record._id), { body: [] });
          assert.equal(reply.status, 400);
          assert.ok(reply.json.fields.closureDate && reply.json.fields.closureAmount);
        });
      });
    }

    describe('FD only', () => {
      it('an FD needs no confirmation: a "loanFullyRepaid" in the body is not needed and not used', async () => {
        const plain = await FD.make();
        assert.equal((await h.issueReply(FD, plain._id)).status, 201, 'issued without the field');
        const other = await FD.make();
        const reply = await h.issueReply(FD, other._id, { loanFullyRepaid: false });
        assert.equal(reply.status, 201, 'issued although the field says false');
        for (const record of [plain, other]) {
          const [line] = await h.logOf(FD, record._id);
          assert.equal('loanFullyRepaid' in line, false, 'an FD log line says nothing about a loan');
        }
      });
    });
  });
};
