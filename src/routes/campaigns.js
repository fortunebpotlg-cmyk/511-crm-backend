const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');

const router = Router();

router.use(authenticate);

/**
 * GET /api/campaigns
 * Fronter/Verifier: only assigned active campaigns.
 * Admin/HR/Manager/QC/Super Admin: all campaigns (optional active filter).
 */
router.get('/', async (req, res, next) => {
  try {
    const user = req.user;
    let campaigns;

    if (['FRONTER', 'VERIFIER'].includes(user.role)) {
      // Get assigned campaigns only
      const employee = await prisma.employee.findUnique({
        where: { userId: user.id },
        include: {
          campaignAssignments: {
            where: { campaign: { isActive: true } },
            include: { campaign: true },
          },
        },
      });

      campaigns = employee
        ? employee.campaignAssignments.map((a) => a.campaign)
        : [];

      // Verifiers: exclude no-verifier campaigns
      if (user.role === 'VERIFIER') {
        campaigns = campaigns.filter((c) => c.hasVerifier);
      }
    } else {
      // Admin/HR/Manager/QC/Super Admin: all campaigns
      const where = {};
      if (req.query.isActive !== undefined) where.isActive = req.query.isActive === 'true';
      campaigns = await prisma.campaign.findMany({ where, orderBy: { name: 'asc' } });
    }

    res.json({ campaigns });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/campaigns
 */
router.post('/', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { name, description, bufferThreshold, hasVerifier } = req.body;

    if (!name) return res.status(400).json({ error: 'Campaign name is required' });

    const campaign = await prisma.$transaction(async (tx) => {
      const c = await tx.campaign.create({
        data: {
          name,
          description: description || null,
          bufferThreshold: bufferThreshold || 30,
          hasVerifier: hasVerifier !== undefined ? hasVerifier : true,
        },
      });

      await logAudit(tx, {
        tableName: 'campaigns',
        recordId: c.id,
        action: 'INSERT',
        oldData: null,
        newData: c,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return c;
    });

    res.status(201).json({ campaign });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/campaigns/:id
 */
router.put('/:id', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { name, description, bufferThreshold, hasVerifier, isActive } = req.body;

    const old = await prisma.campaign.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Campaign not found' });

    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (bufferThreshold !== undefined) updateData.bufferThreshold = parseInt(bufferThreshold);
    if (hasVerifier !== undefined) updateData.hasVerifier = hasVerifier;
    if (isActive !== undefined) updateData.isActive = isActive;

    const campaign = await prisma.$transaction(async (tx) => {
      const updated = await tx.campaign.update({ where: { id: req.params.id }, data: updateData });

      await logAudit(tx, {
        tableName: 'campaigns',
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

    res.json({ campaign });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/campaigns/:id — permanently delete
 */
router.delete('/:id', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const old = await prisma.campaign.findUnique({ where: { id: req.params.id } });
    if (!old) return res.status(404).json({ error: 'Campaign not found' });

    await prisma.$transaction(async (tx) => {
      await logAudit(tx, {
        tableName: 'campaigns',
        recordId: req.params.id,
        action: 'DELETE',
        oldData: old,
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      await tx.campaign.delete({ where: { id: req.params.id } });
    });

    res.json({ message: 'Campaign deleted permanently' });
  } catch (err) {
    next(err);
  }
});

// ─── Campaign Form Fields ────────────────────────────────

/**
 * GET /api/campaigns/:id/fields
 */
router.get('/:id/fields', async (req, res, next) => {
  try {
    const fields = await prisma.campaignFormField.findMany({
      where: { campaignId: req.params.id },
      orderBy: { sortOrder: 'asc' },
    });
    res.json({ fields });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/campaigns/:id/fields
 */
router.post('/:id/fields', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { fieldKey, fieldLabel, fieldType, fieldOptions, required, sortOrder, visibleTo } = req.body;

    if (!fieldKey || !fieldLabel || !fieldType) {
      return res.status(400).json({ error: 'fieldKey, fieldLabel, and fieldType are required' });
    }

    const field = await prisma.campaignFormField.create({
      data: {
        campaignId: req.params.id,
        fieldKey,
        fieldLabel,
        fieldType,
        fieldOptions: fieldOptions || undefined,
        required: required || false,
        sortOrder: sortOrder || 0,
        visibleTo: visibleTo || 'Both',
      },
    });

    res.status(201).json({ field });
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Field key already exists for this campaign' });
    }
    next(err);
  }
});

/**
 * PUT /api/campaigns/:id/fields/reorder
 */
router.put('/:id/fields/reorder', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { fieldIds } = req.body; // ordered array of field IDs

    if (!Array.isArray(fieldIds)) {
      return res.status(400).json({ error: 'fieldIds must be an array' });
    }

    await prisma.$transaction(async (tx) => {
      for (let i = 0; i < fieldIds.length; i++) {
        await tx.campaignFormField.update({
          where: { id: fieldIds[i] },
          data: { sortOrder: i },
        });
      }
    });

    res.json({ message: 'Fields reordered' });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/campaigns/:id/fields/:fieldId
 */
router.delete('/:id/fields/:fieldId', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    await prisma.campaignFormField.delete({ where: { id: req.params.fieldId } });
    res.json({ message: 'Field deleted' });
  } catch (err) {
    next(err);
  }
});

// ─── Campaign Assignments ────────────────────────────────

/**
 * POST /api/campaigns/:id/assign
 */
router.post('/:id/assign', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeIds } = req.body;

    if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
      return res.status(400).json({ error: 'employeeIds must be a non-empty array' });
    }

    const assignments = await prisma.$transaction(async (tx) => {
      const results = [];
      for (const employeeId of employeeIds) {
        const assignment = await tx.campaignAssignment.upsert({
          where: {
            campaignId_employeeId: { campaignId: req.params.id, employeeId },
          },
          update: {},
          create: { campaignId: req.params.id, employeeId },
        });
        results.push(assignment);
      }
      return results;
    });

    res.json({ assignments });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/campaigns/:id/assign/:employeeId
 */
router.delete('/:id/assign/:employeeId', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    await prisma.campaignAssignment.delete({
      where: {
        campaignId_employeeId: {
          campaignId: req.params.id,
          employeeId: req.params.employeeId,
        },
      },
    });
    res.json({ message: 'Employee unassigned' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
