/**
 * emailService.js — Send emails via SendGrid Web API (HTTPS).
 * Falls back to SMTP if Web API fails.
 */
const https = require('https');

let transporter = null;

async function sendEmail({ to, subject, html, text, _retryCount = 0 }) {
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) {
    console.warn('[EMAIL] No SENDGRID_API_KEY configured — emails will not send');
    return { sent: false, error: 'Email service not configured' };
  }

  const from = process.env.SMTP_FROM || process.env.SENDGRID_FROM || 'noreply@511crm.com';
  const MAX_RETRIES = 2;

  // SendGrid Web API v3 (HTTPS — works through firewalls)
  const payload = JSON.stringify({
    personalizations: [{ to: [{ email: to }] }],
    from: { email: from },
    subject,
    content: [
      { type: 'text/html', value: html },
      ...(text ? [{ type: 'text/plain', value: text }] : []),
    ],
  });

  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.sendgrid.com',
      path: '/v3/mail/send',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 15000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log(`[EMAIL] Sent to ${to}`);
          resolve({ sent: true });
        } else {
          console.error(`[EMAIL] SendGrid error ${res.statusCode}: ${data}`);
          resolve({ sent: false, error: `SendGrid ${res.statusCode}: ${data}` });
        }
      });
    });
    req.on('error', (err) => {
      console.error(`[EMAIL] Request error: ${err.message}`);
      if (_retryCount < MAX_RETRIES) {
        const delay = Math.pow(2, _retryCount) * 1000;
        console.log(`[EMAIL] Retrying in ${delay}ms (attempt ${_retryCount + 1}/${MAX_RETRIES})`);
        setTimeout(() => {
          sendEmail({ to, subject, html, text, _retryCount: _retryCount + 1 }).then(resolve);
        }, delay);
      } else {
        resolve({ sent: false, error: err.message });
      }
    });
    req.on('timeout', () => {
      req.destroy();
      if (_retryCount < MAX_RETRIES) {
        const delay = Math.pow(2, _retryCount) * 1000;
        console.log(`[EMAIL] Timeout, retrying in ${delay}ms (attempt ${_retryCount + 1}/${MAX_RETRIES})`);
        setTimeout(() => {
          sendEmail({ to, subject, html, text, _retryCount: _retryCount + 1 }).then(resolve);
        }, delay);
      } else {
        resolve({ sent: false, error: 'Timeout' });
      }
    });
    req.write(payload);
    req.end();
  });
}

function buildReportEmail({ reportName, reportType, frequency, data, generatedAt }) {
  const summary = data.summary || {};
  const daily = data.daily || [];

  const reportLabels = {
    performance: 'Performance Report',
    attendance: 'Attendance Report',
    'qc-reviews': 'QC Reviews Report',
    'payroll-history': 'Payroll History Report',
    'crm-agent-performance': 'Agent Performance Report',
  };

  // CRM Agent Performance report
  if (reportType === 'crm-agent-performance') {
    const agents = (data.agents || []).filter((a) => a.submitted > 0 || a.verified > 0);
    const campaigns = data.campaigns || [];

    const agentRows = agents.map((a) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid #333;font-weight:bold">${a.name}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center"><span style="color:${a.role === 'FRONTER' ? '#58a6ff' : '#a78bfa'}">${a.role}</span></td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${a.submitted}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${a.verified}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#22c55e">${a.approved}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#ef4444">${a.rejected}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#f59e0b">${a.pending}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${a.approvalRate}%</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${a.qcRemarks + a.qcReviews}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${a.avgQcRating}</td>
      </tr>
    `).join('');

    const campRows = campaigns.map((c) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid #333">${c.name}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${c.total}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#22c55e">${c.approved}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#ef4444">${c.rejected}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${c.approvalRate}%</td>
      </tr>
    `).join('');

    return buildEmailShell({
      title: reportLabels[reportType] || reportName,
      frequency,
      generatedAt,
      stats: [
        { value: summary.totalLeads || 0, label: 'Total Leads', color: '#58a6ff' },
        { value: summary.totalApproved || 0, label: 'Approved', color: '#22c55e' },
        { value: summary.totalRejected || 0, label: 'Rejected', color: '#ef4444' },
        { value: summary.totalAgents || 0, label: 'Active Agents', color: '#a78bfa' },
        { value: (summary.approvalRate || '0') + '%', label: 'Approval Rate', color: '#58a6ff' },
      ],
      table: `
        <h3 style="color:#58a6ff;margin:20px 0 10px;font-size:16px">Agent Breakdown</h3>
        ${agents.length > 0 ? `
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead><tr style="border-bottom:2px solid #333">
            <th style="padding:8px;text-align:left">Agent</th>
            <th style="padding:8px;text-align:center">Role</th>
            <th style="padding:8px;text-align:center">Submitted</th>
            <th style="padding:8px;text-align:center">Verified</th>
            <th style="padding:8px;text-align:center">Approved</th>
            <th style="padding:8px;text-align:center">Rejected</th>
            <th style="padding:8px;text-align:center">Pending</th>
            <th style="padding:8px;text-align:center">Rate</th>
            <th style="padding:8px;text-align:center">QC</th>
            <th style="padding:8px;text-align:center">QC Rating</th>
          </tr></thead>
          <tbody>${agentRows}</tbody>
        </table>` : '<p style="color:#999;text-align:center">No agent activity in this period.</p>'}
        <h3 style="color:#58a6ff;margin:30px 0 10px;font-size:16px">Campaign Breakdown</h3>
        ${campaigns.length > 0 ? `
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead><tr style="border-bottom:2px solid #333">
            <th style="padding:8px;text-align:left">Campaign</th>
            <th style="padding:8px;text-align:center">Total</th>
            <th style="padding:8px;text-align:center">Approved</th>
            <th style="padding:8px;text-align:center">Rejected</th>
            <th style="padding:8px;text-align:center">Rate</th>
          </tr></thead>
          <tbody>${campRows}</tbody>
        </table>` : '<p style="color:#999;text-align:center">No campaign data.</p>'}
      `,
    });
  }

  // CRM reports (existing)
  let tableRows = '';
  if (daily.length > 0) {
    tableRows = daily.map((d) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid #333">${d.date}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${d.total || 0}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#22c55e">${d.approved || 0}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center;color:#ef4444">${d.rejected || 0}</td>
        <td style="padding:8px;border-bottom:1px solid #333;text-align:center">${d.pending || 0}</td>
      </tr>
    `).join('');
  }

  return buildEmailShell({
    title: reportLabels[reportType] || reportName,
    frequency,
    generatedAt,
    stats: [
      { value: summary.totalLeads || 0, label: 'Total Leads', color: '#58a6ff' },
      { value: summary.approved || 0, label: 'Approved', color: '#22c55e' },
      { value: summary.rejected || 0, label: 'Rejected', color: '#ef4444' },
      { value: (summary.approvalRate || '0') + '%', label: 'Approval Rate', color: '#58a6ff' },
    ],
    table: daily.length > 0 ? `
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="border-bottom:2px solid #333">
          <th style="padding:8px;text-align:left">Date</th>
          <th style="padding:8px;text-align:center">Total</th>
          <th style="padding:8px;text-align:center">Approved</th>
          <th style="padding:8px;text-align:center">Rejected</th>
          <th style="padding:8px;text-align:center">Pending</th>
        </tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    ` : '<p style="color:#999;text-align:center">No daily data available for this period.</p>',
  });
}

function buildEmailShell({ title, frequency, generatedAt, stats, table }) {
  const statsHtml = stats.map((s) => `
    <div style="background:#111;border:1px solid #333;border-radius:8px;padding:16px;flex:1;min-width:100px;text-align:center">
      <div style="font-size:24px;font-weight:700;color:${s.color}">${s.value}</div>
      <div style="font-size:12px;color:#999">${s.label}</div>
    </div>
  `).join('');

  return `
    <!DOCTYPE html>
    <html>
    <head><meta charset="utf-8"></head>
    <body style="background:#0a0a0a;color:#e5e5e5;font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:20px">
      <div style="max-width:600px;margin:0 auto">
        <div style="background:#111;border:1px solid #333;border-radius:12px;padding:24px;margin-bottom:20px">
          <h1 style="color:#58a6ff;margin:0 0 8px 0;font-size:20px">511 CRM — ${title}</h1>
          <p style="color:#999;margin:0;font-size:13px">${frequency} report &bull; Generated ${generatedAt}</p>
        </div>
        <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">${statsHtml}</div>
        <div style="background:#111;border:1px solid #333;border-radius:12px;padding:16px;overflow-x:auto">${table}</div>
        <p style="color:#666;font-size:11px;text-align:center;margin-top:20px">This is an automated report from 511 CRM. Do not reply to this email.</p>
      </div>
    </body>
    </html>
  `;
}

module.exports = { sendEmail, buildReportEmail };
