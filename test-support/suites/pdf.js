'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../harness');
const { GOLDEN, squash } = require('../golden-records');

const { KINDS, FD, LOAN } = h;

const GOLDEN_DIR = path.join(__dirname, '..', 'golden');

// The wording of the FD and Loan certificates as it is TODAY (commit 064e298, before the simplification).
// The user decided that none of it changes, so it is written out here in full, on purpose, and not read from the code.
const WORDING = {
  fd: {
    title: 'FIXED DEPOSIT – NO DUE CERTIFICATE',
    numberLabel: 'FD Account No :',
    certify: (name, address) =>
      `This is to certify that Mr./Mrs./Ms. ${name}, residing at: ${address}, has maintained a Fixed Deposit with RPD CAPITAL FINANCE under the following details:`,
    labels: ['FD Receipt Number', 'Deposit Date', 'Maturity Amount', 'Maturity Date'],
    declaration:
      'We hereby confirm that the above-mentioned Fixed Deposit has been matured and closed. There are no outstanding payments or dues payable by RPD CAPITAL FINANCE to the depositor. This certificate is issued upon completion of the FD settlement.',
  },
  loan: {
    title: 'LOAN NO DUE CERTIFICATE',
    numberLabel: 'Loan Account No :',
    certify: (name, address) =>
      `This is to certify that Mr./Mrs./Ms. ${name}, residing at: ${address}, has availed a loan from RPD CAPITAL FINANCE under the following details:`,
    labels: ['Loan Receipt Number', 'Loan Date', 'Loan Amount', 'Total Amount Paid'],
    declaration:
      'We hereby confirm that the above-mentioned customer has fully repaid the loan amount along with all applicable interest and other agreed charges. There are no outstanding dues payable by the customer to RPD CAPITAL FINANCE. This certificate is issued upon full and final settlement of the loan.',
  },
};

// The row of the table that holds the closure amount, and the text that follows it (to tell where the amount ends).
const AMOUNT_ROW = { fd: ['Maturity Amount', 'Maturity Date'], loan: ['Total Amount Paid', 'NO DUE DECLARATION'] };

module.exports = function pdfSuite() {
  describe('the certificate PDF', () => {
    for (const k of KINDS) {
      describe(k.name, () => {
        it('is sent with its own number as the file name, drawn fresh (no-store), on one page', async () => {
          const { id, number } = await h.makeIssued(k);
          const pdf = await h.pdfReply(k, id);
          assert.equal(pdf.status, 200);
          assert.equal(pdf.headers.get('content-type'), 'application/pdf');
          assert.equal(pdf.headers.get('content-disposition'), `attachment; filename="${number.replace(/\//g, '-')}.pdf"`);
          assert.equal(pdf.headers.get('cache-control'), 'no-store');
          assert.equal(h.pageCount(pdf.bytes), 1);
          assert.equal(pdf.bytes.subarray(0, 5).toString('latin1'), '%PDF-');
        });

        it('shows its own number, the receipt number, the record number and the values', async (t) => {
          if (h.skipWithoutPdftotext(t)) return;
          const { record, id, number } = await h.makeIssued(k);
          const text = await h.certificateText(k, id);
          const wording = WORDING[k.kind];
          assert.ok(text.includes(`Certificate No : ${number}`));
          assert.ok(text.includes(`${wording.numberLabel} ${record[k.numberField]}`));
          assert.ok(text.includes(`${wording.labels[0]} ${record.receiptNo}`));
          assert.match(text, /Date : 1\/12\/2026/);
          assert.match(text, /Rs\. 1,12,000/);
          assert.doesNotMatch(text, /CANCELLED|replaces No\./);
        });

        it('says exactly today\'s words: title, sentences, table labels and declaration did not change', async (t) => {
          if (h.skipWithoutPdftotext(t)) return;
          const { record, id } = await h.makeIssued(k);
          const text = await h.certificateText(k, id);
          const wording = WORDING[k.kind];
          assert.ok(text.includes(wording.title), 'title');
          assert.ok(text.includes(wording.numberLabel), 'the label of the record number');
          assert.ok(text.includes(wording.certify(record.name, h.DEFAULT_ADDRESS)), 'the opening sentence');
          assert.ok(text.includes(`NO DUE DECLARATION ${wording.declaration}`), 'the declaration, under its heading');
          assert.ok(text.includes('Certificate No :'));
          assert.ok(text.includes('Authorised for RPD : Customer Signature :'));
          // the table: the four labels, in this order, each followed by its value
          const table = k === FD
            ? `${wording.labels[0]} ${record.receiptNo} ${wording.labels[1]} 1/12/2025 ${wording.labels[2]} Rs. 1,12,000 ${wording.labels[3]} 1/12/2026`
            : `${wording.labels[0]} ${record.receiptNo} ${wording.labels[1]} 1/12/2025 ${wording.labels[2]} Rs. 1,00,000 ${wording.labels[3]} Rs. 1,12,000`;
          assert.ok(text.includes(table), `the table: ${table}`);
        });

        it('answers 400 when there is no certificate (never issued, or deleted), and 404 for an unknown or malformed id', async () => {
          const record = await k.make();
          const never = await h.pdfReply(k, record._id);
          assert.equal(never.status, 400);
          assert.equal(typeof JSON.parse(never.bytes.toString()).error, 'string');

          const { id, number } = await h.makeIssued(k);
          assert.equal((await h.pdfReply(k, id)).status, 200);
          await h.remove(k, id, number);
          assert.equal((await h.pdfReply(k, id)).status, 400, 'after a delete');

          for (const bad of [h.UNKNOWN_ID, h.MALFORMED_ID]) assert.equal((await h.pdfReply(k, bad)).status, 404, bad);
        });

        it('writes no file under receipts/: not on a download, not after an edit, not after a delete and a new issue', async () => {
          const before = h.receiptsSnapshot();
          const { id, number } = await h.makeIssued(k);
          assert.equal((await h.pdfReply(k, id)).status, 200);
          await h.edit(k, id, number, {});
          assert.equal((await h.pdfReply(k, id)).status, 200);
          await h.remove(k, id, number);
          const again = await h.issue(k, id);
          assert.equal((await h.pdfReply(k, id)).status, 200);
          assert.notEqual(again.certificateNo, number);
          assert.deepEqual(h.receiptsSnapshot(), before, 'receipts/ is exactly as it was: no file added, changed or removed');
        });

        it('prints paise with both decimals (Rs. 1,234.50) and leaves whole amounts as they are (Rs. 1,12,000)', async (t) => {
          if (h.skipWithoutPdftotext(t)) return;
          const cases = [
            ['1234.5', 'Rs. 1,234.50'],
            ['1234.56', 'Rs. 1,234.56'],
            ['0.5', 'Rs. 0.50'],
            ['99.9', 'Rs. 99.90'],
            ['112000.05', 'Rs. 1,12,000.05'],
            ['1234567.1', 'Rs. 12,34,567.10'],
            ['112000', 'Rs. 1,12,000'],
            ['5000.00', 'Rs. 5,000'],
            ['100000000000', 'Rs. 1,00,00,00,00,000'],
          ];
          const [rowLabel, nextText] = AMOUNT_ROW[k.kind];
          for (const [typed, printed] of cases) {
            const { id } = await h.makeIssued(k, { closureAmount: typed });
            const text = await h.certificateText(k, id);
            assert.ok(text.includes(`${rowLabel} ${printed} ${nextText}`), `${typed} prints as "${printed}": ${text.slice(text.indexOf(rowLabel), text.indexOf(rowLabel) + 60)}`);
          }
        });

        if (k === LOAN) {
          it('the loan amount row prints paise too (Rs. 1,00,000.50), next to the amount paid', async (t) => {
            if (h.skipWithoutPdftotext(t)) return;
            const { id } = await h.makeIssued(LOAN, { closureAmount: '100500.75' }, { loanAmount: '100000.5' });
            const text = await h.certificateText(LOAN, id);
            assert.ok(text.includes('Loan Amount Rs. 1,00,000.50 Total Amount Paid Rs. 1,00,500.75'), text.slice(text.indexOf('Loan Amount'), text.indexOf('Loan Amount') + 80));
          });
        }

        it('the longest allowed address (250 characters) still fits on one page, also after an edit', async () => {
          const address = Array.from({ length: 40 }, (_, i) => `Street ${i + 1},`).join(' ').slice(0, 250);
          assert.equal(address.length, 250);
          const { id, number } = await h.makeIssued(k, { address }, { name: 'Long Name Depositor' });
          assert.equal(h.pageCount((await h.pdfReply(k, id)).bytes), 1, 'when issued');
          await h.edit(k, id, number, { closureAmount: '123456789.45' });
          assert.equal(h.pageCount((await h.pdfReply(k, id)).bytes), 1, 'after an edit');
        });

        it('logs each download with its time only: no file path, and the report shows it', async () => {
          const { id } = await h.makeIssued(k);
          const before = (await h.rawRecord(k, id)).downloads.length;
          const t0 = Date.now();
          assert.equal((await h.pdfReply(k, id)).status, 200);
          const raw = await h.eventually(async () => {
            const current = await h.rawRecord(k, id);
            return current.downloads.length === before + 1 ? current : null;
          }, 'the download to be logged');
          const entry = raw.downloads.at(-1);
          assert.ok(entry.at instanceof Date);
          assert.ok(entry.at.getTime() >= t0 && entry.at.getTime() <= Date.now());
          assert.equal('filePath' in entry, false, 'no file is kept, so there is no path');
          const row = await h.reportRow(k, id);
          assert.equal(row.downloads.length, before + 1);
          assert.equal('filePath' in row.downloads.at(-1), false);
        });
      });
    }

    it('two certificates for the same FD number can be told apart on paper', async (t) => {
      if (h.skipWithoutPdftotext(t)) return;
      const same = h.unique('SAME-FD');
      const a = await FD.make({ accountNo: same });
      const b = await FD.make({ accountNo: same });
      const na = await h.issue(FD, a._id);
      const nb = await h.issue(FD, b._id);
      const ta = await h.certificateText(FD, a._id);
      const tb = await h.certificateText(FD, b._id);
      assert.notEqual(ta, tb);
      assert.ok(ta.includes(na.certificateNo) && !ta.includes(nb.certificateNo));
      assert.ok(tb.includes(nb.certificateNo) && !tb.includes(na.certificateNo));
    });

    describe('the layout is exactly the one before the simplification (golden text)', () => {
      // test-support/golden/*.txt were made from test-support/golden-records.js by the certificate renderer of
      // commit 064e298. Text, labels, order of lines and the page break all have to match, line by line.
      const goldens = [
        ['fd-one-page', FD, GOLDEN.fd, 1],
        ['loan-one-page', LOAN, GOLDEN.loan, 1],
        ['fd-two-pages', FD, GOLDEN.fdLongAddress, 2], // an address that is too long: the declaration moves to page 2
      ];
      for (const [file, k, record, pages] of goldens) {
        it(`${file}: the certificate has the same ${pages} page${pages > 1 ? 's' : ''} and the same lines`, async (t) => {
          if (h.skipWithoutPdftotext(t)) return;
          const id = await h.insertLegacy(k, record);
          const pdf = await h.pdfReply(k, id);
          assert.equal(pdf.status, 200);
          assert.equal(h.pageCount(pdf.bytes), pages, 'number of pages');
          const expected = fs.readFileSync(path.join(GOLDEN_DIR, `${file}.txt`), 'utf8');
          assert.equal(`${squash(h.pdfText(pdf.bytes))}\n`, expected);
        });
      }
    });
  });
};
