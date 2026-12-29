// numberRules.js

// Every number starts at 1001: sequence 1 is written as SEQUENCE_BASE + 1.
// This is the only place that knows the base.
const SEQUENCE_BASE = 1000;

// The No Due Certificate number prefixes: the one source of truth. config/noDueCertificateTypes.js's
// `numberPrefix` reads these same constants, instead of writing the strings out a second time.
const FD_NO_DUE_PREFIX = 'RPD/FD/NDC/';
const LOAN_NO_DUE_PREFIX = 'RPD/L/NDC/';

// 🔹 Global sequence helper (starts from 1)
function nextSequence(lastSeq) {
  return lastSeq + 1;
}

// 🔹 The reverse of the builders below: the highest number issued -> the sequence it was built from
function sequenceFromNumber(number) {
  return Math.max(number - SEQUENCE_BASE, 0);
}

// 🔹 FD receipt number builder (global sequence)
function buildFDReceipt(seq) {
  return `RPD/FD/${SEQUENCE_BASE + seq}`;
}

// 🔹 FD No Due Certificate number builder (global sequence)
function buildFDNoDueCertNo(seq) {
  return `${FD_NO_DUE_PREFIX}${SEQUENCE_BASE + seq}`;
}

// 🔹 Loan No Due Certificate number builder (global sequence)
function buildLoanNoDueCertNo(seq) {
  return `${LOAN_NO_DUE_PREFIX}${SEQUENCE_BASE + seq}`;
}

module.exports = {
  nextSequence,
  sequenceFromNumber,
  buildFDReceipt,
  buildFDNoDueCertNo,
  buildLoanNoDueCertNo,
  FD_NO_DUE_PREFIX,
  LOAN_NO_DUE_PREFIX,
};
