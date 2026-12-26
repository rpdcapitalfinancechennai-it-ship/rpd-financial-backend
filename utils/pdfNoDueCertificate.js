const PDFDocument = require('pdfkit');
const path = require('path');
const fs = require('fs');
const { formatDay, formatMoment } = require('./certificateFormat');

// The one renderer for every No Due Certificate (FD and Loan). What differs between the two
// (title, wording, table rows) comes in as `spec`, from config/noDueCertificateTypes.js.
//
//   spec    { folder, title, numberLabel, numberValue(data), certify(data), rows(data), declaration }
//   data    the record, with the certificate's own fields (certificateNo, closureDate, closureAmount, address)
//   options { cancelled: { cancelledAt, reason, replacedBy }  -> a CANCELLED copy, never saved to disk }

const ASSETS_DIR = path.join(__dirname, '../assets');
const RECEIPTS_DIR = path.join(__dirname, '../receipts');

// Layout, in PDF points.
const LEFT_X = 40;
const RIGHT_X = 385;
const DATE_X = 405;
const LABEL_GAP = 6;
const FOOTER_ZONE_HEIGHT = 170; // fixed space at the bottom for the stamp
const SIGNATURE_ROW_ABOVE_FOOTER = 65; // the signature row sits this far above the stamp zone
const DECLARATION_CLEARANCE = 10; // breathing space between the declaration and the signature row
const ROW_HEIGHT = 24;

const CANCELLED_RED = '#B42318';

function drawHeader(doc, title) {
  try { doc.image(path.join(ASSETS_DIR, 'logo.png'), 40, 30, { width: 100 }); } catch (_) { /* logo is optional */ }

  const headerTop = 40;
  doc.fontSize(20).font('Times-Bold').text('RPD CAPITAL FINANCE', 0, headerTop, { align: 'center' });
  doc.fontSize(11).font('Times-Bold').text('Reg No – 54/2025', 0, headerTop, { align: 'right' });
  doc.fontSize(12).font('Times-Bold').text('Financing your Future', 0, headerTop + 20, { align: 'center' });
  doc.fontSize(12).font('Times-Roman')
    .text('Plot No.328LA, S Kolathur Main Road', 0, headerTop + 40, { align: 'center' })
    .text('Viduthalai Nagar, Kovilambakkam', { align: 'center' })
    .text('Chennai-600129', { align: 'center' })
    .text('Phone: +91 96633 16054', { align: 'center' });

  doc.moveDown(2);
  doc.fontSize(14).font('Times-Bold').text(title, { align: 'center', underline: true }).moveDown(1);
}

function drawFooter(doc, footerTop = doc.page.height - FOOTER_ZONE_HEIGHT) {
  const margin = 60;
  const stampWidth = 130;
  try { doc.image(path.join(ASSETS_DIR, 'stamp.png'), margin, footerTop, { width: stampWidth }); } catch (_) { /* stamp is optional */ }
  doc.fontSize(11).font('Times-Bold')
    .text('RPD – For Safe, Steady, Stable Growths', margin, footerTop + 70, { width: stampWidth + 50, align: 'left' });
}

// A big diagonal word behind the text, so a cancelled certificate can never pass as a valid one.
function drawCancelledWatermark(doc) {
  const word = 'CANCELLED';
  const centreX = doc.page.width / 2;
  const centreY = doc.page.height / 2 - 40;
  doc.save();
  doc.fillColor(CANCELLED_RED).fillOpacity(0.16).font('Helvetica-Bold').fontSize(96);
  doc.rotate(-35, { origin: [centreX, centreY] });
  doc.text(word, centreX - doc.widthOfString(word) / 2, centreY - 48, { lineBreak: false });
  doc.restore();
}

// "Label : value", the value placed right after the label's measured width.
function drawLabelled(doc, label, value, x, y) {
  doc.font('Times-Roman').fontSize(12);
  const labelWidth = doc.widthOfString(label);
  doc.text(label, x, y);
  doc.font('Times-Bold').fontSize(11).text(value || '', x + labelWidth + LABEL_GAP, y);
}

// Small lines under the number rows: what this certificate replaces, or how it was cancelled.
function noteLines(data, cancelled) {
  const lines = [];
  if (cancelled) {
    lines.push({ red: true, text: `CANCELLED on ${formatMoment(cancelled.cancelledAt)}. Reason: ${cancelled.reason}` });
    if (cancelled.replacedBy) lines.push({ red: true, text: `Replaced by certificate No. ${cancelled.replacedBy}.` });
  }
  if (data.certificateReissuedFrom) {
    lines.push({ red: false, text: `This certificate replaces No. ${data.certificateReissuedFrom}, which was cancelled.` });
  }
  return lines;
}

function renderNoDueCertificate(res, spec, data, options = {}) {
  const { cancelled } = options;
  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const textWidth = pageWidth - 80;

  const safeCertNo = String(data.certificateNo).replace(/\//g, '-');
  const downloadName = cancelled ? `${safeCertNo}-CANCELLED.pdf` : `${safeCertNo}.pdf`;

  // The active certificate keeps a copy under receipts/, as before. A cancelled copy is only sent.
  let filePath = null;
  if (!cancelled) {
    const pdfDir = path.join(RECEIPTS_DIR, spec.folder);
    fs.mkdirSync(pdfDir, { recursive: true });
    filePath = path.join(pdfDir, downloadName);
    const writeStream = fs.createWriteStream(filePath);
    writeStream.on('error', (err) => console.error('Could not save certificate copy:', err.message));
    doc.pipe(writeStream);
  }

  if (res) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    doc.pipe(res);
  }

  // Every page after the first gets the same frame, header, footer and watermark.
  doc.on('pageAdded', () => {
    doc.rect(20, 20, doc.page.width - 40, doc.page.height - 40).stroke();
    if (cancelled) drawCancelledWatermark(doc);
    drawHeader(doc, spec.title);
    drawFooter(doc);
  });

  doc.rect(20, 20, pageWidth - 40, pageHeight - 75).stroke();
  if (cancelled) drawCancelledWatermark(doc);
  drawHeader(doc, spec.title);

  // Row 1: the record's number, and the date.
  let y = doc.y;
  drawLabelled(doc, spec.numberLabel, spec.numberValue(data), LEFT_X, y);
  drawLabelled(doc, 'Date :', formatDay(data.closureDate), DATE_X, y);

  // Row 2: the certificate number, which tells one certificate from another.
  y += 20;
  drawLabelled(doc, 'Certificate No :', data.certificateNo, LEFT_X, y);

  y += 22;
  for (const line of noteLines(data, cancelled)) {
    doc.font('Times-Italic').fontSize(10).fillColor(line.red ? CANCELLED_RED : '#333333')
      .text(line.text, LEFT_X, y, { width: textWidth });
    y = doc.y + 2;
  }
  doc.fillColor('black');
  y += 13;

  // Certification paragraph.
  doc.font('Times-Roman').fontSize(12).text(spec.certify(data), LEFT_X, y, { width: textWidth, align: 'left' });
  y = doc.y + 14;

  // Details table.
  const col1Width = 220;
  const col2Width = textWidth - col1Width;
  for (const [label, value] of spec.rows(data)) {
    doc.rect(LEFT_X, y, col1Width, ROW_HEIGHT).stroke();
    doc.rect(LEFT_X + col1Width, y, col2Width, ROW_HEIGHT).stroke();
    doc.font('Times-Roman').fontSize(11).text(label, LEFT_X + 8, y + 7, { width: col1Width - 16 });
    doc.font('Times-Bold').fontSize(11).text(value, LEFT_X + col1Width + 8, y + 7, { width: col2Width - 16 });
    y += ROW_HEIGHT;
  }

  // The declaration must end above the signature row. Its real height is measured (not guessed), so the
  // certificate stays on page 1 whenever it fits, and an unusually long name or address moves the
  // declaration to page 2 instead of overlapping the signature or the stamp.
  const footerZoneStart = pageHeight - FOOTER_ZONE_HEIGHT;
  const signatureRowY = footerZoneStart - SIGNATURE_ROW_ABOVE_FOOTER;
  const headingHeight = doc.font('Times-Bold').fontSize(13).heightOfString('NO DUE DECLARATION', { width: textWidth });
  const declarationHeight = doc.font('Times-Roman').fontSize(11).heightOfString(spec.declaration, { width: textWidth });
  const needsNewPage = y + 14 + headingHeight + 8 + declarationHeight > signatureRowY - DECLARATION_CLEARANCE;
  if (needsNewPage) {
    drawFooter(doc, footerZoneStart);
    doc.addPage();
    y = 200; // the header's fixed height
  } else {
    y += 14;
  }

  doc.font('Times-Bold').fontSize(13)
    .text('NO DUE DECLARATION', LEFT_X, y, { width: textWidth, align: 'center', underline: true });
  y = doc.y + 8;
  doc.font('Times-Roman').fontSize(11).text(spec.declaration, LEFT_X, y, { width: textWidth, align: 'left' });

  // The signature row sits just above the stamp, whatever the text above it.
  y = signatureRowY;
  doc.font('Times-Roman').fontSize(11).text('Authorised for RPD :', LEFT_X, y);
  doc.font('Times-Roman').fontSize(11).text('Customer Signature :', RIGHT_X, y);
  try { doc.image(path.join(ASSETS_DIR, 'sign.png'), LEFT_X, y + 16, { width: 100 }); } catch (_) { /* signature is optional */ }

  if (!needsNewPage) drawFooter(doc);

  doc.end();
  return filePath;
}

module.exports = { renderNoDueCertificate };
