'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

const bothPeople = () => ({ staff: h.state.staff, second: h.state.second });

// One log line must say: what was done, to which certificate, by whom, and when.
function expectLine(line, { action, who, number, t0, t1 }) {
  const label = `the "${action}" line`;
  assert.equal(line.action, action, label);
  assert.equal(line.certificateNo, number, `${label}: certificate number`);
  assert.equal(line.by, who.email, `${label}: who (e-mail)`);
  assert.equal(line.byId, who.id, `${label}: who (id)`);
  assert.ok(line.at instanceof Date, `${label}: a time`);
  assert.ok(line.at.getTime() >= t0 && line.at.getTime() <= t1, `${label}: the time ${line.at.toISOString()} is between ${new Date(t0).toISOString()} and ${new Date(t1).toISOString()}`);
}

// Runs one step and reports the clock before and after it.
async function timed(step) {
  const t0 = Date.now();
  const result = await step();
  return { result, t0, t1: Date.now() };
}

module.exports = function logSuite() {
  describe('the certificate log', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('issue, edit and delete each write one line with who, when, the certificate number and the old and new values', async () => {
          const { staff } = bothPeople();
          const record = await k.make();
          const id = record._id;

          const issued = await timed(() => h.issueReply(k, id, { address: 'Log Street, Chennai' }));
          assert.equal(issued.result.status, 201);
          const number = issued.result.json.certificateNo;
          let log = await h.logOf(k, id);
          assert.equal(log.length, 1);
          expectLine(log[0], { action: 'issued', who: staff, number, t0: issued.t0, t1: issued.t1 });
          assert.equal(log[0].before, undefined, 'an issue has no "before"');
          assert.ok(log[0].after.closureDate instanceof Date);
          assert.deepEqual(h.plain(log[0].after), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: 112000, address: 'Log Street, Chennai' });
          const expectedKeys = ['action', 'after', 'at', 'by', 'byId', 'certificateNo', ...(k === h.LOAN ? ['loanFullyRepaid'] : [])];
          assert.deepEqual(Object.keys(log[0]).sort(), expectedKeys);
          const afterIssue = h.plain(log);

          const edited = await timed(() => h.editReply(k, id, number, { closureDate: '2026-12-05', closureAmount: '115000.5' }));
          assert.equal(edited.result.status, 200);
          log = await h.logOf(k, id);
          assert.equal(log.length, 2);
          assert.deepEqual(h.plain(log.slice(0, 1)), afterIssue, 'the earlier line is exactly as it was');
          expectLine(log[1], { action: 'edited', who: staff, number, t0: edited.t0, t1: edited.t1 });
          assert.deepEqual(h.plain(log[1].before), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: 112000, address: 'Log Street, Chennai' });
          assert.deepEqual(h.plain(log[1].after), { closureDate: '2026-12-05T00:00:00.000Z', closureAmount: 115000.5, address: 'Log Street, Chennai' });
          assert.deepEqual(Object.keys(log[1]).sort(), ['action', 'after', 'at', 'before', 'by', 'byId', 'certificateNo']);
          const afterEdit = h.plain(log);

          const deleted = await timed(() => h.removeReply(k, id, number));
          assert.equal(deleted.result.status, 200);
          log = await h.logOf(k, id);
          assert.equal(log.length, 3);
          assert.deepEqual(h.plain(log.slice(0, 2)), afterEdit, 'the earlier lines are exactly as they were');
          expectLine(log[2], { action: 'deleted', who: staff, number, t0: deleted.t0, t1: deleted.t1 });
          assert.equal(log[2].after, undefined, 'a delete has no "after"');
          assert.equal(log[2].before.closureAmount, 115000.5, 'the copy holds the values that were removed');
          assert.deepEqual(Object.keys(log[2]).sort(), ['action', 'at', 'before', 'by', 'byId', 'certificateNo']);

          const times = log.map((line) => line.at.getTime());
          assert.deepEqual(times, [...times].sort((x, y) => x - y), 'the lines are in the order they happened');
          h.assertRecordMatchesLog(await h.rawRecord(k, id), h.replayLog(log));
        });

        it('two different people appear correctly: each line names the person who did it', async () => {
          const { staff, second } = bothPeople();
          const record = await k.make();
          const id = record._id;
          const issued = await h.issue(k, id, {}, { auth: staff.token });
          const number = issued.certificateNo;
          await h.edit(k, id, number, {}, { auth: second.token });
          await h.remove(k, id, number, { auth: staff.token });
          const again = await h.issue(k, id, {}, { auth: second.token });

          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => [line.action, line.by, line.byId]), [
            ['issued', staff.email, staff.id],
            ['edited', second.email, second.id],
            ['deleted', staff.email, staff.id],
            ['issued', second.email, second.id],
          ]);
          assert.equal(log[3].certificateNo, again.certificateNo);
          h.replayLog(log);
        });

        it('who did it comes from the sign-in, never from the body', async () => {
          const { staff, second } = bothPeople();
          const record = await k.make();
          const id = record._id;
          const forged = { by: 'forged@example.com', byId: 'forged', email: 'forged@example.com', user: 'forged', issuedBy: 'forged', actor: { email: 'forged@example.com' }, name: 'Forged' };
          const issued = await h.issueReply(k, id, forged, { auth: second.token });
          const number = issued.json.certificateNo;
          await h.editReply(k, id, number, forged, { auth: staff.token });
          await h.api('DELETE', `${h.base(k, id)}?certificateNo=${encodeURIComponent(number)}&by=forged%40example.com&email=forged%40example.com`, { body: forged, auth: second.token });

          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.by), [second.email, staff.email, second.email]);
          assert.ok(!JSON.stringify(h.plain(log)).includes('forged'), 'nothing from the body got into the log');
        });

        it('a repeated issue, a refused request and a change that changes nothing write no line', async () => {
          const { id, number } = await h.makeIssued(k);
          const lines = async () => (await h.logOf(k, id)).length;
          assert.equal(await lines(), 1);

          await h.issueReply(k, id); // locked: 200
          await h.issueReply(k, id, { closureAmount: '-1' }); // refused
          await h.editReply(k, id, number, { closureAmount: '-1' }); // 400
          await h.editReply(k, id, number, {}, { auth: null }); // 401
          await h.editReply(k, id, `${k.prefix}1`, {}); // 409
          await h.removeReply(k, id, `${k.prefix}1`); // 409
          await h.removeReply(k, id, undefined); // 400
          await h.removeReply(k, id, number, { auth: 'junk' }); // 401
          await h.editReply(k, id, number, { closureDate: '2026-12-01', closureAmount: '112000' }); // the same values
          assert.equal(await lines(), 1, 'still only the issued line');
        });
      });
    }

    describe('a certificate from an older version (no "issued" line)', () => {
      for (const k of KINDS) {
        it(`${k.name}: the first edit line holds the stored values as "before", and a delete line holds the full copy`, async () => {
          const number = `${k.prefix}${(await h.highestIn(k)) + 20}`;
          const id = await h.insertLegacyCertificate(k, number, '2026-12-01', 50000, { address: 'Old Street, Chennai' });
          const edited = await timed(() => h.editReply(k, id, number, { closureDate: '2026-12-02', closureAmount: '50500' }));
          assert.equal(edited.result.status, 200, edited.result.text);

          let log = await h.logOf(k, id);
          assert.equal(log.length, 1, 'no "issued" line is made up afterwards');
          expectLine(log[0], { action: 'edited', who: h.state.staff, number, t0: edited.t0, t1: edited.t1 });
          assert.deepEqual(h.plain(log[0].before), { closureDate: '2026-12-01T00:00:00.000Z', closureAmount: 50000, address: 'Old Street, Chennai' });
          assert.deepEqual(h.plain(log[0].after), { closureDate: '2026-12-02T00:00:00.000Z', closureAmount: 50500, address: 'Old Street, Chennai' });

          const deleted = await timed(() => h.removeReply(k, id, number, { auth: h.state.second.token }));
          assert.equal(deleted.result.status, 200, deleted.result.text);
          log = await h.logOf(k, id);
          assert.equal(log.length, 2);
          expectLine(log[1], { action: 'deleted', who: h.state.second, number, t0: deleted.t0, t1: deleted.t1 });
          assert.deepEqual(h.plain(log[1].before), {
            certificateNo: number,
            closureDate: '2026-12-02T00:00:00.000Z',
            closureAmount: 50500,
            certificateIssuedAt: null, // an old certificate never had one
            certificateReissuedFrom: null,
            address: 'Old Street, Chennai',
          });
          h.assertRecordMatchesLog(await h.rawRecord(k, id), h.replayLog(log));
        });

        it(`${k.name}: a delete as the very first action writes a correct line`, async () => {
          const number = `${k.prefix}${(await h.highestIn(k)) + 20}`;
          const id = await h.insertLegacyCertificate(k, number, '2026-12-01', 50000);
          const reply = await h.removeReply(k, id, number);
          assert.equal(reply.status, 200, reply.text);
          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['deleted']);
          assert.equal(log[0].before.closureAmount, 50000);
          assert.equal(h.replayLog(log), null);
        });
      }
    });
  });
};
