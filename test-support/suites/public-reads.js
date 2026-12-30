'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { KINDS } = h;

const REPORT_KEYS = ['_id', 'accountNo', 'chitGroup', 'closureDate', 'certificateNo', 'createdAt', 'downloads', 'loanNo', 'receiptNo'];
const PRODUCTION_ORIGIN = 'https://mellow-rugelach-8f7232.netlify.app'; // listed in server.js

// A record whose log was written by two different people: issued by the second, edited by the first, deleted by the
// second, issued again by the first. So the log holds both e-mail addresses, and the checks below can find a leak.
async function recordWithLog(k) {
  const first = { auth: h.state.staff.token };
  const second = { auth: h.state.second.token };
  const record = await k.make();
  const issued = await h.issue(k, record._id, {}, second);
  await h.edit(k, record._id, issued.certificateNo, {}, first);
  await h.remove(k, record._id, issued.certificateNo, second);
  const again = await h.issue(k, record._id, {}, first);
  return { id: record._id, number: again.certificateNo };
}

module.exports = function publicReadsSuite() {
  describe('open routes, removed routes and CORS', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('GET pdf and GET /api/report need no sign-in, and show no staff e-mail and no log', async (t) => {
          const { id } = await recordWithLog(k);
          const log = await h.logOf(k, id);
          assert.deepEqual(log.map((line) => line.action), ['issued', 'edited', 'deleted', 'issued']);
          assert.deepEqual(new Set(log.map((line) => line.by)), new Set([h.STAFF_EMAIL, h.SECOND_EMAIL]), 'the log really names both people');

          const pdf = await h.pdfReply(k, id, { auth: null });
          assert.equal(pdf.status, 200);
          assert.equal(pdf.headers.get('content-type'), 'application/pdf');
          for (const email of [h.STAFF_EMAIL, h.SECOND_EMAIL]) assert.ok(!pdf.bytes.toString('latin1').includes(email));
          if (h.hasPdftotext) h.assertNoStaffData(h.pdfText(pdf.bytes), 'GET pdf');
          else t.diagnostic('pdftotext is not installed: only the raw PDF bytes were searched');

          const report = await h.api('GET', `/api/report?type=${k.reportType}&start=2000-01-01&end=2100-01-01`, { auth: null });
          assert.equal(report.status, 200);
          h.assertNoStaffData(report.text, 'GET report');
          for (const row of report.json) {
            for (const key of Object.keys(row)) assert.ok(REPORT_KEYS.includes(key), `the report row has an unexpected field "${key}"`);
          }
        });

        it('GET details needs sign-in, and shows no staff e-mail and no log even to a signed-in caller', async () => {
          const { id } = await recordWithLog(k);

          for (const opts of [{ auth: null }, { auth: 'junk' }, { authorization: 'Basic abc' }, { auth: h.tokenFor(h.state.staff.id, { expiresIn: -10 }) }]) {
            assert.equal((await h.viewReply(k, id, opts)).status, 401, JSON.stringify(opts));
          }

          const view = await h.viewReply(k, id, { auth: h.state.staff.token });
          assert.equal(view.status, 200);
          h.assertNoStaffData(view.text, 'GET details');
        });

        it('the replies of issue, edit and delete carry no log and no e-mail either', async () => {
          const record = await k.make();
          const issued = await h.issueReply(k, record._id);
          const edited = await h.editReply(k, record._id, issued.json.certificateNo, {});
          const removed = await h.removeReply(k, record._id, issued.json.certificateNo);
          for (const [name, reply] of [['issue', issued], ['edit', edited], ['delete', removed]]) {
            assert.ok(reply.status === 200 || reply.status === 201, `${name}: ${reply.text}`);
            h.assertNoStaffData(reply.text, `the ${name} reply`);
          }
        });

        it('GET pdf does not need a token and does not mind a bad one', async () => {
          const { id } = await h.makeIssued(k);
          for (const opts of [{ auth: null }, { auth: 'junk' }, { authorization: 'Basic abc' }, { auth: h.tokenFor(h.state.staff.id, { expiresIn: -10 }) }]) {
            assert.equal((await h.pdfReply(k, id, opts)).status, 200);
          }
        });

        it('POST cancel, POST reissue and GET history are gone: 404, with or without a token, and nothing changes', async () => {
          const { id, number } = await h.makeIssued(k);
          const saved = h.plain(await h.rawRecord(k, id));
          const url = h.base(k, id);
          const calls = [
            ['POST', `${url}/cancel`, { certificateNo: number, reason: 'Wrong amount typed' }],
            ['POST', `${url}/reissue`, { certificateNo: number, reason: 'Wrong amount typed', closureDate: '2026-12-05', closureAmount: '115000' }],
            ['GET', `${url}/history/0/pdf`],
            ['GET', `${url}/history/0`],
            ['GET', `${url}/history`],
            ['PATCH', url, { certificateNo: number, closureDate: '2026-12-05', closureAmount: '115000' }],
          ];
          for (const [method, target, body] of calls) {
            for (const opts of [{}, { auth: null }]) {
              const reply = await h.api(method, target, { body, ...opts });
              assert.equal(reply.status, 404, `${method} ${target.replace(id, ':id')}`);
            }
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved, 'the certificate was not touched');
        });

        it('CORS: the web app may send PUT and DELETE (and the Authorization header), another web site may not', async () => {
          const { id } = await h.makeIssued(k);
          const url = h.base(k, id);
          for (const origin of ['http://localhost:3000', PRODUCTION_ORIGIN]) {
            for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
              const reply = await h.preflight(url, method, { origin });
              assert.ok(reply.status === 200 || reply.status === 204, `${origin} ${method}: ${reply.status}`);
              const allowed = String(reply.headers['access-control-allow-methods']).split(',').map((word) => word.trim());
              assert.ok(allowed.includes(method), `${method} is allowed from ${origin}`);
              assert.ok(!allowed.includes('PATCH'), 'edit is PUT: PATCH is not offered');
              assert.match(String(reply.headers['access-control-allow-headers']), /authorization/i);
              assert.equal(reply.headers['access-control-allow-origin'], origin);
            }
          }
          const stranger = await h.preflight(url, 'DELETE', { origin: 'https://evil.example' });
          assert.equal(stranger.headers['access-control-allow-origin'], undefined);
        });
      });
    }
  });
};
