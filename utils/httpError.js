// An error that already knows which HTTP status to answer with.
// `fields` carries one message per form field, so the screen can show each message next to its field.
class HttpError extends Error {
  constructor(status, message, fields) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (fields) this.fields = fields;
  }
}

module.exports = { HttpError };
