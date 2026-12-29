'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');
const { assertFieldError } = require('../cases');

const { LOAN } = h;

// Decision D2: the app holds no loan balance, so the loan rule is a CONFIRMATION by the signed-in person:
// the issue request must say loanFullyRepaid: true (the real boolean). It is checked on the server, before anything is written.
const MESSAGE = 'Please tick the box to confirm the loan is fully repaid and the balance is zero.';

module.exports = function loanConfirmationSuite() {
  describe('loan confirmation', () => {
    it('refuses a loan certificate unless loanFullyRepaid is true, says so next to the field, and writes nothing', async () => {
      const record = await LOAN.make();
      const saved = h.plain(await h.rawRecord(LOAN, record._id));
      const highest = await h.highestIn(LOAN);
      // Only the boolean true counts: not "true", not 1, not "yes", not a list that contains true.
      const notConfirmed = [undefined, false, null, 'true', 'yes', 1, 0, '', {}, [], [true], { value: true }];
      for (const value of notConfirmed) {
        const reply = await h.issueReply(LOAN, record._id, { loanFullyRepaid: value });
        assertFieldError(reply, 'loanFullyRepaid', `loanFullyRepaid ${JSON.stringify(value)}`);
        assert.equal(reply.json.fields.loanFullyRepaid, MESSAGE);
        assert.deepEqual(Object.keys(reply.json.fields), ['loanFullyRepaid'], 'only the confirmation is wrong');
      }
      assert.deepEqual(h.plain(await h.rawRecord(LOAN, record._id)), saved, 'nothing was written');
      assert.equal(await h.highestIn(LOAN), highest, 'no number was used');
      assert.equal((await h.viewReply(LOAN, record._id)).json.current, null);
    });

    it('calls it a confirmation by the person, never a balance check', async () => {
      const record = await LOAN.make();
      const reply = await h.issueReply(LOAN, record._id, { loanFullyRepaid: undefined });
      assert.equal(reply.json.fields.loanFullyRepaid, MESSAGE);
      assert.doesNotMatch(JSON.stringify(reply.json), /balance check|balance was checked|verified/i);
    });

    it('issues the certificate when loanFullyRepaid is true, and the log line says so', async () => {
      const record = await LOAN.make();
      const t0 = Date.now();
      const reply = await h.issueReply(LOAN, record._id, { loanFullyRepaid: true });
      const t1 = Date.now();
      assert.equal(reply.status, 201, reply.text);
      const log = await h.logOf(LOAN, record._id);
      assert.equal(log.length, 1);
      assert.equal(log[0].action, 'issued');
      assert.equal(log[0].loanFullyRepaid, true);
      assert.equal(log[0].by, h.STAFF_EMAIL);
      assert.equal(log[0].certificateNo, reply.json.certificateNo);
      assert.ok(log[0].at.getTime() >= t0 && log[0].at.getTime() <= t1);
    });

    it('shows a wrong confirmation together with the other wrong fields', async () => {
      const record = await LOAN.make();
      const reply = await h.issueReply(LOAN, record._id, { loanFullyRepaid: false, closureDate: 'x', closureAmount: '0' });
      assert.equal(reply.status, 400);
      assert.deepEqual(Object.keys(reply.json.fields).sort(), ['closureAmount', 'closureDate', 'loanFullyRepaid']);
    });

    it('a body that claims a certificate, a balance or a repayment cannot unlock anything', async () => {
      const record = await LOAN.make();
      const saved = h.plain(await h.rawRecord(LOAN, record._id));
      const highest = await h.highestIn(LOAN);
      const claims = [
        { certificateNo: `${LOAN.prefix}9999`, certificateIssuedAt: '2026-12-01T00:00:00.000Z', closureDate: '2026-12-01', closureAmount: '5' },
        { certificateLog: [{ action: 'issued', by: 'forged@example.com', loanFullyRepaid: true }] },
        { balance: 0, loanBalance: 0, outstanding: 0, repaid: true, fullyRepaid: true, confirmed: true, loanRepaid: true },
        { 'loanFullyRepaid ': true, LoanFullyRepaid: true, loanfullyrepaid: true }, // a similar name is not the field
      ];
      for (const extra of claims) {
        const reply = await h.issueReply(LOAN, record._id, { loanFullyRepaid: undefined, ...extra });
        assertFieldError(reply, 'loanFullyRepaid', JSON.stringify(Object.keys(extra)));
      }
      assert.deepEqual(h.plain(await h.rawRecord(LOAN, record._id)), saved);
      assert.equal(await h.highestIn(LOAN), highest);
    });

    it('edit and delete ask for no confirmation, and a "false" sent with an edit is not read', async () => {
      const { id, number } = await h.makeIssued(LOAN);
      const edited = await h.editReply(LOAN, id, number, { loanFullyRepaid: false });
      assert.equal(edited.status, 200, edited.text);
      assert.equal(edited.json.current.closureAmount, 115000);
      const removed = await h.removeReply(LOAN, id, number);
      assert.equal(removed.status, 200, removed.text);
    });

    it('a new certificate for the same loan after a delete asks for the confirmation again', async () => {
      const { record, id, number } = await h.makeIssued(LOAN);
      await h.remove(LOAN, id, number);
      const refused = await h.issueReply(LOAN, id, { loanFullyRepaid: undefined });
      assertFieldError(refused, 'loanFullyRepaid', 'issue again without the box');
      assert.equal((await h.viewReply(LOAN, id)).json.current, null, 'still no certificate');

      const again = await h.issueReply(LOAN, id, { loanFullyRepaid: true });
      assert.equal(again.status, 201, again.text);
      assert.ok(h.sequenceOf(again.json.certificateNo) > h.sequenceOf(number), 'a new, higher number');
      const log = await h.logOf(LOAN, record._id);
      assert.deepEqual(log.map((line) => line.action), ['issued', 'deleted', 'issued']);
      assert.equal(log[0].loanFullyRepaid, true);
      assert.equal(log[2].loanFullyRepaid, true);
    });
  });
};
