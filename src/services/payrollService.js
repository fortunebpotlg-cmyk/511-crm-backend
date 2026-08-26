const prisma = require('../lib/prisma');
const { logAudit } = require('./auditService');

/**
 * payrollService — exact payroll calculation per spec formula.
 *
 * Formula:
 *   dailyRate = base_salary / weekdays_in_month
 *   latesToAbsences = floor(lateDays / lates_to_absence_ratio)
 *   adjustedAbsentDays = absentDays + latesToAbsences
 *   attendanceDeduction = (adjustedAbsentDays * dailyRate) + (halfDays * dailyRate * half_day_deduction_ratio)
 *   attendanceBonus = flat bonus ONLY if adjustedAbsentDays == 0
 *   dockDeduction = sum of Approved dock amounts
 *   approvedLeadsCount = count of leads where fronter_id = employee AND status = 'Approved' IN that month
 *   bonus tier = highest tier where minLeads <= approvedLeadsCount
 *   netSalary = base_salary - attendanceDeduction - dockDeduction + leadBonusAmount + attendanceBonus, floored at 0
 *
 * IMPORTANT: If a PayrollRun already exists for employee+month+year, return the
 * stored historical run — do NOT recompute (config may have changed since).
 */

/**
 * Calculate the number of weekdays (Mon-Fri) in a given month/year.
 */
function countWeekdays(year, month) {
  let count = 0;
  const daysInMonth = new Date(year, month, 0).getDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month - 1, day);
    const dow = date.getDay();
    if (dow !== 0 && dow !== 6) count++; // Mon-Fri
  }
  return count;
}

/**
 * Get a system_config value as a number.
 */
async function getConfig(key, fallback) {
  const config = await prisma.systemConfig.findUnique({ where: { configKey: key } });
  return config ? parseFloat(config.configValue) : fallback;
}

/**
 * Calculate payroll for one employee for a given month/year.
 *
 * @param {Object} params
 * @param {string} params.employeeId
 * @param {number} params.month — 1-12
 * @param {number} params.year
 * @param {string} params.calculatedById — user ID of the person triggering calculation
 * @param {string} [params.campaignId] — optional campaign filter for lead bonus
 * @param {boolean} [params.forceRecalculate] — if true, recalculate even if run exists (admin override)
 * @returns {Object} PayrollRun record
 */
async function calculatePayroll({ employeeId, month, year, calculatedById, campaignId, forceRecalculate }) {
  // Check for existing run — return stored historical run unless force recalculate
  if (!forceRecalculate) {
    const existing = await prisma.payrollRun.findUnique({
      where: { employeeId_month_year: { employeeId, month, year } },
      include: { employee: { include: { user: { select: { id: true, name: true } } } } },
    });
    if (existing) return existing;
  } else {
    // Delete existing run before recalculating
    await prisma.payrollRun.deleteMany({
      where: { employeeId, month, year },
    });
  }

  // Get employee
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    include: { user: { select: { id: true, name: true, username: true } } },
  });
  if (!employee) throw { status: 404, message: 'Employee not found' };

  const baseSalary = parseFloat(employee.baseSalary);
  const attendanceBonus = parseFloat(employee.attendanceBonus);

  // Get config ratios
  const latesToAbsenceRatio = await getConfig('lates_to_absence_ratio', 3);
  const halfDayDeductionRatio = await getConfig('half_day_deduction_ratio', 0.5);

  // Count weekdays
  const weekdays = countWeekdays(year, month);
  const dailyRate = baseSalary / weekdays;

  // Get attendance for the month
  const startDate = new Date(year, month - 1, 1);
  const endDate = new Date(year, month, 0); // last day of month

  const attendanceRecords = await prisma.attendance.findMany({
    where: {
      employeeId,
      date: { gte: startDate, lte: endDate },
    },
  });

  let presentDays = 0;
  let absentDays = 0;
  let halfDays = 0;
  let lateDays = 0;

  for (const record of attendanceRecords) {
    switch (record.status) {
      case 'PRESENT': presentDays++; break;
      case 'ABSENT': absentDays++; break;
      case 'HALF_DAY': halfDays++; break;
      case 'LATE': lateDays++; break;
    }
  }

  // Calculate lates converted to absences
  const latesToAbsences = Math.floor(lateDays / latesToAbsenceRatio);
  const adjustedAbsentDays = absentDays + latesToAbsences;

  // Attendance deduction
  const attendanceDeduction =
    adjustedAbsentDays * dailyRate +
    halfDays * dailyRate * halfDayDeductionRatio;

  // Attendance bonus — only if zero adjusted absences
  const attendanceBonusAmount = adjustedAbsentDays === 0 ? attendanceBonus : 0;

  // Dock deduction — sum of Approved docks
  const approvedDocks = await prisma.dock.findMany({
    where: {
      employeeId,
      status: 'APPROVED',
    },
  });
  const dockDeduction = approvedDocks.reduce((sum, d) => sum + parseFloat(d.amount), 0);

  // Approved leads count (optionally scoped to campaign)
  const leadsWhere = {
    fronterId: employee.userId,
    status: 'APPROVED',
    createdAt: {
      gte: new Date(year, month - 1, 1),
      lte: new Date(year, month, 0, 23, 59, 59),
    },
  };
  if (campaignId) leadsWhere.campaignId = campaignId;

  const approvedLeadsCount = await prisma.lead.count({ where: leadsWhere });

  // Bonus tier lookup — highest tier where minLeads <= approvedLeadsCount
  const bonusTiers = await prisma.bonusConfig.findMany({
    where: {
      campaignId: campaignId || null, // null = global tiers
    },
    orderBy: { minLeads: 'asc' },
  });

  let leadBonusTier = null;
  let leadBonusAmount = 0;
  for (const tier of bonusTiers) {
    if (approvedLeadsCount >= tier.minLeads) {
      leadBonusTier = tier.tierName;
      leadBonusAmount = parseFloat(tier.amount);
    }
  }

  // Net salary — floored at 0
  const netSalary = Math.max(
    0,
    baseSalary - attendanceDeduction - dockDeduction + leadBonusAmount + attendanceBonusAmount
  );

  // Persist the payroll run
  const payrollRun = await prisma.$transaction(async (tx) => {
    const run = await tx.payrollRun.create({
      data: {
        employeeId,
        month,
        year,
        baseSalary,
        attendanceDeduction,
        dockDeduction,
        attendanceBonus: attendanceBonusAmount,
        leadBonusTier,
        leadBonusAmount,
        netSalary,
        calculatedById,
      },
      include: { employee: { include: { user: { select: { id: true, name: true } } } } },
    });

    await logAudit(tx, {
      tableName: 'payroll_runs',
      recordId: run.id,
      action: 'INSERT',
      oldData: null,
      newData: run,
      userId: calculatedById,
      username: null,
    });

    return run;
  });

  return payrollRun;
}

/**
 * Calculate payroll for all active employees in a given month/year.
 * Runs calculations in parallel batches of 5 to avoid overwhelming the DB.
 */
async function calculateBatchPayroll({ month, year, calculatedById, campaignId }) {
  const employees = await prisma.employee.findMany({
    where: { isActive: true },
    select: { id: true },
  });

  const BATCH_SIZE = 5;
  const results = [];
  for (let i = 0; i < employees.length; i += BATCH_SIZE) {
    const batch = employees.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map((emp) =>
        calculatePayroll({
          employeeId: emp.id,
          month,
          year,
          calculatedById,
          campaignId,
        }).catch((err) => {
          console.error(`[PAYROLL] Failed for employee ${emp.id}:`, err.message);
          return null;
        })
      )
    );
    results.push(...batchResults.filter(Boolean));
  }

  return results;
}

/**
 * Get payroll runs with filtering.
 */
async function getPayrollRuns({ employeeId, month, year, page = 1, pageSize = 50 }) {
  const where = {};
  if (employeeId) where.employeeId = employeeId;
  if (month) where.month = month;
  if (year) where.year = year;

  const skip = (page - 1) * pageSize;
  const [runs, total] = await Promise.all([
    prisma.payrollRun.findMany({
      where,
      include: { employee: { include: { user: { select: { id: true, name: true } } } } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      skip,
      take: pageSize,
    }),
    prisma.payrollRun.count({ where }),
  ]);

  return {
    runs,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

module.exports = { calculatePayroll, calculateBatchPayroll, getPayrollRuns, countWeekdays };
