'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

const day = (text) => new Date(`${text}T00:00:00.000Z`);
const OLD_STAFF = 'old.staff@example.com';

// A cancelled certificate the way the unreleased "cancel and reissue" version stored it.
const cancelled = (certificateNo, extra = {}) => ({
  certificateNo,
  closureDate: day('2026-11-01'),
  closureAmount: 1000,
  address: 'Old Address, Chennai',
  issuedAt: day('2026-11-01'),
  cancelledAt: day('2026-11-02'),
  cancelReason: 'Typed the wrong amount',
  cancelledBy: OLD_STAFF,
  ...extra,
});

// What an open reply must never show of the legacy data.
function assertNoLegacyData(text, where) {
  h.assertNoStaffData(text, where);
  for (const word of [OLD_STAFF, 'reissuedFrom', 'replacedBy', 'Typed the wrong amount']) assert.ok(!text.includes(word), `${where} shows "${word}"`);
}

module.exports = function legacySuite() {
  describe('records from older versions', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('a certificate with only a number, a date and an amount: open, edit (same number), download, delete', async (t) => {
          const number = `${k.prefix}${(await h.highestIn(k)) + 30}`;
          const id = await h.insertLegacyCertificate(k, number, '2026-12-01', 50000);

          const view = (await h.viewReply(k, id)).json;
          assert.equal(view.certificateNo, number);
          assert.equal(view.current.closureAmount, 50000);
          assert.equal('issuedAt' in view.current, false, 'an old certificate has no issue time');
          assert.equal((await h.reportRow(k, id)).certificateNo, number);

          const edited = await h.edit(k, id, number, { closureDate: '2026-12-02', closureAmount: '50500' });
          assert.equal(edited.certificateNo, number, 'the number stays');
          assert.equal(edited.current.closureAmount, 50500);

          const pdf = await h.pdfReply(k, id);
          assert.equal(pdf.status, 200);
          assert.equal(h.pageCount(pdf.bytes), 1);
          if (!h.skipWithoutPdftotext(t)) {
            const text = h.flat(h.pdfText(pdf.bytes));
            assert.ok(text.includes(`Certificate No : ${number}`));
            assert.match(text, /Rs\. 50,500/);
            assert.match(text, /Date : 2\/12\/2026/);
          }

          const removed = await h.removeReply(k, id, number);
          assert.equal(removed.status, 200, removed.text);
          assert.equal((await h.pdfReply(k, id)).status, 400);
        });

        it('a certificate with no closure date opens, and an edit that gives one makes the download work', async () => {
          const number = `${k.prefix}${(await h.highestIn(k)) + 30}`;
          const id = await h.insertLegacy(k, { certificateNo: number, closureAmount: 50000 });
          const view = await h.viewReply(k, id);
          assert.equal(view.status, 200);
          assert.equal(view.json.certificateNo, number);
          const edited = await h.editReply(k, id, number, { closureDate: '2026-12-02', closureAmount: '50000' });
          assert.equal(edited.status, 200, edited.text);
          assert.equal((await h.pdfReply(k, id)).status, 200);
          const line = (await h.logOf(k, id))[0];
          assert.deepEqual(h.plain(line.before), { closureDate: null, closureAmount: 50000, address: 'Legacy address, Chennai' }, 'a missing date is logged as null');
        });

        it('a certificate with a number and a date but NO amount opens and downloads without printing "undefined", and an edit gives it an amount', async (t) => {
          const number = `${k.prefix}${(await h.highestIn(k)) + 31}`;
          const id = await h.insertLegacy(k, { certificateNo: number, closureDate: day('2026-12-01') });

          const view = await h.viewReply(k, id);
          assert.equal(view.status, 200);
          assert.equal('closureAmount' in view.json.current, false, 'a missing amount is left out, not made up');
          assert.doesNotMatch(view.text, /undefined|NaN/);

          const pdf = await h.pdfReply(k, id);
          assert.equal(pdf.status, 200, 'the old certificate can still be downloaded');
          if (!h.skipWithoutPdftotext(t)) assert.doesNotMatch(h.pdfText(pdf.bytes), /\b(undefined|NaN|null)\b/);

          // Edit re-checks both fields, so the amount must be given; the date is the same as before and still fine.
          const edited = await h.editReply(k, id, number, { closureDate: '2026-12-01', closureAmount: '50000' });
          assert.equal(edited.status, 200, edited.text);
          assert.equal(edited.json.current.closureAmount, 50000);
          const [line] = await h.logOf(k, id);
          assert.deepEqual(h.plain(line.before), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: null, address: 'Legacy address, Chennai' }, 'a missing amount is logged as null');
        });

        it('only old cancelled certificates and no active one: it reads as "no certificate", and it can be issued again with a new, higher number', async () => {
          const base = await h.highestIn(k);
          const history = [
            cancelled(`${k.prefix}${base + 40}`, { replacedBy: `${k.prefix}${base + 41}` }),
            cancelled(`${k.prefix}${base + 41}`, { reissuedFrom: `${k.prefix}${base + 40}`, cancelReason: 'Wrong date' }),
          ];
          const id = await h.insertLegacy(k, { certificateHistory: history });
          const saved = h.plain((await h.rawRecord(k, id)).certificateHistory);
          const open = async () => (await h.viewReply(k, id)).text;

          const view = JSON.parse(await open());
          assert.equal(view.certificateNo, null);
          assert.equal(view.current, null);
          assertNoLegacyData(await open(), 'the view');
          assert.equal('certificateNo' in (await h.reportRow(k, id)), false);
          assert.equal((await h.pdfReply(k, id)).status, 400);
          assert.equal((await h.editReply(k, id, history[1].certificateNo, {})).status, 404, 'nothing active to edit');
          assert.equal((await h.removeReply(k, id, history[1].certificateNo)).status, 404, 'nothing active to delete');
          assert.deepEqual(h.plain((await h.rawRecord(k, id)).certificateHistory), saved);

          const issued = await h.issueReply(k, id);
          assert.equal(issued.status, 201, issued.text);
          assert.equal(issued.json.certificateNo, `${k.prefix}${base + 42}`, 'above every cancelled number');
          assertNoLegacyData(issued.text, 'the issue reply');
          assert.deepEqual(h.plain((await h.rawRecord(k, id)).certificateHistory), saved, 'the legacy history is never changed');
        });

        it('an active certificate with legacy history and a "reissued from" note: everything works, and nothing legacy is shown', async (t) => {
          const base = await h.highestIn(k);
          const number = `${k.prefix}${base + 60}`;
          const oldNumber = `${k.prefix}${base + 59}`;
          const id = await h.insertLegacy(k, {
            certificateNo: number,
            closureDate: day('2026-12-01'),
            closureAmount: 112000,
            certificateIssuedAt: day('2026-12-01'),
            certificateReissuedFrom: oldNumber,
            certificateHistory: [cancelled(oldNumber, { replacedBy: number })],
          });
          const savedHistory = h.plain((await h.rawRecord(k, id)).certificateHistory);

          const open = await h.viewReply(k, id);
          assert.equal(open.json.certificateNo, number);
          assertNoLegacyData(open.text, 'the view');
          assert.ok(!open.text.includes(oldNumber));

          const checkPaper = async (what) => {
            const pdf = await h.pdfReply(k, id);
            assert.equal(pdf.status, 200, what);
            if (h.skipWithoutPdftotext(t)) return;
            const text = h.flat(h.pdfText(pdf.bytes));
            assert.ok(text.includes(`Certificate No : ${number}`), what);
            assert.doesNotMatch(text, /replaces|cancelled|reason/i, `${what}: no note about an older certificate`);
            assert.ok(!text.includes(oldNumber), what);
          };
          await checkPaper('before the edit');

          const edited = await h.editReply(k, id, number, { closureAmount: '113000' });
          assert.equal(edited.status, 200, edited.text);
          assertNoLegacyData(edited.text, 'the edit reply');
          assert.equal((await h.rawRecord(k, id)).certificateReissuedFrom, oldNumber, 'an edit leaves the legacy note alone');
          await checkPaper('after the edit');
          assert.deepEqual(h.plain((await h.rawRecord(k, id)).certificateHistory), savedHistory);

          const removed = await h.removeReply(k, id, number);
          assert.equal(removed.status, 200, removed.text);
          assertNoLegacyData(removed.text, 'the delete reply');
          assert.deepEqual(h.plain((await h.rawRecord(k, id)).certificateHistory), savedHistory, 'a delete never touches the legacy history');
        });

        it('a delete copies ALL five certificate fields, the legacy "reissued from" included, into the log, and removes them from the record (decisions D4 and D7)', async () => {
          // The instructions also say nothing may unset the legacy fields certificateHistory and certificateReissuedFrom.
          // Decision D4 names all five ACTIVE_CERTIFICATE_FIELDS for a delete, and D7 lists certificateReissuedFrom in the
          // copy. This test follows D4 and D7. The choice is made in ONE place, DELETE_REMOVES_THE_LEGACY_NOTE in
          // test-support/harness.js, which says what to change if the safety rule is meant to win.
          const base = await h.highestIn(k);
          const number = `${k.prefix}${base + 70}`;
          const oldNumber = `${k.prefix}${base + 69}`;
          const id = await h.insertLegacy(k, {
            certificateNo: number,
            closureDate: day('2026-12-01'),
            closureAmount: 112000,
            certificateIssuedAt: day('2026-12-01'),
            certificateReissuedFrom: oldNumber,
            certificateHistory: [cancelled(oldNumber, { replacedBy: number })],
          });
          const removed = await h.removeReply(k, id, number);
          assert.equal(removed.status, 200, removed.text);

          const raw = await h.rawRecord(k, id);
          for (const field of h.REMOVED_BY_A_DELETE) assert.equal(raw[field], undefined, `${field} was removed`);
          if (!h.DELETE_REMOVES_THE_LEGACY_NOTE) assert.equal(raw[h.LEGACY_NOTE], oldNumber, 'the legacy note stays on the record');
          assert.deepEqual(h.plain(raw.certificateLog[0].before), {
            certificateNo: number,
            closureDate: '2026-12-01T00:00:00.000Z',
            closureAmount: 112000,
            certificateIssuedAt: '2026-12-01T00:00:00.000Z',
            certificateReissuedFrom: oldNumber,
            address: 'Legacy address, Chennai',
          });
          assert.equal(raw.certificateHistory.length, 1, 'the legacy history is still all there');
          assert.equal(raw.certificateHistory[0].certificateNo, oldNumber);
        });

        it('an old certificate whose stored date or amount breaks today\'s rules: it opens, an edit must fix BOTH, and a delete needs no fixing', async () => {
          const number = `${k.prefix}${(await h.highestIn(k)) + 80}`;
          // a date before the deposit date (2025-12-01), and an amount with three decimals
          const id = await h.insertLegacyCertificate(k, number, '2025-06-01', 12.345);
          assert.equal((await h.viewReply(k, id)).json.current.closureAmount, 12.345, 'the stored value is shown as it is');
          assert.equal((await h.pdfReply(k, id)).status, 200, 'and the old certificate can still be downloaded');

          const same = await h.editReply(k, id, number, { closureDate: '2025-06-01', closureAmount: '12.345' });
          assert.equal(same.status, 400);
          assert.deepEqual(Object.keys(same.json.fields).sort(), ['closureAmount', 'closureDate'], 'both old values are refused');

          const dateFixed = await h.editReply(k, id, number, { closureDate: '2026-01-01', closureAmount: '12.345' });
          assert.equal(dateFixed.status, 400);
          assert.deepEqual(Object.keys(dateFixed.json.fields), ['closureAmount']);

          const amountFixed = await h.editReply(k, id, number, { closureDate: '2025-06-01', closureAmount: '12.35' });
          assert.equal(amountFixed.status, 400);
          assert.deepEqual(Object.keys(amountFixed.json.fields), ['closureDate']);
          assert.equal((await h.rawRecord(k, id)).closureAmount, 12.345, 'the refused tries changed nothing');

          const fixed = await h.editReply(k, id, number, { closureDate: '2026-01-01', closureAmount: '12.35' });
          assert.equal(fixed.status, 200, fixed.text);
          const log = await h.logOf(k, id);
          assert.equal(log.length, 1);
          assert.deepEqual(h.plain(log[0].before), { closureDate: '2025-06-01T00:00:00.000Z', closureAmount: 12.345, address: 'Legacy address, Chennai' }, 'the log keeps the old broken values');
          assert.deepEqual(h.plain(log[0].after), { closureDate: '2026-01-01T00:00:00.000Z', closureAmount: 12.35, address: 'Legacy address, Chennai' });

          // a delete does not look at the old values, so a wrong entry can always be removed
          const brokenToo = await h.insertLegacyCertificate(k, `${k.prefix}${(await h.highestIn(k)) + 10}`, '2025-01-01', -5);
          const brokenNumber = (await h.rawRecord(k, brokenToo)).certificateNo;
          assert.equal((await h.removeReply(k, brokenToo, brokenNumber)).status, 200);
        });

        it('an edit that resends a messy legacy address unchanged is still a no-op: nothing is written or logged', async () => {
          // The dialog always prefills the address box with the stored value and resends it, even on an edit
          // that is only meant to change the date or amount. Older/hand-edited data (like this one) was never
          // cleaned up, so it can hold extra spaces or a tab; resending the exact same text must still count
          // as "no change", not an address change.
          const number = `${k.prefix}${(await h.highestIn(k)) + 90}`;
          const messyAddress = '12  Legacy  Road,\tChennai  600001 ';
          const id = await h.insertLegacyCertificate(k, number, '2026-12-01', 50000, { address: messyAddress });
          const saved = h.plain(await h.rawRecord(k, id));

          const reply = await h.editReply(k, id, number, { closureDate: '2026-12-01', closureAmount: '50000', address: messyAddress });
          assert.equal(reply.status, 200, reply.text);
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved, 'nothing was written: date, amount and address were all the same');
        });
      });
    }
  });
};
