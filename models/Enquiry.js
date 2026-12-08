const mongoose = require("mongoose");

const enquirySchema = new mongoose.Schema({

  name: String,
  email: String,
  phone: String,
  service: String,
  message: String,

  createdAt: {
    type: Date,
    default: Date.now
  },

  adminNotified: {
    type: Boolean,
    default: false
  },

  submissionId: {
    type: String,
    unique: true,
    sparse: true
  }

});

module.exports = mongoose.model("Enquiry", enquirySchema);