const jwt = require('jsonwebtoken');
const prisma = require('../lib/prisma');
const config = require('../config');

/**
 * authenticate — verifies JWT from Authorization header, attaches user to req.
 * Also handles impersonation: if the JWT contains impersonatorId, that is saved
 * so audit logs record the real actor.
 */
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing or invalid authorization header' });
    }

    const token = header.slice(7);
    const payload = jwt.verify(token, config.jwtSecret);

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, name: true, username: true, role: true },
    });

    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    // Attach user + optional impersonator info for audit trail
    req.user = user;
    req.impersonatorId = payload.impersonatorId || null;

    next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Invalid token' });
    }
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired' });
    }
    next(err);
  }
}

module.exports = authenticate;
