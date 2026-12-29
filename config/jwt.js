// The login secret, read once. Both the login route (signs the token) and the sign-in check
// (verifies it) take it from here, so they can never use different values.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is not set. Create a .env file (see .env.example).');
}

module.exports = { JWT_SECRET };
