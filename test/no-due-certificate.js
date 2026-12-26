// Tests for the No Due Certificate: issue, lock, cancel, reissue, numbering, sign-in, PDFs.
// Run with:  npm test
// Needs a MongoDB (default mongodb://127.0.0.1:27017). It uses its own scratch database and removes it afterwards.
// PDF text checks use `pdftotext` (poppler) when it is installed and are skipped otherwise.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const net = require('node:net');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const MONGO_BASE = (process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017').replace(/\/$/, '');
const DB_NAME = `rpd-nodue-test-${process.pid}`;
const JWT_SECRET = 'test-secret-for-the-certificate-tests';
const STAFF_EMAIL = 'rpdcf@gmail.com'; // the only address the login route accepts
const STAFF_PASSWORD = 'test-password-1';

let server;
let serverLog = '';
let baseUrl;
let token;
let counter = 0;

const hasPdftotext = spawnSync('pdftotext', ['-v']).status !== null;

// ---------- small helpers ----------

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });

async function api(method, url, { body, auth, raw } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  const response = await fetch(`${baseUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, headers: response.headers, json, text };
}

const unique = (prefix) => `${prefix}-${process.pid}-${(counter += 1)}`;

const makeFD = async (overrides = {}) => {
  const created = await api('POST', '/api/fd', {
    body: {
      customerId: unique('C'), name: 'Test Depositor', date: '2025-12-01', accountNo: unique('FD'),
      receivedWithThanksFrom: 'Test Depositor', receivedDate: '2025-12-01', receivedAmount: '100000',
      period: '12 months', roiPerAnnum: '12', interestPayable: 'Maturity', paymentDueDate: '2026-12-01',
      paymentDueAmount: '112000', payableTo: 'Test Depositor', ...overrides,
    },
  });
  assert.equal(created.status, 201, created.text);
  return created.json;
};

const makeLoan = async (overrides = {}) => {
  const created = await api('POST', '/api/loan', {
    body: {
      customerId: unique('C'), loanNo: unique('LN'), name: 'Test Borrower', contact: '9000000000',
      loanOpenDate: '2025-12-01', loanClosingDate: '2026-12-01', loanAmount: '100000', rateOfInterest: '12',
      interestPerMonth: '1000', modeOfTransfer: 'CASH', paymentMethod: 'MI', collateralReceived: 'NO',
      transactionId: 'T1', ...overrides,
    },
  });
  assert.equal(created.status, 201, created.text);
  return created.json;
};

const details = (over = {}) => ({ closureDate: '2026-12-01', closureAmount: '112000', address: '1 Test Street, Chennai', ...over });
const issueUrl = (kind, id) => `/api/${kind}/${id}/no-due-certificate`;
const sequenceOf = (certificateNo) => Number(certificateNo.split('/').pop());

const issue = async (kind, id, over) => {
  const reply = await api('POST', issueUrl(kind, id), { body: details(over) });
  assert.ok(reply.status === 201 || reply.status === 200, reply.text);
  return reply.json;
};

const pdfText = (bytes) => {
  const result = spawnSync('pdftotext', ['-layout', '-', '-'], { input: bytes });
  return result.status === 0 ? result.stdout.toString('utf8') : null;
};
const pageCount = (bytes) => (bytes.toString('latin1').match(/\/Type \/Page(?!s)/g) || []).length;

// ---------- the server under test ----------
describe('No Due Certificate', () => {

  before(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, MONGO_URI: `${MONGO_BASE}/${DB_NAME}`, JWT_SECRET, RESEND_API_KEY: 're_test_key', PORT: String(port) },
    });
    server.stdout.on('data', (chunk) => { serverLog += chunk; });
    server.stderr.on('data', (chunk) => { serverLog += chunk; });

    const started = Date.now();
    while (!(serverLog.includes('MongoDB connected') && serverLog.includes('API running'))) {
      if (server.exitCode !== null || Date.now() - started > 20000) throw new Error(`The server did not start:\n${serverLog}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    await mongoose.connect(`${MONGO_BASE}/${DB_NAME}`);

    const registered = await api('POST', '/api/auth/register', { body: { name: 'Staff', email: STAFF_EMAIL, password: STAFF_PASSWORD } });
    assert.equal(registered.status, 200, registered.text);
    const login = await api('POST', '/api/auth/login', { body: { email: STAFF_EMAIL, password: STAFF_PASSWORD } });
    assert.equal(login.status, 200, login.text);
    token = login.json.token;
  });

  after(async () => {
    if (server) server.kill();
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  // ---------- issue ----------

  describe('issue', () => {
    it('issues a certificate and answers 201 with the full view', async () => {
      const fd = await makeFD();
      const reply = await api('POST', issueUrl('fd', fd._id), { body: details() });
      assert.equal(reply.status, 201);
      const view = reply.json;
      assert.match(view.certificateNo, /^RPD\/FD\/NDC\/\d{4,}$/);
      assert.equal(view.current.certificateNo, view.certificateNo);
      assert.equal(view.current.closureAmount, 112000);
      assert.equal(view.closureDate, '2026-12-01T00:00:00.000Z');
      assert.equal(view.record.receiptNo, fd.receiptNo);
      assert.equal(view.record.number, fd.accountNo);
      assert.deepEqual(view.history, []);
      assert.equal(view.labels.date, 'Closure Date');
      assert.ok(view.limits.addressMax > 0);
    });

    it('is locked: a second request changes nothing and answers 200', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const second = await api('POST', issueUrl('fd', fd._id), { body: details({ closureAmount: '999', address: 'Somewhere else' }) });
      assert.equal(second.status, 200);
      assert.equal(second.json.certificateNo, first.certificateNo);
      assert.equal(second.json.current.closureAmount, 112000);
      assert.equal(second.json.current.address, '1 Test Street, Chennai');
    });

    it('5 requests together for one record issue exactly one certificate', async () => {
      const fd = await makeFD();
      const replies = await Promise.all(Array.from({ length: 5 }, () => api('POST', issueUrl('fd', fd._id), { body: details() })));
      assert.equal(replies.filter((r) => r.status === 201).length, 1);
      assert.equal(replies.filter((r) => r.status === 200).length, 4);
      assert.equal(new Set(replies.map((r) => r.json.certificateNo)).size, 1);
    });

    it('5 requests together for 5 records give 5 different numbers', async () => {
      const records = [];
      for (let i = 0; i < 5; i += 1) records.push(await makeFD()); // one by one: Create FD itself is not made for simultaneous saves
      const replies = await Promise.all(records.map((r) => api('POST', issueUrl('fd', r._id), { body: details() })));
      assert.deepEqual(replies.map((r) => r.status), [201, 201, 201, 201, 201]);
      assert.equal(new Set(replies.map((r) => r.json.certificateNo)).size, 5);
    });

    it('numbers follow the order of issue, not the order the records were made', async () => {
      const [a, b, c] = [await makeFD(), await makeFD(), await makeFD()];
      const nc = await issue('fd', c._id);
      const nb = await issue('fd', b._id);
      const na = await issue('fd', a._id);
      assert.ok(sequenceOf(nb.certificateNo) === sequenceOf(nc.certificateNo) + 1);
      assert.ok(sequenceOf(na.certificateNo) === sequenceOf(nb.certificateNo) + 1);
    });

    it('answers 404 for an unknown or malformed id', async () => {
      assert.equal((await api('POST', issueUrl('fd', '64b64b64b64b64b64b64b64b'), { body: details() })).status, 404);
      assert.equal((await api('POST', issueUrl('fd', 'not-an-id'), { body: details() })).status, 404);
      assert.equal((await api('GET', issueUrl('loan', 'not-an-id'))).status, 404);
    });

    it('shows each wrong field next to its field (400 with fields)', async () => {
      const fd = await makeFD();
      const cases = [
        [{ closureDate: undefined }, 'closureDate'],
        [{ closureDate: '01/12/2026' }, 'closureDate'],
        [{ closureDate: '2026-02-30' }, 'closureDate'],
        [{ closureDate: '2025-11-30' }, 'closureDate'], // before the deposit date (2025-12-01)
        [{ closureAmount: undefined }, 'closureAmount'],
        [{ closureAmount: '' }, 'closureAmount'],
        [{ closureAmount: '0' }, 'closureAmount'],
        [{ closureAmount: '-5' }, 'closureAmount'],
        [{ closureAmount: 'abc' }, 'closureAmount'],
        [{ closureAmount: '1e5' }, 'closureAmount'],
        [{ closureAmount: '1.234' }, 'closureAmount'],
        [{ closureAmount: '999999999999' }, 'closureAmount'],
        [{ address: 'x'.repeat(251) }, 'address'],
      ];
      for (const [over, field] of cases) {
        const reply = await api('POST', issueUrl('fd', fd._id), { body: details(over) });
        assert.equal(reply.status, 400, JSON.stringify(over));
        assert.ok(reply.json.fields[field], `${field} for ${JSON.stringify(over)}`);
        assert.ok(reply.json.error);
      }
      // nothing was saved by the failed tries
      assert.equal((await api('GET', issueUrl('fd', fd._id))).json.current, null);
    });

    it('accepts the same day as the deposit, 2 decimals, and a number sent as JSON', async () => {
      const fd = await makeFD();
      const reply = await api('POST', issueUrl('fd', fd._id), { body: details({ closureDate: '2025-12-01', closureAmount: 112000.5 }) });
      assert.equal(reply.status, 201, reply.text);
      assert.equal(reply.json.current.closureAmount, 112000.5);
    });

    it('cleans the address: line breaks and extra spaces become single spaces', async () => {
      const fd = await makeFD();
      const reply = await api('POST', issueUrl('fd', fd._id), { body: details({ address: '  12  Main\nStreet\t Chennai  ' }) });
      assert.equal(reply.json.current.address, '12 Main Street Chennai');
    });

    it('keeps the saved address when none is typed', async () => {
      const fd = await makeFD({ address: 'Saved Address' });
      const reply = await api('POST', issueUrl('fd', fd._id), { body: details({ address: '' }) });
      assert.equal(reply.json.current.address, 'Saved Address');
    });
  });

  // ---------- numbering ----------

  describe('numbering', () => {
    it('ignores wrongly typed numbers and continues after the highest valid one', async () => {
      const fd = await makeFD();
      const Fd = mongoose.connection.collection('fds');
      await Fd.insertMany([
        { type: 'FD', customerId: 'L1', name: 'Legacy', date: new Date(), receiptNo: unique('LEG'), accountNo: unique('LEG'), certificateNo: 'RPD/FD/NDC/5050', closureDate: new Date(), closureAmount: 10 },
        { type: 'FD', customerId: 'L2', name: 'Legacy', date: new Date(), receiptNo: unique('LEG'), accountNo: unique('LEG'), certificateNo: 'RPD/FD/NDC/ABC' },
        { type: 'FD', customerId: 'L3', name: 'Legacy', date: new Date(), receiptNo: unique('LEG'), accountNo: unique('LEG'), certificateNo: 'RPD/FD/NDC/99999\n' },
      ]);
      const reply = await issue('fd', fd._id);
      assert.equal(reply.certificateNo, 'RPD/FD/NDC/5051');
    });

    it('10000 comes after 9999 (numbers are compared as numbers)', async () => {
      const Fd = mongoose.connection.collection('fds');
      await Fd.insertOne({ type: 'FD', customerId: 'L4', name: 'Legacy', date: new Date(), receiptNo: unique('LEG'), accountNo: unique('LEG'), certificateNo: 'RPD/FD/NDC/9999', closureDate: new Date(), closureAmount: 1 });
      await Fd.insertOne({ type: 'FD', customerId: 'L5', name: 'Legacy', date: new Date(), receiptNo: unique('LEG'), accountNo: unique('LEG'), certificateNo: 'RPD/FD/NDC/10000', closureDate: new Date(), closureAmount: 1 });
      const fd = await makeFD();
      assert.equal((await issue('fd', fd._id)).certificateNo, 'RPD/FD/NDC/10001');
    });

    it('FD and Loan number their certificates separately', async () => {
      const loan = await makeLoan();
      const reply = await issue('loan', loan._id);
      assert.match(reply.certificateNo, /^RPD\/L\/NDC\/\d{4,}$/);
    });
  });

  // ---------- sign-in ----------

  describe('cancel and reissue need a sign-in', () => {
    const asTokens = () => ({
      expired: jwt.sign({ id: '64b64b64b64b64b64b64b64b' }, JWT_SECRET, { expiresIn: -10 }),
      wrongSecret: jwt.sign({ id: '64b64b64b64b64b64b64b64b' }, 'another-secret', { expiresIn: '1h' }),
      unknownUser: jwt.sign({ id: '64b64b64b64b64b64b64b64b' }, JWT_SECRET, { expiresIn: '1h' }),
      noAlgorithm: `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"id":"1"}').toString('base64url')}.`,
      garbage: 'not-a-token',
    });

    it('refuses a missing or bad token with 401 and a way to sign in', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const body = { certificateNo: first.certificateNo, reason: 'Wrong amount typed' };
      const tries = [undefined, ...Object.values(asTokens())];
      for (const bad of tries) {
        for (const action of ['cancel', 'reissue']) {
          const reply = await api('POST', `${issueUrl('fd', fd._id)}/${action}`, { body: { ...details(), ...body }, auth: bad });
          assert.equal(reply.status, 401, `${action} with ${bad}`);
          assert.equal(reply.headers.get('www-authenticate'), 'Bearer');
        }
      }
      // the certificate was not touched
      assert.equal((await api('GET', issueUrl('fd', fd._id))).json.current.certificateNo, first.certificateNo);
    });
  });

  // ---------- cancel ----------

  describe('cancel', () => {
    it('cancels, keeps the old certificate in history, and the record has none active', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const reply = await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Issued for the wrong FD' } });
      assert.equal(reply.status, 200, reply.text);
      assert.equal(reply.json.certificateNo, null);
      assert.equal(reply.json.current, null);
      assert.equal(reply.json.history.length, 1);
      const [old] = reply.json.history;
      assert.equal(old.certificateNo, first.certificateNo);
      assert.equal(old.cancelReason, 'Issued for the wrong FD');
      assert.equal(old.cancelledBy, STAFF_EMAIL);
      assert.ok(old.cancelledAt);
      assert.equal(old.replacedBy, undefined);
    });

    it('needs a reason of 5 to 200 characters', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      for (const reason of [undefined, '', '   ', 'abc', 'x'.repeat(201)]) {
        const reply = await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason } });
        assert.equal(reply.status, 400, `reason ${JSON.stringify(reason)}`);
        assert.ok(reply.json.fields.reason);
      }
      assert.equal((await api('GET', issueUrl('fd', fd._id))).json.current.certificateNo, first.certificateNo);
    });

    it('answers 409 when the screen is out of date, or the certificate is already cancelled', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const stale = await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: 'RPD/FD/NDC/1', reason: 'Wrong number shown' } });
      assert.equal(stale.status, 409);
      const ok = await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Wrong amount typed' } });
      assert.equal(ok.status, 200);
      const again = await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Wrong amount typed' } });
      assert.equal(again.status, 409);
      const none = await api('POST', `${issueUrl('fd', (await makeFD())._id)}/cancel`, { auth: token, body: { certificateNo: 'RPD/FD/NDC/1', reason: 'Nothing to cancel' } });
      assert.equal(none.status, 409);
    });

    it('never gives a cancelled number to another certificate', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Issued by mistake' } });
      const other = await makeFD();
      const next = await issue('fd', other._id);
      assert.equal(sequenceOf(next.certificateNo), sequenceOf(first.certificateNo) + 1);
      // and the same record can be certified again, with a new number
      const again = await issue('fd', fd._id);
      assert.equal(sequenceOf(again.certificateNo), sequenceOf(next.certificateNo) + 1);
    });

    it('the report no longer shows a certificate after a cancel', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const list = (await api('GET', '/api/report?type=FD&start=2000-01-01&end=2100-01-01')).json;
      assert.equal(list.find((r) => r._id === fd._id).certificateNo, first.certificateNo);
      await api('POST', `${issueUrl('fd', fd._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Issued by mistake' } });
      const after = (await api('GET', '/api/report?type=FD&start=2000-01-01&end=2100-01-01')).json;
      assert.equal(after.find((r) => r._id === fd._id).certificateNo, undefined);
    });
  });

  // ---------- reissue ----------

  describe('reissue', () => {
    it('replaces the certificate with a new number, in one step', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const reply = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, {
        auth: token,
        body: { certificateNo: first.certificateNo, reason: 'Amount was typed wrong', closureDate: '2026-12-05', closureAmount: '115000', address: '9 New Street' },
      });
      assert.equal(reply.status, 200, reply.text);
      const view = reply.json;
      assert.equal(sequenceOf(view.certificateNo), sequenceOf(first.certificateNo) + 1);
      assert.equal(view.current.closureAmount, 115000);
      assert.equal(view.current.address, '9 New Street');
      assert.equal(view.current.reissuedFrom, first.certificateNo);
      assert.equal(view.history.length, 1);
      assert.equal(view.history[0].certificateNo, first.certificateNo);
      assert.equal(view.history[0].closureAmount, 112000);
      assert.equal(view.history[0].replacedBy, view.certificateNo);
      assert.equal(view.history[0].cancelledBy, STAFF_EMAIL);
    });

    it('keeps the address when none is typed, and can be repeated: the history grows and numbers only go up', async () => {
      const fd = await makeFD();
      let active = await issue('fd', fd._id);
      const numbers = [sequenceOf(active.certificateNo)];
      for (let round = 1; round <= 3; round += 1) {
        const reply = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, {
          auth: token, body: { certificateNo: active.certificateNo, reason: `Correction number ${round}`, closureDate: '2026-12-02', closureAmount: String(112000 + round) },
        });
        assert.equal(reply.status, 200, reply.text);
        active = reply.json;
        numbers.push(sequenceOf(active.certificateNo));
        assert.equal(active.current.address, '1 Test Street, Chennai');
        assert.equal(active.history.length, round);
      }
      assert.deepEqual(numbers, [...numbers].sort((x, y) => x - y));
      assert.equal(new Set(numbers).size, 4);
      assert.equal(active.history[2].reissuedFrom, active.history[1].certificateNo);
    });

    it('shows every wrong field at once, and saves nothing', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const reply = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, { auth: token, body: { certificateNo: first.certificateNo, reason: '', closureDate: 'x', closureAmount: '-1' } });
      assert.equal(reply.status, 400);
      assert.ok(reply.json.fields.reason);
      assert.ok(reply.json.fields.closureDate);
      assert.ok(reply.json.fields.closureAmount);
      const now = (await api('GET', issueUrl('fd', fd._id))).json;
      assert.equal(now.current.certificateNo, first.certificateNo);
      assert.equal(now.history.length, 0);
    });

    it('3 reissues together from the same certificate: one wins, two get 409', async () => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const replies = await Promise.all(Array.from({ length: 3 }, (_, i) => api('POST', `${issueUrl('fd', fd._id)}/reissue`, {
        auth: token, body: { certificateNo: first.certificateNo, reason: `Correction by person ${i + 1}`, closureDate: '2026-12-02', closureAmount: String(120000 + i) },
      })));
      assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409, 409]);
      const now = (await api('GET', issueUrl('fd', fd._id))).json;
      assert.equal(now.history.length, 1);
    });

    it('answers 409 when there is nothing active to replace', async () => {
      const fd = await makeFD();
      const reply = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, { auth: token, body: { certificateNo: 'RPD/FD/NDC/1001', reason: 'Nothing is active', closureDate: '2026-12-02', closureAmount: '5' } });
      assert.equal(reply.status, 409);
    });
  });

  // ---------- loans use the same rules ----------

  describe('loan', () => {
    it('issue, lock, reissue and cancel work like FD, with loan wording', async () => {
      const loan = await makeLoan();
      const first = await issue('loan', loan._id, { closureAmount: '101000' });
      assert.equal(first.labels.date, 'Settlement Date');
      assert.equal(first.record.number, loan.loanNo);

      const locked = await api('POST', issueUrl('loan', loan._id), { body: details({ closureAmount: '5' }) });
      assert.equal(locked.status, 200);
      assert.equal(locked.json.current.closureAmount, 101000);

      const early = await api('POST', `${issueUrl('loan', loan._id)}/reissue`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Date typed wrong', closureDate: '2025-11-01', closureAmount: '101000' } });
      assert.equal(early.status, 400);
      assert.match(early.json.fields.closureDate, /settlement date cannot be before the loan date/);

      const re = await api('POST', `${issueUrl('loan', loan._id)}/reissue`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Amount typed wrong', closureDate: '2026-12-03', closureAmount: '102000' } });
      assert.equal(re.status, 200, re.text);
      const cancelled = await api('POST', `${issueUrl('loan', loan._id)}/cancel`, { auth: token, body: { certificateNo: re.json.certificateNo, reason: 'Loan was not closed' } });
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.json.history.length, 2);
      assert.equal(cancelled.json.certificateNo, null);
    });
  });

  // ---------- PDFs ----------

  describe('PDF', () => {
    it('the active certificate shows its own number, receipt number and values', async (t) => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const pdf = await api('GET', `${issueUrl('fd', fd._id)}/pdf`, { raw: true });
      assert.equal(pdf.status, 200);
      assert.equal(pdf.headers.get('content-type'), 'application/pdf');
      assert.equal(pdf.headers.get('content-disposition'), `attachment; filename="${first.certificateNo.replace(/\//g, '-')}.pdf"`);
      assert.equal(pageCount(pdf.bytes), 1);
      if (!hasPdftotext) return t.skip('pdftotext is not installed');
      const text = pdfText(pdf.bytes);
      assert.match(text, new RegExp(`Certificate No :\\s+${first.certificateNo.replace(/\//g, '\\/')}`));
      assert.match(text, new RegExp(`FD Receipt Number\\s+${fd.receiptNo.replace(/\//g, '\\/')}`));
      assert.match(text, /Rs\. 1,12,000/);
      assert.match(text, /Date :\s+1\/12\/2026/);
      assert.doesNotMatch(text, /CANCELLED|replaces No\./);
    });

    it('two certificates for the same FD number can be told apart on paper', async (t) => {
      const a = await makeFD({ accountNo: 'SAME-FD-77' });
      const b = await makeFD({ accountNo: 'SAME-FD-77' });
      const na = await issue('fd', a._id);
      const nb = await issue('fd', b._id);
      if (!hasPdftotext) return t.skip('pdftotext is not installed');
      const ta = pdfText((await api('GET', `${issueUrl('fd', a._id)}/pdf`, { raw: true })).bytes);
      const tb = pdfText((await api('GET', `${issueUrl('fd', b._id)}/pdf`, { raw: true })).bytes);
      assert.notEqual(ta, tb);
      assert.ok(ta.includes(na.certificateNo) && tb.includes(nb.certificateNo));
    });

    it('a reissued certificate says which one it replaces; the cancelled copy is watermarked and not saved', async (t) => {
      const fd = await makeFD();
      const first = await issue('fd', fd._id);
      const reply = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Amount typed wrong', closureDate: '2026-12-05', closureAmount: '115000' } });
      const second = reply.json;

      const active = await api('GET', `${issueUrl('fd', fd._id)}/pdf`, { raw: true });
      const old = await api('GET', `${issueUrl('fd', fd._id)}/history/0/pdf`, { raw: true });
      assert.equal(old.status, 200);
      assert.equal(old.headers.get('content-disposition'), `attachment; filename="${first.certificateNo.replace(/\//g, '-')}-CANCELLED.pdf"`);
      assert.equal(pageCount(active.bytes), 1);
      assert.equal(pageCount(old.bytes), 1);

      if (hasPdftotext) {
        const activeText = pdfText(active.bytes);
        assert.ok(activeText.includes(`This certificate replaces No. ${first.certificateNo}`));
        assert.match(activeText, /Rs\. 1,15,000/);
        const oldText = pdfText(old.bytes);
        assert.match(oldText, /CANCELLED/);
        assert.ok(oldText.includes('Reason: Amount typed wrong'));
        assert.ok(oldText.includes(`Replaced by certificate No. ${second.certificateNo}`));
        assert.match(oldText, /Rs\. 1,12,000/); // the old values, not the new ones
      } else {
        t.diagnostic('pdftotext is not installed: text checks skipped');
      }

      // the cancelled copy was only sent, never saved under receipts/
      const fs = require('node:fs');
      const saved = fs.readdirSync(path.join(ROOT, 'receipts', 'fd'));
      assert.ok(saved.includes(`${second.certificateNo.replace(/\//g, '-')}.pdf`));
      assert.ok(!saved.some((name) => name.endsWith('-CANCELLED.pdf')));
    });

    it('answers 404 for a cancelled copy that does not exist, 400 before any certificate', async () => {
      const fd = await makeFD();
      assert.equal((await api('GET', `${issueUrl('fd', fd._id)}/pdf`)).status, 400);
      for (const index of ['0', '1', '-1', 'x', '1.5']) {
        assert.equal((await api('GET', `${issueUrl('fd', fd._id)}/history/${index}/pdf`)).status, 404, `index ${index}`);
      }
    });

    it('the longest allowed address and reason still fit on one page', async () => {
      const fd = await makeFD({ name: 'Long Name Depositor' });
      const first = await issue('fd', fd._id, { address: 'A'.repeat(20).split('').map((_, i) => `Street ${i + 1},`).join(' ').slice(0, 250) });
      const reissued = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'R'.repeat(200), closureDate: '2026-12-05', closureAmount: '115000', address: 'B'.repeat(20).split('').map((_, i) => `Road ${i + 1},`).join(' ').slice(0, 250) } });
      assert.equal(reissued.status, 200, reissued.text);
      const active = await api('GET', `${issueUrl('fd', fd._id)}/pdf`, { raw: true });
      const cancelledCopy = await api('GET', `${issueUrl('fd', fd._id)}/history/0/pdf`, { raw: true });
      assert.equal(pageCount(active.bytes), 1, 'active certificate');
      assert.equal(pageCount(cancelledCopy.bytes), 1, 'cancelled copy');
    });

    it('a loan certificate shows its number and the cancelled watermark too', async (t) => {
      const loan = await makeLoan();
      const first = await issue('loan', loan._id, { closureAmount: '101000' });
      await api('POST', `${issueUrl('loan', loan._id)}/cancel`, { auth: token, body: { certificateNo: first.certificateNo, reason: 'Loan was not closed' } });
      const old = await api('GET', `${issueUrl('loan', loan._id)}/history/0/pdf`, { raw: true });
      assert.equal(old.status, 200);
      if (!hasPdftotext) return t.skip('pdftotext is not installed');
      const text = pdfText(old.bytes);
      assert.match(text, /LOAN NO DUE CERTIFICATE/);
      assert.ok(text.includes(first.certificateNo));
      assert.match(text, /CANCELLED/);
      assert.match(text, new RegExp(`Loan Receipt Number\\s+${loan.receiptNo.replace(/\//g, '\\/')}`));
    });
  });

  // ---------- records made before this feature ----------

  describe('records made before cancel and reissue existed', () => {
    it('open, cancel and reissue without any new field being present', async () => {
      const Fd = mongoose.connection.collection('fds');
      const fd = await makeFD();
      const { ObjectId } = mongoose.mongo;
      // an old-style record: certificate fields only, no history, no issue time
      await Fd.updateOne({ _id: new ObjectId(fd._id) }, { $set: { certificateNo: 'RPD/FD/NDC/7777', closureDate: new Date('2026-12-01'), closureAmount: 50000 }, $unset: { certificateHistory: 1 } });
      const view = (await api('GET', issueUrl('fd', fd._id))).json;
      assert.equal(view.current.certificateNo, 'RPD/FD/NDC/7777');
      assert.deepEqual(view.history, []);
      const reply = await api('POST', `${issueUrl('fd', fd._id)}/reissue`, { auth: token, body: { certificateNo: 'RPD/FD/NDC/7777', reason: 'Old certificate had a typo', closureDate: '2026-12-02', closureAmount: '50500' } });
      assert.equal(reply.status, 200, reply.text);
      assert.ok(sequenceOf(reply.json.certificateNo) > 7777);
      assert.equal(reply.json.history[0].certificateNo, 'RPD/FD/NDC/7777');
    });
  });
});
