const { Router } = require('express');
const prisma = require('../lib/prisma');
const { logAudit } = require('../services/auditService');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const notificationService = require('../services/notificationService');

const router = Router();

router.use(authenticate);

// ─── Per-Lead QC Remarks ─────────────────────────────────

/**
 * GET /api/qc/remarks
 */
router.get('/remarks', requireRole('QC', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { leadId, campaignId, qcUserId, page = 1, pageSize = 50 } = req.query;
    const where = {};
    if (leadId) where.leadId = leadId;
    if (qcUserId) where.qcUserId = qcUserId;
    if (campaignId) where.lead = { campaignId };

    const skip = (parseInt(page) - 1) * parseInt(pageSize);
    const [remarks, total] = await Promise.all([
      prisma.qcRemark.findMany({
        where,
        include: {
          lead: { select: { id: true, phone: true, clientName: true, status: true } },
          qcUser: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(pageSize),
      }),
      prisma.qcRemark.count({ where }),
    ]);

    res.json({ remarks, total, page: parseInt(page), pageSize: parseInt(pageSize) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/qc/remarks
 * Create or update per-lead remark (lead must be APPROVED, one per QC-user-per-lead).
 */
router.post('/remarks', requireRole('QC'), async (req, res, next) => {
  try {
    const { leadId, rating, remarkText, recordingUrl } = req.body;

    if (!leadId || !rating) {
      return res.status(400).json({ error: 'leadId and rating are required' });
    }
    if (rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'rating must be 1-5' });
    }

    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (lead.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Can only review Approved leads' });
    }

    const remark = await prisma.$transaction(async (tx) => {
      const result = await tx.qcRemark.upsert({
        where: { leadId_qcUserId: { leadId, qcUserId: req.user.id } },
        update: { rating, remarkText, recordingUrl },
        create: { leadId, qcUserId: req.user.id, rating, remarkText, recordingUrl },
        include: {
          lead: { select: { id: true, phone: true, clientName: true } },
          qcUser: { select: { id: true, name: true } },
        },
      });

      await logAudit(tx, {
        tableName: 'qc_remarks',
        recordId: result.id,
        action: result.createdAt.getTime() === result.updatedAt.getTime() ? 'INSERT' : 'UPDATE',
        oldData: null,
        newData: result,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return result;
    });

    // Notify fronter + admins
    const notifyUsers = [];
    if (lead.fronterId) notifyUsers.push(lead.fronterId);
    const admins = await prisma.user.findMany({
      where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } },
      select: { id: true },
    });
    notifyUsers.push(...admins.map((a) => a.id));

    for (const userId of notifyUsers) {
      await notificationService.notify(req.app, userId, {
        title: 'QC remark added',
        message: `A QC remark (rating: ${rating}/5) was added for lead ${lead.phone}`,
        type: 'qc_remark',
        referenceType: 'leads',
        referenceId: leadId,
      });
    }

    res.json({ remark });
  } catch (err) {
    next(err);
  }
});

// ─── Per-Agent QC Reviews ────────────────────────────────

/**
 * GET /api/qc/agent-reviews
 */
router.get('/agent-reviews', requireRole('QC', 'ADMIN', 'SUPER_ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const { agentUserId, campaignId, qcUserId, page = 1, pageSize = 50 } = req.query;
    const where = {};
    if (agentUserId) where.agentUserId = agentUserId;
    if (campaignId) where.campaignId = campaignId;
    if (qcUserId) where.qcUserId = qcUserId;

    const skip = (parseInt(page) - 1) * parseInt(pageSize);
    const [reviews, total] = await Promise.all([
      prisma.qcAgentReview.findMany({
        where,
        include: {
          agentUser: { select: { id: true, name: true, username: true } },
          qcUser: { select: { id: true, name: true } },
          campaign: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(pageSize),
      }),
      prisma.qcAgentReview.count({ where }),
    ]);

    res.json({ reviews, total, page: parseInt(page), pageSize: parseInt(pageSize) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/qc/agent-reviews
 * Create or update agent review (one per QC-user-agent-campaign).
 * Optionally also creates a QC dock.
 */
router.post('/agent-reviews', requireRole('QC'), async (req, res, next) => {
  try {
    const { agentUserId, campaignId, rating, remarks, createDock, dockAmount, dockReason } = req.body;

    if (!agentUserId || !rating) {
      return res.status(400).json({ error: 'agentUserId and rating are required' });
    }
    if (rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'rating must be 1-5' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const review = await tx.qcAgentReview.upsert({
        where: {
          agentUserId_qcUserId_campaignId: {
            agentUserId,
            qcUserId: req.user.id,
            campaignId: campaignId || null,
          },
        },
        update: { rating, remarks },
        create: { agentUserId, qcUserId: req.user.id, campaignId: campaignId || null, rating, remarks },
        include: {
          agentUser: { select: { id: true, name: true } },
          qcUser: { select: { id: true, name: true } },
          campaign: { select: { id: true, name: true } },
        },
      });

      await logAudit(tx, {
        tableName: 'qc_agent_reviews',
        recordId: review.id,
        action: review.createdAt.getTime() === review.updatedAt.getTime() ? 'INSERT' : 'UPDATE',
        oldData: null,
        newData: review,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      let dock = null;
      if (createDock && dockAmount && dockReason) {
        const agentEmployee = await tx.employee.findUnique({ where: { userId: agentUserId } });
        if (agentEmployee) {
          dock = await tx.dock.create({
            data: {
              employeeId: agentEmployee.id,
              createdById: req.user.id,
              amount: parseFloat(dockAmount),
              reason: dockReason,
              dockType: 'QC',
            },
          });

          await logAudit(tx, {
            tableName: 'docks',
            recordId: dock.id,
            action: 'INSERT',
            oldData: null,
            newData: dock,
            userId: req.user.id,
            username: req.user.username,
            impersonatorId: req.impersonatorId,
          });
        }
      }

      return { review, dock };
    });

    res.json(result);
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Review already exists for this agent/QC/campaign combination' });
    }
    next(err);
  }
});

module.exports = router;
