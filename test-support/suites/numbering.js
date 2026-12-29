'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { FD, LOAN } = h;

// These tests check exact numbers, so they need a database that has not issued any certificate yet:
// this suite is registered FIRST. Every other suite works with "the highest number so far + 1".
module.exports = function numbering() {
  describe('numbering (exact numbers, in a new database)', () => {
    it('the first FD certificate and the first Loan certificate are both 1001: two separate counters', async () => {
      assert.equal(await h.highestIn(FD, { floor: 0 }), 0, 'this suite must run first, in an empty database');
      assert.equal(await h.highestIn(LOAN, { floor: 0 }), 0);

      const fd = await FD.make();
      assert.equal((await h.issue(FD, fd._id)).certificateNo, 'RPD/FD/NDC/1001');
      const loan = await LOAN.make();
      assert.equal((await h.issue(LOAN, loan._id)).certificateNo, 'RPD/L/NDC/1001');

      const fd2 = await FD.make();
      assert.equal((await h.issue(FD, fd2._id)).certificateNo, 'RPD/FD/NDC/1002');
      const loan2 = await LOAN.make();
      assert.equal((await h.issue(LOAN, loan2._id)).certificateNo, 'RPD/L/NDC/1002');
    });

    it('ignores wrongly typed numbers and continues after the highest valid one', async () => {
      // 5050 is the highest real number. Everything else looks like a number but is not one of this type.
      await h.insertLegacyCertificate(FD, 'RPD/FD/NDC/5050');
      for (const wrong of [
        'RPD/FD/NDC/ABC',
        'RPD/FD/NDC/99999\n', // a new line after the digits
        'RPD/FD/NDC/', // no digits
        'RPD/FD/NDC/12abc',
        'RPD/FD/NDC/4000/90000', // more after the digits: its last part is a number, but it is not this type of number
        ' RPD/FD/NDC/60000', // a space before
        'rpd/fd/ndc/70000', // small letters
        'RPD/L/NDC/80000', // a Loan number found on an FD record
      ]) {
        await h.insertLegacyCertificate(FD, wrong);
      }
      const fd = await FD.make();
      assert.equal((await h.issue(FD, fd._id)).certificateNo, 'RPD/FD/NDC/5051');
    });

    it('10000 comes after 9999: numbers are compared as numbers, not as text', async () => {
      await h.insertLegacyCertificate(FD, 'RPD/FD/NDC/9999');
      await h.insertLegacyCertificate(FD, 'RPD/FD/NDC/10000');
      const fd = await FD.make();
      assert.equal((await h.issue(FD, fd._id)).certificateNo, 'RPD/FD/NDC/10001');
    });

    it('a Loan keeps its own count, whatever the FD numbers are', async () => {
      const loan = await LOAN.make();
      assert.equal((await h.issue(LOAN, loan._id)).certificateNo, 'RPD/L/NDC/1003');
    });
  });
};
