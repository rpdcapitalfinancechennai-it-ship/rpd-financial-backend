const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { JWT_SECRET } = require('../config/jwt');

// Lets a request through only with a valid login token ("Authorization: Bearer <token>").
// Used on actions that issue, edit or delete a document. Sets req.user for the audit trail.
async function requireAuth(req, res, next) {
  const [scheme, token] = (req.get('authorization') || '').split(' ');
  const reject = (message) => {
    res.set('WWW-Authenticate', 'Bearer'); // RFC 9110: a 401 names the way to sign in
    return res.status(401).json({ error: message });
  };

  if (scheme !== 'Bearer' || !token) return reject('Please sign in to do this.');

  try {
    // Only the algorithm the login route signs with is accepted (RFC 8725).
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    const user = await User.findById(payload.id).select('email name').lean();
    if (!user) return reject('Please sign in again.');
    req.user = { id: String(user._id), email: user.email, name: user.name };
    return next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError' || err.name === 'NotBeforeError') {
      return reject('Your login has expired. Please sign in again.');
    }
    // A correctly signed token whose id is not even a valid user id (the lookup cannot read it) names no user: the same as an unknown user.
    if (err.name === 'CastError') return reject('Please sign in again.');
    return next(err);
  }
}

module.exports = requireAuth;
