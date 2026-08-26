const { Router } = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const { logAudit } = require('../services/auditService');
const config = require('../config');

const router = Router();

// All routes require authentication + ADMIN or SUPER_ADMIN
router.use(authenticate);
router.use(requireRole('ADMIN', 'SUPER_ADMIN', 'HR'));

/**
 * GET /api/users
 */
router.get('/', async (req, res, next) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        username: true,
        email: true,
        role: true,
        createdAt: true,
        employee: {
          select: { id: true, baseSalary: true, isActive: true, phone: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ users });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/users
 */
router.post('/', async (req, res, next) => {
  try {
    const { name, username, password, role, email } = req.body;

    if (!name || !username || !password || !role) {
      return res.status(400).json({ error: 'name, username, password, and role are required' });
    }

    if (typeof name !== 'string' || name.length > 100) {
      return res.status(400).json({ error: 'name must be a string, max 100 characters' });
    }
    if (typeof username !== 'string' || username.length > 50) {
      return res.status(400).json({ error: 'username must be a string, max 50 characters' });
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'password must be 8-128 characters' });
    }
    if (email && (typeof email !== 'string' || email.length > 254)) {
      return res.status(400).json({ error: 'email must be a valid string, max 254 characters' });
    }

    const validRoles = ['FRONTER', 'VERIFIER', 'HR', 'ADMIN', 'SUPER_ADMIN', 'QC', 'MANAGER', 'OUTSOURCE_CENTRE'];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ error: `Invalid role. Allowed: ${validRoles.join(', ')}` });
    }

    if (req.user.role === 'ADMIN' && ['SUPER_ADMIN', 'ADMIN'].includes(role)) {
      return res.status(403).json({ error: 'Only Super Admin can create Admin accounts' });
    }

    const hash = await bcrypt.hash(password, 10);

    const user = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: { name, username, passwordHash: hash, role, email: email || null },
      });

      await logAudit(tx, {
        tableName: 'users',
        recordId: newUser.id,
        action: 'INSERT',
        oldData: null,
        newData: { id: newUser.id, name, username, role },
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return newUser;
    });

    res.status(201).json({
      user: { id: user.id, name: user.name, username: user.username, role: user.role },
    });
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Username already exists' });
    }
    next(err);
  }
});

/**
 * PUT /api/users/:id
 */
router.put('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, username, role, password, email } = req.body;

    if (name !== undefined && (typeof name !== 'string' || name.length > 100)) {
      return res.status(400).json({ error: 'name must be a string, max 100 characters' });
    }
    if (username !== undefined && (typeof username !== 'string' || username.length > 50)) {
      return res.status(400).json({ error: 'username must be a string, max 50 characters' });
    }
    if (password !== undefined && (typeof password !== 'string' || password.length < 8 || password.length > 128)) {
      return res.status(400).json({ error: 'password must be 8-128 characters' });
    }
    if (email !== undefined && email !== null && (typeof email !== 'string' || email.length > 254)) {
      return res.status(400).json({ error: 'email must be a valid string, max 254 characters' });
    }

    const oldUser = await prisma.user.findUnique({ where: { id } });
    if (!oldUser) return res.status(404).json({ error: 'User not found' });

    if (role) {
      const validRoles = ['FRONTER', 'VERIFIER', 'HR', 'ADMIN', 'SUPER_ADMIN', 'QC', 'MANAGER', 'OUTSOURCE_CENTRE'];
      if (!validRoles.includes(role)) {
        return res.status(400).json({ error: `Invalid role. Allowed: ${validRoles.join(', ')}` });
      }
    }

    if (req.user.role === 'ADMIN' && role && ['SUPER_ADMIN', 'ADMIN'].includes(role)) {
      return res.status(403).json({ error: 'Only Super Admin can assign Admin roles' });
    }

    const updateData = {};
    if (name) updateData.name = name;
    if (username) updateData.username = username;
    if (role) updateData.role = role;
    if (email !== undefined) updateData.email = email || null;
    if (password) updateData.passwordHash = await bcrypt.hash(password, 10);

    const user = await prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({ where: { id }, data: updateData });

      await logAudit(tx, {
        tableName: 'users',
        recordId: id,
        action: 'UPDATE',
        oldData: { id: oldUser.id, name: oldUser.name, username: oldUser.username, role: oldUser.role },
        newData: { id: updated.id, name: updated.name, username: updated.username, role: updated.role },
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return updated;
    });

    res.json({
      user: { id: user.id, name: user.name, username: user.username, role: user.role },
    });
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'Username already exists' });
    }
    next(err);
  }
});

/**
 * DELETE /api/users/:id — SUPER_ADMIN or HR (cannot delete ADMIN/SUPER_ADMIN accounts)
 */
router.delete('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const callerRole = req.user.role;

    if (callerRole !== 'SUPER_ADMIN' && callerRole !== 'HR') {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (callerRole === 'HR' && ['SUPER_ADMIN', 'ADMIN'].includes(user.role)) {
      return res.status(403).json({ error: 'HR cannot delete Admin or Super Admin accounts' });
    }

    if (user.id === req.user.id) {
      return res.status(400).json({ error: 'Cannot delete your own account' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.user.delete({ where: { id } });

      await logAudit(tx, {
        tableName: 'users',
        recordId: id,
        action: 'DELETE',
        oldData: { id: user.id, name: user.name, username: user.username, role: user.role },
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });

    res.json({ message: 'User deleted' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/users/:id/reset-password — HR/Admin/Super Admin
 */
router.post('/:id/reset-password', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { password } = req.body;

    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const hash = await bcrypt.hash(password, 10);

    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { passwordHash: hash } });

      await logAudit(tx, {
        tableName: 'users',
        recordId: id,
        action: 'UPDATE',
        oldData: { id: user.id, name: user.name, username: user.username },
        newData: { id: user.id, name: user.name, action: 'password_reset' },
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });

    res.json({ message: 'Password updated' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/users/:id/impersonate — SUPER_ADMIN only
 */
router.post('/:id/impersonate', requireRole('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { id } = req.params;

    const targetUser = await prisma.user.findUnique({ where: { id } });
    if (!targetUser) return res.status(404).json({ error: 'User not found' });

    // Generate impersonation JWT — carries real admin ID as impersonatorId
    const token = jwt.sign(
      { sub: targetUser.id, role: targetUser.role, impersonatorId: req.user.id },
      config.jwtSecret,
      { expiresIn: '1h' } // shorter expiry for impersonation
    );

    res.json({
      token,
      user: { id: targetUser.id, name: targetUser.name, username: targetUser.username, role: targetUser.role },
      impersonator: { id: req.user.id, name: req.user.name, username: req.user.username },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
