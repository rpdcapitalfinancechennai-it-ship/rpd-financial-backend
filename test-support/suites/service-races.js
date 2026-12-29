'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');
const { createNoDueCertificateService } = require('../../services/noDueCertificateService');
const { FD_CERTIFICATE, LOAN_CERTIFICATE } = require('../../config/noDueCertificateTypes');

const { KINDS } = h;

// Decision D6: two people at the same moment, with no new MongoDB feature.
//   issue          one conditional update ("only if the record has no certificate yet"), retried with the next number
//                  when the number was taken (at most 5 tries, then 503)
//   edit, delete   read the record, then findOneAndUpdate with a filter on _id + certificateNo + the values just read
//                  (compare-and-set). If it matches nothing: read again and retry, at most 5 times, then 409.
//
// Over HTTP a lost race can only happen by luck, so these tests call the real service in this process and play
// "the other person" at the exact moment between the read and the update: just before the database sees the Nth
// findOneAndUpdate, a rival change is written straight into the database. Everything else is the real code on the
// real (scratch) database. The service is the one the routes use, so the answers are the ones a request would get.

const TYPES = { fd: FD_CERTIFICATE, loan: LOAN_CERTIFICATE };
const RIVAL_EMAIL = 'rival@example.com';
const CAS_FILTER_KEYS = ['_id', 'address', 'certificateNo', 'closureAmount', 'closureDate'];

const day = (text) => new Date(`${text}T00:00:00.000Z`);
const actor = () => ({ id: h.state.staff.id, email: h.STAFF_EMAIL, name: 'Staff' });

// Runs `step` while the model's findOneAndUpdate is watched. For every call, `rival(turn, { filter, update })` runs first
// (turn = 1, 2, 3 ...): it may change the database behind the service's back. Returns what was called, and the outcome of `step`.
async function racing(Model, rival, step) {
  const original = Model.findOneAndUpdate;
  const calls = [];
  Model.findOneAndUpdate = function watched(filter, update, options) {
    calls.push({ filter, update });
    const turn = calls.length;
    const query = original.call(this, filter, update, options);
    const run = async (lean) => {
      await rival(turn, { filter, update });
      return lean ? query.lean() : query;
    };
    // The service asks for the plain object (`.lean()`) and awaits it; awaiting the query itself works too.
    return { lean: () => run(true), then: (resolve, reject) => run(false).then(resolve, reject) };
  };
  let value;
  let error;
  try {
    value = await step();
  } catch (caught) {
    error = caught;
  } finally {
    Model.findOneAndUpdate = original;
  }
  return { calls, value, error };
}

module.exports = function serviceRacesSuite() {
  describe('a lost race, forced on purpose (the service is called directly and a second person acts in the middle)', () => {
    for (const k of KINDS) {
      const type = TYPES[k.kind];
      const service = () => createNoDueCertificateService(type);
      const record = (id) => h.rawRecord(k, id);
      const rawUpdate = (id, update) => h.collectionOf(k).updateOne({ _id: h.objectId(id) }, update);
      const editBody = (number, over = {}) => ({ certificateNo: number, closureDate: '2026-12-05', closureAmount: '115000', ...over });

      describe(k.name, () => {
        it('an edit that loses the race once reads the record again, and its log line holds the TRUE old values', async () => {
          const { id, number } = await h.makeIssued(k); // 2026-12-01, 112000
          h.handWrittenLogs.add(String(id)); // the rival changes the record without writing a log line
          const rival = { closureDate: day('2026-12-03'), closureAmount: 113000 };

          const { calls, value, error } = await racing(
            type.Model,
            async (turn) => { if (turn === 1) await rawUpdate(id, { $set: rival }); },
            () => service().edit(id, editBody(number), actor())
          );

          assert.equal(error, undefined, error && error.message);
          assert.equal(calls.length, 2, 'one lost try and one good try');
          // Each try matches only the values it has just read: the first the issued ones, the second the rival's.
          assert.deepEqual(Object.keys(calls[0].filter).sort(), CAS_FILTER_KEYS);
          assert.deepEqual(Object.keys(calls[1].filter).sort(), CAS_FILTER_KEYS);
          assert.equal(calls[0].filter.closureAmount, 112000);
          assert.equal(calls[1].filter.closureAmount, 113000);
          assert.equal(h.timeOf(calls[1].filter.closureDate), h.timeOf(rival.closureDate));
          assert.equal(calls[1].filter.certificateNo, number);

          assert.equal(value.current.closureAmount, 115000);
          const raw = await record(id);
          assert.equal(raw.closureAmount, 115000);
          assert.equal(h.timeOf(raw.closureDate), h.timeOf(day('2026-12-05')));
          assert.deepEqual(raw.certificateLog.map((line) => line.action), ['issued', 'edited'], 'one line for the one edit');
          assert.deepEqual(h.plain(raw.certificateLog[1].before), { closureDate: '2026-12-03T00:00:00.000Z', closureAmount: 113000, address: h.DEFAULT_ADDRESS }, 'the old values are the rival\'s, not the stale ones');
          assert.deepEqual(h.plain(raw.certificateLog[1].after), { closureDate: '2026-12-05T00:00:00.000Z', closureAmount: 115000, address: h.DEFAULT_ADDRESS });
        });

        it('an edit that loses 5 times in a row gives up with 409 and writes nothing of its own', async () => {
          const { id, number } = await h.makeIssued(k);
          h.handWrittenLogs.add(String(id));

          const { calls, error } = await racing(
            type.Model,
            (turn) => rawUpdate(id, { $set: { closureAmount: 113000 + turn } }), // a different change before EVERY try
            () => service().edit(id, editBody(number), actor())
          );

          assert.ok(error, 'the edit must not succeed');
          assert.equal(error.status, 409);
          assert.equal(typeof error.message, 'string');
          assert.ok(error.message.length > 0);
          assert.equal(calls.length, 5, 'exactly 5 tries, not more and not fewer');
          const raw = await record(id);
          assert.equal(raw.closureAmount, 113005, 'only the rival\'s changes are in the record');
          assert.deepEqual(raw.certificateLog.map((line) => line.action), ['issued'], 'the edit that failed wrote no line');
          assert.equal(raw.certificateNo, number);
        });

        it('a delete that loses the race once copies the values that were REALLY removed', async () => {
          const { id, number } = await h.makeIssued(k);
          h.handWrittenLogs.add(String(id));
          const { calls, value, error } = await racing(
            type.Model,
            async (turn) => { if (turn === 1) await rawUpdate(id, { $set: { closureAmount: 120000, closureDate: day('2026-12-09') } }); },
            () => service().remove(id, { certificateNo: number }, actor())
          );

          assert.equal(error, undefined, error && error.message);
          assert.equal(calls.length, 2);
          assert.equal(value.certificateNo, null);
          const raw = await record(id);
          for (const field of h.REMOVED_BY_A_DELETE) assert.equal(raw[field], undefined, `${field} was removed`);
          assert.deepEqual(raw.certificateLog.map((line) => line.action), ['issued', 'deleted']);
          const copy = h.plain(raw.certificateLog[1].before);
          assert.equal(copy.certificateNo, number);
          assert.equal(copy.closureAmount, 120000, 'the copy holds the rival\'s values, which are the ones that were removed');
          assert.equal(copy.closureDate, '2026-12-09T00:00:00.000Z');
        });

        it('a delete that loses to another delete answers 404 and writes no second line', async () => {
          const { id, number } = await h.makeIssued(k);
          const issued = await record(id);
          const { calls, error } = await racing(
            type.Model,
            async (turn) => {
              if (turn !== 1) return;
              // exactly what a delete does: the five fields go, and their copy is added to the log, in one update
              await rawUpdate(id, {
                $unset: Object.fromEntries(h.REMOVED_BY_A_DELETE.map((field) => [field, 1])),
                $push: {
                  certificateLog: {
                    action: 'deleted', at: new Date(), by: RIVAL_EMAIL, byId: 'rival', certificateNo: number,
                    before: {
                      certificateNo: number, closureDate: issued.closureDate, closureAmount: issued.closureAmount,
                      certificateIssuedAt: issued.certificateIssuedAt, certificateReissuedFrom: null, address: issued.address,
                    },
                  },
                },
              });
            },
            () => service().remove(id, { certificateNo: number }, actor())
          );

          assert.ok(error, 'there is nothing left to delete');
          assert.equal(error.status, 404);
          assert.equal(calls.length, 1, 'after the re-read there was no certificate, so no second try');
          const log = (await record(id)).certificateLog;
          assert.deepEqual(log.map((line) => [line.action, line.by]), [['issued', h.STAFF_EMAIL], ['deleted', RIVAL_EMAIL]]);
        });

        it('an edit that loses to a delete and a NEW certificate answers 409: the screen is out of date', async () => {
          const { id, number } = await h.makeIssued(k);
          h.handWrittenLogs.add(String(id));
          const newer = `${k.prefix}${(await h.highestIn(k)) + 50}`;
          const { calls, error } = await racing(
            type.Model,
            async (turn) => { if (turn === 1) await rawUpdate(id, { $set: { certificateNo: newer, closureAmount: 777 } }); },
            () => service().edit(id, editBody(number), actor())
          );

          assert.ok(error);
          assert.equal(error.status, 409);
          assert.equal(calls.length, 1, 'a certificate with another number is not edited by a screen that shows the old one');
          const raw = await record(id);
          assert.equal(raw.certificateNo, newer);
          assert.equal(raw.closureAmount, 777, 'the other person\'s values stay');
          assert.deepEqual(raw.certificateLog.map((line) => line.action), ['issued']);
        });

        it('an issue that finds its number taken 4 times takes the next free one at the 5th try', async () => {
          const target = await k.make();
          const highest = await h.highestIn(k);
          const { calls, value, error } = await racing(
            type.Model,
            async (turn, { update }) => {
              // another issue takes the very number this try is about to use
              if (turn <= 4) await h.insertLegacyCertificate(k, update.$set.certificateNo);
            },
            () => service().issue(target._id, h.issueBody(k), actor())
          );

          assert.equal(error, undefined, error && error.message);
          assert.equal(calls.length, 5);
          assert.equal(value.created, true);
          assert.equal(value.view.certificateNo, `${k.prefix}${highest + 5}`, 'the 4 taken numbers are skipped');
          const log = (await record(target._id)).certificateLog;
          assert.deepEqual(log.map((line) => [line.action, line.certificateNo]), [['issued', value.view.certificateNo]]);
        });

        it('an issue that finds its number taken 5 times answers 503 and writes nothing', async () => {
          const target = await k.make();
          const saved = h.plain(await record(target._id));
          const { calls, error } = await racing(
            type.Model,
            async (turn, { update }) => { await h.insertLegacyCertificate(k, update.$set.certificateNo); },
            () => service().issue(target._id, h.issueBody(k), actor())
          );

          assert.ok(error, 'the issue must not succeed');
          assert.equal(error.status, 503);
          assert.equal(typeof error.message, 'string');
          assert.equal(calls.length, 5, 'exactly 5 tries');
          assert.deepEqual(h.plain(await record(target._id)), saved, 'the record was not touched');
        });

        it('an issue that loses to another issue shows the other certificate and writes no second "issued" line', async () => {
          const target = await k.make();
          const { calls, value, error } = await racing(
            type.Model,
            async (turn, { update }) => {
              if (turn !== 1) return;
              const number = update.$set.certificateNo;
              await rawUpdate(target._id, {
                $set: { certificateNo: number, closureDate: day('2026-12-02'), closureAmount: 777, certificateIssuedAt: new Date() },
                $push: {
                  certificateLog: {
                    action: 'issued', at: new Date(), by: RIVAL_EMAIL, byId: 'rival', certificateNo: number,
                    after: { closureDate: day('2026-12-02'), closureAmount: 777, address: null },
                  },
                },
              });
            },
            () => service().issue(target._id, h.issueBody(k), actor())
          );

          assert.equal(error, undefined, error && error.message);
          assert.equal(calls.length, 1, 'the conditional update matched nothing and was not tried again');
          assert.equal(value.created, false, 'the answer is 200, not 201');
          assert.equal(value.view.current.closureAmount, 777, 'it shows the other person\'s certificate');
          const log = (await record(target._id)).certificateLog;
          assert.deepEqual(log.map((line) => [line.action, line.by]), [['issued', RIVAL_EMAIL]], 'no second "issued" line');
        });
      });
    }
  });
};
