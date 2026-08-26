const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');

const router = Router();

router.use(authenticate);
router.use(requireRole('SUPER_ADMIN', 'ADMIN'));

/**
 * GET /api/audit
 * SUPER_ADMIN only. Paginated, filterable by table, action, user, date range.
 */
router.get('/', async (req, res, next) => {
  try {
    const { tableName, action, username, userId, dateFrom, dateTo, startDate, endDate, page = 1, pageSize = 50 } = req.query;

    const where = {};
    if (tableName) where.tableName = tableName;
    if (action) where.action = action;
    if (userId) where.userId = userId;
    if (username) where.username = { contains: username };

    const from = dateFrom || startDate;
    const to = dateTo || endDate;
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from);
      if (to) where.createdAt.lte = new Date(to + 'T23:59:59.999Z');
    }

    const skip = (parseInt(page) - 1) * parseInt(pageSize);
    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(pageSize),
      }),
      prisma.auditLog.count({ where }),
    ]);

    res.json({ logs, total, page: parseInt(page), pageSize: parseInt(pageSize) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
