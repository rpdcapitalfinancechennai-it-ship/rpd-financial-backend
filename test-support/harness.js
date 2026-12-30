'use strict';

// Shared helpers for the No Due Certificate tests.
// They live here, and not in test/, because `node --test test/` runs EVERY .js file under test/ as its own
// test file (and every test file would start its own server and database connection).
//
//   test/no-due-certificate.js   the one test file: starts the server and registers all suites
//   test-support/harness.js      this file: server start-up, HTTP, database and PDF helpers
//   test-support/suites/*.js     the tests, one file per theme
//
// Needs a MongoDB (default mongodb://127.0.0.1:27017, or TEST_MONGO_URI = host and port only).
// Everything runs against its own scratch database, which is removed at the end.
// PDF text checks use `pdftotext` (poppler). Without it they are skipped, unless REQUIRE_PDFTOTEXT=1 is set,
// and then a missing pdftotext fails the run.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const RECEIPTS_DIR = path.join(ROOT, 'receipts');
const MONGO_BASE = (process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017').replace(/\/$/, '');
const DB_NAME = `rpd-nodue-test-${process.pid}`;
const JWT_SECRET = 'test-secret-for-the-certificate-tests';
const STAFF_EMAIL = 'rpdcf@gmail.com'; // the only address the login route accepts
const STAFF_PASSWORD = 'test-password-1';
const SECOND_EMAIL = 'second.staff@example.com'; // a second signed-in person, for the "who" tests
const THIRD_EMAIL = 'third.staff@example.com'; // a person that is removed again, for the "deleted user" test
const UNKNOWN_ID = '64b64b64b64b64b64b64b64b'; // a well-formed id that no record has
const MALFORMED_ID = 'not-an-id';
const START_TIMEOUT_MS = 60000; // how long the server may take to start
const REQUEST_TIMEOUT_MS = 30000; // a request that takes longer fails its test instead of stopping the whole run

// What the tests know about the running server. Filled by start().
const state = { server: null, baseUrl: '', serverTail: '', serverErrors: [], staff: null, second: null, partialRun: false };

// ---------- the two record types, described once ----------

const FD = {
  kind: 'fd',
  name: 'FD',
  collection: 'fds',
  reportType: 'FD',
  prefix: 'RPD/FD/NDC/',
  title: 'FIXED DEPOSIT – NO DUE CERTIFICATE',
  numberField: 'accountNo',
  startField: 'date',
  startText: '1/12/2025', // the default deposit date as printed
  dateLabel: 'Closure Date',
  dateNoun: 'closure date',
  startNoun: 'deposit date',
  receiptPdfPrefix: 'RPD-FD-',
  make: (over) => makeFD(over),
};

const LOAN = {
  kind: 'loan',
  name: 'Loan',
  collection: 'loans',
  reportType: 'LOAN',
  prefix: 'RPD/L/NDC/',
  title: 'LOAN NO DUE CERTIFICATE',
  numberField: 'loanNo',
  startField: 'loanOpenDate',
  startText: '1/12/2025',
  dateLabel: 'Settlement Date',
  dateNoun: 'settlement date',
  startNoun: 'loan date',
  receiptPdfPrefix: 'RPD-L-',
  make: (over) => makeLoan(over),
};

const KINDS = [FD, LOAN];

// The fields of an active certificate that a delete removes from the record (decision D4). Written out here on purpose:
// the tests must not read the list they are checking from the code.
const CERTIFICATE_FIELDS = ['certificateNo', 'closureDate', 'closureAmount', 'certificateIssuedAt']; // always removed

// The fifth field, the legacy note "reissued from", is where two of the instructions meet:
//   * decisions D4 and D7: a delete unsets all five ACTIVE_CERTIFICATE_FIELDS, the legacy note included, after copying
//     all of them into its log line; and
//   * the HARD SAFETY RULE: nothing may unset the legacy fields certificateHistory and certificateReissuedFrom.
// The code follows D4 and D7, and so do the tests. If the safety rule is meant to win for certificateReissuedFrom, the
// code must unset only the four other fields but still copy all five (and the address) into the log line, as D7 says,
// and this switch must be set to false. Nothing else in the tests changes (tried on a copy of the code: all pass).
const DELETE_REMOVES_THE_LEGACY_NOTE = false;
const LEGACY_NOTE = 'certificateReissuedFrom';
const REMOVED_BY_A_DELETE = DELETE_REMOVES_THE_LEGACY_NOTE ? [...CERTIFICATE_FIELDS, LEGACY_NOTE] : CERTIFICATE_FIELDS;

// ---------- start and stop ----------

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });

// The tests create and DROP a database, so they must only ever talk to a local MongoDB.
function assertScratchMongo(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error('TEST_MONGO_URI is not a valid address. Use only host and port, for example mongodb://127.0.0.1:27017');
  }
  if ((url.pathname && url.pathname !== '/') || url.search) {
    throw new Error('TEST_MONGO_URI must be host and port only: the tests add their own scratch database name.');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!local && process.env.TEST_MONGO_ALLOW_REMOTE !== '1') {
    throw new Error(`The tests drop their scratch database, so they run only on a local MongoDB (not ${url.hostname}).`);
  }
}

// Lines the server prints when something went wrong. A test run must not produce any (see final-checks).
const SERVER_ERROR_PATTERN =
  /No Due Certificate error|Error in \/fd route|Loan creation error|Report error|PDF generation error|Could not log the certificate download|connection error|Unhandled|TypeError|ReferenceError|CastError|Error:/;

function onServerOutput(chunk) {
  const text = String(chunk);
  state.serverTail = (state.serverTail + text).slice(-20000); // enough for the start-up check and for a failure message
  for (const line of text.split('\n')) {
    if (SERVER_ERROR_PATTERN.test(line)) state.serverErrors.push(line.trim().slice(0, 300));
  }
}

async function registerUser(name, email, password) {
  const registered = await api('POST', '/api/auth/register', { body: { name, email, password }, auth: null });
  assert.equal(registered.status, 200, registered.text);
  const user = await mongoose.connection.collection('users').findOne({ email });
  assert.ok(user, `the user ${email} should exist`);
  return { id: String(user._id), email };
}

// A token the way the login route makes it (HS256, signed with the server's secret).
const tokenFor = (id, options = { expiresIn: '1h' }, secret = JWT_SECRET) => jwt.sign({ id: String(id) }, secret, options);

// A run that is killed (Ctrl-C, SIGKILL, or this machine's own memory-restarts — see stop() and the SIGINT/SIGTERM
// handlers below) can leave its scratch database behind, with nothing left running to drop it. A SIGKILL runs no
// handler at all, so this is the backstop: before making a new scratch database, sweep away any OLD one matching
// the same name pattern (not just this run's own name, which cannot exist yet anyway).
const STALE_DB_PATTERN = /^rpd-nodue-test-\d+$/;

async function dropStaleScratchDatabases(connection) {
  let names;
  try {
    ({ databases: names } = await connection.getClient().db().admin().listDatabases({ nameOnly: true }));
  } catch (error) {
    console.warn(`Could not list databases to sweep stale scratch databases (${error.message}). Continuing anyway.`);
    return;
  }
  for (const { name } of names) {
    if (STALE_DB_PATTERN.test(name) && name !== DB_NAME) {
      await connection.useDb(name, { useCache: false }).dropDatabase();
    }
  }
}

// A clean start. The scratch database of this run must not exist yet: a leftover with the same name (an earlier run
// that was stopped, with the same process id) would break the tests that need an empty database. A MongoDB that cannot
// be reached is reported at once, in plain words, instead of as a server that "did not start" a minute later.
async function startWithAnEmptyScratchDatabase() {
  const connection = mongoose.createConnection(`${MONGO_BASE}/${DB_NAME}`, { serverSelectionTimeoutMS: 5000 });
  try {
    await connection.asPromise();
  } catch (error) {
    throw new Error(`MongoDB cannot be reached at ${MONGO_BASE} (${error.message}). Start it, or set TEST_MONGO_URI (host and port only).`);
  }
  try {
    await dropStaleScratchDatabases(connection);
    await connection.dropDatabase();
  } finally {
    await connection.close();
  }
}

async function start() {
  assertScratchMongo(MONGO_BASE);
  await startWithAnEmptyScratchDatabase();
  const port = await freePort();
  state.baseUrl = `http://127.0.0.1:${port}`;
  state.server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      MONGO_URI: `${MONGO_BASE}/${DB_NAME}`,
      JWT_SECRET,
      RESEND_API_KEY: 're_test_key', // routes/contact.js refuses to load without one; nothing is ever sent
      PORT: String(port),
      // A time zone WEST of UTC, on purpose. A day is saved as midnight UTC and must be printed in UTC. A server
      // that printed it in its own zone would show the day before here, on any machine the tests run on.
      TZ: 'America/Los_Angeles',
    },
  });
  state.server.stdout.on('data', onServerOutput);
  state.server.stderr.on('data', onServerOutput);

  // A cold or busy machine (the first start after a reboot, a full swap) can need well over 20 seconds to load the
  // server's modules, so the limit is generous. A server that has really failed exits at once and is caught earlier.
  const started = Date.now();
  while (!(state.serverTail.includes('MongoDB connected') && state.serverTail.includes('API running'))) {
    if (state.server.exitCode !== null || Date.now() - started > START_TIMEOUT_MS) {
      throw new Error(`The server did not start:\n${state.serverTail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  await mongoose.connect(`${MONGO_BASE}/${DB_NAME}`);

  // The login route accepts one address only, so the first person logs in. The second one gets a token made the same way.
  const staff = await registerUser('Staff', STAFF_EMAIL, STAFF_PASSWORD);
  const login = await api('POST', '/api/auth/login', { body: { email: STAFF_EMAIL, password: STAFF_PASSWORD }, auth: null });
  assert.equal(login.status, 200, login.text);
  state.staff = { ...staff, token: login.json.token };

  const second = await registerUser('Second Staff', SECOND_EMAIL, 'test-password-2');
  state.second = { ...second, token: tokenFor(second.id) };
}

async function stop() {
  if (state.server) {
    // The server ends at once when it is told to; the timer is only a bound for a server that does not, and it is
    // cleared as soon as the server has ended, so it never holds the test process open.
    let bound;
    const exited = new Promise((resolve) => state.server.once('exit', resolve));
    const gaveUp = new Promise((resolve) => { bound = setTimeout(resolve, 2000); });
    state.server.kill();
    await Promise.race([exited, gaveUp]);
    clearTimeout(bound);
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase(); // the scratch database of this run
    await mongoose.disconnect();
  }
}

process.on('exit', () => {
  if (state.server && state.server.exitCode === null) state.server.kill();
});

// A run stopped with Ctrl-C, or by this machine's own memory-restarts sending a signal before they take the
// whole VM down, must still drop its scratch database and its spawned server: otherwise both leak. This cannot
// catch SIGKILL (no handler ever runs for that), which is why start() also sweeps stale databases away on its
// own, as a backstop (see dropStaleScratchDatabases above).
let shuttingDownOnSignal = false;
function shutdownOnSignal(signal) {
  if (shuttingDownOnSignal) return;
  shuttingDownOnSignal = true;
  stop()
    .catch((error) => console.error(`Could not clean up after ${signal}:`, error.message))
    .finally(() => process.exit(1));
}
process.on('SIGINT', () => shutdownOnSignal('SIGINT'));
process.on('SIGTERM', () => shutdownOnSignal('SIGTERM'));

// ---------- HTTP ----------

// api(method, url, { body, auth, authorization, headers, raw })
//   auth           undefined: the staff token for POST, PUT and DELETE, and no token for GET (as the screens do:
//                  a browser link cannot send one)
//                  null: no Authorization header at all;  a string: that token, sent as "Bearer <token>"
//   authorization  the complete header value, for cases such as "Basic ..." or a bare "Bearer"
//   raw            read the reply as bytes (a PDF) instead of text
async function api(method, url, { body, auth, authorization, headers, raw } = {}) {
  const sent = { 'Content-Type': 'application/json', ...headers };
  if (authorization !== undefined) {
    sent.Authorization = authorization;
  } else {
    const writes = method === 'POST' || method === 'PUT' || method === 'DELETE';
    const token = auth === undefined ? (writes ? state.staff.token : null) : auth;
    if (token) sent.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${state.baseUrl}${url}`, {
    method,
    headers: sent,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (raw) return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: response.status, headers: response.headers, json, text };
}

// A CORS preflight, the way a browser sends it before a PUT or DELETE from the web app.
function preflight(url, method, { origin = 'http://localhost:3000', requestHeaders = 'authorization,content-type' } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${state.baseUrl}${url}`);
    const request = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': requestHeaders },
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers }));
      }
    );
    request.on('error', reject);
    request.end();
  });
}

// ---------- test data ----------

let counter = 0;
const unique = (prefix) => `${prefix}-${process.pid}-${(counter += 1)}`;

async function makeFD(overrides = {}) {
  const created = await api('POST', '/api/fd', {
    auth: null,
    body: {
      customerId: unique('C'), name: 'Test Depositor', date: '2025-12-01', accountNo: unique('FD'),
      receivedWithThanksFrom: 'Test Depositor', receivedDate: '2025-12-01', receivedAmount: '100000',
      period: '12 months', roiPerAnnum: '12', interestPayable: 'Maturity', paymentDueDate: '2026-12-01',
      paymentDueAmount: '112000', payableTo: 'Test Depositor', ...overrides,
    },
  });
  assert.equal(created.status, 201, created.text);
  return created.json;
}

async function makeLoan(overrides = {}) {
  const created = await api('POST', '/api/loan', {
    auth: null,
    body: {
      customerId: unique('C'), loanNo: unique('LN'), name: 'Test Borrower', contact: '9000000000',
      loanOpenDate: '2025-12-01', loanClosingDate: '2026-12-01', loanAmount: '100000', rateOfInterest: '12',
      interestPerMonth: '1000', modeOfTransfer: 'CASH', paymentMethod: 'MI', collateralReceived: 'NO',
      transactionId: 'T1', ...overrides,
    },
  });
  assert.equal(created.status, 201, created.text);
  return created.json;
}

const DEFAULT_ADDRESS = '1 Test Street, Chennai';

// The body of an issue request. A loan also carries the confirmation. A key set to undefined is left out.
const issueBody = (k, over = {}) => ({
  closureDate: '2026-12-01',
  closureAmount: '112000',
  address: DEFAULT_ADDRESS,
  ...(k.kind === 'loan' ? { loanFullyRepaid: true } : {}),
  ...over,
});

const base = (k, id) => `/api/${k.kind}/${id}/no-due-certificate`;
const sequenceOf = (certificateNo) => Number(String(certificateNo).split('/').pop());

// GET details now needs sign-in (see routes/noDueCertificateRoutes.js), so unless a test says otherwise, this
// sends the staff token, the same as every other call here that does not explicitly ask for `auth: null`.
const viewReply = (k, id, opts) => api('GET', base(k, id), { auth: state.staff.token, ...opts });
const issueReply = (k, id, over, opts) => api('POST', base(k, id), { body: issueBody(k, over), ...opts });
const editReply = (k, id, certificateNo, over, opts) =>
  api('PUT', base(k, id), { body: { certificateNo, closureDate: '2026-12-05', closureAmount: '115000', ...over }, ...opts });
const removeReply = (k, id, certificateNo, opts) =>
  api('DELETE', `${base(k, id)}${certificateNo === undefined ? '' : `?certificateNo=${encodeURIComponent(certificateNo)}`}`, opts);
const pdfReply = (k, id, opts) => api('GET', `${base(k, id)}/pdf`, { raw: true, ...opts });

// The same calls, when they must succeed: they return the certificate view.
async function issue(k, id, over, opts) {
  const reply = await issueReply(k, id, over, opts);
  assert.ok(reply.status === 201 || reply.status === 200, `issue answered ${reply.status}: ${reply.text}`);
  return reply.json;
}
async function edit(k, id, certificateNo, over, opts) {
  const reply = await editReply(k, id, certificateNo, over, opts);
  assert.equal(reply.status, 200, `edit answered ${reply.status}: ${reply.text}`);
  return reply.json;
}
async function remove(k, id, certificateNo, opts) {
  const reply = await removeReply(k, id, certificateNo, opts);
  assert.equal(reply.status, 200, `delete answered ${reply.status}: ${reply.text}`);
  return reply.json;
}

// A new record that already has a certificate.
async function makeIssued(k, over, recordOver) {
  const record = await k.make(recordOver);
  const view = await issue(k, record._id, over);
  return { record, id: record._id, number: view.certificateNo, view };
}

// ---------- the database, read directly ----------

const rawCollection = (name) => mongoose.connection.collection(name);
const collectionOf = (k) => rawCollection(k.collection);
const objectId = (id) => new mongoose.Types.ObjectId(String(id));
const rawRecord = (k, id) => collectionOf(k).findOne({ _id: objectId(id) });
const logOf = async (k, id) => (await rawRecord(k, id)).certificateLog || [];
// Dates and ids as text, to compare two reads. `undefined` is a real, legitimate value now (certificateHistory and
// certificateLog both use `default: undefined`, so a record that never had one simply lacks the field) — pass it
// through as-is instead of round-tripping through JSON.stringify/parse, which turns a top-level `undefined` into the
// literal text "undefined" and then fails to parse it back.
const plain = (document) => (document === undefined ? undefined : JSON.parse(JSON.stringify(document)));

// Raw records, the way older versions of the app left them. They skip every rule of the models.
const LEGACY_CREATED_AT = new Date('2020-01-01T00:00:00.000Z'); // old, so a real new record is always the "latest" one
async function insertLegacy(k, fields = {}) {
  const common = {
    customerId: unique('LC'),
    name: 'Legacy Customer',
    address: 'Legacy address, Chennai',
    receiptNo: unique(`${k === LOAN ? 'RPD/L' : 'RPD/FD'}/LEG`),
    createdAt: LEGACY_CREATED_AT,
    updatedAt: LEGACY_CREATED_AT,
    __v: 0,
  };
  const own =
    k === LOAN
      ? {
          type: 'LOAN', loanNo: unique('LEG-LN'), contact: '9000000000', loanOpenDate: new Date('2025-12-01T00:00:00.000Z'),
          loanClosingDate: new Date('2026-12-01T00:00:00.000Z'), loanAmount: 100000, modeOfTransfer: 'CASH', rateOfInterest: '12',
          paymentMethod: 'MI', interestPerMonth: 1000, collateralReceived: 'NO',
        }
      : {
          type: 'FD', accountNo: unique('LEG-FD'), date: new Date('2025-12-01T00:00:00.000Z'),
          paymentDueDate: new Date('2026-12-01T00:00:00.000Z'), receivedAmount: 100000,
        };
  const { insertedId } = await collectionOf(k).insertOne({ ...common, ...own, ...fields });
  return String(insertedId);
}

// A record with a certificate in the shape of the very first version: only these three fields.
const insertLegacyCertificate = (k, certificateNo, closureDate = '2026-12-01', closureAmount = 50000, extra = {}) =>
  insertLegacy(k, { certificateNo, closureDate: new Date(`${closureDate}T00:00:00.000Z`), closureAmount, ...extra });

// Numbers count up from 1001, so with no certificate at all the "highest number so far" is the base, 1000.
// (Then "the next number is the highest + 1" holds on an empty database too, and no test depends on the order of the suites.)
const NUMBER_BASE = 1000;

// The highest certificate number that was ever seen for a record type, read the way decision D5 says: every
// record's certificateNo, every certificateLog[].certificateNo and every legacy certificateHistory[].certificateNo.
// It is written again here, on purpose: the tests must not trust the code they check.
// `floor: 0` shows an empty database as 0 (only the numbering suite needs that).
async function highestIn(k, { floor = NUMBER_BASE } = {}) {
  const prefix = k.prefix;
  let highest = floor;
  const cursor = collectionOf(k).find(
    {},
    { projection: { certificateNo: 1, 'certificateLog.certificateNo': 1, 'certificateHistory.certificateNo': 1 } }
  );
  for await (const record of cursor) {
    const numbers = [
      record.certificateNo,
      ...(record.certificateLog || []).map((line) => line.certificateNo),
      ...(record.certificateHistory || []).map((old) => old.certificateNo),
    ];
    for (const number of numbers) {
      if (typeof number !== 'string' || !number.startsWith(prefix)) continue;
      const tail = number.slice(prefix.length);
      if (/^[0-9]+$/.test(tail)) highest = Math.max(highest, Number(tail));
    }
  }
  return highest;
}

// ---------- the certificate log ----------

const timeOf = (value) => (value === null || value === undefined ? null : new Date(value).getTime());

// Reads a record's log from the first line to the last and checks that every line fits the one before it:
// an edit starts from the values the last line left, a delete takes those values, an issue only follows a delete.
// A record from an older version may begin with an edit or a delete (no "issued" line): that is accepted.
// Returns what the log says the record holds now: null (no certificate), an object, or undefined (no lines).
function replayLog(log, label = 'log') {
  let now; // undefined = nothing known yet
  log.forEach((line, index) => {
    const where = `${label} line ${index + 1} (${line.action})`;
    assert.ok(['issued', 'edited', 'deleted'].includes(line.action), `${where}: unknown action`);
    assert.equal(typeof line.certificateNo, 'string', `${where}: no certificate number`);
    assert.ok(line.at instanceof Date, `${where}: no time`);
    assert.equal(typeof line.by, 'string', `${where}: nobody named`);
    const first = index === 0;

    if (line.action === 'issued') {
      assert.ok(now === null || (first && now === undefined), `${where}: issued while a certificate was active`);
      now = { certificateNo: line.certificateNo, closureDate: timeOf(line.after.closureDate), closureAmount: line.after.closureAmount };
      return;
    }
    if (now !== undefined) {
      assert.ok(now !== null, `${where}: nothing was active to change`);
      assert.equal(line.certificateNo, now.certificateNo, `${where}: another certificate number`);
      assert.equal(timeOf(line.before.closureDate), now.closureDate, `${where}: before.closureDate does not match the line before`);
      assert.equal(line.before.closureAmount, now.closureAmount, `${where}: before.closureAmount does not match the line before`);
    } else {
      assert.ok(first, `${where}: unknown start`);
    }
    now =
      line.action === 'edited'
        ? { certificateNo: line.certificateNo, closureDate: timeOf(line.after.closureDate), closureAmount: line.after.closureAmount }
        : null;
  });
  return now;
}

// The record must hold exactly what its log says it holds.
function assertRecordMatchesLog(record, expected, label = 'record') {
  if (expected === undefined) return;
  if (expected === null) {
    for (const field of REMOVED_BY_A_DELETE) assert.equal(record[field], undefined, `${label}: ${field} should be gone after a delete`);
    return;
  }
  assert.equal(record.certificateNo, expected.certificateNo, `${label}: certificateNo`);
  assert.equal(timeOf(record.closureDate), expected.closureDate, `${label}: closureDate`);
  assert.equal(record.closureAmount, expected.closureAmount, `${label}: closureAmount`);
}

// Records whose log was written by hand in a test, and must not be judged by the whole-run checks.
const handWrittenLogs = new Set();

// ---------- PDF ----------

const hasPdftotext = spawnSync('pdftotext', ['-v']).status !== null;

function pdfText(bytes, args = ['-layout']) {
  const result = spawnSync('pdftotext', [...args, '-', '-'], { input: bytes });
  return result.status === 0 ? result.stdout.toString('utf8') : null;
}
const flat = (text) => text.replace(/\s+/g, ' ').trim(); // pdftotext wraps long sentences: compare them on one line
const pageCount = (bytes) => (bytes.toString('latin1').match(/\/Type \/Page(?!s)/g) || []).length;

// Text checks need pdftotext. Without it the test is skipped, or fails when REQUIRE_PDFTOTEXT=1.
function skipWithoutPdftotext(t) {
  if (hasPdftotext) return false;
  if (process.env.REQUIRE_PDFTOTEXT === '1') assert.fail('pdftotext is required (REQUIRE_PDFTOTEXT=1) but is not installed');
  t.skip('pdftotext is not installed');
  return true;
}

// The certificate of a record, as text (the whole page, on one line).
async function certificateText(k, id) {
  const pdf = await pdfReply(k, id);
  assert.equal(pdf.status, 200);
  return flat(pdfText(pdf.bytes));
}

// Every file under receipts/, with its size and time, to prove that a step did not write or remove a PDF.
function receiptsSnapshot() {
  const found = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        found.set(path.relative(RECEIPTS_DIR, full), `${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(RECEIPTS_DIR);
  return found;
}

// ---------- reports, timing, no-leak checks ----------

async function reportRow(k, id) {
  const reply = await api('GET', `/api/report?type=${k.reportType}&start=2000-01-01&end=2100-01-01`);
  assert.equal(reply.status, 200, reply.text);
  const row = reply.json.find((entry) => entry._id === String(id));
  assert.ok(row, 'the record should be in the report');
  return row;
}

const together = (count, task) => Promise.all(Array.from({ length: count }, (_, index) => task(index)));

// Polls (every 20 ms, and gives up after 5 seconds) for something that happens just after a reply, such as the download
// log. It returns as soon as the check passes: the limit only matters when the test is failing, or the machine is very slow.
async function eventually(check, message, { timeoutMs = 5000, everyMs = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() - started > timeoutMs) assert.fail(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

// An open reply must carry no staff e-mail, no log and no legacy history.
const FORBIDDEN_IN_OPEN_REPLIES = ['certificateLog', 'certificateHistory', 'byId', '"before"', '"after"', 'loanFullyRepaid', 'cancelReason', 'cancelledBy'];
function assertNoStaffData(text, where) {
  for (const email of [STAFF_EMAIL, SECOND_EMAIL, THIRD_EMAIL]) {
    assert.ok(!text.includes(email), `${where} shows a staff e-mail`);
  }
  for (const word of FORBIDDEN_IN_OPEN_REPLIES) assert.ok(!text.includes(word), `${where} shows "${word}"`);
}

module.exports = {
  ROOT, RECEIPTS_DIR, JWT_SECRET, STAFF_EMAIL, STAFF_PASSWORD, SECOND_EMAIL, THIRD_EMAIL, UNKNOWN_ID, MALFORMED_ID,
  DEFAULT_ADDRESS, CERTIFICATE_FIELDS, LEGACY_NOTE, REMOVED_BY_A_DELETE, DELETE_REMOVES_THE_LEGACY_NOTE, FD, LOAN, KINDS, state, handWrittenLogs, hasPdftotext,
  start, stop, registerUser, tokenFor, api, preflight, unique, makeFD, makeLoan, issueBody, base, sequenceOf,
  viewReply, issueReply, editReply, removeReply, pdfReply, issue, edit, remove, makeIssued,
  rawCollection, collectionOf, objectId, rawRecord, logOf, plain, insertLegacy, insertLegacyCertificate, highestIn,
  replayLog, assertRecordMatchesLog, timeOf, pdfText, flat, pageCount, skipWithoutPdftotext, certificateText,
  receiptsSnapshot, reportRow, together, eventually, assertNoStaffData,
};
