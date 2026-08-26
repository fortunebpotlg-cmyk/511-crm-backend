const prisma = require('../lib/prisma');
const { logAudit } = require('./auditService');
const { broadcastToUser } = require('../lib/sse');

/**
 * staleLeadService — shared function for rejecting stale Pending leads.
 *
 * Used by:
 *   (a) A scheduled job running every 60 minutes (in index.js)
 *   (b) A manual "Reject Stale Leads" admin endpoint
 *
 * Both call rejectStaleLeads() — same underlying logic.
 *
 * NOTE: If this backend is ever scaled to multiple instances, this setInterval
 * will fire once per instance, causing duplicate rejection attempts. The
 * transaction + status check (only PENDING leads are affected) makes this
 * idempotent and safe. Don't add distributed-lock complexity unless this
 * actually becomes a problem.
 */

/**
 * Get the stale_lead_hours threshold from system_config.
 */
async function getStaleThreshold() {
  const config = await prisma.systemConfig.findUnique({
    where: { configKey: 'stale_lead_hours' },
  });
  return config ? parseInt(config.configValue, 10) : 24; // default 24 hours
}

/**
 * Reject all stale Pending leads and return the count.
 * @param {Object} app — Express app instance for SSE notifications (optional)
 * @returns {number} count of leads rejected
 */
async function rejectStaleLeads(app) {
  const hours = await getStaleThreshold();
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);

  // Find all stale Pending leads
  const staleLeads = await prisma.lead.findMany({
    where: {
      status: 'PENDING',
      createdAt: { lt: cutoff },
    },
    include: {
      fronter: { select: { id: true, name: true } },
      campaign: { select: { id: true, name: true } },
    },
  });

  if (staleLeads.length === 0) return 0;

  let rejectedCount = 0;

  for (const lead of staleLeads) {
    try {
      await prisma.$transaction(async (tx) => {
        // Capture old data for audit
        const oldData = {
          id: lead.id,
          status: lead.status,
          phone: lead.phone,
          clientName: lead.clientName,
          fronterId: lead.fronterId,
          verifierId: lead.verifierId,
          campaignId: lead.campaignId,
        };

        // Update status to REJECTED
        const updatedLead = await tx.lead.update({
          where: { id: lead.id },
          data: { status: 'REJECTED' },
        });

        // Write audit entry
        await logAudit(tx, {
          tableName: 'leads',
          recordId: lead.id,
          action: 'UPDATE',
          oldData,
          newData: { ...oldData, status: 'REJECTED' },
          userId: null,
          username: 'SYSTEM',
        });

        // Notify the fronter if one exists
        if (lead.fronterId) {
          const notification = await tx.notification.create({
            data: {
              userId: lead.fronterId,
              title: 'Lead auto-rejected',
              message: `Lead for ${lead.phone} (${lead.campaign.name}) was auto-rejected — pending for over ${hours} hours.`,
              type: 'lead_rejected',
              referenceType: 'leads',
              referenceId: lead.id,
            },
          });

          // Push via SSE if available
          if (app) {
            broadcastToUser(app, lead.fronterId, 'notification', notification);
          }
        }
      });

      rejectedCount++;
    } catch (err) {
      console.error(`Failed to reject stale lead ${lead.id}:`, err.message);
    }
  }

  return rejectedCount;
}

module.exports = { rejectStaleLeads, getStaleThreshold };
