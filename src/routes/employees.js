const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');

const router = Router();

router.use(authenticate);
router.use(requireRole('HR', 'ADMIN', 'SUPER_ADMIN', 'MANAGER'));

/**
 * GET /api/employees
 */
router.get('/', async (req, res, next) => {
  try {
    const { isActive } = req.query;
    const where = {};
    if (isActive !== undefined) where.isActive = isActive === 'true';

    const employees = await prisma.employee.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, username: true, role: true, email: true } },
        campaignAssignments: {
          include: { campaign: { select: { id: true, name: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ employees });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/employees/:id
 */
router.get('/:id', async (req, res, next) => {
  try {
    const employee = await prisma.employee.findUnique({
      where: { id: req.params.id },
      include: {
        user: { select: { id: true, name: true, username: true, role: true, email: true } },
        campaignAssignments: {
          include: { campaign: { select: { id: true, name: true } } },
        },
      },
    });

    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    res.json({ employee });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/employees
 * Creates an employee linked to an existing user.
 */
router.post('/', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { userId, baseSalary, attendanceBonus, phone, joiningDate } = req.body;

    if (!userId || baseSalary == null) {
      return res.status(400).json({ error: 'userId and baseSalary are required' });
    }

    // Check user exists
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Check no employee already linked
    const existing = await prisma.employee.findUnique({ where: { userId } });
    if (existing) return res.status(409).json({ error: 'User already has an employee record' });

    const employee = await prisma.$transaction(async (tx) => {
      const emp = await tx.employee.create({
        data: {
          userId,
          baseSalary: parseFloat(baseSalary),
          attendanceBonus: parseFloat(attendanceBonus || 0),
          phone: phone || null,
          joiningDate: joiningDate ? new Date(joiningDate) : null,
        },
      });

      await logAudit(tx, {
        tableName: 'employees',
        recordId: emp.id,
        action: 'INSERT',
        oldData: null,
        newData: emp,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return emp;
    });

    res.status(201).json({ employee });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/employees/:id
 */
router.put('/:id', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { baseSalary, attendanceBonus, phone, joiningDate, isActive, email } = req.body;

    const old = await prisma.employee.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Employee not found' });

    const updateData = {};
    if (baseSalary !== undefined) updateData.baseSalary = parseFloat(baseSalary);
    if (attendanceBonus !== undefined) updateData.attendanceBonus = parseFloat(attendanceBonus);
    if (phone !== undefined) updateData.phone = phone;
    if (joiningDate !== undefined) updateData.joiningDate = joiningDate ? new Date(joiningDate) : null;
    if (isActive !== undefined) updateData.isActive = isActive;

    const employee = await prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({ where: { id: req.params.id }, data: updateData });

      if (email !== undefined && old.userId) {
        await tx.user.update({ where: { id: old.userId }, data: { email: email || null } });
      }

      await logAudit(tx, {
        tableName: 'employees',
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

    res.json({ employee });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/employees/:id — soft delete (set is_active = false)
 */
router.delete('/:id', requireRole('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const old = await prisma.employee.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Employee not found' });

    const employee = await prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({
        where: { id: req.params.id },
        data: { isActive: false },
      });

      await logAudit(tx, {
        tableName: 'employees',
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

    res.json({ message: 'Employee deactivated', employee });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
