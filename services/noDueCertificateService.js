const mongoose = require('mongoose');
const { HttpError } = require('../utils/httpError');
const { nextSequence, sequenceFromNumber } = require('../utils/numberRules');
const { ACTIVE_CERTIFICATE_FIELDS, FIELDS_UNSET_ON_DELETE, LOG_ACTIONS } = require('../models/noDueCertificate');
const rules = require('../utils/noDueCertificateRules');

// The life of a No Due Certificate, for any record type (FD, Loan) described by `type`
// (see config/noDueCertificateTypes.js). Routes only translate HTTP; every rule lives here.
//
//   no certificate --issue--> certificate (a new number)
//   certificate --edit--> the same certificate and number, with a new closure date, amount and/or address
//   certificate --delete--> no certificate. The number is retired: it is never used again.
//                           The record can be issued again later and then gets a NEW, higher number.
//
// Rules this service guarantees:
//   * only signed-in staff change anything: issue, edit and delete all receive `actor`, the signed-in user;
//   * every change writes its line in the certificate log (who, when, old and new values) in the SAME
//     database update as the change, so a change and its log line can never be apart;
//   * a certificate number is (almost) never used twice, not even after a delete (retired numbers stay in the
//     log) — except one narrow, already-accepted case (decisions D5/D6): if, between THIS request reading the
//     highest number and THIS request writing its new one, someone else both issues AND deletes a certificate
//     with that same number, this request can still take it;
//   * nothing is physically removed: a delete moves the certificate's values into the log (one legacy field,
//     certificateReissuedFrom, is copied into the log but is never removed from the record: see
//     FIELDS_UNSET_ON_DELETE in models/noDueCertificate.js).
//
// Two people at the same moment (no database transactions are needed):
//   * issue    is one conditional update ("only if the record has no certificate yet"), so one certificate only;
//   * edit and delete read the record, build the log line from the values just read, and update only if the
//              record still holds exactly those values (compare-and-set). If not, they read again and retry.
//              Two edits at once: the last one wins, and both are logged with their true old values.

const MAX_ATTEMPTS = 5; // tries for a number, and tries for an edit or delete that keeps losing the race
const STALE_MESSAGE =
  'This certificate was changed by someone else. Close this window, reload the report and try again.';
const BUSY_MESSAGE = 'This certificate is being changed by someone else right now. Please try again.';
const NO_CERTIFICATE_MESSAGE = 'This record has no certificate now. Close this window and reload the report.';
// Not a real race: a record whose closureDate or closureAmount is stored with the wrong type (only possible
// through hand-edited or imported data, never through the app's own writes) can never match the compare-and-set
// filter in changeCertificate, so it would otherwise always end in BUSY_MESSAGE, which is misleading.
const UNEXPECTED_FORMAT_MESSAGE =
  "This record's stored date or amount is in an unexpected format and cannot be changed here.";

// A certificate number this long could only come from hand-edited or imported data, never from the app's own
// numbering (which starts at 1001 and only grows by 1). Ignoring it keeps one such record from corrupting the
// "next number" every other record of its type computes (see highestIssuedNumber below).
const MAX_CERTIFICATE_NUMBER_DIGITS = 12;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The log keeps a value that is missing as null, so every line has the same shape.
const orNull = (value) => (value === undefined ? null : value);

function createNoDueCertificateService(type) {
  const { Model } = type;

  // The unique, sparse index on certificateNo is what stops two people from ever getting the same number
  // (see saveWithNewNumber below). `autoIndex` can be off, so nothing otherwise guarantees it really exists.
  // Memoized: the first call really builds it (a safe no-op if it is already there); every call after that
  // just awaits the same promise. A loud failure (for example, an existing duplicate blocks the build) is
  // correct and wanted here, not something to retry past.
  let indexesEnsured;
  function ensureIndexes() {
    if (!indexesEnsured) indexesEnsured = Model.createIndexes();
    return indexesEnsured;
  }

  async function loadRecord(id) {
    if (!mongoose.isValidObjectId(id)) throw new HttpError(404, type.notFoundMessage);
    const record = await Model.findById(id).lean();
    if (!record) throw new HttpError(404, type.notFoundMessage);
    return record;
  }

  // The highest number ever issued, looking at EVERY place a number can be kept: any record's current
  // certificate, any record's certificate log, and the legacy `certificateHistory` of the old cancel-and-reissue
  // version. A deleted certificate's number lives only in the log, so looking at all three is what stops a
  // retired number from ever coming back.
  // (A scan of the certificates only; fine at this size, and it needs no extra counter to keep in step.)
  async function highestIssuedNumber() {
    // Digits only up to MAX_CERTIFICATE_NUMBER_DIGITS: a longer run cannot be one of the app's own numbers, and
    // is ignored instead of being let into the $convert below, where it could make the computed maximum inexact.
    const numberPattern = `^${escapeRegex(type.numberPrefix)}[0-9]{1,${MAX_CERTIFICATE_NUMBER_DIGITS}}\\z`; // \z: the very end of the text
    const [row] = await Model.aggregate([
      {
        $match: {
          $or: [
            { certificateNo: { $exists: true } },
            { 'certificateLog.0': { $exists: true } },
            { 'certificateHistory.0': { $exists: true } },
          ],
        },
      },
      {
        $project: {
          numbers: {
            $concatArrays: [
              { $cond: [{ $eq: [{ $type: '$certificateNo' }, 'string'] }, ['$certificateNo'], []] },
              // $isArray, not $ifNull: a log or history that is missing, null, OR any non-array shape (only
              // possible via hand-edited or imported data) must not break the scan for every record of this
              // type, so anything that is not really an array is treated as an empty one.
              {
                $map: {
                  input: { $cond: [{ $isArray: '$certificateLog' }, '$certificateLog', []] },
                  as: 'line',
                  in: '$$line.certificateNo',
                },
              },
              {
                $map: {
                  input: { $cond: [{ $isArray: '$certificateHistory' }, '$certificateHistory', []] },
                  as: 'old',
                  in: '$$old.certificateNo',
                },
              },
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
    await ensureIndexes(); // before the first number of this model is ever taken: see ensureIndexes above
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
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

  // One line of the certificate log. `details` is { before }, { after } or both (see models/noDueCertificate.js).
  const logLine = (action, actor, certificateNo, at, details) => ({
    action,
    at,
    by: actor.email,
    byId: actor.id,
    certificateNo,
    ...details,
  });

  // The closure date and amount of a record, the way the log shows them.
  const closureOf = (source) => ({
    closureDate: orNull(source.closureDate),
    closureAmount: orNull(source.closureAmount),
  });

  // Whether two closure dates, or two closure amounts, are the SAME VALUE, whatever type each happens to be
  // stored as (a real Date next to the equivalent date text, or a Number next to the equivalent numeric text:
  // only hand-edited or imported data is ever stored that way, never the app's own writes). Used only to tell
  // a genuine race (the value really changed) from a record that merely cannot match the exact-type
  // compare-and-set filter below (see changeCertificate).
  const sameDay = (a, b) => (a == null || b == null ? a == null && b == null : rules.dayOf(a) === rules.dayOf(b));
  const sameAmount = (a, b) => (a == null || b == null ? a == null && b == null : Number(a) === Number(b));
  const sameClosure = (a, b) => sameDay(a.closureDate, b.closureDate) && sameAmount(a.closureAmount, b.closureAmount);
  // Blank, missing and null all read as "no address", the same way the rest of the address handling treats them.
  // Both sides are cleaned the same way before comparing: a stored address that predates this cleaning (or was
  // written straight to the database) must not look "changed" just because cleaning it up now alters its text.
  const sameAddress = (a, b) => rules.cleanText(a || '') === rules.cleanText(b || '');

  // What the rules need to know about the record being certified.
  const validationContext = (record) => ({
    labels: type.labels,
    depositDate: record[type.depositDateField],
    confirmation: type.issueConfirmation,
  });

  function requireCertificate(record) {
    if (!record.certificateNo) throw new HttpError(404, NO_CERTIFICATE_MESSAGE);
  }

  // The screen shows one certificate. If the record now holds a different one, the screen is out of date.
  function requireCurrentNumber(record, expectedNo) {
    if (record.certificateNo !== expectedNo) throw new HttpError(409, STALE_MESSAGE);
  }

  // What the screen receives after every action, and when it opens the dialog. One shape.
  // `certificateNo` and `closureDate` repeat the certificate's two fields that a report row
  // carries, so a screen can update its row from this reply. The log is never part of it:
  // it names staff, and no screen needs it here.
  function view(record) {
    const hasCertificate = Boolean(record.certificateNo);
    return {
      certificateNo: record.certificateNo || null,
      closureDate: hasCertificate ? record.closureDate : null,
      record: {
        id: String(record._id),
        receiptNo: record.receiptNo,
        number: type.recordNumber(record),
        name: record.name,
        startDate: record[type.depositDateField],
        ...type.recordExtras(record),
      },
      current: hasCertificate
        ? {
            certificateNo: record.certificateNo,
            closureDate: record.closureDate,
            closureAmount: record.closureAmount,
            address: record.address,
            issuedAt: record.certificateIssuedAt,
          }
        : null,
      suggestedAddress: record.address || '',
      labels: type.labels,
      limits: rules.LIMITS,
    };
  }

  async function details(id) {
    return view(await loadRecord(id));
  }

  // Issue the first certificate, with its log line. If one exists already nothing changes and it is
  // returned (the lock): there is never a second "issued" line.
  async function issue(id, body, actor) {
    const record = await loadRecord(id);
    if (record.certificateNo) return { created: false, view: view(record) };

    const input = rules.readIssueInput(body, validationContext(record));
    const now = new Date();
    const updated = await saveWithNewNumber({ _id: id, certificateNo: null }, (certificateNo) => ({
      $set: {
        certificateNo,
        closureDate: input.closureDate,
        closureAmount: input.closureAmount,
        certificateIssuedAt: now,
        ...(input.address ? { address: input.address } : {}),
      },
      $push: {
        certificateLog: logLine(LOG_ACTIONS.ISSUED, actor, certificateNo, now, {
          after: { ...closureOf(input), address: orNull(input.address || record.address) },
          ...input.confirmed, // what the person confirmed, if the type asks for it (a loan: loanFullyRepaid)
        }),
      },
    }));
    // Someone issued one in the meantime: show theirs, change nothing.
    if (!updated) return { created: false, view: view(await loadRecord(id)) };
    return { created: true, view: view(updated) };
  }

  // Changes the certificate the screen showed (`expectedNo`) with ONE update that also adds its log line.
  // `buildChange(record)` gets the record as just read and returns the update, or null when there is nothing to do.
  // The update matches only if the record still holds exactly the values just read (compare-and-set), so the log
  // line always describes the values that were really replaced. If it matches nothing, someone else changed the
  // record meanwhile: read it again and retry, a few times.
  async function changeCertificate(id, record, expectedNo, buildChange) {
    let current = record;
    let startOfAttempt = current; // the record as it was read at the start of the attempt about to run
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      requireCertificate(current);
      requireCurrentNumber(current, expectedNo);
      startOfAttempt = current;

      const change = buildChange(current);
      if (!change) return view(current);

      const updated = await Model.findOneAndUpdate(
        {
          _id: current._id,
          certificateNo: current.certificateNo,
          closureDate: orNull(current.closureDate),
          closureAmount: orNull(current.closureAmount),
          address: orNull(current.address),
        },
        change,
        { new: true, runValidators: true }
      ).lean();
      if (updated) return view(updated);

      current = await loadRecord(id);
    }
    // Not a genuine, ongoing race: the record's own closure date, amount and address never actually changed
    // between the start of the last attempt and this re-read, so the exact-type filter above can never match it
    // (only hand-edited or imported data is stored with the wrong type). Say so plainly instead of the busy
    // message, which would send staff back to retry something that will keep failing the same way.
    if (sameClosure(current, startOfAttempt) && sameAddress(current.address, startOfAttempt.address)) {
      throw new HttpError(409, UNEXPECTED_FORMAT_MESSAGE);
    }
    throw new HttpError(409, BUSY_MESSAGE);
  }

  // Edit the closure date, amount and, if the body gives one, the address of the certificate. The number stays
  // the same, and so does everything else. A body with no `address` key at all leaves the address exactly as it
  // was (see readEditInput). Saving the exact same values again writes nothing and logs nothing.
  async function edit(id, body, actor) {
    const record = await loadRecord(id);
    requireCertificate(record);
    const input = rules.readEditInput(body, validationContext(record));

    return changeCertificate(id, record, input.expectedNo, (current) => {
      const address = input.addressGiven ? input.address : current.address;
      const unchanged =
        current.closureDate &&
        rules.dayOf(current.closureDate) === rules.dayOf(input.closureDate) &&
        current.closureAmount === input.closureAmount &&
        sameAddress(current.address, address);
      if (unchanged) return null;

      return {
        $set: {
          closureDate: input.closureDate,
          closureAmount: input.closureAmount,
          ...(input.addressGiven ? { address: input.address } : {}),
        },
        $push: {
          certificateLog: logLine(LOG_ACTIONS.EDITED, actor, current.certificateNo, new Date(), {
            before: { ...closureOf(current), address: orNull(current.address) },
            after: { ...closureOf(input), address: orNull(address) },
          }),
        },
      };
    });
  }

  // Delete = soft delete. Most of the certificate's fields leave the record (FIELDS_UNSET_ON_DELETE: the HARD
  // SAFETY RULE says the legacy certificateReissuedFrom must never be one of them), and a full copy of all of
  // them (and of the address) goes into the log, in ONE update. The record then reads as "no certificate", and
  // its old number is retired.
  async function remove(id, query, actor) {
    const record = await loadRecord(id);
    requireCertificate(record);
    const { expectedNo } = rules.readDeleteInput(query);

    return changeCertificate(id, record, expectedNo, (current) => ({
      $push: {
        certificateLog: logLine(LOG_ACTIONS.DELETED, actor, current.certificateNo, new Date(), {
          before: Object.fromEntries([...ACTIVE_CERTIFICATE_FIELDS, 'address'].map((field) => [field, orNull(current[field])])),
        }),
      },
      $unset: Object.fromEntries(FIELDS_UNSET_ON_DELETE.map((field) => [field, 1])),
    }));
  }

  // What the PDF is drawn from: the record as it is saved right now, so a download always shows the latest values.
  async function activeCertificatePdfData(id) {
    const record = await loadRecord(id);
    if (!record.certificateNo || !record.closureDate) {
      throw new HttpError(400, 'This record has no certificate yet. Issue the certificate first.');
    }
    return record;
  }

  // The download is logged after the PDF has started streaming, so a logging problem can never break it.
  // Only the time is kept: the certificate is drawn on request and no file is saved.
  function logDownload(id) {
    Model.updateOne({ _id: id }, { $push: { downloads: { at: new Date() } } }).catch((err) =>
      console.error('Could not log the certificate download:', err.message)
    );
  }

  return {
    details,
    issue,
    edit,
    remove,
    activeCertificatePdfData,
    logDownload,
  };
}

module.exports = { createNoDueCertificateService };
