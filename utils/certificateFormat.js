// How the No Due Certificate writes dates and money. One place, used by the PDF and its settings.

// A date typed on the form (YYYY-MM-DD) is saved as midnight UTC. It is written back in UTC too:
// using the server's own time zone could print the day before.
const formatDay = (value) =>
  value ? new Date(value).toLocaleDateString('en-IN', { timeZone: 'UTC' }) : '';

// A real moment in time (for example when a certificate was cancelled) is shown as the office's day.
const formatMoment = (value) =>
  value ? new Date(value).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '';

const formatAmount = (amount) =>
  amount ? `Rs. ${Number(amount).toLocaleString('en-IN')}` : '';

module.exports = { formatDay, formatMoment, formatAmount };
