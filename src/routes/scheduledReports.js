const { Router } = require('express');
const prisma = require('../lib/prisma');
const { logAudit } = require('../services/auditService');
const { sendEmail, buildReportEmail } = require('../services/emailService');
const { generateReport } = require('../services/reportGenerator');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');

const router = Router();

router.use(authenticate);

/**
 * POST /api/scheduled-reports — Create a scheduled report
 */
router.post('/', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { name, reportType, frequency, recipientIds } = req.body;

    if (!name || !reportType || !frequency || !recipientIds?.length) {
      return res.status(400).json({ error: 'name, reportType, frequency, and recipientIds are required' });
    }

    const validTypes = ['performance', 'attendance', 'qc-reviews', 'payroll-history', 'crm-agent-performance'];
    if (!validTypes.includes(reportType)) {
      return res.status(400).json({ error: `reportType must be one of: ${validTypes.join(', ')}` });
    }

    const validFrequencies = ['daily', 'weekly', 'monthly'];
    if (!validFrequencies.includes(frequency)) {
      return res.status(400).json({ error: `frequency must be one of: ${validFrequencies.join(', ')}` });
    }

    const scheduled = await prisma.$transaction(async (tx) => {
      const created = await tx.scheduledReport.create({
        data: {
          name,
          reportType,
          frequency,
          recipientIds,
          createdById: req.user.id,
        },
      });

      await logAudit(tx, {
        tableName: 'scheduled_reports',
        recordId: created.id,
        action: 'INSERT',
        oldData: null,
        newData: created,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });

      return created;
    });

    res.status(201).json({ scheduled });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/scheduled-reports — List all scheduled reports
 */
router.get('/', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const reports = await prisma.scheduledReport.findMany({
      include: { createdBy: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ reports });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/scheduled-reports/:id — Update a scheduled report
 */
router.put('/:id', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { name, frequency, recipientIds, isActive } = req.body;
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (frequency !== undefined) updateData.frequency = frequency;
    if (recipientIds !== undefined) updateData.recipientIds = recipientIds;
    if (isActive !== undefined) updateData.isActive = isActive;

    const report = await prisma.$transaction(async (tx) => {
      const old = await tx.scheduledReport.findUnique({ where: { id: req.params.id } });
      const updated = await tx.scheduledReport.update({
        where: { id: req.params.id },
        data: updateData,
      });

      await logAudit(tx, {
        tableName: 'scheduled_reports',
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

    res.json({ report });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/scheduled-reports/:id
 */
router.delete('/:id', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    await prisma.$transaction(async (tx) => {
      const old = await tx.scheduledReport.findUnique({ where: { id: req.params.id } });
      await tx.scheduledReport.delete({ where: { id: req.params.id } });
      await logAudit(tx, {
        tableName: 'scheduled_reports',
        recordId: req.params.id,
        action: 'DELETE',
        oldData: old,
        newData: null,
        userId: req.user.id,
        username: req.user.username,
        impersonatorId: req.impersonatorId,
      });
    });
    res.json({ message: 'Scheduled report deleted' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/scheduled-reports/:id/test — Send test report now
 */
router.post('/:id/test', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const report = await prisma.scheduledReport.findUnique({ where: { id: req.params.id } });
    if (!report) return res.status(404).json({ error: 'Scheduled report not found' });

    // Calculate date range (last 7 days for test)
    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(startDate.getDate() - 7);

    // Generate report
    const data = await generateReport(report.reportType, startDate, now);

    // Get recipients
    const recipients = await prisma.user.findMany({
      where: { id: { in: report.recipientIds } },
      select: { email: true, name: true },
    });

    const emailList = recipients.filter((u) => u.email).map((u) => u.email);
    if (emailList.length === 0) {
      return res.status(400).json({ error: 'No recipients with email addresses. Add emails to users first.' });
    }

    // Build and send
    const html = buildReportEmail({
      reportName: report.name,
      reportType: report.reportType,
      frequency: report.frequency,
      data,
      generatedAt: now.toISOString(),
    });

    for (const email of emailList) {
      await sendEmail({
        to: email,
        subject: `[511 CRM] ${report.name} — Test Report`,
        html,
      });
    }

    // Update lastSentAt
    await prisma.scheduledReport.update({
      where: { id: req.params.id },
      data: { lastSentAt: now },
    });

    res.json({ message: `Test report sent to ${emailList.length} recipients` });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
