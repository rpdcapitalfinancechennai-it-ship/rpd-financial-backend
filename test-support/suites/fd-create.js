'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');

const { FD, LOAN } = h;

// Decision D9: creating an FD takes ONLY the real FD form fields. Before, the whole request body was copied into the
// new record, so anyone could create an FD that already held a certificate and skip the sign-in.

// Every ordinary field of an FD, as the form sends it, and what the database must hold for it.
const FORM = {
  customerId: ['C-FORM-1', 'C-FORM-1'],
  name: ['Form Depositor', 'Form Depositor'],
  contact: ['9000000001', '9000000001'],
  date: ['2025-12-01', '2025-12-01T00:00:00.000Z'],
  accountNo: ['FD-FORM-1', 'FD-FORM-1'],
  receivedWithThanksFrom: ['Form Depositor', 'Form Depositor'],
  jointly: ['Second Holder', 'Second Holder'],
  under: ['Scheme A', 'Scheme A'],
  receivedDate: ['2025-12-02', '2025-12-02T00:00:00.000Z'],
  receivedAmount: ['100000', 100000],
  period: ['12 months', '12 months'],
  roiPerAnnum: ['12', 12],
  interestPayable: ['Monthly', 'Monthly'],
  paymentDueDate: ['2026-12-01', '2026-12-01T00:00:00.000Z'],
  monthlyInterest: ['1000', 1000],
  monthlyInterestDate: ['5th of every month', '5th of every month'],
  paymentDueAmount: ['112000', 112000],
  payableTo: ['Form Depositor', 'Form Depositor'],
  nomineeName: ['Nominee One', 'Nominee One'],
  nomineeAddress: ['Nominee Street, Chennai', 'Nominee Street, Chennai'],
  guardianName: ['Guardian One', 'Guardian One'],
  guardianAddress: ['Guardian Street, Chennai', 'Guardian Street, Chennai'],
  transactionId: [' TX-1 ', 'TX-1'], // the model trims it
  accountDetails: [' ACC-1 ', 'ACC-1'], // the model trims it
  address: ['Form Street, Chennai', 'Form Street, Chennai'],
};

// What the server sets itself, and what holds the certificate: none of it may come from a request.
const SERVER_OWN_FIELDS = [
  '_id', '__v', 'type', 'receiptNo', 'downloads', 'createdAt', 'updatedAt',
  'certificateNo', 'closureDate', 'closureAmount', 'certificateIssuedAt', 'certificateReissuedFrom', 'certificateLog', 'certificateHistory',
];

const forgedFields = (k) => ({
  certificateNo: `${k.prefix}90001`,
  closureDate: '2026-12-01',
  closureAmount: 123456,
  certificateIssuedAt: '2026-12-01T00:00:00.000Z',
  certificateReissuedFrom: `${k.prefix}90000`,
  certificateLog: [{ action: 'issued', by: 'forged@example.com', certificateNo: `${k.prefix}90001` }],
  certificateHistory: [{ certificateNo: `${k.prefix}90002`, cancelledAt: '2026-12-01', cancelReason: 'forged' }],
  receiptNo: 'RPD/FORGED/9999',
  downloads: [{ at: '2020-01-01', filePath: '/etc/passwd' }],
  type: 'CHIT',
  _id: '64b64b64b64b64b64b64b777',
  createdAt: '2020-01-01T00:00:00.000Z',
  __v: 7,
});

const CERTIFICATE_KEYS = ['certificateNo', 'closureDate', 'closureAmount', 'certificateIssuedAt', 'certificateReissuedFrom', 'certificateLog'];

module.exports = function fdCreateSuite() {
  describe('creating an FD or a Loan cannot create a certificate', () => {
    it('an FD created with certificate fields in the body has no certificate, and the number scan is not moved', async () => {
      const before = await h.highestIn(FD);
      const created = await h.api('POST', '/api/fd', {
        body: {
          customerId: h.unique('C'), name: 'Forging Depositor', date: '2025-12-01', accountNo: h.unique('FD'), receivedWithThanksFrom: 'Forging Depositor',
          receivedDate: '2025-12-01', receivedAmount: '100000', period: '12 months', roiPerAnnum: '12', interestPayable: 'Maturity',
          paymentDueDate: '2026-12-01', paymentDueAmount: '112000', payableTo: 'Forging Depositor',
          ...forgedFields(FD),
        },
      });
      assert.equal(created.status, 201, created.text);
      const record = created.json;
      for (const key of CERTIFICATE_KEYS) assert.equal(key in record, false, `the new FD has no ${key}`);
      assert.equal(record.type, 'FD');
      assert.match(record.receiptNo, /^RPD\/FD\/\d+$/, 'the receipt number is made by the server');
      assert.notEqual(record._id, '64b64b64b64b64b64b64b777');
      assert.deepEqual(record.downloads, []);
      assert.equal((record.certificateHistory || []).length, 0, 'the forged history entry was not copied');

      const raw = await h.rawRecord(FD, record._id);
      for (const key of CERTIFICATE_KEYS) assert.equal(raw[key], undefined, `the saved FD has no ${key}`);
      assert.equal(await h.highestIn(FD), before, 'a forged number did not raise the next number');

      const view = (await h.viewReply(FD, record._id)).json;
      assert.equal(view.certificateNo, null);
      assert.equal(view.current, null);
      assert.equal((await h.pdfReply(FD, record._id)).status, 400, 'there is no certificate to download');
      assert.equal('certificateNo' in (await h.reportRow(FD, record._id)), false, 'the report offers no certificate');

      const issued = await h.issue(FD, record._id);
      assert.equal(issued.certificateNo, `${FD.prefix}${before + 1}`, 'only a signed-in issue can make a certificate');
    });

    it('a Loan created with certificate fields in the body has no certificate either', async () => {
      const before = await h.highestIn(LOAN);
      const created = await h.api('POST', '/api/loan', {
        body: {
          customerId: h.unique('C'), loanNo: h.unique('LN'), name: 'Forging Borrower', contact: '9000000000', loanOpenDate: '2025-12-01',
          loanClosingDate: '2026-12-01', loanAmount: '100000', rateOfInterest: '12', interestPerMonth: '1000', modeOfTransfer: 'CASH',
          paymentMethod: 'MI', collateralReceived: 'NO',
          ...forgedFields(LOAN),
        },
      });
      assert.equal(created.status, 201, created.text);
      const raw = await h.rawRecord(LOAN, created.json._id);
      for (const key of CERTIFICATE_KEYS) assert.equal(raw[key], undefined, `the saved loan has no ${key}`);
      assert.equal(raw.type, 'LOAN');
      assert.match(raw.receiptNo, /^RPD\/L\/\d+$/);
      assert.equal(await h.highestIn(LOAN), before);
      assert.equal((await h.viewReply(LOAN, created.json._id)).json.certificateNo, null);
    });

    it('every real FD form field is still saved: no legitimate field is dropped', async () => {
      const body = Object.fromEntries(Object.entries(FORM).map(([field, [sent]]) => [field, sent]));
      const created = await h.api('POST', '/api/fd', { body });
      assert.equal(created.status, 201, created.text);
      const raw = await h.rawRecord(FD, created.json._id);
      for (const [field, [, expected]] of Object.entries(FORM)) {
        const saved = h.plain(raw[field]);
        assert.deepEqual(saved, expected, `the field "${field}" must be saved`);
      }
    });

    it('the list of form fields is complete: every ordinary field of the FD model is in the form table above', () => {
      const FDModel = require('../../models/FD');
      const ordinary = Object.keys(FDModel.schema.paths).filter((path) => !SERVER_OWN_FIELDS.includes(path)).sort();
      assert.deepEqual(
        Object.keys(FORM).sort(),
        ordinary,
        'a field was added to (or removed from) the FD model: add it to routes/fd.js (FD_FORM_FIELDS) and to this table'
      );
    });

    it('the fields the web form sends today are all in the table (the form also sends empty text for blank fields)', async () => {
      // As the web form posts it: every box is sent, a blank one as "".
      const webForm = {
        customerId: h.unique('C'), name: 'Web Depositor', date: '2025-12-01', accountNo: h.unique('FD'),
        receivedWithThanksFrom: 'Web Depositor', jointly: '', under: '', receivedDate: '2025-12-01', receivedAmount: '100000',
        period: '12 months', roiPerAnnum: '12', interestPayable: 'Maturity', paymentDueDate: '2026-12-01', paymentDueAmount: '112000',
        payableTo: 'Web Depositor', nomineeName: '', nomineeAddress: '', transactionId: '', accountDetails: '', monthlyInterest: '', monthlyInterestDate: '',
      };
      for (const field of Object.keys(webForm)) assert.ok(field in FORM, `the web form field "${field}" is a known FD field`);
      const created = await h.api('POST', '/api/fd', { body: webForm });
      assert.equal(created.status, 201, created.text);
    });

    it('a missing required field is still refused with 400', async () => {
      for (const missing of ['customerId', 'name', 'date', 'accountNo']) {
        const body = { customerId: h.unique('C'), name: 'Incomplete', date: '2025-12-01', accountNo: h.unique('FD') };
        delete body[missing];
        const reply = await h.api('POST', '/api/fd', { body });
        assert.equal(reply.status, 400, `without ${missing}: ${reply.text}`);
      }
    });
  });
};
