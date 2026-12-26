const { HttpError } = require('./httpError');

// The rules for what staff may type into the No Due Certificate forms (FD and Loan alike).
// The limits are also sent to the screen (see `limits` in the certificate view), so the form
// and the server can never disagree about them.
const LIMITS = {
  amountMax: 100000000000, // a typing-mistake guard, far above any real deposit or loan
  addressMax: 250, // keeps the certificate on one page
  reasonMin: 5,
  reasonMax: 200,
};

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;

// Text typed by a person: no control characters or line breaks, single spaces, trimmed.
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 'YYYY-MM-DD' -> that day at 00:00 UTC, or null when it is not a real calendar day.
function parseDay(value) {
  if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

// Plain digits with up to 2 decimals, more than 0. No signs, commas or exponents.
function parseAmount(value) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!AMOUNT_PATTERN.test(text)) return null;
  const amount = Number(text);
  return amount > 0 && amount <= LIMITS.amountMax ? amount : null;
}

const asObject = (body) => (body && typeof body === 'object' && !Array.isArray(body) ? body : {});

const dayText = (date) => {
  const [year, month, day] = new Date(date).toISOString().slice(0, 10).split('-');
  return `${day}/${month}/${year}`;
};

function failIfAny(errors) {
  if (Object.keys(errors).length) {
    throw new HttpError(400, 'Please correct the highlighted fields.', errors);
  }
}

// Date, amount and address of a certificate. `labels` and `depositDate` come from the record type.
function checkDetails(body, { labels, depositDate }) {
  const input = asObject(body);
  const errors = {};

  const closureDate = parseDay(input.closureDate);
  if (!closureDate) {
    errors.closureDate = `Enter the ${labels.dateNoun} as a real date.`;
  } else if (depositDate && closureDate.toISOString().slice(0, 10) < new Date(depositDate).toISOString().slice(0, 10)) {
    errors.closureDate = `The ${labels.dateNoun} cannot be before the ${labels.startNoun} (${dayText(depositDate)}).`;
  }

  const closureAmount = parseAmount(input.closureAmount);
  if (closureAmount === null) {
    errors.closureAmount = `Enter the ${labels.amountNoun}: more than 0, with at most 2 decimals.`;
  }

  const address = cleanText(input.address);
  if (address.length > LIMITS.addressMax) {
    errors.address = `The address is too long (at most ${LIMITS.addressMax} characters).`;
  }

  return { value: { closureDate, closureAmount, address: address || undefined }, errors };
}

// Why a certificate is being cancelled. Kept on the record for ever.
function checkReason(body) {
  const reason = cleanText(asObject(body).reason);
  const errors = {};
  if (!reason) errors.reason = 'Enter the reason.';
  else if (reason.length < LIMITS.reasonMin) errors.reason = `The reason is too short (at least ${LIMITS.reasonMin} characters).`;
  else if (reason.length > LIMITS.reasonMax) errors.reason = `The reason is too long (at most ${LIMITS.reasonMax} characters).`;
  return { value: reason, errors };
}

// The certificate number the screen was showing. The change is applied only if it is still the active one.
// It is not a form field: a missing one means the screen is broken or out of date.
function readExpectedCertificateNo(body) {
  const value = asObject(body).certificateNo;
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'Reload the report and try again.');
  }
  return value.trim();
}

// What each action may receive. Every wrong field is reported at once, so staff fix them in one go.
function readIssueInput(body, context) {
  const details = checkDetails(body, context);
  failIfAny(details.errors);
  return details.value;
}

function readCancelInput(body) {
  const expectedNo = readExpectedCertificateNo(body);
  const reason = checkReason(body);
  failIfAny(reason.errors);
  return { expectedNo, reason: reason.value };
}

function readReissueInput(body, context) {
  const expectedNo = readExpectedCertificateNo(body);
  const reason = checkReason(body);
  const details = checkDetails(body, context);
  failIfAny({ ...reason.errors, ...details.errors });
  return { expectedNo, reason: reason.value, details: details.value };
}

module.exports = { LIMITS, readIssueInput, readCancelInput, readReissueInput };
