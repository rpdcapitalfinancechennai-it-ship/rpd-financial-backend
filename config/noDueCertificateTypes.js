const FD = require('../models/FD');
const Loan = require('../models/loan');
const { buildFDNoDueCertNo, buildLoanNoDueCertNo, FD_NO_DUE_PREFIX, LOAN_NO_DUE_PREFIX } = require('../utils/numberRules');
const { formatDay, formatAmount } = require('../utils/certificateFormat');

// Everything that differs between an FD certificate and a Loan certificate, in ONE place.
// The service, the routes, the PDF and (through `labels`) the staff screen all read from here,
// so a new wording or a third record type is a change in this file only.
//
//   Model / depositDateField   where the record lives, and which date the closure may not precede
//   numberPrefix / buildCertificateNo   the certificate number format
//   recordNumber(record)       the number staff know the record by (FD no / loan no)
//   recordExtras(record)       more facts about the record that the screen needs (a loan: its amount)
//   issueConfirmation          a yes the signed-in person must give before a certificate is issued, as
//                              { field, message } (a loan: "fully repaid"); null when there is none.
//                              It is a CONFIRMATION by the person: the app holds no loan balance to check.
//   labels                     words shown on the screen and in error messages
//   pdf                        words and table rows printed on the certificate

const FD_CERTIFICATE = {
  kind: 'FD',
  Model: FD,
  notFoundMessage: 'fd not found',
  numberPrefix: FD_NO_DUE_PREFIX,
  buildCertificateNo: buildFDNoDueCertNo,
  depositDateField: 'date',
  recordNumber: (record) => record.accountNo,
  recordExtras: () => ({}),
  issueConfirmation: null,
  labels: {
    title: 'FD No Due Certificate',
    recordNumber: 'FD No',
    date: 'Closure Date',
    dateNoun: 'closure date',
    startNoun: 'deposit date',
    amount: 'Closure / Maturity Amount (₹)',
    amountNoun: 'closure amount',
    address: 'Depositor Address',
  },
  pdf: {
    title: 'FIXED DEPOSIT – NO DUE CERTIFICATE',
    numberLabel: 'FD Account No :',
    certify: (r) =>
      `This is to certify that Mr./Mrs./Ms. ${r.name || ''}, residing at: ${r.address || '-'}, has maintained a Fixed Deposit with RPD CAPITAL FINANCE under the following details:`,
    rows: (r) => [
      ['FD Receipt Number', r.receiptNo || ''],
      ['Deposit Date', formatDay(r.date)],
      ['Maturity Amount', formatAmount(r.closureAmount)],
      ['Maturity Date', formatDay(r.paymentDueDate)],
    ],
    declaration:
      'We hereby confirm that the above-mentioned Fixed Deposit has been matured and closed. There are no outstanding payments or dues payable by RPD CAPITAL FINANCE to the depositor. This certificate is issued upon completion of the FD settlement.',
  },
};

const LOAN_CERTIFICATE = {
  kind: 'LOAN',
  Model: Loan,
  notFoundMessage: 'Loan not found',
  numberPrefix: LOAN_NO_DUE_PREFIX,
  buildCertificateNo: buildLoanNoDueCertNo,
  depositDateField: 'loanOpenDate',
  recordNumber: (record) => record.loanNo,
  recordExtras: (record) => ({ loanAmount: record.loanAmount }),
  issueConfirmation: {
    field: 'loanFullyRepaid',
    message: 'Please tick the box to confirm the loan is fully repaid and the balance is zero.',
  },
  labels: {
    title: 'Loan No Due Certificate',
    recordNumber: 'Loan No',
    date: 'Settlement Date',
    dateNoun: 'settlement date',
    startNoun: 'loan date',
    amount: 'Total Amount Paid (₹)',
    amountNoun: 'total amount paid',
    address: 'Customer Address',
    confirmRepaid: 'I confirm this loan is fully repaid and the balance is zero',
  },
  pdf: {
    title: 'LOAN NO DUE CERTIFICATE',
    numberLabel: 'Loan Account No :',
    certify: (r) =>
      `This is to certify that Mr./Mrs./Ms. ${r.name || ''}, residing at: ${r.address || '-'}, has availed a loan from RPD CAPITAL FINANCE under the following details:`,
    rows: (r) => [
      ['Loan Receipt Number', r.receiptNo || ''],
      ['Loan Date', formatDay(r.loanOpenDate)],
      ['Loan Amount', formatAmount(r.loanAmount)],
      ['Total Amount Paid', formatAmount(r.closureAmount)],
    ],
    declaration:
      'We hereby confirm that the above-mentioned customer has fully repaid the loan amount along with all applicable interest and other agreed charges. There are no outstanding dues payable by the customer to RPD CAPITAL FINANCE. This certificate is issued upon full and final settlement of the loan.',
  },
};

// `numberValue` for the PDF is the same number as `recordNumber`: defined once, shared here.
for (const type of [FD_CERTIFICATE, LOAN_CERTIFICATE]) {
  type.pdf.numberValue = type.recordNumber;
}

module.exports = { FD_CERTIFICATE, LOAN_CERTIFICATE };
