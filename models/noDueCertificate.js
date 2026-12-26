const { Schema } = require('mongoose');

// One cancelled certificate. It is never edited or deleted: this list is the audit trail,
// and it is also where retired certificate numbers live, so a number is never used twice.
const cancelledCertificateSchema = new Schema(
  {
    certificateNo: { type: String, required: true },
    closureDate: Date,
    closureAmount: Number,
    address: String,
    issuedAt: Date,
    reissuedFrom: String, // the certificate this one had replaced, if any
    cancelledAt: { type: Date, required: true },
    cancelReason: { type: String, required: true },
    cancelledBy: String,
    replacedBy: String, // set when the cancel was a reissue
  },
  { _id: false }
);

// Certificate fields shared by the FD and Loan models: the one place they are defined.
// A record holds at most ONE active certificate (the fields below) plus its cancelled history.
const noDueCertificateFields = {
  certificateNo: { type: String, unique: true, sparse: true },
  closureDate: Date,
  closureAmount: Number,
  certificateIssuedAt: Date,
  certificateReissuedFrom: String,
  certificateHistory: [cancelledCertificateSchema],
};

// The active-certificate fields to remove when a certificate is cancelled.
const ACTIVE_CERTIFICATE_FIELDS = [
  'certificateNo',
  'closureDate',
  'closureAmount',
  'certificateIssuedAt',
  'certificateReissuedFrom',
];

module.exports = { noDueCertificateFields, ACTIVE_CERTIFICATE_FIELDS };
