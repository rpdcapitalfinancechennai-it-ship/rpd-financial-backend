'use strict';

// The records behind the "layout is today's" tests (test-support/suites/pdf.js).
//
// The files in test-support/golden/ hold the text of these certificates as drawn by the certificate renderer of
// commit 064e298, BEFORE the simplification, with every line squashed (runs of spaces become one space, empty
// lines are dropped, a page break is the line "--- page break ---"). The user decided that the FD and Loan wording,
// table labels and layout must not change, so a certificate drawn today must give exactly the same text.
//
// Whole amounts only: the simplification prints paise (Rs. 1,234.50), which the old renderer did not.
// The certificate numbers are not numbers on purpose ("GOLDEN"): the number scan ignores them, so these records
// never change what number comes next.

const day = (text) => new Date(`${text}T00:00:00.000Z`);

const LONG_ADDRESS = Array.from({ length: 160 }, (_, index) => `Lane ${index + 1}`).join(', '); // far above the 250 characters the form allows

// What the renderer is given for each golden certificate (a record as the database holds it).
const GOLDEN = {
  fd: {
    name: 'Golden Depositor',
    address: '12 Golden Street, Anna Nagar, Chennai 600040',
    accountNo: 'FD-GOLDEN-1',
    receiptNo: 'RPD/FD/GOLDEN-1',
    date: day('2025-12-01'),
    paymentDueDate: day('2026-12-01'),
    certificateNo: 'RPD/FD/NDC/GOLDEN-1',
    closureDate: day('2026-12-05'),
    closureAmount: 112000,
  },
  loan: {
    name: 'Golden Borrower',
    address: '7 Golden Road, T Nagar, Chennai 600017',
    loanNo: 'LN-GOLDEN-1',
    receiptNo: 'RPD/L/GOLDEN-1',
    loanOpenDate: day('2025-12-01'),
    loanAmount: 100000,
    certificateNo: 'RPD/L/NDC/GOLDEN-1',
    closureDate: day('2026-12-05'),
    closureAmount: 101000,
  },
  // A record whose address is too long for page 1: the declaration moves to page 2 (the measured page break).
  fdLongAddress: {
    name: 'Golden Depositor',
    address: LONG_ADDRESS,
    accountNo: 'FD-GOLDEN-2',
    receiptNo: 'RPD/FD/GOLDEN-2',
    date: day('2025-12-01'),
    paymentDueDate: day('2026-12-01'),
    certificateNo: 'RPD/FD/NDC/GOLDEN-2',
    closureDate: day('2026-12-05'),
    closureAmount: 112000,
  },
};

// Text of a PDF in the form the golden files use.
const squash = (text) =>
  text
    .split('\f')
    .map((page) =>
      page
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
    )
    .filter((page, index, pages) => page || index < pages.length - 1) // pdftotext ends with a form feed: no empty last page
    .join('\n--- page break ---\n');

module.exports = { GOLDEN, squash };
