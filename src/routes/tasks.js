const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');

const router = Router();
router.use(authenticate);

/**
 * GET /api/tasks
 * Users see tasks they created or are assigned to.
 * Admin/HR/Super Admin see all tasks.
 */
router.get('/', async (req, res, next) => {
  try {
    const { status, assignedToId, campaignId } = req.query;
    const where = {};

    if (status) where.status = status;
    if (assignedToId) where.assignedToId = assignedToId;
    if (campaignId) where.campaignId = campaignId;

    const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'HR', 'MANAGER'].includes(req.user.role);
    if (!isAdmin) {
      where.OR = [
        { createdById: req.user.id },
        { assignedToId: req.user.id },
      ];
    }

    const tasks = await prisma.task.findMany({
      where,
      include: {
        createdBy: { select: { id: true, name: true, role: true } },
        assignedTo: { select: { id: true, name: true, role: true } },
        campaign: { select: { id: true, name: true } },
      },
      orderBy: [
        { priority: 'desc' },
        { createdAt: 'desc' },
      ],
    });

    res.json({ tasks });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/tasks
 * Create a task. Admin/HR/Manager can assign to anyone.
 * Others can only create for themselves.
 */
router.post('/', requireRole('ADMIN', 'SUPER_ADMIN', 'HR', 'MANAGER'), async (req, res, next) => {
  try {
    const { title, description, priority, assignedToId, campaignId, dueDate } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Title is required' });
    }

    if (assignedToId) {
      const user = await prisma.user.findUnique({ where: { id: assignedToId } });
      if (!user) return res.status(404).json({ error: 'Assignee not found' });
    }

    const task = await prisma.$transaction(async (tx) => {
      const t = await tx.task.create({
        data: {
          title: title.trim(),
          description: description || null,
          priority: priority || 'MEDIUM',
          createdById: req.user.id,
          assignedToId: assignedToId || null,
          campaignId: campaignId || null,
          dueDate: dueDate ? new Date(dueDate) : null,
        },
        include: {
          createdBy: { select: { id: true, name: true, role: true } },
          assignedTo: { select: { id: true, name: true, role: true } },
          campaign: { select: { id: true, name: true } },
        },
      });

      await logAudit(tx, {
        tableName: 'tasks',
        recordId: t.id,
        action: 'INSERT',
        oldData: null,
        newData: t,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return t;
    });

    res.status(201).json({ task });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/tasks/:id
 * Update task status, priority, or reassign.
 */
router.put('/:id', async (req, res, next) => {
  try {
    const { status, priority, assignedToId, title, description, dueDate } = req.body;

    const old = await prisma.task.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Task not found' });

    const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'HR', 'MANAGER'].includes(req.user.role);
    const isAssignee = old.assignedToId === req.user.id;
    const isCreator = old.createdById === req.user.id;

    if (!isAdmin && !isAssignee && !isCreator) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const updateData = {};
    if (status !== undefined) updateData.status = status;
    if (priority !== undefined && isAdmin) updateData.priority = priority;
    if (assignedToId !== undefined && isAdmin) updateData.assignedToId = assignedToId || null;
    if (title !== undefined && isAdmin) updateData.title = title.trim();
    if (description !== undefined && isAdmin) updateData.description = description || null;
    if (dueDate !== undefined && isAdmin) updateData.dueDate = dueDate ? new Date(dueDate) : null;

    const task = await prisma.$transaction(async (tx) => {
      const updated = await tx.task.update({
        where: { id: req.params.id },
        data: updateData,
        include: {
          createdBy: { select: { id: true, name: true, role: true } },
          assignedTo: { select: { id: true, name: true, role: true } },
          campaign: { select: { id: true, name: true } },
        },
      });

      await logAudit(tx, {
        tableName: 'tasks',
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

    res.json({ task });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/tasks/:id
 */
router.delete('/:id', requireRole('ADMIN', 'SUPER_ADMIN', 'HR'), async (req, res, next) => {
  try {
    const old = await prisma.task.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Task not found' });

    await prisma.$transaction(async (tx) => {
      await tx.task.delete({ where: { id: req.params.id } });

      await logAudit(tx, {
        tableName: 'tasks',
        recordId: req.params.id,
        action: 'DELETE',
        oldData: old,
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });

    res.json({ message: 'Task deleted' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
