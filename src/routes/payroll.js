const { Router } = require('express');
const prisma = require('../lib/prisma');
const { csvEscape } = require('../lib/csv');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const payrollService = require('../services/payrollService');

const router = Router();

router.use(authenticate);

/**
 * GET /api/payroll
 */
router.get('/', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, month, year, page, pageSize } = req.query;
    const result = await payrollService.getPayrollRuns({
      employeeId,
      month: month ? parseInt(month) : undefined,
      year: year ? parseInt(year) : undefined,
      page: parseInt(page) || 1,
      pageSize: parseInt(pageSize) || 50,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/payroll/my
 */
router.get('/my', async (req, res, next) => {
  try {
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (!employee) return res.json({ runs: [] });

    const result = await payrollService.getPayrollRuns({
      employeeId: employee.id,
      page: 1,
      pageSize: 100,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/payroll/calculate
 * Calculate payroll for one employee+month+year.
 * If run already exists, returns stored historical run.
 */
router.post('/calculate', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, month, year, campaignId, forceRecalculate } = req.body;

    if (!employeeId || !month || !year) {
      return res.status(400).json({ error: 'employeeId, month, and year are required' });
    }

    const run = await payrollService.calculatePayroll({
      employeeId,
      month: parseInt(month),
      year: parseInt(year),
      calculatedById: req.user.id,
      campaignId,
      forceRecalculate,
    });

    res.json({ run });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * POST /api/payroll/calculate-batch
 * Calculate for all active employees in a given month/year.
 */
router.post('/calculate-batch', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { month, year, campaignId } = req.body;

    if (!month || !year) {
      return res.status(400).json({ error: 'month and year are required' });
    }

    const runs = await payrollService.calculateBatchPayroll({
      month: parseInt(month),
      year: parseInt(year),
      calculatedById: req.user.id,
      campaignId,
    });

    res.json({ runs, count: runs.length });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/payroll/export
 */
router.post('/export', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { month, year } = req.body;
    const where = {};
    if (month) where.month = parseInt(month);
    if (year) where.year = parseInt(year);

    const runs = await prisma.payrollRun.findMany({
      where,
      include: { employee: { include: { user: { select: { name: true } } } } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    const headers = ['Employee', 'Month', 'Year', 'Base Salary', 'Attendance Deduction', 'Dock Deduction', 'Attendance Bonus', 'Bonus Tier', 'Bonus Amount', 'Net Salary'];
    const rows = runs.map((r) => [
      r.employee.user.name,
      r.month,
      r.year,
      r.baseSalary,
      r.attendanceDeduction,
      r.dockDeduction,
      r.attendanceBonus,
      r.leadBonusTier || '',
      r.leadBonusAmount,
      r.netSalary,
    ]);

    const csv = [headers.map(csvEscape).join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="payroll.csv"');
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
