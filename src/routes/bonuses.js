const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');

const router = Router();

router.use(authenticate);
router.use(requireRole('HR', 'ADMIN', 'SUPER_ADMIN'));

/**
 * GET /api/bonuses
 * List all bonus tiers, optionally filtered by campaignId.
 */
router.get('/', async (req, res, next) => {
  try {
    const { campaignId } = req.query;
    const where = {};
    if (campaignId !== undefined) {
      where.campaignId = campaignId === 'null' || campaignId === '' ? null : campaignId;
    }

    const tiers = await prisma.bonusConfig.findMany({
      where,
      include: { campaign: { select: { id: true, name: true } } },
      orderBy: { minLeads: 'asc' },
    });

    res.json({ tiers });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/bonuses
 * Create a new bonus tier.
 */
router.post('/', async (req, res, next) => {
  try {
    const { tierName, minLeads, maxLeads, amount, campaignId } = req.body;

    if (!tierName || !tierName.trim()) {
      return res.status(400).json({ error: 'Tier name is required' });
    }
    if (minLeads === undefined || minLeads === null || parseInt(minLeads) < 0) {
      return res.status(400).json({ error: 'Minimum leads must be 0 or greater' });
    }
    if (amount === undefined || amount === null || parseFloat(amount) < 0) {
      return res.status(400).json({ error: 'Amount must be 0 or greater' });
    }

    const tier = await prisma.bonusConfig.create({
      data: {
        tierName: tierName.trim(),
        minLeads: parseInt(minLeads),
        maxLeads: maxLeads ? parseInt(maxLeads) : null,
        amount: parseFloat(amount),
        campaignId: campaignId || null,
      },
      include: { campaign: { select: { id: true, name: true } } },
    });

    logAudit(prisma, {
      tableName: 'bonus_config',
      recordId: tier.id,
      action: 'INSERT',
      oldData: null,
      newData: { id: tier.id, tierName: tier.tierName, minLeads: tier.minLeads, amount: tier.amount },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.status(201).json({ tier });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/bonuses/:id
 * Update a bonus tier.
 */
router.put('/:id', async (req, res, next) => {
  try {
    const { tierName, minLeads, maxLeads, amount, campaignId } = req.body;

    const old = await prisma.bonusConfig.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Bonus tier not found' });

    if (tierName !== undefined && (!tierName || !tierName.trim())) {
      return res.status(400).json({ error: 'Tier name cannot be empty' });
    }
    if (minLeads !== undefined && (parseInt(minLeads) < 0)) {
      return res.status(400).json({ error: 'Minimum leads must be 0 or greater' });
    }
    if (amount !== undefined && (parseFloat(amount) < 0)) {
      return res.status(400).json({ error: 'Amount must be 0 or greater' });
    }

    const tier = await prisma.bonusConfig.update({
      where: { id: req.params.id },
      data: {
        ...(tierName !== undefined && { tierName: tierName.trim() }),
        ...(minLeads !== undefined && { minLeads: parseInt(minLeads) }),
        ...(maxLeads !== undefined && { maxLeads: maxLeads ? parseInt(maxLeads) : null }),
        ...(amount !== undefined && { amount: parseFloat(amount) }),
        ...(campaignId !== undefined && { campaignId: campaignId || null }),
      },
      include: { campaign: { select: { id: true, name: true } } },
    });

    logAudit(prisma, {
      tableName: 'bonus_config',
      recordId: tier.id,
      action: 'UPDATE',
      oldData: { tierName: old.tierName, minLeads: old.minLeads, amount: old.amount },
      newData: { tierName: tier.tierName, minLeads: tier.minLeads, amount: tier.amount },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.json({ tier });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/bonuses/:id
 * Delete a bonus tier.
 */
router.delete('/:id', async (req, res, next) => {
  try {
    const old = await prisma.bonusConfig.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Bonus tier not found' });

    await prisma.bonusConfig.delete({ where: { id: req.params.id } });

    logAudit(prisma, {
      tableName: 'bonus_config',
      recordId: req.params.id,
      action: 'DELETE',
      oldData: { tierName: old.tierName, minLeads: old.minLeads, amount: old.amount },
      newData: null,
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.json({ message: 'Bonus tier deleted' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
