const { Schema } = require('mongoose');

// LEGACY, read-only. The unreleased "cancel and reissue" version kept every cancelled certificate here.
// No code writes or shows it any more, but the data stays exactly as it is, and the certificate-number
// scan still reads it, so an old cancelled number is never given out again.
const cancelledCertificateSchema = new Schema(
  {
    certificateNo: { type: String, required: true },
    closureDate: Date,
    closureAmount: Number,
    address: String,
    issuedAt: Date,
    reissuedFrom: String,
    cancelledAt: { type: Date, required: true },
    cancelReason: { type: String, required: true },
    cancelledBy: String,
    replacedBy: String,
  },
  { _id: false }
);

// What a line of the certificate log can say. Defined once: the service writes these words, nothing else does.
const LOG_ACTIONS = Object.freeze({ ISSUED: 'issued', EDITED: 'edited', DELETED: 'deleted' });

// One line of the certificate log: who issued, edited or deleted a certificate, when, and the old and new values.
// Lines are only ever added, never changed or removed. The log is read in the database only: no endpoint returns it.
//   issued   after  = { closureDate, closureAmount, address }
//   edited   before = { closureDate, closureAmount, address }, after = { closureDate, closureAmount, address }
//   deleted  before = the full copy of the certificate's values just before the delete (see
//            ACTIVE_CERTIFICATE_FIELDS, plus the address) — not necessarily everything the delete removed:
//            see FIELDS_UNSET_ON_DELETE below for the one field that is copied here but stays on the record
// There are NO `required` rules here, and no `enum` or other checks: the receipt download routes call
// doc.save(), which checks the whole record, so a log line must never be able to break a receipt.
const certificateLogEntrySchema = new Schema(
  {
    action: String, // one of LOG_ACTIONS
    at: Date,
    by: String, // e-mail of the signed-in user
    byId: String, // id of the signed-in user
    certificateNo: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    loanFullyRepaid: Boolean, // loan issue only: the signed-in person confirmed the loan is fully repaid
  },
  { _id: false }
);

// Certificate fields shared by the FD and Loan models: the one place they are defined.
// A record holds at most ONE active certificate (the first group), and its log (the second group).
const noDueCertificateFields = {
  // The active certificate. Deleting it copies every ACTIVE_CERTIFICATE_FIELDS value into the log (see above),
  // then removes the FIELDS_UNSET_ON_DELETE ones below from the record.
  certificateNo: { type: String, unique: true, sparse: true },
  closureDate: Date,
  closureAmount: Number,
  certificateIssuedAt: Date,
  certificateReissuedFrom: String, // LEGACY, read-only: no new code writes it. The HARD SAFETY RULE says a
  // delete must never unset this field, so it is copied into the log like the others but never removed.

  // `default: undefined`: a record that has no log line has no `certificateLog` field at all. (An empty-array
  // default would be saved by a receipt download that loaded the record just before a first log line was added,
  // and that save would wipe the new line.)
  certificateLog: { type: [certificateLogEntrySchema], default: undefined },

  // LEGACY, read-only: cancelled certificates of the old version. `default: undefined`, for the same reason as
  // certificateLog above: without it, every create() and every receipt-download save() would write
  // certificateHistory: [] onto a record that never had the field, which is not "read-only" any more.
  certificateHistory: { type: [cancelledCertificateSchema], default: undefined },
};

// The fields of an active certificate, copied as one group into a delete's log line (decision D7), so the log
// always shows exactly what the certificate held just before the delete. Nothing is lost, even though, as
// FIELDS_UNSET_ON_DELETE below explains, not all five are actually removed from the record.
const ACTIVE_CERTIFICATE_FIELDS = [
  'certificateNo',
  'closureDate',
  'closureAmount',
  'certificateIssuedAt',
  'certificateReissuedFrom',
];

// Of the five ACTIVE_CERTIFICATE_FIELDS, the four that a delete actually removes from the record. The fifth,
// the legacy `certificateReissuedFrom`, is copied into the log's "before" snapshot like the other four (see
// ACTIVE_CERTIFICATE_FIELDS above), but the HARD SAFETY RULE says it must never be unset, so a delete leaves
// it on the record.
const FIELDS_UNSET_ON_DELETE = ACTIVE_CERTIFICATE_FIELDS.filter((field) => field !== 'certificateReissuedFrom');

module.exports = { noDueCertificateFields, ACTIVE_CERTIFICATE_FIELDS, FIELDS_UNSET_ON_DELETE, LOG_ACTIONS };
