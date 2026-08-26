const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');
const notificationService = require('../services/notificationService');

const router = Router();

router.use(authenticate);

/**
 * PUT /api/docks/:id
 * Edit dock amount/reason (only if PENDING and not yet approved by admin).
 */
router.put('/:id', requireRole('HR', 'ADMIN', 'SUPER_ADMIN', 'QC'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, reason } = req.body;

    const dock = await prisma.dock.findUnique({ where: { id } });
    if (!dock) return res.status(404).json({ error: 'Dock not found' });
    if (dock.status !== 'PENDING') return res.status(400).json({ error: 'Can only edit pending docks' });
    if (dock.approvedById) return res.status(400).json({ error: 'Cannot edit after admin approval' });

    const updateData = {};
    if (amount !== undefined) updateData.amount = parseFloat(amount);
    if (reason !== undefined) updateData.reason = reason;

    const updated = await prisma.$transaction(async (tx) => {
      const d = await tx.dock.update({ where: { id }, data: updateData });
      await logAudit(tx, {
        tableName: 'docks', recordId: id, action: 'UPDATE',
        oldData: dock, newData: d,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });
      return d;
    });

    res.json({ dock: updated });
  } catch (err) { next(err); }
});

/**
 * DELETE /api/docks/:id
 * Delete dock (only if PENDING, only by HR/Admin/SuperAdmin who created it or Admin+).
 */
router.delete('/:id', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const dock = await prisma.dock.findUnique({ where: { id } });
    if (!dock) return res.status(404).json({ error: 'Dock not found' });
    if (dock.status !== 'PENDING') return res.status(400).json({ error: 'Can only delete pending docks' });

    // Only creator or Admin+ can delete
    if (dock.createdById !== req.user.id && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    await prisma.$transaction(async (tx) => {
      await logAudit(tx, {
        tableName: 'docks', recordId: id, action: 'DELETE',
        oldData: dock, newData: null,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });
      await tx.dock.delete({ where: { id } });
    });

    res.json({ message: 'Dock deleted' });
  } catch (err) { next(err); }
});

/**
 * GET /api/docks
 */
router.get('/', requireRole('HR', 'ADMIN', 'SUPER_ADMIN', 'MANAGER', 'QC'), async (req, res, next) => {
  try {
    const { employeeId, status, dockType, page = 1, pageSize = 50 } = req.query;
    const where = {};
    if (employeeId) where.employeeId = employeeId;
    if (status) where.status = status;
    if (dockType) where.dockType = dockType;

    const skip = (parseInt(page) - 1) * parseInt(pageSize);
    const [docks, total] = await Promise.all([
      prisma.dock.findMany({
        where,
        include: {
          employee: { include: { user: { select: { id: true, name: true } } } },
          createdBy: { select: { id: true, name: true } },
          approvedBy: { select: { id: true, name: true } },
          hrApprovedBy: { select: { id: true, name: true } },
          fronterApprovedBy: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(pageSize),
      }),
      prisma.dock.count({ where }),
    ]);

    res.json({ docks, total, page: parseInt(page), pageSize: parseInt(pageSize) });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/docks/my
 */
router.get('/my', async (req, res, next) => {
  try {
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (!employee) return res.json({ docks: [] });

    const docks = await prisma.dock.findMany({
      where: { employeeId: employee.id },
      include: {
        createdBy: { select: { id: true, name: true } },
        approvedBy: { select: { id: true, name: true } },
        hrApprovedBy: { select: { id: true, name: true } },
        fronterApprovedBy: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ docks });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/docks
 * HR creates standard dock (dock_type=HR). QC creates QC dock (dock_type=QC).
 */
router.post('/', requireRole('HR', 'QC'), async (req, res, next) => {
  try {
    const { employeeId, amount, reason, dockType } = req.body;

    if (!employeeId || !amount || !reason) {
      return res.status(400).json({ error: 'employeeId, amount, and reason are required' });
    }

    const type = req.user.role === 'QC' ? 'QC' : (dockType || 'HR');
    if (!['HR', 'QC'].includes(type)) {
      return res.status(400).json({ error: 'Invalid dockType. Allowed: HR, QC' });
    }

    const dock = await prisma.$transaction(async (tx) => {
      const d = await tx.dock.create({
        data: {
          employeeId,
          createdById: req.user.id,
          amount: parseFloat(amount),
          reason,
          dockType: type,
        },
        include: {
          employee: { include: { user: { select: { id: true, name: true } } } },
        },
      });

      await logAudit(tx, {
        tableName: 'docks',
        recordId: d.id,
        action: 'INSERT',
        oldData: null,
        newData: d,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return d;
    });

    // Notify affected employee
    await notificationService.notify(req.app, dock.employee.user.id, {
      title: 'New dock created',
      message: `A ${type} dock of PKR ${amount} has been created: ${reason}`,
      type: 'dock_created',
      referenceType: 'docks',
      referenceId: dock.id,
    });

    // For QC docks, also notify HR
    if (type === 'QC') {
      const hrUsers = await prisma.user.findMany({ where: { role: 'HR' }, select: { id: true } });
      for (const hr of hrUsers) {
        await notificationService.notify(req.app, hr.id, {
          title: 'QC dock pending HR approval',
          message: `A QC dock of PKR ${amount} for ${dock.employee.user.name} requires your approval`,
          type: 'dock_hr_approval_needed',
          referenceType: 'docks',
          referenceId: dock.id,
        });
      }
    }

    res.status(201).json({ dock });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/docks/:id/acknowledge
 * Employee acknowledges an HR dock.
 */
router.post('/:id/acknowledge', async (req, res, next) => {
  try {
    const dock = await prisma.dock.findUnique({
      where: { id: req.params.id },
      include: { employee: true },
    });

    if (!dock) return res.status(404).json({ error: 'Dock not found' });
    if (dock.employee.userId !== req.user.id) {
      return res.status(403).json({ error: 'Can only acknowledge your own docks' });
    }
    if (dock.employeeAcknowledged) {
      return res.status(400).json({ error: 'Dock already acknowledged' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const old = { ...dock };
      const d = await tx.dock.update({
        where: { id: req.params.id },
        data: {
          employeeAcknowledged: true,
          acknowledgedAt: new Date(),
        },
      });

      await logAudit(tx, {
        tableName: 'docks',
        recordId: req.params.id,
        action: 'UPDATE',
        oldData: old,
        newData: d,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return d;
    });

    // Notify admins that dock was acknowledged
    const admins = await prisma.user.findMany({
      where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } },
      select: { id: true },
    });
    for (const admin of admins) {
      await notificationService.notify(req.app, admin.id, {
        title: 'Dock acknowledged',
        message: `Dock of PKR ${dock.amount} has been acknowledged by the employee`,
        type: 'dock_acknowledged',
        referenceType: 'docks',
        referenceId: dock.id,
      });
    }

    res.json({ dock: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/docks/:id/hr-approve
 * QC dock: HR approval step.
 */
router.post('/:id/hr-approve', requireRole('HR'), async (req, res, next) => {
  try {
    const dock = await prisma.dock.findUnique({ where: { id: req.params.id } });
    if (!dock) return res.status(404).json({ error: 'Dock not found' });
    if (dock.dockType !== 'QC') return res.status(400).json({ error: 'HR approval only applies to QC docks' });
    if (dock.hrApprovedById) return res.status(400).json({ error: 'Already HR-approved' });

    const updated = await prisma.$transaction(async (tx) => {
      const d = await tx.dock.update({
        where: { id: req.params.id },
        data: { hrApprovedById: req.user.id, hrApprovedAt: new Date() },
      });

      await logAudit(tx, {
        tableName: 'docks', recordId: req.params.id, action: 'UPDATE',
        oldData: dock, newData: d,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });

      return d;
    });

    // Notify the affected employee
    const employee = await prisma.employee.findUnique({
      where: { id: dock.employeeId },
      select: { userId: true },
    });
    await notificationService.notify(req.app, employee.userId, {
      title: 'QC dock — HR approved',
      message: `Your QC dock of PKR ${dock.amount} has been approved by HR. Please acknowledge.`,
      type: 'dock_fronter_approval_needed',
      referenceType: 'docks',
      referenceId: dock.id,
    });

    res.json({ dock: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/docks/:id/fronter-approve
 * QC dock: employee acknowledgment step.
 */
router.post('/:id/fronter-approve', async (req, res, next) => {
  try {
    const dock = await prisma.dock.findUnique({
      where: { id: req.params.id },
      include: { employee: true },
    });

    if (!dock) return res.status(404).json({ error: 'Dock not found' });
    if (dock.dockType !== 'QC') return res.status(400).json({ error: 'Only applies to QC docks' });
    if (!dock.hrApprovedById) return res.status(400).json({ error: 'HR must approve first' });
    if (dock.fronterApprovedById) return res.status(400).json({ error: 'Already acknowledged by employee' });
    if (dock.employee.userId !== req.user.id) {
      return res.status(403).json({ error: 'Can only acknowledge your own docks' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const d = await tx.dock.update({
        where: { id: req.params.id },
        data: { fronterApprovedById: req.user.id, fronterApprovedAt: new Date() },
      });

      await logAudit(tx, {
        tableName: 'docks', recordId: req.params.id, action: 'UPDATE',
        oldData: dock, newData: d,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });

      return d;
    });

    // Notify admins for final approval
    const admins = await prisma.user.findMany({
      where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } },
      select: { id: true },
    });
    for (const admin of admins) {
      await notificationService.notify(req.app, admin.id, {
        title: 'QC dock — pending final approval',
        message: `QC dock of PKR ${dock.amount} for ${dock.employee.userId} is ready for final approval`,
        type: 'dock_final_approval_needed',
        referenceType: 'docks',
        referenceId: dock.id,
      });
    }

    res.json({ dock: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/docks/:id/admin-approve
 * Final approval: sets status=APPROVED or REJECTED.
 * CRUCIAL: status stays Pending through HR approval and Fronter acknowledgment.
 * Only flips to Approved/Rejected at this step.
 */
router.post('/:id/admin-approve', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { action } = req.body; // 'APPROVED' or 'REJECTED'
    if (!['APPROVED', 'REJECTED'].includes(action)) {
      return res.status(400).json({ error: 'action must be APPROVED or REJECTED' });
    }

    const dock = await prisma.dock.findUnique({ where: { id: req.params.id } });
    if (!dock) return res.status(404).json({ error: 'Dock not found' });

    // For QC docks, verify the full chain is complete before approving
    if (dock.dockType === 'QC') {
      if (!dock.hrApprovedById) {
        return res.status(400).json({ error: 'HR must approve first' });
      }
      if (!dock.fronterApprovedById) {
        return res.status(400).json({ error: 'Employee must acknowledge first' });
      }
    }

    // For HR docks, verify employee has acknowledged
    if (dock.dockType === 'HR') {
      if (!dock.employeeAcknowledged) {
        return res.status(400).json({ error: 'Employee must acknowledge first' });
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const d = await tx.dock.update({
        where: { id: req.params.id },
        data: {
          status: action,
          approvedById: req.user.id,
          approvedAt: new Date(),
        },
      });

      await logAudit(tx, {
        tableName: 'docks', recordId: req.params.id, action: 'UPDATE',
        oldData: dock, newData: d,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });

      return d;
    });

    // Notify affected employee
    const employee = await prisma.employee.findUnique({
      where: { id: dock.employeeId },
      select: { userId: true },
    });
    await notificationService.notify(req.app, employee.userId, {
      title: `Dock ${action.toLowerCase()}`,
      message: `Your dock of PKR ${dock.amount} has been ${action.toLowerCase()}`,
      type: 'dock_final_decision',
      referenceType: 'docks',
      referenceId: dock.id,
    });

    res.json({ dock: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/docks/pending-acknowledgment
 * Returns unacknowledged docks for current user (for blocking modal).
 */
router.get('/pending-acknowledgment', async (req, res, next) => {
  try {
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (!employee) return res.json({ docks: [] });

    const docks = await prisma.dock.findMany({
      where: {
        employeeId: employee.id,
        employeeAcknowledged: false,
        status: 'PENDING',
      },
    });

    res.json({ docks });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
