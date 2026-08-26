const { Router } = require('express');
const prisma = require('../lib/prisma');
const { csvEscape } = require('../lib/csv');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const leadService = require('../services/leadService');
const { rejectStaleLeads } = require('../services/staleLeadService');
const { logAudit } = require('../services/auditService');

const router = Router();

router.use(authenticate);

/**
 * GET /api/leads/stats
 * Returns counts for the current user's role (FRONTER/VERIFIER).
 * Fronter: submitted/approved/rejected for their leads.
 * Verifier: submitted/approved/rejected for leads they verified.
 */
router.get('/stats', async (req, res, next) => {
  try {
    const where = {};
    const campaignId = req.query.campaignId;
    if (campaignId) where.campaignId = campaignId;

    if (req.user.role === 'FRONTER') {
      where.fronterId = req.user.id;
    } else if (req.user.role === 'VERIFIER') {
      where.verifierId = req.user.id;
    } else {
      return res.json({ submitted: 0, approved: 0, rejected: 0, pending: 0 });
    }

    const [submitted, approved, rejected, pending] = await Promise.all([
      prisma.lead.count({ where }),
      prisma.lead.count({ where: { ...where, status: 'APPROVED' } }),
      prisma.lead.count({ where: { ...where, status: 'REJECTED' } }),
      prisma.lead.count({ where: { ...where, status: 'PENDING' } }),
    ]);

    res.json({ submitted, approved, rejected, pending });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/leads
 * Filtered by campaign, status, fronter/verifier, phone. Paginated.
 */
router.get('/', async (req, res, next) => {
  try {
    const { campaignId, status, fronterId, verifierId, phone, page, pageSize } = req.query;

    // Scoping: Fronter/Verifier only see their own leads
    let scopedFronterId = fronterId;
    let scopedVerifierId = verifierId;
    if (['FRONTER'].includes(req.user.role)) {
      scopedFronterId = req.user.id;
    } else if (['VERIFIER'].includes(req.user.role)) {
      scopedVerifierId = req.user.id;
    }

    const result = await leadService.getLeads({
      campaignId,
      status,
      fronterId: scopedFronterId,
      verifierId: scopedVerifierId,
      phone,
      page: parseInt(page) || 1,
      pageSize: parseInt(pageSize) || 50,
    });

    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/leads/:id
 */
router.get('/:id', async (req, res, next) => {
  try {
    const lead = await leadService.getLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    // Scoping: Fronter can only see their own
    if (req.user.role === 'FRONTER' && lead.fronterId !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    res.json({ lead });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/leads
 * Fronter creates a lead.
 */
router.post('/', requireRole('FRONTER'), async (req, res, next) => {
  try {
    const { campaignId, phone, clientName, formData, bufferTime } = req.body;

    if (!campaignId || !phone || !clientName) {
      return res.status(400).json({ error: 'campaignId, phone, and clientName are required' });
    }

    const lead = await leadService.createLead({
      fronterId: req.user.id,
      campaignId,
      phone,
      clientName,
      formData,
      bufferTime,
    });

    res.status(201).json({ lead });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * PUT /api/leads/verify
 * Verifier looks up by phone, updates or creates, auto-approves/rejects.
 */
router.put('/verify', requireRole('VERIFIER'), async (req, res, next) => {
  try {
    const { campaignId, phone, clientName, state, zip, ssnMedicare, bufferTime, formData } = req.body;

    if (!campaignId || !phone || !clientName || bufferTime == null) {
      return res.status(400).json({ error: 'campaignId, phone, clientName, and bufferTime are required' });
    }

    const lead = await leadService.verifyLead({
      verifierId: req.user.id,
      campaignId,
      phone,
      clientName,
      state,
      zip,
      ssnMedicare,
      bufferTime: parseInt(bufferTime),
      formData,
    });

    res.json({ lead });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * PUT /api/leads/:id/approve
 * Admin manually approves a lead, ignoring buffer time.
 */
router.put('/:id/approve', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const updated = await prisma.$transaction(async (tx) => {
      const old = await tx.lead.findUnique({ where: { id: req.params.id } });
      const result = await tx.lead.update({
        where: { id: req.params.id },
        data: { status: 'APPROVED' },
      });

      await logAudit(tx, {
        tableName: 'leads',
        recordId: req.params.id,
        action: 'UPDATE',
        oldData: old,
        newData: result,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return result;
    });

    res.json({ lead: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/leads/:id/reject
 * Admin manually rejects a lead, ignoring buffer time.
 */
router.put('/:id/reject', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const updated = await prisma.$transaction(async (tx) => {
      const old = await tx.lead.findUnique({ where: { id: req.params.id } });
      const result = await tx.lead.update({
        where: { id: req.params.id },
        data: { status: 'REJECTED' },
      });

      await logAudit(tx, {
        tableName: 'leads',
        recordId: req.params.id,
        action: 'UPDATE',
        oldData: old,
        newData: result,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return result;
    });

    res.json({ lead: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/leads/:id
 * Admin permanently deletes a lead.
 */
router.delete('/:id', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    await prisma.$transaction(async (tx) => {
      await tx.lead.delete({ where: { id: req.params.id } });

      await logAudit(tx, {
        tableName: 'leads',
        recordId: req.params.id,
        action: 'DELETE',
        oldData: lead,
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });

    res.json({ message: 'Lead deleted permanently' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/leads/bulk/approve
 * Admin bulk approves multiple leads.
 */
router.post('/bulk/approve', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a non-empty array' });
    }
    if (ids.length > 100) {
      return res.status(400).json({ error: 'Maximum 100 leads per bulk operation' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.lead.updateMany({
        where: { id: { in: ids }, status: { not: 'APPROVED' } },
        data: { status: 'APPROVED' },
      });

      for (const id of ids) {
        await logAudit(tx, {
          tableName: 'leads', recordId: id, action: 'UPDATE',
          oldData: { status: 'PENDING' }, newData: { status: 'APPROVED' },
          userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
        });
      }

      return updated;
    });

    res.json({ message: `${result.count} leads approved`, count: result.count });
  } catch (err) { next(err); }
});

/**
 * POST /api/leads/bulk/reject
 * Admin bulk rejects multiple leads.
 */
router.post('/bulk/reject', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a non-empty array' });
    }
    if (ids.length > 100) {
      return res.status(400).json({ error: 'Maximum 100 leads per bulk operation' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.lead.updateMany({
        where: { id: { in: ids }, status: { not: 'REJECTED' } },
        data: { status: 'REJECTED' },
      });

      for (const id of ids) {
        await logAudit(tx, {
          tableName: 'leads', recordId: id, action: 'UPDATE',
          oldData: { status: 'PENDING' }, newData: { status: 'REJECTED' },
          userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
        });
      }

      return updated;
    });

    res.json({ message: `${result.count} leads rejected`, count: result.count });
  } catch (err) { next(err); }
});

/**
 * POST /api/leads/bulk/delete
 * Admin bulk deletes multiple leads permanently.
 */
router.post('/bulk/delete', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a non-empty array' });
    }
    if (ids.length > 100) {
      return res.status(400).json({ error: 'Maximum 100 leads per bulk operation' });
    }

    const leads = await prisma.lead.findMany({ where: { id: { in: ids } } });

    const result = await prisma.$transaction(async (tx) => {
      for (const lead of leads) {
        await logAudit(tx, {
          tableName: 'leads', recordId: lead.id, action: 'DELETE',
          oldData: lead, newData: null,
          userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
        });
      }

      const deleted = await tx.lead.deleteMany({ where: { id: { in: ids } } });
      return deleted;
    });

    res.json({ message: `${result.count} leads deleted permanently`, count: result.count });
  } catch (err) { next(err); }
});

/**
 * POST /api/leads/reject-stale
 * Manual stale lead rejection — Admin/Super Admin only.
 */
router.post('/reject-stale', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const count = await rejectStaleLeads(req.app);
    res.json({ message: `${count} stale leads rejected`, count });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/leads/export
 * CSV export with same filters as GET.
 */
router.post('/export', requireRole('ADMIN', 'SUPER_ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const { campaignId, status, fronterId, verifierId } = req.body;

    const where = {};
    if (campaignId) where.campaignId = campaignId;
    if (status) where.status = status;
    if (fronterId) where.fronterId = fronterId;
    if (verifierId) where.verifierId = verifierId;

    const leads = await prisma.lead.findMany({
      where,
      include: {
        fronter: { select: { name: true } },
        verifier: { select: { name: true } },
        campaign: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Build CSV
    const headers = ['ID', 'Phone', 'Client Name', 'State', 'ZIP', 'Status', 'Campaign', 'Fronter', 'Verifier', 'Created At'];
    const rows = leads.map((l) => [
      l.id,
      l.phone,
      l.clientName,
      l.state || '',
      l.zip || '',
      l.status,
      l.campaign.name,
      l.fronter?.name || '',
      l.verifier?.name || '',
      l.createdAt,
    ]);

    const csv = [headers.map(csvEscape).join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="leads.csv"');
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
