const { Router } = require('express');
const prisma = require('../lib/prisma');
const { logAudit } = require('../services/auditService');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');

const router = Router();

router.use(authenticate);

/**
 * GET /api/settings
 */
router.get('/', requireRole('ADMIN', 'SUPER_ADMIN', 'HR'), async (req, res, next) => {
  try {
    const configs = await prisma.systemConfig.findMany({
      orderBy: { category: 'asc' },
    });
    res.json({ configs });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/settings
 * SUPER_ADMIN only.
 */
router.put('/', requireRole('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { configs } = req.body; // [{ configKey, configValue }]

    if (!Array.isArray(configs)) {
      return res.status(400).json({ error: 'configs must be an array' });
    }

    const results = await prisma.$transaction(async (tx) => {
      const updated = [];
      for (const cfg of configs) {
        const old = await tx.systemConfig.findUnique({ where: { configKey: cfg.configKey } });
        const result = await tx.systemConfig.update({
          where: { configKey: cfg.configKey },
          data: { configValue: cfg.configValue },
        });
        await logAudit(tx, {
          tableName: 'system_configs',
          recordId: cfg.configKey,
          action: 'UPDATE',
          oldData: old,
          newData: result,
          userId: req.user.id,
          username: req.user.username,
          impersonatorId: req.impersonatorId,
        });
        updated.push(result);
      }
      return updated;
    });

    res.json({ configs: results });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/settings
 * Create a new config entry.
 */
router.post('/', requireRole('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { configKey, configValue, configType, description, category } = req.body;

    if (!configKey || configValue === undefined) {
      return res.status(400).json({ error: 'configKey and configValue are required' });
    }

    const existing = await prisma.systemConfig.findUnique({ where: { configKey } });
    if (existing) return res.status(409).json({ error: 'Config key already exists' });

    const config = await prisma.$transaction(async (tx) => {
      const created = await tx.systemConfig.create({
        data: {
          configKey,
          configValue: String(configValue),
          configType: configType || 'string',
          description: description || null,
          category: category || 'General',
        },
      });

      await logAudit(tx, {
        tableName: 'system_configs', recordId: configKey, action: 'INSERT',
        oldData: null, newData: created,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });

      return created;
    });

    res.status(201).json({ config });
  } catch (err) { next(err); }
});

/**
 * DELETE /api/settings/:key
 * Delete a config entry.
 */
router.delete('/:key', requireRole('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const config = await prisma.systemConfig.findUnique({ where: { configKey: req.params.key } });
    if (!config) return res.status(404).json({ error: 'Config not found' });

    await prisma.$transaction(async (tx) => {
      await logAudit(tx, {
        tableName: 'system_configs', recordId: req.params.key, action: 'DELETE',
        oldData: config, newData: null,
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });
      await tx.systemConfig.delete({ where: { configKey: req.params.key } });
    });

    res.json({ message: 'Config deleted' });
  } catch (err) { next(err); }
});

module.exports = router;
