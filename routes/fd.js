const express = require('express');
const FD = require('../models/FD');
const { buildFDReceipt, buildFDNoDueCertNo, nextSequence } = require('../utils/numberRules');
const { fdPdf } = require('../utils/pdfFD');
const { noDueCertificatePdf } = require('../utils/pdfFDNoDue');

const router = express.Router();

router.post('/', async (req, res) => {
  try {
    const data = req.body;

    // Validate required fields
    if (!data.customerId || !data.name || !data.date || !data.accountNo) {
      return res.status(400).json({ error: "Missing required fields" });
    }


    // Generate receiptNo as you already do
    const last = await FD.findOne({ type: 'FD' }).sort({ createdAt: -1 }).lean();
    let seq = 0;
    if (last && last.receiptNo) {
      const match = last.receiptNo.match(/(\d+)$/);
      if (match) seq = parseInt(match[1], 10) - 1000;
    }
    const nextSeq = nextSequence(seq);
    const receiptNo = buildFDReceipt(nextSeq);

    // Create FD
    const saved = await FD.create({
      type: 'FD',
      ...data,
      date: new Date(data.date),
      receivedDate: data.receivedDate ? new Date(data.receivedDate) : null,
      paymentDueDate: data.paymentDueDate ? new Date(data.paymentDueDate) : null,
      receiptNo,
    });

    res.status(201).json(saved);

  } catch (e) {
    console.error("Error in /fd route:", e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id/pdf', async (req, res) => {
  try {
    const fd = await FD.findById(req.params.id);   // no .lean()
    if (!fd) return res.status(404).json({ error: "fd not found" });

    const filePath = fdPdf(res, fd); // PDF saved
    console.log("PDF saved at:", filePath);

    // Save download record
    fd.downloads.push({ at: new Date(), filePath });
    await fd.save();

  } catch (err) {
    console.error("PDF generation error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Record FD closure/settlement and issue a No Due Certificate
router.post('/:id/no-due-certificate', async (req, res) => {
  try {
    const fd = await FD.findById(req.params.id);
    if (!fd) return res.status(404).json({ error: "fd not found" });

    // Lock: a certificate is already issued, so change nothing and send the saved details.
    if (fd.certificateNo) return res.status(200).json(fd);

    const { closureDate, closureAmount, address } = req.body;
    if (!closureDate || !closureAmount) {
      return res.status(400).json({ error: "closureDate and closureAmount are required" });
    }

    if (!fd.certificateNo) {
      // Take the highest certificate number, not the newest FD: certificates are
      // issued at closure, in any order. The regex skips wrongly typed numbers
      // (\z is the very end of the text). numericOrdering puts 10000 above 9999.
      const last = await FD.findOne({ certificateNo: { $regex: '^RPD/FD/NDC/[0-9]+\\z' } })
        .collation({ locale: 'en', numericOrdering: true })
        .sort({ certificateNo: -1 })
        .lean();

      let seq = 0;
      if (last && last.certificateNo) {
        const match = last.certificateNo.match(/(\d+)$/);
        if (match) seq = parseInt(match[1], 10) - 1000;
      }
      fd.certificateNo = buildFDNoDueCertNo(nextSequence(seq));
    }

    fd.closureDate = new Date(closureDate);
    fd.closureAmount = Number(closureAmount);
    if (address) fd.address = address;

    await fd.save();
    res.status(200).json(fd);

  } catch (e) {
    console.error("No Due Certificate error:", e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id/no-due-certificate/pdf', async (req, res) => {
  try {
    const fd = await FD.findById(req.params.id);
    if (!fd) return res.status(404).json({ error: "fd not found" });

    if (!fd.certificateNo || !fd.closureDate) {
      return res.status(400).json({ error: "Closure details not recorded yet. Submit closure info first." });
    }

    const filePath = noDueCertificatePdf(res, fd);
    console.log("No Due Certificate PDF saved at:", filePath);

    fd.downloads.push({ at: new Date(), filePath });
    await fd.save();

  } catch (err) {
    console.error("No Due Certificate PDF generation error:", err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
