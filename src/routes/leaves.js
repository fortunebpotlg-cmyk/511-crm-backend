const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');

const router = Router();

router.use(authenticate);

/**
 * POST /api/leaves — Employee submits a leave request
 */
router.post('/', async (req, res, next) => {
  try {
    const { type, startDate, endDate, reason } = req.body;

    if (!type || !startDate || !endDate || !reason) {
      return res.status(400).json({ error: 'type, startDate, endDate, and reason are required' });
    }

    const validTypes = ['SICK', 'PERSONAL', 'ANNUAL', 'UNPAID', 'OTHER'];
    if (!validTypes.includes(type)) {
      return res.status(400).json({ error: `Invalid leave type. Allowed: ${validTypes.join(', ')}` });
    }

    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (!employee) return res.status(403).json({ error: 'No employee profile found' });

    const start = new Date(startDate);
    const end = new Date(endDate);
    if (end < start) return res.status(400).json({ error: 'endDate must be after startDate' });

    const leave = await prisma.$transaction(async (tx) => {
      const created = await tx.leaveRequest.create({
        data: {
          employeeId: employee.id,
          type,
          startDate: start,
          endDate: end,
          reason,
        },
        include: { employee: { include: { user: { select: { id: true, name: true } } } } },
      });

      await logAudit(tx, {
        tableName: 'leave_requests',
        recordId: created.id,
        action: 'INSERT',
        oldData: null,
        newData: created,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return created;
    });

    res.status(201).json({ leave });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/leaves — Get leave requests
 * Employee: own requests. HR/Admin: all requests. Filterable.
 */
router.get('/', async (req, res, next) => {
  try {
    const where = {};

    if (['FRONTER', 'VERIFIER'].includes(req.user.role)) {
      const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
      if (!employee) return res.json({ leaves: [] });
      where.employeeId = employee.id;
    }

    if (req.query.status) where.status = req.query.status;
    if (req.query.employeeId) where.employeeId = req.query.employeeId;

    const leaves = await prisma.leaveRequest.findMany({
      where,
      include: {
        employee: { include: { user: { select: { id: true, name: true, username: true } } } },
        reviewedBy: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ leaves });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/leaves/:id/review — HR/Admin approves or rejects
 */
router.put('/:id/review', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { status, reviewNote } = req.body;

    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ error: 'status must be APPROVED or REJECTED' });
    }

    const old = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Leave request not found' });
    if (old.status !== 'PENDING') return res.status(400).json({ error: 'Already reviewed' });

    const leave = await prisma.$transaction(async (tx) => {
      const updated = await tx.leaveRequest.update({
        where: { id: req.params.id },
        data: {
          status,
          reviewedById: req.user.id,
          reviewedAt: new Date(),
          reviewNote: reviewNote || null,
        },
        include: {
          employee: { include: { user: { select: { id: true, name: true } } } },
          reviewedBy: { select: { id: true, name: true } },
        },
      });

      await logAudit(tx, {
        tableName: 'leave_requests',
        recordId: req.params.id,
        action: 'UPDATE',
        oldData: old,
        newData: updated,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return updated;
    });

    res.json({ leave });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/leaves/:id — Employee cancels own pending request
 */
router.delete('/:id', async (req, res, next) => {
  try {
    const old = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Leave request not found' });

    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (old.employeeId !== employee?.id && !['HR', 'ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    if (old.status !== 'PENDING') return res.status(400).json({ error: 'Can only cancel pending requests' });

    await prisma.$transaction(async (tx) => {
      await tx.leaveRequest.delete({ where: { id: req.params.id } });
      await logAudit(tx, {
        tableName: 'leave_requests',
        recordId: req.params.id,
        action: 'DELETE',
        oldData: old,
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });
    res.json({ message: 'Leave request cancelled' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
