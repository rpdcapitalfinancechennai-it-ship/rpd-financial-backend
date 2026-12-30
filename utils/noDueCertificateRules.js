const { HttpError } = require('./httpError');

// The rules for what staff may type into the No Due Certificate forms (FD and Loan alike).
// The limits are also sent to the screen (see `limits` in the certificate view), so the form
// and the server can never disagree about them.
const LIMITS = {
  amountMax: 100000000000, // a typing-mistake guard, far above any real deposit or loan
  addressMax: 250, // keeps the certificate on one page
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

// The calendar day of a saved date, as 'YYYY-MM-DD' (in UTC, the way days are saved and printed).
const dayOf = (date) => new Date(date).toISOString().slice(0, 10);

const dayText = (date) => {
  const [year, month, day] = dayOf(date).split('-');
  return `${day}/${month}/${year}`;
};

function failIfAny(errors) {
  if (Object.keys(errors).length) {
    throw new HttpError(400, 'Please correct the highlighted fields.', errors);
  }
}

// The closure date and the closure amount: the two values staff give when issuing and may change later.
// ONE check, used by issue and by edit, so the two can never disagree.
// `labels` (the words for the messages) come from the record type, `depositDate` from the record.
function checkClosure(input, { labels, depositDate }) {
  const errors = {};

  const closureDate = parseDay(input.closureDate);
  if (!closureDate) {
    errors.closureDate = `Enter the ${labels.dateNoun} as a real date.`;
  } else if (depositDate && dayOf(closureDate) < dayOf(depositDate)) {
    errors.closureDate = `The ${labels.dateNoun} cannot be before the ${labels.startNoun} (${dayText(depositDate)}).`;
  }

  const closureAmount = parseAmount(input.closureAmount);
  if (closureAmount === null) {
    errors.closureAmount = `Enter the ${labels.amountNoun}: more than 0, with at most 2 decimals.`;
  }

  return { value: { closureDate, closureAmount }, errors };
}

// The address printed on the certificate: cleaned and checked against the length limit. What a blank one
// means is up to the caller (issue leaves any existing address alone; edit clears it to blank).
function checkAddress(input) {
  const address = cleanText(input.address);
  const errors = {};
  if (address.length > LIMITS.addressMax) {
    errors.address = `The address is too long (at most ${LIMITS.addressMax} characters).`;
  }
  return { value: address, errors };
}

// Some record types ask the signed-in person to confirm something before a certificate is issued
// (a loan: "fully repaid"). The type describes it as { field, message }, see config/noDueCertificateTypes.js.
// Only the real boolean true counts: "true", 1 or "yes" do not.
function checkConfirmation(input, confirmation) {
  if (!confirmation) return { value: {}, errors: {} };
  if (input[confirmation.field] === true) return { value: { [confirmation.field]: true }, errors: {} };
  return { value: {}, errors: { [confirmation.field]: confirmation.message } };
}

// The certificate number the screen was showing. The change is applied only if it is still the current one.
// It is not a form field: a missing one means the screen is broken or out of date.
// `source` is the request body (edit) or the query string (delete).
function readExpectedCertificateNo(source) {
  const value = asObject(source).certificateNo;
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'Reload the report and try again.');
  }
  return value.trim();
}

// What each action may receive. Every wrong field is reported at once, so staff fix them in one go.
// Fields that an action does not use are ignored, whatever the request carries.

// Issue: date, amount, address, and the type's confirmation (if it has one).
// `context` = { labels, depositDate, confirmation }, built from the record and its type.
function readIssueInput(body, context) {
  const input = asObject(body);
  const closure = checkClosure(input, context);
  const address = checkAddress(input);
  const confirmed = checkConfirmation(input, context.confirmation);
  failIfAny({ ...closure.errors, ...address.errors, ...confirmed.errors });
  return { ...closure.value, address: address.value, confirmed: confirmed.value };
}

// Edit: the certificate number the screen shows, and the new date, amount and (if given) address. A body with
// no `address` key at all means "do not touch the address" (addressGiven: false) rather than "clear it", so a
// caller that does not know about addresses, such as an older client, can never wipe one just by omitting it.
function readEditInput(body, context) {
  const input = asObject(body);
  const expectedNo = readExpectedCertificateNo(input);
  const closure = checkClosure(input, context);
  const address = checkAddress(input);
  failIfAny({ ...closure.errors, ...address.errors });
  const addressGiven = Object.prototype.hasOwnProperty.call(input, 'address');
  return { expectedNo, ...closure.value, address: address.value, addressGiven };
}

// Delete: only the certificate number the screen shows, taken from the query string.
function readDeleteInput(query) {
  return { expectedNo: readExpectedCertificateNo(query) };
}

module.exports = { LIMITS, dayOf, cleanText, readIssueInput, readEditInput, readDeleteInput };
