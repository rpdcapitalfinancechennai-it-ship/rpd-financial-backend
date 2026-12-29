// Tests for the No Due Certificate (FD and Loan): issue, edit, delete, the log, numbering, sign-in, the PDF.
// Run with:  npm test
//
// This is the ONE test file: it starts one server and one scratch database, and registers every suite.
// The helpers and the suites live in test-support/ (outside test/, because `node --test test/` would run every
// .js file under test/ as a test file of its own, with its own server):
//
//   test-support/harness.js       start-up, HTTP calls, database and PDF helpers
//   test-support/cases.js         the wrong dates and amounts that issue and edit must both refuse
//   test-support/golden/*.txt     the text of today's FD and Loan certificates (made before the simplification)
//   test-support/suites/*.js      the tests, one file per theme
//
// Needs a MongoDB (default mongodb://127.0.0.1:27017, or TEST_MONGO_URI with host and port only).
// It uses its own scratch database and removes it afterwards. The whole test-support/ folder is part of the tests:
// it must be committed together with this file.
// PDF text checks use `pdftotext` (poppler); without it they are skipped, unless REQUIRE_PDFTOTEXT=1 is set.
// The "database-writes" suite uses MongoDB's profiler on the scratch database; if that cannot be switched on, it is
// skipped, unless REQUIRE_PROFILER=1 is set.
// To run only some suites while working:  NODUE_SUITES=edit,delete npm test
// (the suites do not depend on each other and each runs alone; only "final-checks" judges what the others left
//  behind, so run it together with some of them)

const { describe, before, after } = require('node:test');
const h = require('../test-support/harness');

// The order matters: "numbering" checks exact numbers and needs a database where nothing has been issued yet.
const SUITES = [
  'numbering',
  'issue',
  'loan-confirmation',
  'sign-in',
  'public-reads',
  'edit',
  'delete',
  'never-reuse',
  'service-races', // a lost race, forced on purpose (calls the service in this process)
  'database-writes', // what really reaches the database, seen through the profiler
  'log',
  'legacy',
  'fd-create',
  'pdf',
  'report',
  'receipts-and-model',
  'final-checks', // last: it judges everything the other suites left in the database
];

const only = (process.env.NODUE_SUITES || '').split(',').map((name) => name.trim()).filter(Boolean);
h.state.partialRun = only.length > 0; // final-checks asks for less to judge when only some suites ran

describe('No Due Certificate', () => {
  before(async () => {
    await h.start();
    h.state.receiptsAtStart = h.receiptsSnapshot();
  });

  after(async () => {
    await h.stop();
  });

  for (const name of SUITES) {
    if (!only.length || only.includes(name)) require(`../test-support/suites/${name}`)();
  }
});
