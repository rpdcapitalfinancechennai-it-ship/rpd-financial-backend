// How the No Due Certificate writes dates and money. One place, used by the PDF and its settings.

// A date typed on the form (YYYY-MM-DD) is saved as midnight UTC. It is written back in UTC too:
// using the server's own time zone could print the day before.
const formatDay = (value) =>
  value ? new Date(value).toLocaleDateString('en-IN', { timeZone: 'UTC' }) : '';

// Whole amounts print as they are (Rs. 1,12,000). An amount with paise always prints both decimals
// (Rs. 1,234.50, never Rs. 1,234.5).
const formatAmount = (amount) => {
  if (!amount) return '';
  const number = Number(amount);
  const decimals = Number.isInteger(number) ? 0 : 2;
  return `Rs. ${number.toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: 2 })}`;
};

module.exports = { formatDay, formatAmount };
