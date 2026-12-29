'use strict';

const assert = require('node:assert/strict');

// Wrong closure dates and amounts. Issue and edit use ONE check in the server (utils/noDueCertificateRules.js),
// so they share ONE table here: a certificate form and an edit form must refuse exactly the same things.
// Every test record has the deposit (or loan) date 2025-12-01.
// A value of undefined means the field is left out of the request.
const CLOSURE_CASES = [
  [{ closureDate: undefined }, 'closureDate'],
  [{ closureDate: '' }, 'closureDate'],
  [{ closureDate: '01/12/2026' }, 'closureDate'],
  [{ closureDate: '2026-02-30' }, 'closureDate'], // there is no 30 February
  [{ closureDate: '2026-13-01' }, 'closureDate'],
  [{ closureDate: '2025-11-30' }, 'closureDate'], // the day before the deposit date
  [{ closureAmount: undefined }, 'closureAmount'],
  [{ closureAmount: '' }, 'closureAmount'],
  [{ closureAmount: '0' }, 'closureAmount'],
  [{ closureAmount: '0.00' }, 'closureAmount'],
  [{ closureAmount: 0 }, 'closureAmount'],
  [{ closureAmount: null }, 'closureAmount'],
  [{ closureAmount: '-5' }, 'closureAmount'],
  [{ closureAmount: 'abc' }, 'closureAmount'],
  [{ closureAmount: '1e5' }, 'closureAmount'],
  [{ closureAmount: '1.234' }, 'closureAmount'], // three decimals
  [{ closureAmount: '12,000' }, 'closureAmount'],
  [{ closureAmount: '999999999999' }, 'closureAmount'], // above the limit of 100000000000
  [{ closureAmount: '100000000000.01' }, 'closureAmount'], // one paisa above the limit
];

// Values that must be accepted, with what the certificate must hold afterwards.
const CLOSURE_OK = [
  [{ closureDate: '2025-12-01' }, 'the same day as the deposit date', { closureDate: '2025-12-01T00:00:00.000Z' }],
  [{ closureAmount: '0.01' }, 'the smallest amount', { closureAmount: 0.01 }],
  [{ closureAmount: '100000000000' }, 'the largest amount', { closureAmount: 100000000000 }],
  [{ closureAmount: 112000.5 }, 'an amount with paise, sent as a JSON number', { closureAmount: 112000.5 }],
  [{ closureAmount: '5000.00' }, 'two zero decimals', { closureAmount: 5000 }],
];

// A refused request: 400, a message for the field, and the general error text.
function assertFieldError(reply, field, label) {
  assert.equal(reply.status, 400, `${label}: ${reply.text}`);
  assert.ok(reply.json && reply.json.fields && reply.json.fields[field], `${label}: no message for ${field}: ${reply.text}`);
  assert.equal(typeof reply.json.error, 'string', `${label}: no error text`);
}

module.exports = { CLOSURE_CASES, CLOSURE_OK, assertFieldError };
