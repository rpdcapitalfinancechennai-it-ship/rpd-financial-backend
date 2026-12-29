'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const h = require('../harness');

const { KINDS } = h;

// What the server really sends to the database, seen through MongoDB's own profiler (switched on for the scratch
// database only, for one request at a time). It proves things no answer of the API can show:
//   * issue, edit and delete are ONE write each: a change and its log line are in the same update, so they can never
//     be apart (decisions D4 and D6). A delete that first removes the fields and then writes the log copy would
//     answer the same, but could lose the copy if the server stopped in between.
//   * a refused request, a repeated issue and an edit that changes nothing write NOTHING.
//   * edit and delete are compare-and-set: their filter holds the values that were just read.
//   * no aggregation-pipeline update, no transaction (D6: no new MongoDB features), and the legacy history is never touched.

const CAS_FILTER_KEYS = ['_id', 'address', 'certificateNo', 'closureAmount', 'closureDate'];
const WRITE_COMMANDS = ['findAndModify', 'update', 'insert', 'delete'];
const FORBIDDEN_OPERATORS = ['$pull', '$pullAll', '$pop', '$rename', '$currentDate'];

const db = () => mongoose.connection.db;

// A profiler that cannot be switched on (a managed database, a missing right) skips these tests, unless REQUIRE_PROFILER=1.
async function profilerWorks(t) {
  try {
    await db().command({ profile: 0 });
    return true;
  } catch (error) {
    if (process.env.REQUIRE_PROFILER === '1') assert.fail(`the database profiler is required (REQUIRE_PROFILER=1) but cannot be used: ${error.message}`);
    t.skip(`the database profiler cannot be used here: ${error.message}`);
    return false;
  }
}

const isWrite = (entry) =>
  !entry.ns.endsWith('.system.profile') &&
  (['insert', 'update', 'remove'].includes(entry.op) || (entry.op === 'command' && WRITE_COMMANDS.some((name) => name in (entry.command || {}))));

function describeWrite(entry) {
  const command = entry.command || {};
  const collection = entry.ns.slice(entry.ns.indexOf('.') + 1);
  if (command.findAndModify) {
    return { collection, kind: 'findAndModify', query: command.query, update: command.update, removes: Boolean(command.remove), command };
  }
  return { collection, kind: entry.op, query: command.q, update: command.u, removes: entry.op === 'remove', command };
}

// Runs `action` with the profiler on, and returns its result and every write command the database saw meanwhile.
// A command is written to the profile before its reply is sent, so when `action` has its answer, the entries are there.
async function recordWrites(action) {
  await db().command({ profile: 0 });
  await db().collection('system.profile').drop().catch(() => {}); // it does not exist the first time
  await db().command({ profile: 2 });
  let result;
  try {
    result = await action();
  } finally {
    await db().command({ profile: 0 });
  }
  const entries = await db().collection('system.profile').find({}).toArray();
  return { result, writes: entries.filter(isWrite).map(describeWrite) };
}

// A request that must change nothing: its status is as expected and the database saw no write at all.
async function assertWritesNothing(label, expectedStatus, action) {
  const { result, writes } = await recordWrites(action);
  assert.equal(result.status, expectedStatus, `${label}: ${result.text}`);
  assert.deepEqual(writes.map((write) => `${write.collection} ${write.kind}`), [], `${label}: no write to the database`);
}

// The one write of a change: one conditional update on the record, in the shape D6 asks for.
function assertOneAtomicUpdate(writes, k, label) {
  assert.equal(writes.length, 1, `${label}: exactly one write, not ${writes.length}: ${JSON.stringify(writes.map((write) => [write.collection, write.kind]))}`);
  const [write] = writes;
  assert.equal(write.collection, k.collection, `${label}: the write goes to the record itself, not to a counter or another collection`);
  assert.equal(write.kind, 'findAndModify', `${label}: one conditional update`);
  assert.equal(write.removes, false, `${label}: nothing is physically removed`);
  assert.ok(!write.command.upsert, `${label}: an update that finds nothing creates nothing (no upsert)`);
  assert.equal(Array.isArray(write.update), false, `${label}: no aggregation-pipeline update`);
  for (const key of ['txnNumber', 'startTransaction', 'autocommit']) assert.equal(key in write.command, false, `${label}: no transaction (${key})`);
  for (const operator of FORBIDDEN_OPERATORS) assert.equal(operator in write.update, false, `${label}: no ${operator}`);
  assert.ok(!JSON.stringify(write.update).includes('certificateHistory'), `${label}: the legacy history is not touched`);
  assert.ok(write.update.$push && write.update.$push.certificateLog, `${label}: the log line is in the same update`);
  return write;
}

const setKeys = (update) => Object.keys(update.$set || {}).filter((key) => key !== 'updatedAt').sort();

// The operators of an update. Mongoose adds `$setOnInsert` (the creation time, for its timestamps) to every update; it only
// does something in an upsert, and these updates are never upserts (checked in assertOneAtomicUpdate), so it is left out.
const operatorsOf = (update) => Object.keys(update).filter((operator) => operator !== '$setOnInsert').sort();

module.exports = function databaseWritesSuite() {
  describe('what is written to the database (seen by the database profiler)', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('issue is ONE write: the certificate and its "issued" log line together, only if the record has no certificate yet', async (t) => {
          if (!(await profilerWorks(t))) return;
          const record = await k.make();
          const { result, writes } = await recordWrites(() => h.issueReply(k, record._id, { address: 'One Write Street' }));
          assert.equal(result.status, 201, result.text);

          const write = assertOneAtomicUpdate(writes, k, 'issue');
          const line = write.update.$push.certificateLog;
          assert.deepEqual(operatorsOf(write.update), ['$push', '$set'], 'a set and a push, nothing else');
          assert.deepEqual(setKeys(write.update), ['address', 'certificateIssuedAt', 'certificateNo', 'closureAmount', 'closureDate']);
          assert.equal(write.update.$set.certificateNo, result.json.certificateNo);
          assert.equal(line.action, 'issued');
          assert.equal(line.certificateNo, write.update.$set.certificateNo, 'the log line carries the number of the same update');
          assert.equal(line.by, h.STAFF_EMAIL);
          assert.equal(write.query.certificateNo, null, 'the condition: only while the record has no certificate');
          assert.equal(String(write.query._id), String(record._id));
        });

        it('a repeated issue, a refused issue and a request without sign-in write nothing', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id } = await h.makeIssued(k);
          const fresh = await k.make();
          await assertWritesNothing('a second issue (the lock, 200)', 200, () => h.issueReply(k, id, { closureAmount: '999' }));
          await assertWritesNothing('wrong fields (400)', 400, () => h.issueReply(k, fresh._id, { closureDate: 'x', closureAmount: '-1' }));
          await assertWritesNothing('no sign-in (401)', 401, () => h.issueReply(k, fresh._id, {}, { auth: null }));
          await assertWritesNothing('an unknown record (404)', 404, () => h.issueReply(k, h.UNKNOWN_ID));
          await assertWritesNothing('a malformed id (404)', 404, () => h.issueReply(k, h.MALFORMED_ID));
          if (k === h.LOAN) await assertWritesNothing('no confirmation (400)', 400, () => h.issueReply(k, fresh._id, { loanFullyRepaid: undefined }));
          await assertWritesNothing('reading the certificate', 200, () => h.viewReply(k, fresh._id));
        });

        it('edit is ONE write: only the date and the amount (address stays out when the body gives none), matched against the values it read, with its log line in the same update', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000' });
          const { result, writes } = await recordWrites(() => h.editReply(k, id, number, { closureDate: '2026-12-05', closureAmount: '115000' }));
          assert.equal(result.status, 200, result.text);

          const write = assertOneAtomicUpdate(writes, k, 'edit');
          assert.deepEqual(operatorsOf(write.update), ['$push', '$set'], 'a set and a push, nothing else');
          assert.deepEqual(setKeys(write.update), ['closureAmount', 'closureDate'], 'no address in the body: the write does not touch it either');
          const line = write.update.$push.certificateLog;
          assert.equal(line.action, 'edited');
          assert.equal(line.certificateNo, number);

          // compare-and-set: the filter is the record's number and the values just read, and the log line's "before" is the same values
          assert.deepEqual(Object.keys(write.query).sort(), CAS_FILTER_KEYS);
          assert.equal(String(write.query._id), String(id));
          assert.equal(write.query.certificateNo, number);
          assert.equal(write.query.closureAmount, 112000);
          assert.equal(h.timeOf(write.query.closureDate), h.timeOf(new Date('2026-12-01T00:00:00.000Z')));
          assert.equal(line.before.closureAmount, write.query.closureAmount, 'the old value in the log is the value the update was matched against');
          assert.equal(h.timeOf(line.before.closureDate), h.timeOf(write.query.closureDate));
          assert.equal(line.after.closureAmount, 115000);
        });

        it('edit also sets the address, in the same write, when the body gives one', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id, number } = await h.makeIssued(k, { address: 'Before Write Street' });
          const { result, writes } = await recordWrites(() => h.editReply(k, id, number, { address: 'After Write Street' }));
          assert.equal(result.status, 200, result.text);

          const write = assertOneAtomicUpdate(writes, k, 'edit with address');
          assert.deepEqual(setKeys(write.update), ['address', 'closureAmount', 'closureDate']);
          assert.equal(write.update.$set.address, 'After Write Street');
          assert.deepEqual(Object.keys(write.query).sort(), CAS_FILTER_KEYS, 'the address just read is part of the match too');
          assert.equal(write.query.address, 'Before Write Street');
          const line = write.update.$push.certificateLog;
          assert.equal(line.before.address, 'Before Write Street');
          assert.equal(line.after.address, 'After Write Street');
        });

        it('an edit that changes nothing, a refused edit and a missing certificate write nothing', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id, number } = await h.makeIssued(k, { closureDate: '2026-12-01', closureAmount: '112000' });
          const never = await k.make();
          await assertWritesNothing('the same date and amount (200)', 200, () => h.editReply(k, id, number, { closureDate: '2026-12-01', closureAmount: '112000' }));
          await assertWritesNothing('wrong fields (400)', 400, () => h.editReply(k, id, number, { closureDate: 'x', closureAmount: '0' }));
          await assertWritesNothing('no number (400)', 400, () => h.editReply(k, id, undefined, {}));
          await assertWritesNothing('another number (409)', 409, () => h.editReply(k, id, `${k.prefix}1`, {}));
          await assertWritesNothing('no sign-in (401)', 401, () => h.editReply(k, id, number, {}, { auth: null }));
          await assertWritesNothing('a record without a certificate (404)', 404, () => h.editReply(k, never._id, number, {}));
          await assertWritesNothing('an unknown record (404)', 404, () => h.editReply(k, h.UNKNOWN_ID, number, {}));
        });

        it('delete is ONE write: the certificate fields leave the record and their full copy goes to the log, in the same update', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id, number } = await h.makeIssued(k, { address: 'Delete Write Street', closureAmount: '112000' });
          const { result, writes } = await recordWrites(() => h.removeReply(k, id, number));
          assert.equal(result.status, 200, result.text);

          const write = assertOneAtomicUpdate(writes, k, 'delete');
          assert.deepEqual(operatorsOf(write.update), ['$push', '$set', '$unset'], 'an unset and a push (and the update time)');
          assert.deepEqual(setKeys(write.update), [], 'a delete sets no value');
          // exactly the fields of a certificate, and nothing else (not the address, not the legacy history)
          assert.deepEqual(Object.keys(write.update.$unset).sort(), [...h.REMOVED_BY_A_DELETE].sort());

          const line = write.update.$push.certificateLog;
          assert.equal(line.action, 'deleted');
          assert.equal(line.certificateNo, number);
          for (const field of [...h.CERTIFICATE_FIELDS, h.LEGACY_NOTE, 'address']) assert.ok(field in line.before, `the copy in the same update holds ${field}`);
          assert.equal(line.before.address, 'Delete Write Street');
          assert.equal(line.before.closureAmount, 112000);
          assert.deepEqual(Object.keys(write.query).sort(), CAS_FILTER_KEYS, 'matched against the number and the values just read');
          assert.equal(write.query.certificateNo, number);
          assert.equal(write.query.closureAmount, line.before.closureAmount);
        });

        it('a second delete, a delete with a wrong or no number, and a delete without sign-in write nothing', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id, number } = await h.makeIssued(k);
          const gone = await h.makeIssued(k);
          await h.remove(k, gone.id, gone.number);
          await assertWritesNothing('no number (400)', 400, () => h.removeReply(k, id, undefined));
          await assertWritesNothing('another number (409)', 409, () => h.removeReply(k, id, `${k.prefix}1`));
          await assertWritesNothing('no sign-in (401)', 401, () => h.removeReply(k, id, number, { auth: null }));
          await assertWritesNothing('deleted twice (404)', 404, () => h.removeReply(k, gone.id, gone.number));
          await assertWritesNothing('an unknown record (404)', 404, () => h.removeReply(k, h.UNKNOWN_ID, number));
        });

        it('every write of 3 edits at the same moment is a compare-and-set on the values it read, and the successful ones add one line each', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id, number } = await h.makeIssued(k);
          const changes = [['2026-12-05', '115000'], ['2026-12-06', '116000'], ['2026-12-07', '117000']];
          const { result, writes } = await recordWrites(() => h.together(3, (i) => h.editReply(k, id, number, { closureDate: changes[i][0], closureAmount: changes[i][1] })));
          assert.deepEqual(result.map((reply) => reply.status), [200, 200, 200]);

          assert.ok(writes.length >= 3, `3 edits need at least 3 writes (more when one had to try again), saw ${writes.length}`);
          for (const write of writes) {
            assert.equal(write.collection, k.collection);
            assert.equal(write.kind, 'findAndModify');
            assert.equal(Array.isArray(write.update), false, 'no aggregation-pipeline update');
            assert.deepEqual(Object.keys(write.query).sort(), CAS_FILTER_KEYS, 'every try is matched against the values it read');
          }
          const log = await h.logOf(k, id);
          assert.equal(log.filter((line) => line.action === 'edited').length, 3, 'a try that matched nothing added no line');
        });

        it('a download writes only its time into the list of downloads, as one small update', async (t) => {
          if (!(await profilerWorks(t))) return;
          const { id } = await h.makeIssued(k);
          const before = (await h.rawRecord(k, id)).downloads.length;
          const { result, writes } = await recordWrites(async () => {
            const reply = await h.pdfReply(k, id);
            // the download is logged just after the PDF has started: wait for it, inside the recording
            await h.eventually(async () => (await h.rawRecord(k, id)).downloads.length === before + 1, 'the download to be logged');
            return reply;
          });
          assert.equal(result.status, 200);
          assert.equal(writes.length, 1, `exactly one write: ${JSON.stringify(writes.map((write) => [write.collection, write.kind]))}`);
          assert.equal(writes[0].collection, k.collection);
          assert.deepEqual(operatorsOf(writes[0].update).filter((operator) => operator !== '$set'), ['$push'], 'a push (and the update time)');
          assert.deepEqual(Object.keys(writes[0].update.$push), ['downloads']);
          assert.deepEqual(Object.keys(writes[0].update.$push.downloads).filter((key) => key !== '_id'), ['at'], 'only the time (and the entry\'s own id), no file path');
        });
      });
    }
  });
};
