const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const { createServer } = require('http');
const cron = require('node-cron');
const config = require('./config');
const errorHandler = require('./middleware/errorHandler');
const ipWhitelist = require('./middleware/ipWhitelist');
const { rejectStaleLeads } = require('./services/staleLeadService');
const { sendEmail, buildReportEmail } = require('./services/emailService');
const { generateReport } = require('./services/reportGenerator');
const { globalLimiter } = require('./middleware/rateLimiter');

// Import routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const employeeRoutes = require('./routes/employees');
const campaignRoutes = require('./routes/campaigns');
const leadRoutes = require('./routes/leads');
const attendanceRoutes = require('./routes/attendance');
const dockRoutes = require('./routes/docks');
const qcRoutes = require('./routes/qc');
const payrollRoutes = require('./routes/payroll');
const notificationRoutes = require('./routes/notifications');
const chatRoutes = require('./routes/chat');
const auditRoutes = require('./routes/audit');
const reportRoutes = require('./routes/reports');
const settingsRoutes = require('./routes/settings');
const leaveRoutes = require('./routes/leaves');
const targetRoutes = require('./routes/targets');
const scheduledReportRoutes = require('./routes/scheduledReports');
const ipWhitelistRoutes = require('./routes/ipWhitelist');
const taskRoutes = require('./routes/tasks');
const bonusRoutes = require('./routes/bonuses');

const prisma = require('./lib/prisma');
const app = express();
const httpServer = createServer(app);

// ─── CORS ─────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://511-frontend.pages.dev,https://inhouse.511enterprisescrm.workers.dev').split(',').map(s => s.trim());

function corsOrigin(origin, callback) {
  if (!origin) return callback(null, true);
  if (allowedOrigins.includes(origin)) return callback(null, true);
  callback(new Error('Not allowed by CORS'));
}

// ─── SSE (Server-Sent Events) ────────────────────────────
// Stores connected SSE clients: userId -> Set of response objects
const sseClients = new Map();

function broadcastToUser(userId, event, data) {
  const clients = sseClients.get(userId);
  if (!clients) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      writeSSE(client, payload);
    } catch (_) { /* client disconnected */ }
  }
}

function writeSSE(res, payload) {
  res.write(payload);
  // Force flush through Railway proxy buffering
  const socket = res.socket;
  if (socket && socket.writable) {
    try { socket.flush(); } catch (_) {}
  }
}

function broadcastToConversation(conversationId, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let sent = 0;

  // Look up conversation members to only send to them
  prisma.conversationParticipant.findMany({
    where: { conversationId },
    select: { userId: true },
  }).then((participants) => {
    const memberIds = new Set(participants.map((p) => p.userId));
    for (const [userId, clients] of sseClients) {
      if (!memberIds.has(userId)) continue;
      for (const client of clients) {
        try {
          writeSSE(client, payload);
          sent++;
        } catch (_) { /* client disconnected */ }
      }
    }
    console.log(`[SSE] Broadcast ${event} to conv ${conversationId} → ${sent} clients (${memberIds.size} members)`);
  }).catch(() => {});
}

function broadcastToAll(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [, clients] of sseClients) {
    for (const client of clients) {
      try {
        writeSSE(client, payload);
      } catch (_) { /* client disconnected */ }
    }
  }
}

// ─── Middleware ───────────────────────────────────────────
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
}));
app.use(cors({ origin: corsOrigin, credentials: true, preflightContinue: false }));
app.use(express.json({ limit: '1mb' }));
app.use(ipWhitelist);

// ─── Health Check (always first, exempt from IP whitelist) ─
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ─── SSE endpoint — GET /api/sse?token=JWT ───────────────
app.get('/api/sse', (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(401).json({ error: 'Missing token' });

  let payload;
  try {
    const jwt = require('jsonwebtoken');
    payload = jwt.verify(token, config.jwtSecret);
  } catch (_) {
    return res.status(401).json({ error: 'Invalid token' });
  }

  const userId = payload.sub;

  // SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  // Send initial connection event
  res.write(`event: connected\ndata: ${JSON.stringify({ userId })}\n\n`);

  // Register client
  if (!sseClients.has(userId)) sseClients.set(userId, new Set());
  sseClients.get(userId).add(res);

  console.log(`[SSE] Client connected: ${userId} (total: ${sseClients.get(userId).size})`);

  // Heartbeat every 15s to keep connection alive
  const heartbeat = setInterval(() => {
    try { writeSSE(res, `:heartbeat\n\n`); } catch (_) {}
  }, 15000);

  // Cleanup on disconnect
  req.on('close', () => {
    clearInterval(heartbeat);
    const clients = sseClients.get(userId);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) sseClients.delete(userId);
    }
    console.log(`[SSE] Client disconnected: ${userId}`);
  });
});

// ─── Broadcast helpers on app instance ────────────────────
app.set('broadcastToUser', broadcastToUser);
app.set('broadcastToConversation', broadcastToConversation);
app.set('broadcastToAll', broadcastToAll);
app.set('sseClients', sseClients);

// ─── Routes ──────────────────────────────────────────────
app.use('/api', globalLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/employees', employeeRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/docks', dockRoutes);
app.use('/api/qc', qcRoutes);
app.use('/api/payroll', payrollRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api/targets', targetRoutes);
app.use('/api/scheduled-reports', scheduledReportRoutes);
app.use('/api/ip-whitelist', ipWhitelistRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/bonuses', bonusRoutes);

// ─── Static Files (Frontend) ─────────────────────────────
const frontendPath = path.join(__dirname, '../../frontend');
app.use(express.static(frontendPath));
// Catch-all: serve index.html for SPA routing (Express 5 syntax)
app.get('/{*splat}', (req, res) => {
  res.sendFile(path.join(frontendPath, 'index.html'));
});

// ─── Error Handler ───────────────────────────────────────
app.use(errorHandler);

// ─── Stale Lead Rejection Job ────────────────────────────
cron.schedule('0 * * * *', async () => {
  console.log('[CRON] Running stale lead rejection...');
  try {
    const count = await rejectStaleLeads(app);
    console.log(`[CRON] Rejected ${count} stale leads`);
  } catch (err) {
    console.error('[CRON] Stale lead rejection failed:', err.message);
  }
});

// ─── Scheduled Report Emails ─────────────────────────────
// Check every hour at minute 0
cron.schedule('0 * * * *', async () => {
  console.log('[CRON] Checking scheduled reports...');
  try {
    const now = new Date();
    const reports = await prisma.scheduledReport.findMany({ where: { isActive: true } });

    for (const report of reports) {
      // Check if it's time to send based on frequency
      const lastSent = report.lastSentAt;
      let shouldSend = false;

      if (!lastSent) {
        shouldSend = true; // Never sent before
      } else {
        const hoursSince = (now - lastSent) / (1000 * 60 * 60);
        if (report.frequency === 'daily' && hoursSince >= 23) shouldSend = true;
        else if (report.frequency === 'weekly' && hoursSince >= 167) shouldSend = true;
        else if (report.frequency === 'monthly' && hoursSince >= 719) shouldSend = true;
      }

      if (!shouldSend) continue;

      console.log(`[CRON] Sending scheduled report: ${report.name}`);

      // Calculate date range
      let startDate, endDate;
      endDate = now;
      if (report.frequency === 'daily') {
        startDate = new Date(now); startDate.setDate(startDate.getDate() - 1);
      } else if (report.frequency === 'weekly') {
        startDate = new Date(now); startDate.setDate(startDate.getDate() - 7);
      } else {
        startDate = new Date(now); startDate.setMonth(startDate.getMonth() - 1);
      }

      // Generate report
      const data = await generateReport(report.reportType, startDate, endDate);

      // Get recipient emails
      const recipients = await prisma.user.findMany({
        where: { id: { in: report.recipientIds } },
        select: { email: true, name: true },
      });

      const emailList = recipients.filter((u) => u.email).map((u) => u.email);
      if (emailList.length === 0) {
        console.log(`[CRON] No recipients for ${report.name} — skipping`);
        continue;
      }

      // Send emails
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
          subject: `[511 CRM] ${report.name} — ${report.frequency} report`,
          html,
        });
      }

      // Update lastSentAt
      await prisma.scheduledReport.update({
        where: { id: report.id },
        data: { lastSentAt: now },
      });

      console.log(`[CRON] Sent ${report.name} to ${emailList.length} recipients`);
    }
  } catch (err) {
    console.error('[CRON] Scheduled report failed:', err.message);
  }
});

// ─── Start Server ────────────────────────────────────────
httpServer.listen(config.port, () => {
  console.log(`Server running on port ${config.port}`);
  console.log(`SSE ready at /api/sse`);
});

module.exports = { app, httpServer };
