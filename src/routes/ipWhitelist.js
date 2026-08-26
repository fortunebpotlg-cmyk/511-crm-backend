const { Router } = require('express');
const prisma = require('../lib/prisma');
const { logAudit } = require('../services/auditService');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const ipWhitelistMiddleware = require('../middleware/ipWhitelist');

const router = Router();
router.use(authenticate);

const IP_CONFIG_KEY = 'allowed_ips';

/**
 * GET /api/ip-whitelist
 * Returns list of allowed IPs.
 */
router.get('/', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const config = await prisma.systemConfig.findUnique({ where: { configKey: IP_CONFIG_KEY } });
    const ips = config ? JSON.parse(config.configValue) : [];
    res.json({ ips });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/ip-whitelist
 * Add an IP to the whitelist.
 */
router.post('/', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { ip, label } = req.body;
    if (!ip || !ip.trim()) {
      return res.status(400).json({ error: 'IP address is required' });
    }

    const trimmed = ip.trim();

    // Basic IP validation (IPv4 or IPv6)
    const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
    const ipv6Regex = /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/;
    if (!ipv4Regex.test(trimmed) && !ipv6Regex.test(trimmed)) {
      return res.status(400).json({ error: 'Invalid IP address format' });
    }

    const config = await prisma.systemConfig.findUnique({ where: { configKey: IP_CONFIG_KEY } });
    const ips = config ? JSON.parse(config.configValue) : [];

    if (ips.some((e) => e.ip === trimmed)) {
      return res.status(409).json({ error: 'IP already whitelisted' });
    }

    ips.push({ ip: trimmed, label: label || '', addedBy: req.user.username, addedAt: new Date().toISOString() });

    await prisma.$transaction(async (tx) => {
      if (config) {
        await tx.systemConfig.update({ where: { configKey: IP_CONFIG_KEY }, data: { configValue: JSON.stringify(ips) } });
      } else {
        await tx.systemConfig.create({ data: { configKey: IP_CONFIG_KEY, configValue: JSON.stringify(ips), category: 'security', description: 'Whitelisted IP addresses' } });
      }
      await logAudit(tx, {
        tableName: 'system_config', recordId: IP_CONFIG_KEY, action: 'UPDATE',
        oldData: config, newData: { configValue: JSON.stringify(ips) },
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });
    });

    ipWhitelistMiddleware.invalidateCache();
    res.json({ ips });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/ip-whitelist/:ip
 * Remove an IP from the whitelist.
 */
router.delete('/:ip', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const config = await prisma.systemConfig.findUnique({ where: { configKey: IP_CONFIG_KEY } });
    const ips = config ? JSON.parse(config.configValue) : [];
    const filtered = ips.filter((e) => e.ip !== req.params.ip);

    if (filtered.length === ips.length) {
      return res.status(404).json({ error: 'IP not found in whitelist' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.systemConfig.update({ where: { configKey: IP_CONFIG_KEY }, data: { configValue: JSON.stringify(filtered) } });
      await logAudit(tx, {
        tableName: 'system_config', recordId: IP_CONFIG_KEY, action: 'UPDATE',
        oldData: config, newData: { configValue: JSON.stringify(filtered) },
        userId: req.user.id, username: req.user.username, impersonatorId: req.impersonatorId,
      });
    });

    ipWhitelistMiddleware.invalidateCache();
    res.json({ ips: filtered });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
