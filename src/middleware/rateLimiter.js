const { rateLimit } = require('express-rate-limit');

/**
 * loginLimiter — disabled (no restrictions on login attempts).
 */
const loginLimiter = (req, res, next) => next();

/**
 * globalLimiter — max 200 requests per minute per IP for all non-auth endpoints.
 */
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
  validate: false,
  skip: (req) => req.path === '/api/auth/login' || req.path === '/api/sse',
});

module.exports = { loginLimiter, globalLimiter };
