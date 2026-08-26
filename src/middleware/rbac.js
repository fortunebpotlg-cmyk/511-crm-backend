/**
 * requireRole — middleware factory that checks req.user.role against allowed roles.
 * Must be used after authenticate middleware.
 *
 * Usage:
 *   router.get('/admin-only', authenticate, requireRole('ADMIN', 'SUPER_ADMIN'), handler)
 */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: 'Forbidden',
        message: `Role '${req.user.role}' is not authorized for this action`,
      });
    }

    next();
  };
}

module.exports = requireRole;
