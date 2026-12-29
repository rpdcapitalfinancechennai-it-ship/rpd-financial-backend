'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

// Decision D5: the next number = (the highest number ever seen) + 1, where "ever seen" means every record's current
// certificateNo, every certificateLog[].certificateNo and every legacy certificateHistory[].certificateNo.
// A deleted number lives only in the log, so these tests prove that a deleted number is never handed out again.
module.exports = function neverReuseSuite() {
  describe('a deleted or cancelled certificate number is never used again', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('A is the highest, A is deleted, B is issued on another record: B is A + 1 and never A', async () => {
          const a = await h.makeIssued(k);
          await h.remove(k, a.id, a.number);
          const b = await h.issue(k, (await k.make())._id);
          assert.equal(h.sequenceOf(b.certificateNo), h.sequenceOf(a.number) + 1);
          assert.notEqual(b.certificateNo, a.number);
        });

        it('A is the highest, A is deleted, the SAME record is issued again: a new, higher number', async () => {
          const a = await h.makeIssued(k);
          await h.remove(k, a.id, a.number);
          const again = await h.issueReply(k, a.id);
          assert.equal(again.status, 201, again.text);
          assert.equal(h.sequenceOf(again.json.certificateNo), h.sequenceOf(a.number) + 1);
          const log = await h.logOf(k, a.id);
          assert.deepEqual(log.map((line) => [line.action, line.certificateNo]), [
            ['issued', a.number],
            ['deleted', a.number],
            ['issued', again.json.certificateNo],
          ]);
        });

        it('issue and delete again and again on one record: the numbers only go up', async () => {
          const numbers = [];
          const record = await k.make();
          let current = (await h.issue(k, record._id)).certificateNo;
          numbers.push(h.sequenceOf(current));
          for (let round = 0; round < 3; round += 1) {
            await h.remove(k, record._id, current);
            current = (await h.issue(k, record._id)).certificateNo;
            numbers.push(h.sequenceOf(current));
          }
          assert.deepEqual(numbers, [...numbers].sort((x, y) => x - y));
          assert.equal(new Set(numbers).size, 4);
        });

        it('a number deleted from the middle is not filled again: the next one is still highest + 1', async () => {
          const a = await h.makeIssued(k);
          const b = await h.makeIssued(k);
          await h.remove(k, a.id, a.number);
          const c = await h.issue(k, (await k.make())._id);
          assert.equal(h.sequenceOf(c.certificateNo), h.sequenceOf(b.number) + 1);
        });

        it('5 issues at once after a delete: all different, all above the deleted number, with no gap', async () => {
          const a = await h.makeIssued(k);
          await h.remove(k, a.id, a.number);
          const records = [];
          for (let i = 0; i < 5; i += 1) records.push(await k.make());
          const replies = await h.together(5, (i) => h.issueReply(k, records[i]._id));
          assert.deepEqual(replies.map((reply) => reply.status), [201, 201, 201, 201, 201]);
          const numbers = replies.map((reply) => h.sequenceOf(reply.json.certificateNo)).sort((x, y) => x - y);
          const first = h.sequenceOf(a.number) + 1;
          assert.deepEqual(numbers, [0, 1, 2, 3, 4].map((n) => first + n));
        });

        it('a delete and an issue at the same moment: the number that was deleted is never the number that is issued', async () => {
          const pairs = [];
          // 5 issues at once is the most the server promises to keep apart (it tries 5 times for a free number)
          for (let i = 0; i < 5; i += 1) pairs.push({ a: await h.makeIssued(k), other: await k.make() });
          const replies = await Promise.all(pairs.flatMap(({ a, other }) => [h.removeReply(k, a.id, a.number), h.issueReply(k, other._id)]));
          const everyNumber = new Set();
          pairs.forEach(({ a }, i) => {
            const [removed, issued] = [replies[2 * i], replies[2 * i + 1]];
            assert.equal(removed.status, 200, removed.text);
            assert.equal(issued.status, 201, issued.text);
            assert.ok(h.sequenceOf(issued.json.certificateNo) > h.sequenceOf(a.number), 'the new number is above the deleted one');
            everyNumber.add(a.number).add(issued.json.certificateNo);
          });
          assert.equal(everyNumber.size, 10, 'ten different numbers');
        });

        it('the number scan still reads the legacy certificateHistory: a cancelled number far above the rest is never handed out', async () => {
          const far = (await h.highestIn(k)) + 500;
          const legacy = await h.insertLegacy(k, {
            certificateHistory: [
              { certificateNo: `${k.prefix}${far}`, closureDate: new Date('2026-12-01T00:00:00.000Z'), closureAmount: 1000, cancelledAt: new Date('2026-12-02T00:00:00.000Z'), cancelReason: 'Typed wrong', cancelledBy: 'old@example.com' },
            ],
          });
          const savedHistory = h.plain((await h.rawRecord(k, legacy)).certificateHistory);
          assert.equal(await h.highestIn(k), far, 'the legacy number counts as seen');

          const next = await h.issue(k, (await k.make())._id);
          assert.equal(h.sequenceOf(next.certificateNo), far + 1);
          const another = await h.issue(k, (await k.make())._id);
          assert.equal(h.sequenceOf(another.certificateNo), far + 2);
          assert.deepEqual(h.plain((await h.rawRecord(k, legacy)).certificateHistory), savedHistory, 'the legacy history is read, never changed');
        });

        it('the number scan survives log lines and history entries of any shape, and still finds the highest number among them', async () => {
          const high = (await h.highestIn(k)) + 700;
          const record = await h.insertLegacy(k, {
            certificateLog: [
              {},
              { action: 'deleted' },
              { certificateNo: null },
              { certificateNo: 5 }, // not text
              { certificateNo: 'not a number' },
              { certificateNo: `${k.prefix}${high}`, action: 'deleted' },
            ],
            certificateHistory: [{}, { certificateNo: null }],
          });
          h.handWrittenLogs.add(record); // written by this test, not by the server: the whole-run checks must not judge it
          const next = await h.issue(k, (await k.make())._id);
          assert.equal(h.sequenceOf(next.certificateNo), high + 1);
        });

        it('the number scan reads the certificateLog: a retired number far above the rest is never handed out', async () => {
          const far = (await h.highestIn(k)) + 300;
          const record = await h.insertLegacy(k, {
            certificateLog: [
              {
                action: 'deleted', at: new Date('2026-12-02T00:00:00.000Z'), by: h.STAFF_EMAIL, byId: h.state.staff.id,
                certificateNo: `${k.prefix}${far}`,
                before: { certificateNo: `${k.prefix}${far}`, closureDate: new Date('2026-12-01T00:00:00.000Z'), closureAmount: 1000, certificateIssuedAt: null, certificateReissuedFrom: null, address: null },
              },
            ],
          });
          h.handWrittenLogs.add(record); // written by this test, not by the server: the whole-run checks must not judge it
          const next = await h.issue(k, (await k.make())._id);
          assert.equal(h.sequenceOf(next.certificateNo), far + 1);
        });
      });
    }
  });
};
