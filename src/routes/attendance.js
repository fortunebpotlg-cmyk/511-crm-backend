const { Router } = require('express');
const prisma = require('../lib/prisma');
const { csvEscape } = require('../lib/csv');
const { logAudit } = require('../services/auditService');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');

const router = Router();

router.use(authenticate);

/**
 * GET /api/attendance
 * Filter by employee, month, year.
 */
router.get('/', requireRole('HR', 'ADMIN', 'SUPER_ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const { employeeId, month, year } = req.query;
    const where = {};

    if (employeeId) where.employeeId = employeeId;
    if (month && year) {
      const startDate = new Date(parseInt(year), parseInt(month) - 1, 1);
      const endDate = new Date(parseInt(year), parseInt(month), 0);
      where.date = { gte: startDate, lte: endDate };
    }

    const attendance = await prisma.attendance.findMany({
      where,
      include: {
        employee: {
          include: { user: { select: { id: true, name: true } } },
        },
      },
      orderBy: { date: 'desc' },
    });

    res.json({ attendance });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/attendance/my
 * Own attendance.
 */
router.get('/my', async (req, res, next) => {
  try {
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (!employee) return res.json({ attendance: [] });

    const attendance = await prisma.attendance.findMany({
      where: { employeeId: employee.id },
      orderBy: { date: 'desc' },
    });

    res.json({ attendance });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/attendance
 * Set/override attendance for a date.
 */
router.post('/', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, date, status } = req.body;

    if (!employeeId || !date || !status) {
      return res.status(400).json({ error: 'employeeId, date, and status are required' });
    }

    const validStatuses = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${validStatuses.join(', ')}` });
    }

    const attendance = await prisma.attendance.upsert({
      where: {
        employeeId_date: { employeeId, date: new Date(date) },
      },
      update: { status },
      create: { employeeId, date: new Date(date), status },
    });

    logAudit(prisma, {
      tableName: 'attendance',
      recordId: attendance.id,
      action: 'UPDATE',
      oldData: null,
      newData: { id: attendance.id, employeeId, date: new Date(date).toISOString(), status },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.json({ attendance });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/attendance/bulk
 * Bulk set for multiple employees/dates.
 */
router.post('/bulk', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { records } = req.body;

    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).json({ error: 'records must be a non-empty array' });
    }

    const validStatuses = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE'];
    const invalid = records.find((r) => !validStatuses.includes(r.status));
    if (invalid) {
      return res.status(400).json({ error: `Invalid status "${invalid.status}". Allowed: ${validStatuses.join(', ')}` });
    }

    const created = [];
    for (const rec of records) {
      const attendance = await prisma.attendance.upsert({
        where: {
          employeeId_date: { employeeId: rec.employeeId, date: new Date(rec.date) },
        },
        update: { status: rec.status },
        create: { employeeId: rec.employeeId, date: new Date(rec.date), status: rec.status },
      });
      created.push(attendance);
    }

    res.json({ attendance: created, count: created.length });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/attendance
 * Remove attendance record for a specific employee + date.
 */
router.delete('/', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, date } = req.body;

    if (!employeeId || !date) {
      return res.status(400).json({ error: 'employeeId and date are required' });
    }

    const existing = await prisma.attendance.findUnique({
      where: { employeeId_date: { employeeId, date: new Date(date) } },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Attendance record not found' });
    }

    await prisma.attendance.delete({
      where: { employeeId_date: { employeeId, date: new Date(date) } },
    });

    logAudit(prisma, {
      tableName: 'attendance',
      recordId: existing.id,
      action: 'DELETE',
      oldData: existing,
      newData: null,
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.json({ message: 'Attendance record deleted' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/attendance/export
 */
router.post('/export', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, month, year } = req.body;
    const where = {};
    if (employeeId) where.employeeId = employeeId;
    if (month && year) {
      const startDate = new Date(year, month - 1, 1);
      const endDate = new Date(year, month, 0);
      where.date = { gte: startDate, lte: endDate };
    }

    const attendance = await prisma.attendance.findMany({
      where,
      include: { employee: { include: { user: { select: { name: true } } } } },
      orderBy: { date: 'desc' },
    });

    const headers = ['Employee', 'Date', 'Status'];
    const rows = attendance.map((a) => [
      a.employee.user.name,
      a.date.toISOString().split('T')[0],
      a.status,
    ]);

    const csv = [headers.map(csvEscape).join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance.csv"');
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
