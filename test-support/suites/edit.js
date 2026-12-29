'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');
const { CLOSURE_CASES, CLOSURE_OK, assertFieldError } = require('../cases');

const { KINDS } = h;

// The row of the certificate table that holds the closure amount.
const AMOUNT_ROW = { fd: 'Maturity Amount', loan: 'Total Amount Paid' };

const withoutChangedParts = ({ closureDate, closureAmount, address, certificateLog, updatedAt, ...rest }) => rest;

module.exports = function editSuite() {
  describe('edit', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('keeps the number: in the reply, in the view and in the report row, also after 3 edits in a row', async () => {
          const { id, number } = await h.makeIssued(k);
          const issuedRaw = await h.rawRecord(k, id);
          const used = await h.highestIn(k);
          const rounds = [
            ['2026-12-05', '115000', 115000],
            ['2026-12-06', '116000.5', 116000.5],
            ['2026-12-07', '117000', 117000],
          ];
          for (const [date, amount, expected] of rounds) {
            const reply = await h.editReply(k, id, number, { closureDate: date, closureAmount: amount });
            assert.equal(reply.status, 200, reply.text);
            assert.equal(reply.json.certificateNo, number);
            assert.equal(reply.json.current.certificateNo, number);
            assert.equal(reply.json.current.closureAmount, expected);
            assert.equal(reply.json.current.closureDate, `${date}T00:00:00.000Z`);
            assert.equal(reply.json.closureDate, `${date}T00:00:00.000Z`);

            const view = (await h.viewReply(k, id)).json;
            assert.equal(view.certificateNo, number);
            assert.equal(view.current.closureAmount, expected);

            const row = await h.reportRow(k, id);
            assert.equal(row.certificateNo, number);
            assert.equal(row.closureDate, `${date}T00:00:00.000Z`);
          }
          assert.equal(await h.highestIn(k), used, 'no new number was used');
          const raw = await h.rawRecord(k, id);
          assert.equal(raw.certificateNo, number);
          assert.deepEqual(h.plain(raw.certificateIssuedAt), h.plain(issuedRaw.certificateIssuedAt), 'the issue time stays');
          const log = raw.certificateLog;
          assert.deepEqual(log.map((line) => line.action), ['issued', 'edited', 'edited', 'edited']);
          assert.ok(log.every((line) => line.certificateNo === number));
          h.replayLog(log);
        });

        it('a download shows the NEW date and amount and never the old ones, under the same file name', async (t) => {
          if (h.skipWithoutPdftotext(t)) return;
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000' });
          const row = AMOUNT_ROW[k.kind];
          const before = await h.certificateText(k, id);
          assert.match(before, new RegExp(`${row} Rs\\. 1,12,000`));
          assert.match(before, /Date : 1\/12\/2026/);

          await h.edit(k, id, number, { closureDate: '2026-12-05', closureAmount: '115000' });
          const pdf = await h.pdfReply(k, id);
          assert.equal(pdf.status, 200);
          assert.equal(pdf.headers.get('content-disposition'), `attachment; filename="${number.replace(/\//g, '-')}.pdf"`);
          assert.equal(h.pageCount(pdf.bytes), 1);
          const text = h.flat(h.pdfText(pdf.bytes));
          assert.match(text, new RegExp(`${row} Rs\\. 1,15,000`));
          assert.match(text, /Date : 5\/12\/2026/);
          assert.ok(text.includes(`Certificate No : ${number}`));
          assert.doesNotMatch(text, /Rs\. 1,12,000/);
          assert.doesNotMatch(text, /Date : 1\/12\/2026/);
        });

        it('refuses what issue refuses: the same wrong dates and amounts, and saves and logs nothing', async () => {
          const { id, number } = await h.makeIssued(k);
          const saved = h.plain(await h.rawRecord(k, id));
          for (const [over, field] of CLOSURE_CASES) {
            assertFieldError(await h.editReply(k, id, number, over), field, JSON.stringify(over));
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved);
        });

        it('shows every wrong field at once, and saves nothing', async () => {
          const { id, number } = await h.makeIssued(k);
          const saved = h.plain(await h.rawRecord(k, id));
          const reply = await h.editReply(k, id, number, { closureDate: 'x', closureAmount: '-1' });
          assert.equal(reply.status, 400);
          assert.deepEqual(Object.keys(reply.json.fields).sort(), ['closureAmount', 'closureDate']);
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved);
        });

        it(`says "${k.dateNoun}" and "${k.startNoun}" in the message for a date that is too early`, async () => {
          const { id, number } = await h.makeIssued(k);
          const reply = await h.editReply(k, id, number, { closureDate: '2025-11-30' });
          assert.match(reply.json.fields.closureDate, new RegExp(`${k.dateNoun} cannot be before the ${k.startNoun}`));
        });

        for (const [over, what, expected] of CLOSURE_OK) {
          it(`accepts ${what}`, async () => {
            const { id, number } = await h.makeIssued(k);
            const reply = await h.editReply(k, id, number, over);
            assert.equal(reply.status, 200, reply.text);
            for (const [field, value] of Object.entries(expected)) assert.equal(reply.json.current[field], value, field);
          });
        }

        it('accepts a date earlier than the old closure date, as long as it is not before the deposit date', async () => {
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01' });
          const reply = await h.editReply(k, id, number, { closureDate: '2026-01-15' });
          assert.equal(reply.status, 200, reply.text);
          assert.equal(reply.json.current.closureDate, '2026-01-15T00:00:00.000Z');
        });

        it('an edit that changes nothing writes nothing, logs nothing and answers 200 with the current view', async () => {
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000' });
          const saved = h.plain(await h.rawRecord(k, id));
          const sameValues = [
            { closureDate: '2026-12-01', closureAmount: '112000' },
            { closureDate: '2026-12-01', closureAmount: 112000 },
            { closureDate: '2026-12-01', closureAmount: '112000.00' },
          ];
          for (const same of sameValues) {
            const reply = await h.editReply(k, id, number, same);
            assert.equal(reply.status, 200, reply.text);
            assert.equal(reply.json.certificateNo, number);
            assert.equal(reply.json.current.closureAmount, 112000);
            assert.equal(reply.json.current.closureDate, '2026-12-01T00:00:00.000Z');
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved, 'nothing was written, not even the time of the last update');
        });

        it('a change of only the date, or only the amount, is a real change and is logged', async () => {
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000' });
          await h.edit(k, id, number, { closureDate: '2026-12-02', closureAmount: '112000' });
          await h.edit(k, id, number, { closureDate: '2026-12-02', closureAmount: '112001' });
          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['issued', 'edited', 'edited']);
          assert.deepEqual(h.plain(log[1].before), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: 112000, address: h.DEFAULT_ADDRESS });
          assert.deepEqual(h.plain(log[1].after), { closureDate: '2026-12-02T00:00:00.000Z', closureAmount: 112000, address: h.DEFAULT_ADDRESS });
          assert.deepEqual(h.plain(log[2].before), { closureDate: '2026-12-02T00:00:00.000Z', closureAmount: 112000, address: h.DEFAULT_ADDRESS });
          assert.deepEqual(h.plain(log[2].after), { closureDate: '2026-12-02T00:00:00.000Z', closureAmount: 112001, address: h.DEFAULT_ADDRESS });
        });

        it('editing only the address is a real change and is logged, with the date and amount unchanged', async () => {
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000', address: 'Old Street, Chennai' });
          const reply = await h.editReply(k, id, number, { closureDate: '2026-12-01', closureAmount: '112000', address: 'New Street, Madurai' });
          assert.equal(reply.status, 200, reply.text);
          assert.equal(reply.json.current.address, 'New Street, Madurai');
          assert.equal(reply.json.current.closureAmount, 112000);

          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['issued', 'edited']);
          assert.deepEqual(h.plain(log[1].before), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: 112000, address: 'Old Street, Chennai' });
          assert.deepEqual(h.plain(log[1].after), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: 112000, address: 'New Street, Madurai' });
        });

        it('leaves the saved address untouched when the body has no address at all, and is not a no-op', async () => {
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000', address: 'Kept Street, Chennai' });
          const saved = h.plain(await h.rawRecord(k, id));
          const reply = await h.editReply(k, id, number, { closureDate: '2026-12-02', closureAmount: '112000' }); // no `address` key
          assert.equal(reply.status, 200, reply.text);
          assert.equal(reply.json.current.address, 'Kept Street, Chennai', 'no address key means the address is left alone');

          const now = await h.rawRecord(k, id);
          assert.equal(now.address, 'Kept Street, Chennai');
          assert.notDeepEqual(h.plain(now.closureDate), h.plain(saved.closureDate), 'the date did change, so this is not the no-op case');
          const line = now.certificateLog.at(-1);
          assert.equal(line.before.address, 'Kept Street, Chennai');
          assert.equal(line.after.address, 'Kept Street, Chennai', 'the log shows the address as unchanged, not cleared');
        });

        it('clears the saved address when an empty one is sent on purpose, and logs the old value', async () => {
          const { id, number } = await h.makeIssued(k, { address: 'To Be Cleared, Chennai' });
          const reply = await h.editReply(k, id, number, { address: '' });
          assert.equal(reply.status, 200, reply.text);
          assert.equal(reply.json.current.address, '');

          const now = await h.rawRecord(k, id);
          assert.equal(now.address, '');
          const line = now.certificateLog.at(-1);
          assert.equal(line.before.address, 'To Be Cleared, Chennai');
          assert.equal(line.after.address, '');
        });

        it('refuses an address over 250 characters on edit too, and saves and logs nothing', async () => {
          const { id, number } = await h.makeIssued(k, { address: 'Short Street' });
          const saved = h.plain(await h.rawRecord(k, id));
          assertFieldError(await h.editReply(k, id, number, { address: 'x'.repeat(251) }), 'address', 'edit, address too long');
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved);
        });

        it('changes only the date, the amount and the address: every other field in the body is ignored', async () => {
          const { id, number } = await h.makeIssued(k, { address: 'Original Street, Chennai' });
          const saved = await h.rawRecord(k, id);
          const extra = {
            address: 'Another Street, Madurai',
            receiptNo: 'RPD/X/1',
            name: 'Other Name',
            [k.numberField]: 'CHANGED-1',
            certificateIssuedAt: '2020-01-01T00:00:00.000Z',
            certificateReissuedFrom: `${k.prefix}1`,
            certificateLog: [],
            certificateHistory: [],
            downloads: [],
            by: 'forged@example.com',
            byId: 'forged',
            reason: 'Typed wrong',
            loanFullyRepaid: false,
          };
          const reply = await h.editReply(k, id, number, extra);
          assert.equal(reply.status, 200, reply.text);
          assert.equal(reply.json.current.address, 'Another Street, Madurai', 'the address can be edited');

          const now = await h.rawRecord(k, id);
          assert.equal(now.closureAmount, 115000);
          assert.equal(now.address, 'Another Street, Madurai');
          assert.deepEqual(h.plain(withoutChangedParts(now)), h.plain(withoutChangedParts(saved)), 'nothing else changed');
          assert.equal(now.certificateLog.length, saved.certificateLog.length + 1);
          const line = now.certificateLog.at(-1);
          assert.equal(line.by, h.STAFF_EMAIL);
          assert.deepEqual(Object.keys(line).sort(), ['action', 'after', 'at', 'before', 'by', 'byId', 'certificateNo']);
        });

        it('needs the certificate number the screen shows: without it the answer is 400 and nothing changes', async () => {
          const { id, number } = await h.makeIssued(k);
          const saved = h.plain(await h.rawRecord(k, id));
          for (const missing of [undefined, '', '   ', 5, null, [number], { number }]) {
            const reply = await h.editReply(k, id, missing, {});
            assert.equal(reply.status, 400, `certificateNo ${JSON.stringify(missing)}: ${reply.text}`);
            assert.equal(typeof reply.json.error, 'string');
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved);
        });

        it('answers 409 when the number is not the current one, and changes nothing', async () => {
          const first = await h.makeIssued(k);
          const second = await h.makeIssued(k);
          const savedFirst = h.plain(await h.rawRecord(k, first.id));
          for (const wrong of [`${k.prefix}1`, second.number, first.number.toLowerCase()]) {
            const reply = await h.editReply(k, first.id, wrong, {});
            assert.equal(reply.status, 409, `${wrong}: ${reply.text}`);
            assert.equal(typeof reply.json.error, 'string');
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, first.id)), savedFirst);
        });

        it('a screen that still shows a deleted certificate gets 409 when a new one exists, and the new number works', async () => {
          const { id, number } = await h.makeIssued(k);
          await h.remove(k, id, number);
          const renewed = await h.issue(k, id);
          assert.equal((await h.editReply(k, id, number, {})).status, 409, 'the old number is no longer current');
          assert.equal((await h.editReply(k, id, renewed.certificateNo, {})).status, 200);
        });

        it('answers 404 when there is nothing to edit: no certificate, a deleted certificate, an unknown or a malformed id', async () => {
          const withoutCertificate = await k.make();
          const deleted = await h.makeIssued(k);
          await h.remove(k, deleted.id, deleted.number);
          const targets = [
            ['a record that never had a certificate', withoutCertificate._id],
            ['a record whose certificate was deleted', deleted.id],
            ['an unknown id', h.UNKNOWN_ID],
            ['a malformed id', h.MALFORMED_ID],
          ];
          for (const [label, id] of targets) {
            const reply = await h.editReply(k, id, deleted.number, {});
            assert.equal(reply.status, 404, `${label}: ${reply.text}`);
          }
          assert.equal((await h.rawRecord(k, withoutCertificate._id)).certificateLog, undefined, 'no log line for a refused edit');
        });

        it('checks in this order: record 404, certificate 404, wrong fields or a missing number 400, wrong number 409', async () => {
          const withoutCertificate = await k.make();
          const { id } = await h.makeIssued(k);
          const wrongFields = { closureDate: 'not-a-date', closureAmount: '-1' };
          const wrongNumber = `${k.prefix}1`;

          // Nothing to edit: the number is missing AND the fields are wrong, and still the answer is 404.
          for (const [label, target] of [['an unknown id', h.UNKNOWN_ID], ['a malformed id', h.MALFORMED_ID], ['no certificate', withoutCertificate._id]]) {
            const reply = await h.editReply(k, target, undefined, wrongFields);
            assert.equal(reply.status, 404, `${label}: ${reply.text}`);
          }
          // A certificate exists: wrong input is a 400 even when the number is wrong too, and a missing number is a 400.
          assert.equal((await h.editReply(k, id, wrongNumber, wrongFields)).status, 400, 'wrong fields come before a wrong number');
          assert.equal((await h.editReply(k, id, undefined, {})).status, 400, 'a missing number is a 400, not a 409');
          assert.equal((await h.editReply(k, id, wrongNumber, {})).status, 409, 'only the number is wrong');
          assert.deepEqual((await h.logOf(k, id)).map((line) => line.action), ['issued'], 'no refused edit wrote a log line');
        });

        it('3 edits at once: one final value, one log line per change, each line starts where the one before ended', async () => {
          const { id, number } = await h.makeIssued(k);
          const changes = [['2026-12-05', '115000'], ['2026-12-06', '116000'], ['2026-12-07', '117000']];
          const replies = await h.together(3, (i) => h.editReply(k, id, number, { closureDate: changes[i][0], closureAmount: changes[i][1] }));
          assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200], replies.map((reply) => reply.text).join('\n'));

          const raw = await h.rawRecord(k, id);
          const final = `${raw.closureDate.toISOString().slice(0, 10)} ${raw.closureAmount}`;
          assert.ok(changes.some(([date, amount]) => final === `${date} ${amount}`), `the final value is one request's, not a mix: ${final}`);
          assert.deepEqual(raw.certificateLog.map((line) => line.action), ['issued', 'edited', 'edited', 'edited']);
          h.assertRecordMatchesLog(raw, h.replayLog(raw.certificateLog), 'after 3 edits');
        });

        it('12 edits at once never give a wrong answer: each one is done and logged, or refused with 409', async () => {
          const { id, number } = await h.makeIssued(k);
          const replies = await h.together(12, (i) => h.editReply(k, id, number, { closureDate: '2026-12-05', closureAmount: String(115000 + i) }));
          for (const reply of replies) {
            assert.ok(reply.status === 200 || reply.status === 409, `unexpected ${reply.status}: ${reply.text}`);
            if (reply.status === 409) assert.equal(typeof reply.json.error, 'string');
          }
          const done = replies.filter((reply) => reply.status === 200).length;
          assert.ok(done >= 1);
          const raw = await h.rawRecord(k, id);
          const edits = raw.certificateLog.filter((line) => line.action === 'edited');
          assert.equal(edits.length, done, 'one log line for every edit that was answered 200, none for the others');
          h.assertRecordMatchesLog(raw, h.replayLog(raw.certificateLog), 'after 12 edits');
          assert.equal(raw.certificateNo, number);
        });

        it('an edit and a delete at the same moment leave a log that fits together', async () => {
          const items = [];
          for (let i = 0; i < 6; i += 1) items.push(await h.makeIssued(k)); // one by one: creating a record is not made for simultaneous requests
          const replies = await Promise.all(
            items.flatMap(({ id, number }) => [
              h.editReply(k, id, number, { closureDate: '2026-12-05', closureAmount: '115000' }),
              h.removeReply(k, id, number),
            ])
          );
          for (let i = 0; i < items.length; i += 1) {
            const [edited, removed] = [replies[2 * i], replies[2 * i + 1]];
            assert.equal(removed.status, 200, `delete: ${removed.text}`);
            assert.ok(edited.status === 200 || edited.status === 404, `edit: ${edited.status} ${edited.text}`);
            const raw = await h.rawRecord(k, items[i].id);
            const actions = raw.certificateLog.map((line) => line.action);
            assert.deepEqual(actions, edited.status === 200 ? ['issued', 'edited', 'deleted'] : ['issued', 'deleted']);
            assert.equal(h.replayLog(raw.certificateLog), null, 'the log ends with no certificate');
            h.assertRecordMatchesLog(raw, null, 'after edit and delete');
            const copy = raw.certificateLog.at(-1).before;
            assert.equal(copy.closureAmount, edited.status === 200 ? 115000 : 112000, 'the delete copied the values it really removed');
          }
        });
      });
    }
  });
};
