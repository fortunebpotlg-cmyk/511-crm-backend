const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');

const router = Router();

router.use(authenticate);

/**
 * POST /api/targets — Set a target (Admin/Super Admin)
 * Body: { campaignId, employeeId?, period, targetLeads }
 * employeeId null = campaign-wide target
 */
router.post('/', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { campaignId, employeeId, period, targetLeads } = req.body;

    if (!campaignId || !period || !targetLeads) {
      return res.status(400).json({ error: 'campaignId, period, and targetLeads are required' });
    }

    const target = await prisma.$transaction(async (tx) => {
      const existing = await tx.campaignTarget.findFirst({
        where: {
          campaignId,
          period,
          employeeId: employeeId || null,
        },
      });

      let result;
      if (existing) {
        result = await tx.campaignTarget.update({
          where: { id: existing.id },
          data: { targetLeads: parseInt(targetLeads) },
        });
      } else {
        result = await tx.campaignTarget.create({
          data: {
            campaignId,
            employeeId: employeeId || null,
            period,
            targetLeads: parseInt(targetLeads),
          },
        });
      }

      await logAudit(tx, {
        tableName: 'campaign_targets',
        recordId: result.id,
        action: existing ? 'UPDATE' : 'INSERT',
        oldData: existing || null,
        newData: result,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return result;
    });

    res.status(201).json({ target });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/targets — List targets with actuals
 * Query: campaignId, period, employeeId
 */
router.get('/', async (req, res, next) => {
  try {
    const where = {};
    if (req.query.campaignId) where.campaignId = req.query.campaignId;
    if (req.query.period) where.period = req.query.period;
    if (req.query.employeeId) where.employeeId = req.query.employeeId;

    const targets = await prisma.campaignTarget.findMany({
      where,
      include: {
        campaign: { select: { id: true, name: true } },
        employee: { include: { user: { select: { id: true, name: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Calculate actual leads for each target
    const results = await Promise.all(targets.map(async (t) => {
      let actualLeads = t.actualLeads;

      // Recalculate from leads if needed
      if (t.period) {
        const [yearStr, weekOrMonth] = t.period.split('-');
        const year = parseInt(yearStr);
        let startDate, endDate;

        if (weekOrMonth.startsWith('W')) {
          const weekNum = parseInt(weekOrMonth.slice(1));
          startDate = new Date(year, 0, 1 + (weekNum - 1) * 7);
          endDate = new Date(startDate);
          endDate.setDate(endDate.getDate() + 6);
        } else {
          const month = parseInt(weekOrMonth);
          startDate = new Date(year, month - 1, 1);
          endDate = new Date(year, month, 0);
        }
        endDate.setHours(23, 59, 59, 999);

        const leadWhere = {
          campaignId: t.campaignId,
          createdAt: { gte: startDate, lte: endDate },
        };
        if (t.employeeId) {
          // Batch employee lookup — reuse from includes if available
          const empUserId = t.employee?.user?.id;
          if (empUserId) {
            leadWhere.fronterId = empUserId;
          } else {
            const emp = await prisma.employee.findUnique({ where: { id: t.employeeId }, select: { userId: true } });
            if (emp) leadWhere.fronterId = emp.userId;
          }
        }

        actualLeads = await prisma.lead.count({ where: leadWhere });

        // Update actualLeads in DB
        await prisma.campaignTarget.update({
          where: { id: t.id },
          data: { actualLeads },
        });
      }

      return { ...t, actualLeads };
    }));

    res.json({ targets: results });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/targets/:id — Remove a target
 */
router.delete('/:id', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const target = await prisma.campaignTarget.findUnique({ where: { id: req.params.id } });
    if (!target) return res.status(404).json({ error: 'Target not found' });

    await prisma.$transaction(async (tx) => {
      await tx.campaignTarget.delete({ where: { id: req.params.id } });
      await logAudit(tx, {
        tableName: 'campaign_targets',
        recordId: req.params.id,
        action: 'DELETE',
        oldData: target,
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });
    res.json({ message: 'Target deleted' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
