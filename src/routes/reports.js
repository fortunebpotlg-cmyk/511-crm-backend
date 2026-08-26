const { Router } = require('express');
const prisma = require('../lib/prisma');
const { csvEscape } = require('../lib/csv');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');

const router = Router();

router.use(authenticate);

function toCSV(headers, rows) {
  return [
    headers.map(csvEscape).join(','),
    ...rows.map((r) => r.map(csvEscape).join(',')),
  ].join('\n');
}

// ─── Performance Report ──────────────────────────────────

router.post('/performance', requireRole('ADMIN', 'MANAGER', 'SUPER_ADMIN', 'HR'), async (req, res, next) => {
  try {
    const { startDate, endDate, campaignId, fronterId } = req.body;

    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'startDate and endDate are required' });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    const baseWhere = { createdAt: { gte: start, lte: end } };
    if (campaignId) baseWhere.campaignId = campaignId;
    if (fronterId) baseWhere.fronterId = fronterId;

    // Aggregate lead counts by status
    const [totalLeads, approved, rejected, pending] = await Promise.all([
      prisma.lead.count({ where: baseWhere }),
      prisma.lead.count({ where: { ...baseWhere, status: 'APPROVED' } }),
      prisma.lead.count({ where: { ...baseWhere, status: 'REJECTED' } }),
      prisma.lead.count({ where: { ...baseWhere, status: 'PENDING' } }),
    ]);

    // Daily breakdown
    const leads = await prisma.lead.findMany({
      where: baseWhere,
      select: { status: true, createdAt: true, bufferTime: true },
    });

    const dailyMap = {};
    for (const lead of leads) {
      const day = lead.createdAt.toISOString().split('T')[0];
      if (!dailyMap[day]) dailyMap[day] = { total: 0, approved: 0, rejected: 0, pending: 0 };
      dailyMap[day].total++;
      dailyMap[day][lead.status.toLowerCase()]++;
    }

    // Per-fronter stats (batch query — no N+1)
    const fronterLeads = await prisma.lead.groupBy({
      by: ['fronterId', 'status'],
      where: { ...baseWhere, fronterId: { not: null } },
      _count: { id: true },
    });

    const fronterIds = [...new Set(fronterLeads.map((f) => f.fronterId))];
    const fronterUsers = await prisma.user.findMany({
      where: { id: { in: fronterIds } },
      select: { id: true, name: true },
    });
    const fronterNameMap = Object.fromEntries(fronterUsers.map((u) => [u.id, u.name]));

    const fronterAgg = {};
    for (const row of fronterLeads) {
      if (!fronterAgg[row.fronterId]) fronterAgg[row.fronterId] = { total: 0, approved: 0 };
      fronterAgg[row.fronterId].total += row._count.id;
      if (row.status === 'APPROVED') fronterAgg[row.fronterId].approved += row._count.id;
    }
    const fronterStats = Object.entries(fronterAgg).map(([userId, s]) => ({
      userId,
      name: fronterNameMap[userId] || 'Unknown',
      total: s.total,
      approved: s.approved,
      rate: s.total > 0 ? ((s.approved / s.total) * 100).toFixed(1) : '0',
    }));

    // Per-verifier stats (batch query — no N+1)
    const verifierLeads = await prisma.lead.groupBy({
      by: ['verifierId', 'status'],
      where: { ...baseWhere, verifierId: { not: null } },
      _count: { id: true },
    });

    const verifierIds = [...new Set(verifierLeads.map((v) => v.verifierId))];
    const verifierUsers = await prisma.user.findMany({
      where: { id: { in: verifierIds } },
      select: { id: true, name: true },
    });
    const verifierNameMap = Object.fromEntries(verifierUsers.map((u) => [u.id, u.name]));

    const verifierAgg = {};
    for (const row of verifierLeads) {
      if (!verifierAgg[row.verifierId]) verifierAgg[row.verifierId] = { total: 0, approved: 0 };
      verifierAgg[row.verifierId].total += row._count.id;
      if (row.status === 'APPROVED') verifierAgg[row.verifierId].approved += row._count.id;
    }
    const verifierStats = Object.entries(verifierAgg).map(([userId, s]) => ({
      userId,
      name: verifierNameMap[userId] || 'Unknown',
      total: s.total,
      approved: s.approved,
      rate: s.total > 0 ? ((s.approved / s.total) * 100).toFixed(1) : '0',
    }));

    // Average buffer time
    const leadsWithBuffer = leads.filter((l) => l.bufferTime != null);
    const avgBufferTime = leadsWithBuffer.length > 0
      ? (leadsWithBuffer.reduce((s, l) => s + l.bufferTime, 0) / leadsWithBuffer.length).toFixed(1)
      : 0;

    const approvalRate = totalLeads > 0 ? ((approved / totalLeads) * 100).toFixed(1) : '0';

    res.json({
      summary: { totalLeads, approved, rejected, pending, approvalRate, avgBufferTime: parseFloat(avgBufferTime) },
      daily: Object.entries(dailyMap)
        .map(([date, data]) => ({ date, ...data }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      fronterStats,
      verifierStats,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/performance/export', requireRole('ADMIN', 'MANAGER', 'SUPER_ADMIN', 'HR'), async (req, res, next) => {
  try {
    // Re-use the same logic as the main endpoint but return CSV
    const { startDate, endDate, campaignId } = req.body;
    const start = new Date(startDate);
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    const baseWhere = { createdAt: { gte: start, lte: end } };
    if (campaignId) baseWhere.campaignId = campaignId;

    const leads = await prisma.lead.findMany({
      where: baseWhere,
      include: {
        fronter: { select: { name: true } },
        verifier: { select: { name: true } },
        campaign: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const headers = ['ID', 'Phone', 'Client Name', 'Status', 'Campaign', 'Fronter', 'Verifier', 'Buffer Time', 'Created At'];
    const rows = leads.map((l) => [
      l.id, l.phone, l.clientName, l.status, l.campaign.name,
      l.fronter?.name || '', l.verifier?.name || '', l.bufferTime || '', l.createdAt,
    ]);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="performance-report.csv"');
    res.send(toCSV(headers, rows));
  } catch (err) {
    next(err);
  }
});

// ─── QC Dock Records Report ──────────────────────────────

router.post('/qc-docks', requireRole('ADMIN', 'SUPER_ADMIN', 'QC'), async (req, res, next) => {
  try {
    const { employeeId, qcUserId, startDate, endDate, status } = req.body;

    const where = {};
    if (employeeId) where.employeeId = employeeId;
    if (status) where.status = status;
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }
    // QC users can only see docks they created
    if (req.user.role === 'QC') where.createdById = req.user.id;
    if (qcUserId) where.createdById = qcUserId;

    const docks = await prisma.dock.findMany({
      where,
      include: {
        employee: { include: { user: { select: { id: true, name: true } } } },
        createdBy: { select: { id: true, name: true } },
        approvedBy: { select: { id: true, name: true } },
        hrApprovedBy: { select: { id: true, name: true } },
        fronterApprovedBy: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ docks, total: docks.length });
  } catch (err) {
    next(err);
  }
});

router.post('/qc-docks/export', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, startDate, endDate, status } = req.body;
    const where = {};
    if (employeeId) where.employeeId = employeeId;
    if (status) where.status = status;
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }

    const docks = await prisma.dock.findMany({
      where,
      include: {
        employee: { include: { user: { select: { name: true } } } },
        createdBy: { select: { name: true } },
        hrApprovedBy: { select: { name: true } },
        fronterApprovedBy: { select: { name: true } },
        approvedBy: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const headers = ['Employee', 'Amount', 'Reason', 'Type', 'Status', 'Created By', 'HR Approved By', 'Employee Ack', 'Admin Approved'];
    const rows = docks.map((d) => [
      d.employee.user.name, d.amount, d.reason, d.dockType, d.status,
      d.createdBy.name, d.hrApprovedBy?.name || '', d.employeeAcknowledged ? d.fronterApprovedAt : '',
      d.approvedBy?.name || '',
    ]);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="qc-dock-records.csv"');
    res.send(toCSV(headers, rows));
  } catch (err) {
    next(err);
  }
});

// ─── QC Agent Reviews Report ─────────────────────────────

router.post('/qc-reviews', requireRole('ADMIN', 'SUPER_ADMIN', 'MANAGER', 'QC'), async (req, res, next) => {
  try {
    const { agentUserId, campaignId, startDate, endDate } = req.body;

    const where = {};
    if (agentUserId) where.agentUserId = agentUserId;
    if (campaignId) where.campaignId = campaignId;
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }
    if (req.user.role === 'QC') where.qcUserId = req.user.id;

    const reviews = await prisma.qcAgentReview.findMany({
      where,
      include: {
        agentUser: { select: { id: true, name: true } },
        qcUser: { select: { id: true, name: true } },
        campaign: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Aggregate by agent: average rating, review count
    const agentMap = {};
    for (const r of reviews) {
      const key = r.agentUserId;
      if (!agentMap[key]) agentMap[key] = { name: r.agentUser.name, ratings: [], count: 0 };
      agentMap[key].ratings.push(r.rating);
      agentMap[key].count++;
    }

    const agentStats = Object.entries(agentMap).map(([userId, data]) => ({
      userId,
      name: data.name,
      avgRating: (data.ratings.reduce((a, b) => a + b, 0) / data.ratings.length).toFixed(1),
      reviewCount: data.count,
    }));

    res.json({ reviews, agentStats });
  } catch (err) {
    next(err);
  }
});

router.post('/qc-reviews/export', requireRole('ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { campaignId, startDate, endDate } = req.body;
    const where = {};
    if (campaignId) where.campaignId = campaignId;
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }

    const reviews = await prisma.qcAgentReview.findMany({
      where,
      include: {
        agentUser: { select: { name: true } },
        qcUser: { select: { name: true } },
        campaign: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const headers = ['Agent', 'QC Reviewer', 'Campaign', 'Rating', 'Remarks', 'Date'];
    const rows = reviews.map((r) => [
      r.agentUser.name, r.qcUser.name, r.campaign?.name || 'Global', r.rating, r.remarks || '', r.createdAt,
    ]);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="qc-agent-reviews.csv"');
    res.send(toCSV(headers, rows));
  } catch (err) {
    next(err);
  }
});

// ─── Payroll History Report ──────────────────────────────

router.post('/payroll-history', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, month, year } = req.body;

    const where = {};
    if (employeeId) where.employeeId = employeeId;
    if (month) where.month = parseInt(month);
    if (year) where.year = parseInt(year);

    const runs = await prisma.payrollRun.findMany({
      where,
      include: { employee: { include: { user: { select: { id: true, name: true } } } } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    // Company-wide summary for a specific month
    let companySummary = null;
    if (month && year) {
      const monthRuns = runs;
      companySummary = {
        totalNetSalary: monthRuns.reduce((s, r) => s + parseFloat(r.netSalary), 0),
        avgNetSalary: monthRuns.length > 0
          ? monthRuns.reduce((s, r) => s + parseFloat(r.netSalary), 0) / monthRuns.length
          : 0,
        employeeCount: monthRuns.length,
      };
    }

    res.json({ runs, companySummary });
  } catch (err) {
    next(err);
  }
});

router.post('/payroll-history/export', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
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
      r.employee.user.name, r.month, r.year, r.baseSalary,
      r.attendanceDeduction, r.dockDeduction, r.attendanceBonus,
      r.leadBonusTier || '', r.leadBonusAmount, r.netSalary,
    ]);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="payroll-history.csv"');
    res.send(toCSV(headers, rows));
  } catch (err) {
    next(err);
  }
});

// ─── Attendance Report ───────────────────────────────────

router.post('/attendance', requireRole('HR', 'ADMIN', 'MANAGER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, startDate, endDate } = req.body;

    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'startDate and endDate are required' });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    const where = { date: { gte: start, lte: end } };
    if (employeeId) where.employeeId = employeeId;

    const records = await prisma.attendance.findMany({
      where,
      include: { employee: { include: { user: { select: { id: true, name: true } } } } },
      orderBy: { date: 'desc' },
    });

    // Aggregate by employee
    const empMap = {};
    for (const rec of records) {
      const key = rec.employeeId;
      if (!empMap[key]) empMap[key] = { name: rec.employee.user.name, total: 0, present: 0, absent: 0, halfDay: 0, late: 0 };
      empMap[key].total++;
      switch (rec.status) {
        case 'PRESENT': empMap[key].present++; break;
        case 'ABSENT': empMap[key].absent++; break;
        case 'HALF_DAY': empMap[key].halfDay++; break;
        case 'LATE': empMap[key].late++; break;
      }
    }

    const employeeStats = Object.entries(empMap).map(([empId, data]) => ({
      employeeId: empId,
      name: data.name,
      totalDays: data.total,
      present: data.present,
      absent: data.absent,
      halfDay: data.halfDay,
      late: data.late,
      attendanceRate: data.total > 0 ? ((data.present / data.total) * 100).toFixed(1) : '0',
    }));

    res.json({ records, employeeStats });
  } catch (err) {
    next(err);
  }
});

router.post('/attendance/export', requireRole('HR', 'ADMIN', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { employeeId, startDate, endDate } = req.body;
    const where = { date: { gte: new Date(startDate), lte: new Date(endDate) } };
    if (employeeId) where.employeeId = employeeId;

    const records = await prisma.attendance.findMany({
      where,
      include: { employee: { include: { user: { select: { name: true } } } } },
      orderBy: { date: 'desc' },
    });

    const headers = ['Employee', 'Date', 'Status'];
    const rows = records.map((r) => [r.employee.user.name, r.date.toISOString().split('T')[0], r.status]);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance-report.csv"');
    res.send(toCSV(headers, rows));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
