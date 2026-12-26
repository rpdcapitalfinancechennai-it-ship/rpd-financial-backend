const mongoose = require('mongoose');
const { HttpError } = require('../utils/httpError');
const { nextSequence, sequenceFromNumber } = require('../utils/numberRules');
const { ACTIVE_CERTIFICATE_FIELDS } = require('../models/noDueCertificate');
const rules = require('../utils/noDueCertificateRules');

// The life of a No Due Certificate, for any record type (FD, Loan) described by `type`
// (see config/noDueCertificateTypes.js). Routes only translate HTTP; every rule lives here.
//
//   no certificate --issue--> ACTIVE --cancel--> no certificate (the cancelled one is kept in history)
//                              ACTIVE --reissue--> ACTIVE with a new number (the old one is kept in history)
//
// Rules this service guarantees:
//   * an issued certificate is never edited: the only way to change one is cancel or reissue;
//   * a certificate number is never used twice, not even after a cancel;
//   * every change is one atomic update, applied only if the certificate is still the one staff saw.

const MAX_NUMBER_ATTEMPTS = 5;
const STALE_MESSAGE =
  'This certificate was changed by someone else. Close this window, reload the report and try again.';

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function createNoDueCertificateService(type) {
  const { Model } = type;

  async function loadRecord(id) {
    if (!mongoose.isValidObjectId(id)) throw new HttpError(404, type.notFoundMessage);
    const record = await Model.findById(id).lean();
    if (!record) throw new HttpError(404, type.notFoundMessage);
    return record;
  }

  // The highest number ever issued: on any record's active certificate OR in any record's
  // cancelled history. Looking at both is what stops a cancelled number from coming back.
  // (A scan of the certificates only; fine at this size, and it needs no extra counter to keep in step.)
  async function highestIssuedNumber() {
    const numberPattern = `^${escapeRegex(type.numberPrefix)}[0-9]+\\z`; // \z: the very end of the text
    const [row] = await Model.aggregate([
      { $match: { $or: [{ certificateNo: { $exists: true } }, { 'certificateHistory.0': { $exists: true } }] } },
      {
        $project: {
          numbers: {
            $concatArrays: [
              { $cond: [{ $eq: [{ $type: '$certificateNo' }, 'string'] }, ['$certificateNo'], []] },
              { $map: { input: { $ifNull: ['$certificateHistory', []] }, as: 'old', in: '$$old.certificateNo' } },
            ],
          },
        },
      },
      { $unwind: '$numbers' },
      { $match: { numbers: { $regex: numberPattern } } },
      {
        $group: {
          _id: null,
          highest: {
            $max: {
              $convert: {
                input: { $arrayElemAt: [{ $split: ['$numbers', '/'] }, -1] },
                to: 'long',
                onError: 0,
                onNull: 0,
              },
            },
          },
        },
      },
    ]);
    return row ? row.highest : 0;
  }

  async function nextCertificateNo() {
    return type.buildCertificateNo(nextSequence(sequenceFromNumber(await highestIssuedNumber())));
  }

  const isDuplicateCertificateNo = (err) =>
    err && err.code === 11000 && /certificateNo/.test(`${JSON.stringify(err.keyPattern || {})} ${err.message}`);

  // Takes the next free number and applies `buildUpdate(number)` to the record matching `filter`.
  // If two people ask at the same moment, the unique index lets only one win; the other takes the next number.
  // Returns the updated record, or null when the record no longer matches `filter` (it changed meanwhile).
  async function saveWithNewNumber(filter, buildUpdate) {
    for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt += 1) {
      const certificateNo = await nextCertificateNo();
      try {
        return await Model.findOneAndUpdate(filter, buildUpdate(certificateNo), {
          new: true,
          runValidators: true,
        }).lean();
      } catch (err) {
        if (!isDuplicateCertificateNo(err)) throw err;
      }
    }
    throw new HttpError(503, 'Many certificates are being issued at the same moment. Please try again.');
  }

  // The active certificate as one entry of the cancelled history.
  const cancelledEntry = (record, reason, actor, replacedBy) => ({
    certificateNo: record.certificateNo,
    closureDate: record.closureDate,
    closureAmount: record.closureAmount,
    address: record.address,
    issuedAt: record.certificateIssuedAt,
    reissuedFrom: record.certificateReissuedFrom,
    cancelledAt: new Date(),
    cancelReason: reason,
    cancelledBy: actor && actor.email,
    replacedBy,
  });

  // What the rules need to know about the record being certified.
  const validationContext = (record) => ({ labels: type.labels, depositDate: record[type.depositDateField] });

  function requireActive(record, expectedNo) {
    if (!record.certificateNo) {
      throw new HttpError(409, 'This record has no active certificate. Close this window and reload the report.');
    }
    if (record.certificateNo !== expectedNo) throw new HttpError(409, STALE_MESSAGE);
  }

  // What the screen receives after every action, and when it opens the dialog. One shape.
  // `certificateNo` and `closureDate` repeat the active certificate's two fields that a report row
  // carries, so a screen can update its row from this reply (older screens read only these two).
  function view(record) {
    const history = (record.certificateHistory || []).map((entry, index) => ({
      index,
      certificateNo: entry.certificateNo,
      closureDate: entry.closureDate,
      closureAmount: entry.closureAmount,
      issuedAt: entry.issuedAt,
      reissuedFrom: entry.reissuedFrom,
      cancelledAt: entry.cancelledAt,
      cancelReason: entry.cancelReason,
      cancelledBy: entry.cancelledBy,
      replacedBy: entry.replacedBy,
    }));
    return {
      certificateNo: record.certificateNo || null,
      closureDate: record.certificateNo ? record.closureDate : null,
      record: {
        id: String(record._id),
        receiptNo: record.receiptNo,
        number: type.recordNumber(record),
        name: record.name,
        startDate: record[type.depositDateField],
      },
      current: record.certificateNo
        ? {
            certificateNo: record.certificateNo,
            closureDate: record.closureDate,
            closureAmount: record.closureAmount,
            address: record.address,
            issuedAt: record.certificateIssuedAt,
            reissuedFrom: record.certificateReissuedFrom,
          }
        : null,
      suggestedAddress: record.address || '',
      history,
      labels: type.labels,
      limits: rules.LIMITS,
    };
  }

  async function details(id) {
    return view(await loadRecord(id));
  }

  // Issue the first certificate. If one exists already nothing changes and it is returned (the lock).
  async function issue(id, body) {
    const record = await loadRecord(id);
    if (record.certificateNo) return { created: false, view: view(record) };

    const input = rules.readIssueInput(body, validationContext(record));
    const updated = await saveWithNewNumber({ _id: id, certificateNo: null }, (certificateNo) => ({
      $set: {
        certificateNo,
        closureDate: input.closureDate,
        closureAmount: input.closureAmount,
        certificateIssuedAt: new Date(),
        ...(input.address ? { address: input.address } : {}),
      },
    }));
    // Someone issued one in the meantime: show theirs, change nothing.
    if (!updated) return { created: false, view: view(await loadRecord(id)) };
    return { created: true, view: view(updated) };
  }

  // Cancel the active certificate without replacing it. The record can get a new one later (a new number).
  async function cancel(id, body, actor) {
    const record = await loadRecord(id);
    const { expectedNo, reason } = rules.readCancelInput(body);
    requireActive(record, expectedNo);

    const updated = await Model.findOneAndUpdate(
      { _id: id, certificateNo: expectedNo },
      {
        $push: { certificateHistory: cancelledEntry(record, reason, actor) },
        $unset: Object.fromEntries(ACTIVE_CERTIFICATE_FIELDS.map((field) => [field, 1])),
      },
      { new: true, runValidators: true }
    ).lean();
    if (!updated) throw new HttpError(409, STALE_MESSAGE);
    return view(updated);
  }

  // Cancel the active certificate and issue a corrected one with a new number, in one step.
  async function reissue(id, body, actor) {
    const record = await loadRecord(id);
    const { expectedNo, reason, details: input } = rules.readReissueInput(body, validationContext(record));
    requireActive(record, expectedNo);

    const updated = await saveWithNewNumber({ _id: id, certificateNo: expectedNo }, (certificateNo) => ({
      $push: { certificateHistory: cancelledEntry(record, reason, actor, certificateNo) },
      $set: {
        certificateNo,
        closureDate: input.closureDate,
        closureAmount: input.closureAmount,
        certificateIssuedAt: new Date(),
        certificateReissuedFrom: expectedNo,
        ...(input.address ? { address: input.address } : {}),
      },
    }));
    if (!updated) throw new HttpError(409, STALE_MESSAGE);
    return view(updated);
  }

  // What the PDF is drawn from. The record's own fields, with the certificate's fields on top.
  async function activeCertificatePdfData(id) {
    const record = await loadRecord(id);
    if (!record.certificateNo || !record.closureDate) {
      throw new HttpError(400, 'Closure details not recorded yet. Submit closure info first.');
    }
    return record;
  }

  async function cancelledCertificatePdfData(id, index) {
    const record = await loadRecord(id);
    const entry = (record.certificateHistory || [])[Number(index)];
    if (!/^\d+$/.test(String(index)) || !entry) throw new HttpError(404, 'Certificate not found');
    return {
      data: {
        ...record,
        certificateNo: entry.certificateNo,
        closureDate: entry.closureDate,
        closureAmount: entry.closureAmount,
        address: entry.address || record.address,
        certificateReissuedFrom: entry.reissuedFrom,
      },
      cancelled: { cancelledAt: entry.cancelledAt, reason: entry.cancelReason, replacedBy: entry.replacedBy },
    };
  }

  // The download is logged after the PDF has started streaming, so a logging problem can never break it.
  function logDownload(id, filePath) {
    Model.updateOne({ _id: id }, { $push: { downloads: { at: new Date(), filePath } } }).catch((err) =>
      console.error('Could not log the certificate download:', err.message)
    );
  }

  return {
    details,
    issue,
    cancel,
    reissue,
    activeCertificatePdfData,
    cancelledCertificatePdfData,
    logDownload,
  };
}

module.exports = { createNoDueCertificateService };
