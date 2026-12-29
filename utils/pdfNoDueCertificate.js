const PDFDocument = require('pdfkit');
const path = require('path');
const { formatDay } = require('./certificateFormat');

// The one renderer for every No Due Certificate (FD and Loan). What differs between the two
// (title, wording, table rows) comes in as `spec`, from config/noDueCertificateTypes.js.
//
//   spec    { title, numberLabel, numberValue(data), certify(data), rows(data), declaration }
//   data    the record, with the certificate's own fields (certificateNo, closureDate, closureAmount, address)
//
// The certificate is drawn fresh from `data` on every request and is only sent: no copy is saved on the server,
// so a download can never show old values.

const ASSETS_DIR = path.join(__dirname, '../assets');

// Layout, in PDF points.
const LEFT_X = 40;
const RIGHT_X = 385;
const DATE_X = 405;
const LABEL_GAP = 6;
const FOOTER_ZONE_HEIGHT = 170; // fixed space at the bottom for the stamp
const SIGNATURE_ROW_ABOVE_FOOTER = 65; // the signature row sits this far above the stamp zone
const DECLARATION_CLEARANCE = 10; // breathing space between the declaration and the signature row
const ROW_HEIGHT = 24;

// No route that creates or edits a record puts any limit on `name`, and `address` only gets the LIMITS.addressMax
// check when it is typed in through the certificate's own issue form (a record's own, separate address field, or a
// hand-edited/imported one, can still hold anything). Without a render-time cap, an unusually long value makes a
// certificate slow and heavy to draw (measured ~7.5s CPU / ~190MB at 90,000 characters) on every view of that
// certificate, which is open to anyone and never cached (by design). This is a SAFETY BOUND only, far above any real
// address or name: it must never reuse LIMITS.addressMax (that is a much smaller, different limit, for a freshly
// typed address, chosen only to keep a NEW certificate on one page) — a legacy record's address is allowed to be
// longer than that and still spill onto a second page, which the golden fd-two-pages test deliberately checks with
// a genuine 1,490-character address. ADDRESS_RENDER_MAX stays far above any such real case, and far below the
// attack size, so it never shortens an ordinary, already-valid name or address: a normal certificate looks exactly
// as it always did.
const NAME_MAX = 500; // no existing limit on a record's name to reuse, so a sensible, generous bound of its own
const ADDRESS_RENDER_MAX = 5000; // well above the 1,490-character golden two-page address; far below the attack size
const clipped = (value, max) => (typeof value === 'string' && value.length > max ? value.slice(0, max) : value);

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

// "Label : value", the value placed right after the label's measured width.
function drawLabelled(doc, label, value, x, y) {
  doc.font('Times-Roman').fontSize(12);
  const labelWidth = doc.widthOfString(label);
  doc.text(label, x, y);
  doc.font('Times-Bold').fontSize(11).text(value || '', x + labelWidth + LABEL_GAP, y);
}

function renderNoDueCertificate(res, spec, data) {
  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const textWidth = pageWidth - 80;

  const safeCertNo = String(data.certificateNo).replace(/\//g, '-');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeCertNo}.pdf"`);
  res.setHeader('Cache-Control', 'no-store'); // the certificate can be edited: a saved copy would show old values
  doc.pipe(res);

  // Every page after the first gets the same frame, header and footer.
  doc.on('pageAdded', () => {
    doc.rect(20, 20, doc.page.width - 40, doc.page.height - 40).stroke();
    drawHeader(doc, spec.title);
    drawFooter(doc);
  });

  doc.rect(20, 20, pageWidth - 40, pageHeight - 75).stroke();
  drawHeader(doc, spec.title);

  // Row 1: the record's number, and the date.
  let y = doc.y;
  drawLabelled(doc, spec.numberLabel, spec.numberValue(data), LEFT_X, y);
  drawLabelled(doc, 'Date :', formatDay(data.closureDate), DATE_X, y);

  // Row 2: the certificate number, which tells one certificate from another.
  y += 20;
  drawLabelled(doc, 'Certificate No :', data.certificateNo, LEFT_X, y);

  y += 35; // the space below the number rows

  // Certification paragraph. `certify()` is the one place name and address are drawn, so it is the one place
  // that needs the render-time cap (see NAME_MAX and ADDRESS_RENDER_MAX above) — regardless of what is stored.
  const certifyData = { ...data, name: clipped(data.name, NAME_MAX), address: clipped(data.address, ADDRESS_RENDER_MAX) };
  doc.font('Times-Roman').fontSize(12).text(spec.certify(certifyData), LEFT_X, y, { width: textWidth, align: 'left' });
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
}

module.exports = { renderNoDueCertificate };
