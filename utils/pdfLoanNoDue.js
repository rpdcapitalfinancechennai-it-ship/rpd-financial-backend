const PDFDocument = require('pdfkit');
const path = require('path');
const fs = require('fs');

function formatDate(d) {
  return d ? new Date(d).toLocaleDateString('en-IN') : '';
}

function formatAmount(amount) {
  if (!amount) return '';
  return `Rs. ${Number(amount).toLocaleString('en-IN')}`;
}

// ✅ Custom Header (same house style as the other receipts)
function drawHeader(doc) {
  const logoPath = path.join(__dirname, '../assets/logo.png');
  try { doc.image(logoPath, 40, 30, { width: 100 }); } catch (_) {}

  const headerTop = 40;

  doc.fontSize(20).font('Times-Bold')
     .text('RPD CAPITAL FINANCE', 0, headerTop, { align: 'center' });

  doc.fontSize(11).font('Times-Bold')
     .text('Reg No – 54/2025', 0, headerTop, { align: 'right' });

  doc.fontSize(12).font('Times-Bold')
     .text('Financing your Future', 0, headerTop + 20, { align: 'center' });

  doc.fontSize(12).font('Times-Roman')
     .text('Plot No.328LA, S Kolathur Main Road', 0, headerTop + 40, { align: 'center' })
     .text('Viduthalai Nagar, Kovilambakkam', { align: 'center' })
     .text('Chennai-600129', { align: 'center' })
     .text('Phone: +91 96633 16054', { align: 'center' });

  doc.moveDown(2);
  doc.fontSize(14).font('Times-Bold')
     .text('LOAN NO DUE CERTIFICATE', { align: 'center', underline: true })
     .moveDown(1);
}

function drawFooter(doc, footerTop) {
  const margin = 60;
  const stampWidth = 130;
  if (footerTop === undefined) footerTop = doc.page.height - 170;

  const stampPath = path.join(__dirname, '../assets/stamp.png');

  try { doc.image(stampPath, margin, footerTop, { width: stampWidth }); } catch (_) {}

  const textY = footerTop + 70;

  doc.fontSize(11).font('Times-Bold')
     .text('RPD – For Safe, Steady, Stable Growths', margin, textY, {
       width: stampWidth + 50,
       align: 'left'
     });
}

function loanNoDueCertificatePdf(res, data) {
  const doc = new PDFDocument({ margin: 40, size: 'A4' });

  const pdfDir = path.join(__dirname, '../receipts/loan');
  if (!fs.existsSync(pdfDir)) fs.mkdirSync(pdfDir, { recursive: true });

  const safeCertNo = (data.certificateNo || data.receiptNo).replace(/\//g, '-');
  const filePath = path.join(pdfDir, `${safeCertNo}.pdf`);

  const writeStream = fs.createWriteStream(filePath);
  doc.pipe(writeStream);

  if (res) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeCertNo}.pdf"`);
    doc.pipe(res);
  }

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;

  doc.on("pageAdded", () => {
    doc.rect(20, 20, doc.page.width - 40, doc.page.height - 40).stroke();
    drawHeader(doc);
    drawFooter(doc);
  });

  doc.rect(20, 20, pageWidth - 40, pageHeight - 75).stroke();

  drawHeader(doc);

  const leftX = 40;
  const rightX = 385;
  const dateX = 405;
  const padding = 6;

  // Loan Account No / Date row — value placed right after the label's
  // actual measured width, so the gap stays minimal regardless of font.
  let y = doc.y;
  doc.font("Times-Roman").fontSize(12);
  const loanNoLabel = "Loan Account No :";
  const loanNoLabelWidth = doc.widthOfString(loanNoLabel);
  doc.text(loanNoLabel, leftX, y);
  doc.font("Times-Bold").fontSize(11)
     .text(data.loanNo || '', leftX + loanNoLabelWidth + padding, y);

  doc.font("Times-Roman").fontSize(12);
  const dateLabel = "Date :";
  const dateLabelWidth = doc.widthOfString(dateLabel);
  doc.text(dateLabel, dateX, y);
  doc.font("Times-Bold").fontSize(11)
     .text(formatDate(data.closureDate || new Date()), dateX + dateLabelWidth + padding, y);

  y += 35;

  // Certification paragraph
  doc.font('Times-Roman').fontSize(12)
     .text(
       `This is to certify that Mr./Mrs./Ms. ${data.name || ''}, residing at: ${data.address || '-'}, has availed a loan from RPD CAPITAL FINANCE under the following details:`,
       leftX, y, { width: pageWidth - 80, align: 'left' }
     );

  y = doc.y + 14;

  // Particulars / Details table
  const rows = [
    ['Loan Receipt Number', data.receiptNo || ''],
    ['Loan Date', formatDate(data.loanOpenDate)],
    ['Loan Amount', formatAmount(data.loanAmount)],
    ['Total Amount Paid', formatAmount(data.closureAmount)],
  ];

  const col1Width = 220;
  const col2Width = pageWidth - 80 - col1Width;
  const rowHeight = 24;

  rows.forEach(([label, value]) => {
    doc.rect(leftX, y, col1Width, rowHeight).stroke();
    doc.rect(leftX + col1Width, y, col2Width, rowHeight).stroke();

    doc.font('Times-Roman').fontSize(11)
       .text(label, leftX + 8, y + 7, { width: col1Width - 16 });
    doc.font('Times-Bold').fontSize(11)
       .text(value, leftX + col1Width + 8, y + 7, { width: col2Width - 16 });

    y += rowHeight;
  });

  // The declaration + signature block needs ~243pt of vertical space
  // (measured empirically; it's fixed boilerplate text, so this is stable
  // regardless of name/address length). Keep it on page 1 when it fits;
  // only break to page 2 when an unusually long name/address has pushed
  // the table down far enough that it wouldn't (this keeps the common
  // case to 1 page while never overlapping the footer's fixed zone).
  const DECLARATION_BLOCK_HEIGHT = 255;
  const footerZoneStart = pageHeight - 170;
  const needsNewPage = (y + DECLARATION_BLOCK_HEIGHT) > footerZoneStart;

  if (needsNewPage) {
    drawFooter(doc);
    doc.addPage();
    y = 200; // matches the header's fixed height, same convention as pdfFD.js/pdfChit.js
  } else {
    y += 14; // gap between the table and the declaration heading
  }

  doc.font('Times-Bold').fontSize(13)
     .text('NO DUE DECLARATION', leftX, y, { width: pageWidth - 80, align: 'center', underline: true });
  y = doc.y + 8;

  doc.font('Times-Roman').fontSize(11)
     .text(
       'We hereby confirm that the above-mentioned customer has fully repaid the loan amount along with all applicable interest and other agreed charges. There are no outstanding dues payable by the customer to RPD CAPITAL FINANCE. This certificate is issued upon full and final settlement of the loan.',
       leftX, y, { width: pageWidth - 80, align: 'left' }
     );

  // Signature row sits at a fixed position just above the seal (not right
  // after the declaration text), so it never floats up the page leaving a
  // big gap before the footer — same footerZoneStart math either way,
  // since it only depends on page height, not content.
  y = footerZoneStart - 65;

  doc.font('Times-Roman').fontSize(11).text('Authorised for RPD :', leftX, y);
  doc.font('Times-Roman').fontSize(11).text('Customer Signature :', rightX, y);

  const signPath = path.join(__dirname, '../assets/sign.png');
  try { doc.image(signPath, leftX, y + 16, { width: 100 }); } catch (_) {}

  // Seal stays anchored to the bottom of the page, same fixed position as
  // every other receipt, regardless of how much content is above it.
  if (!needsNewPage) drawFooter(doc);

  doc.end();

  return filePath;
}

module.exports = { loanNoDueCertificatePdf };
