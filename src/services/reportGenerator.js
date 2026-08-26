/**
 * reportGenerator.js — Generate report data for scheduled reports.
 */
const prisma = require('../lib/prisma');

async function generateReport(reportType, startDate, endDate) {
  switch (reportType) {
    case 'performance':
      return generatePerformanceReport(startDate, endDate);
    case 'attendance':
      return generateAttendanceReport(startDate, endDate);
    case 'qc-reviews':
      return generateQcReport(startDate, endDate);
    case 'payroll-history':
      return generatePayrollReport(startDate, endDate);
    case 'crm-agent-performance':
      return generateCrmAgentPerformanceReport(startDate, endDate);
    default:
      return { summary: {}, daily: [] };
  }
}

async function generatePerformanceReport(startDate, endDate) {
  // Use aggregate instead of loading all leads into memory
  const [totalLeads, approved, rejected, pending] = await Promise.all([
    prisma.lead.count({ where: { createdAt: { gte: startDate, lte: endDate } } }),
    prisma.lead.count({ where: { createdAt: { gte: startDate, lte: endDate }, status: 'APPROVED' } }),
    prisma.lead.count({ where: { createdAt: { gte: startDate, lte: endDate }, status: 'REJECTED' } }),
    prisma.lead.count({ where: { createdAt: { gte: startDate, lte: endDate }, status: 'PENDING' } }),
  ]);

  // Daily breakdown — use groupBy instead of findMany
  const dailyCounts = await prisma.lead.groupBy({
    by: ['status', 'createdAt'],
    where: { createdAt: { gte: startDate, lte: endDate } },
    _count: { id: true },
  });

  // Aggregate by date using JS (groupBy returns DateTime, need to extract date part)
  const leads = await prisma.lead.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    select: { status: true, createdAt: true },
  });

  const dailyMap = {};
  leads.forEach((l) => {
    const date = l.createdAt.toISOString().split('T')[0];
    if (!dailyMap[date]) dailyMap[date] = { date, total: 0, approved: 0, rejected: 0, pending: 0 };
    dailyMap[date].total++;
    if (l.status === 'APPROVED') dailyMap[date].approved++;
    else if (l.status === 'REJECTED') dailyMap[date].rejected++;
    else if (l.status === 'PENDING') dailyMap[date].pending++;
  });

  return {
    summary: {
      totalLeads,
      approved,
      rejected,
      pending,
      approvalRate: totalLeads > 0 ? ((approved / totalLeads) * 100).toFixed(1) : '0',
    },
    daily: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
  };
}

async function generateAttendanceReport(startDate, endDate) {
  const attendance = await prisma.attendance.findMany({
    where: { date: { gte: startDate, lte: endDate } },
    include: { employee: { include: { user: { select: { name: true } } } } },
    orderBy: { date: 'asc' },
  });

  const total = attendance.length;
  const present = attendance.filter((a) => a.status === 'PRESENT').length;
  const absent = attendance.filter((a) => a.status === 'ABSENT').length;
  const halfDay = attendance.filter((a) => a.status === 'HALF_DAY').length;
  const late = attendance.filter((a) => a.status === 'LATE').length;

  const dailyMap = {};
  attendance.forEach((a) => {
    const date = a.date.toISOString().split('T')[0];
    if (!dailyMap[date]) dailyMap[date] = { date, total: 0, approved: 0, rejected: 0, pending: 0 };
    dailyMap[date].total++;
    if (a.status === 'PRESENT') dailyMap[date].approved++;
    else if (a.status === 'ABSENT') dailyMap[date].rejected++;
    else dailyMap[date].pending++;
  });

  return {
    summary: { totalLeads: total, approved: present, rejected: absent, pending: halfDay + late, approvalRate: total > 0 ? ((present / total) * 100).toFixed(1) : '0' },
    daily: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
  };
}

async function generateQcReport(startDate, endDate) {
  const remarks = await prisma.qcRemark.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    select: { createdAt: true },
  });

  const reviews = await prisma.qcAgentReview.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    select: { rating: true, createdAt: true },
  });

  const total = remarks.length + reviews.length;
  const avgRating = reviews.length > 0
    ? (reviews.reduce((s, r) => s + r.rating, 0) / reviews.length).toFixed(1)
    : '0';

  const dailyMap = {};
  remarks.forEach((r) => {
    const date = r.createdAt.toISOString().split('T')[0];
    if (!dailyMap[date]) dailyMap[date] = { date, total: 0, approved: 0, rejected: 0, pending: 0 };
    dailyMap[date].total++;
  });
  reviews.forEach((r) => {
    const date = r.createdAt.toISOString().split('T')[0];
    if (!dailyMap[date]) dailyMap[date] = { date, total: 0, approved: 0, rejected: 0, pending: 0 };
    dailyMap[date].total++;
    dailyMap[date].approved++;
  });

  return {
    summary: { totalLeads: total, approved: reviews.length, rejected: 0, pending: remarks.length, approvalRate: avgRating },
    daily: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
  };
}

async function generatePayrollReport(startDate, endDate) {
  const runs = await prisma.payrollRun.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    select: { netSalary: true, createdAt: true },
  });

  const total = runs.length;
  const totalPayout = runs.reduce((sum, r) => sum + Number(r.netSalary || 0), 0);

  return {
    summary: { totalLeads: total, approved: total, rejected: 0, pending: 0, approvalRate: '100' },
    daily: [{ date: `${startDate.toISOString().split('T')[0]} to ${endDate.toISOString().split('T')[0]}`, total, approved: total, rejected: 0, pending: 0 }],
  };
}

module.exports = { generateReport };

// ─── CRM Agent Performance Report ──────────────────────

async function generateCrmAgentPerformanceReport(startDate, endDate) {
  const leads = await prisma.lead.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    include: {
      fronter: { select: { id: true, name: true } },
      verifier: { select: { id: true, name: true } },
      campaign: { select: { id: true, name: true } },
    },
  });

  const campaigns = await prisma.campaign.findMany({ select: { id: true, name: true } });
  const users = await prisma.user.findMany({
    where: { role: { in: ['FRONTER', 'VERIFIER'] } },
    select: { id: true, name: true, role: true },
  });

  // Build per-agent stats
  const agentMap = {};
  users.forEach((u) => {
    agentMap[u.id] = {
      name: u.name,
      role: u.role,
      submitted: 0,
      verified: 0,
      approved: 0,
      rejected: 0,
      pending: 0,
      campaigns: {},
    };
  });

  leads.forEach((lead) => {
    const fId = lead.fronterId;
    const vId = lead.verifierId;
    const cName = lead.campaign?.name || 'Unknown';

    // Fronter stats
    if (fId && agentMap[fId]) {
      agentMap[fId].submitted++;
      if (lead.status === 'APPROVED') agentMap[fId].approved++;
      else if (lead.status === 'REJECTED') agentMap[fId].rejected++;
      else agentMap[fId].pending++;
      agentMap[fId].campaigns[cName] = (agentMap[fId].campaigns[cName] || 0) + 1;
    }

    // Verifier stats
    if (vId && agentMap[vId]) {
      agentMap[vId].verified++;
      if (lead.status === 'APPROVED') agentMap[vId].approved++;
      else if (lead.status === 'REJECTED') agentMap[vId].rejected++;
      else agentMap[vId].pending++;
      agentMap[vId].campaigns[cName] = (agentMap[vId].campaigns[cName] || 0) + 1;
    }
  });

  // QC remarks per agent
  const qcRemarks = await prisma.qcRemark.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    select: { qcUserId: true, rating: true },
  });
  const qcReviews = await prisma.qcAgentReview.findMany({
    where: { createdAt: { gte: startDate, lte: endDate } },
    select: { agentUserId: true, rating: true },
  });

  const qcMap = {};
  qcRemarks.forEach((r) => {
    const uid = r.qcUserId;
    if (uid) {
      if (!qcMap[uid]) qcMap[uid] = { remarks: 0, reviews: 0, totalRating: 0 };
      qcMap[uid].remarks++;
    }
  });
  qcReviews.forEach((r) => {
    const uid = r.agentUserId;
    if (uid) {
      if (!qcMap[uid]) qcMap[uid] = { remarks: 0, reviews: 0, totalRating: 0 };
      qcMap[uid].reviews++;
      qcMap[uid].totalRating += r.rating;
    }
  });

  // Build agent list sorted by total leads
  const agentStats = Object.entries(agentMap)
    .map(([id, a]) => ({
      id,
      name: a.name,
      role: a.role,
      submitted: a.submitted,
      verified: a.verified,
      approved: a.approved,
      rejected: a.rejected,
      pending: a.pending,
      approvalRate: (a.submitted + a.verified) > 0
        ? ((a.approved / (a.submitted + a.verified)) * 100).toFixed(1)
        : '0',
      qcRemarks: qcMap[id]?.remarks || 0,
      qcReviews: qcMap[id]?.reviews || 0,
      avgQcRating: qcMap[id]?.reviews > 0
        ? (qcMap[id].totalRating / qcMap[id].reviews).toFixed(1)
        : '-',
      campaigns: a.campaigns,
    }))
    .sort((a, b) => (b.submitted + b.verified) - (a.submitted + a.verified));

  // Campaign summary
  const campaignStats = {};
  leads.forEach((lead) => {
    const cName = lead.campaign?.name || 'Unknown';
    if (!campaignStats[cName]) campaignStats[cName] = { total: 0, approved: 0, rejected: 0, pending: 0 };
    campaignStats[cName].total++;
    if (lead.status === 'APPROVED') campaignStats[cName].approved++;
    else if (lead.status === 'REJECTED') campaignStats[cName].rejected++;
    else campaignStats[cName].pending++;
  });

  const totalLeads = leads.length;
  const totalApproved = leads.filter((l) => l.status === 'APPROVED').length;
  const totalRejected = leads.filter((l) => l.status === 'REJECTED').length;

  return {
    summary: {
      totalLeads,
      totalApproved,
      totalRejected,
      totalPending: totalLeads - totalApproved - totalRejected,
      approvalRate: totalLeads > 0 ? ((totalApproved / totalLeads) * 100).toFixed(1) : '0',
      totalAgents: agentStats.filter((a) => a.submitted > 0 || a.verified > 0).length,
      dateRange: `${startDate.toISOString().split('T')[0]} to ${endDate.toISOString().split('T')[0]}`,
    },
    agents: agentStats,
    campaigns: Object.entries(campaignStats).map(([name, s]) => ({
      name, ...s,
      approvalRate: s.total > 0 ? ((s.approved / s.total) * 100).toFixed(1) : '0',
    })),
    daily: [],
  };
}
