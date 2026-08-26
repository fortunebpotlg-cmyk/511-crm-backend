const prisma = require('../lib/prisma');
const { logAudit } = require('./auditService');

/**
 * leadService — handles lead creation, verification, and auto-approve/reject.
 *
 * Key business rules enforced here:
 * 1. Duplicate detection: same phone + campaign within N days (from system_config)
 * 2. Auto-approve/reject based on buffer_time vs campaign.bufferThreshold
 * 3. Verifier flow: find Pending lead by phone+campaign, update it, or create new
 * 4. No-verifier campaigns: Fronter provides buffer_time at creation
 */

/**
 * Get the duplicate_lead_days threshold from system_config.
 */
async function getDuplicateDays() {
  const config = await prisma.systemConfig.findUnique({
    where: { configKey: 'duplicate_lead_days' },
  });
  return config ? parseInt(config.configValue, 10) : 7;
}

/**
 * Auto-approve or reject a lead based on buffer_time vs campaign threshold.
 * Returns the updated lead.
 */
async function autoApproveReject(tx, leadId, bufferTime, campaignThreshold) {
  const status = bufferTime > campaignThreshold ? 'APPROVED' : 'REJECTED';

  const oldLead = await tx.lead.findUnique({ where: { id: leadId } });

  const updated = await tx.lead.update({
    where: { id: leadId },
    data: { status, bufferTime },
  });

  await logAudit(tx, {
    tableName: 'leads',
    recordId: leadId,
    action: 'UPDATE',
    oldData: oldLead,
    newData: updated,
    userId: null,
    username: 'SYSTEM',
  });

  return updated;
}

/**
 * Create a lead as a Fronter.
 *
 * If campaign.hasVerifier = false and bufferTime is provided,
 * runs auto-approve/reject immediately.
 *
 * @param {Object} params
 * @param {string} params.fronterId
 * @param {string} params.campaignId
 * @param {string} params.phone
 * @param {string} params.clientName
 * @param {Object} [params.formData] — dynamic campaign fields
 * @param {number} [params.bufferTime] — seconds, only for no-verifier campaigns
 * @returns {Object} created lead
 */
async function createLead({ fronterId, campaignId, phone, clientName, formData, bufferTime }) {
  // Check campaign exists and is active
  const campaign = await prisma.campaign.findUnique({ where: { id: campaignId } });
  if (!campaign) throw { status: 404, message: 'Campaign not found' };
  if (!campaign.isActive) throw { status: 400, message: 'Campaign is not active' };

  // Create the lead (duplicate detection inside transaction for atomicity)
  const lead = await prisma.$transaction(async (tx) => {
    const duplicateDays = await getDuplicateDays();
    const cutoff = new Date(Date.now() - duplicateDays * 24 * 60 * 60 * 1000);
    const existingLead = await tx.lead.findFirst({
      where: {
        campaignId,
        phone,
        createdAt: { gte: cutoff },
        status: { in: ['PENDING', 'APPROVED'] },
      },
    });

    if (existingLead) {
      throw {
        status: 409,
        message: `Duplicate lead: phone ${phone} already exists in this campaign within the last ${duplicateDays} days`,
      };
    }

    const newLead = await tx.lead.create({
      data: {
        fronterId,
        campaignId,
        phone,
        clientName,
        formData: formData || undefined,
        status: 'PENDING',
      },
    });

    await logAudit(tx, {
      tableName: 'leads',
      recordId: newLead.id,
      action: 'INSERT',
      oldData: null,
      newData: newLead,
      userId: fronterId,
      username: null, // will be filled by caller if needed
    });

    // If no-verifier campaign and bufferTime provided, auto-approve/reject
    if (!campaign.hasVerifier && bufferTime != null) {
      return autoApproveReject(tx, newLead.id, bufferTime, campaign.bufferThreshold);
    }

    return newLead;
  });

  return lead;
}

/**
 * Verify a lead as a Verifier.
 *
 * Looks up a Pending lead by phone + campaign.
 * If found: updates it with verifier fields and runs auto-approve/reject.
 * If not found: creates a new lead with verifier_id set, fronter_id = null.
 *
 * @param {Object} params
 * @param {string} params.verifierId
 * @param {string} params.campaignId
 * @param {string} params.phone
 * @param {string} params.clientName
 * @param {string} [params.state]
 * @param {string} [params.zip]
 * @param {string} [params.ssnMedicare]
 * @param {number} params.bufferTime — seconds
 * @param {Object} [params.formData] — dynamic verifier fields
 * @returns {Object} updated or created lead
 */
async function verifyLead({ verifierId, campaignId, phone, clientName, state, zip, ssnMedicare, bufferTime, formData }) {
  // Check campaign exists and is active
  const campaign = await prisma.campaign.findUnique({ where: { id: campaignId } });
  if (!campaign) throw { status: 404, message: 'Campaign not found' };
  if (!campaign.isActive) throw { status: 400, message: 'Campaign is not active' };
  if (!campaign.hasVerifier) throw { status: 400, message: 'This campaign does not have a verifier step' };

  // Look for existing Pending lead in this campaign
  const existingLead = await prisma.lead.findFirst({
    where: {
      campaignId,
      phone,
      status: 'PENDING',
    },
  });

  const result = await prisma.$transaction(async (tx) => {
    let lead;

    if (existingLead) {
      // Update existing lead
      const oldData = { ...existingLead };
      lead = await tx.lead.update({
        where: { id: existingLead.id },
        data: {
          verifierId,
          clientName,
          state,
          zip,
          ssnMedicare,
          bufferTime,
          formData: formData || undefined,
        },
      });

      await logAudit(tx, {
        tableName: 'leads',
        recordId: lead.id,
        action: 'UPDATE',
        oldData,
        newData: lead,
        userId: verifierId,
        username: null,
      });
    } else {
      // Create new lead with verifier_id, fronter_id = null
      lead = await tx.lead.create({
        data: {
          fronterId: null,
          verifierId,
          campaignId,
          phone,
          clientName,
          state,
          zip,
          ssnMedicare,
          bufferTime,
          formData: formData || undefined,
          status: 'PENDING',
        },
      });

      await logAudit(tx, {
        tableName: 'leads',
        recordId: lead.id,
        action: 'INSERT',
        oldData: null,
        newData: lead,
        userId: verifierId,
        username: null,
      });
    }

    // Auto-approve/reject based on buffer_time vs threshold
    return autoApproveReject(tx, lead.id, bufferTime, campaign.bufferThreshold);
  });

  return result;
}

/**
 * Get leads with filtering and pagination.
 */
async function getLeads({ campaignId, status, fronterId, verifierId, phone, page = 1, pageSize = 50 }) {
  pageSize = Math.min(parseInt(pageSize) || 50, 200);
  const where = {};
  if (campaignId) where.campaignId = campaignId;
  if (status) where.status = status;
  if (fronterId) where.fronterId = fronterId;
  if (verifierId) where.verifierId = verifierId;
  if (phone) where.phone = { contains: phone };

  const skip = (page - 1) * pageSize;
  const [leads, total] = await Promise.all([
    prisma.lead.findMany({
      where,
      include: {
        fronter: { select: { id: true, name: true, username: true } },
        verifier: { select: { id: true, name: true, username: true } },
        campaign: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: pageSize,
    }),
    prisma.lead.count({ where }),
  ]);

  return {
    leads,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

/**
 * Get a single lead by ID.
 */
async function getLeadById(leadId) {
  return prisma.lead.findUnique({
    where: { id: leadId },
    include: {
      fronter: { select: { id: true, name: true, username: true } },
      verifier: { select: { id: true, name: true, username: true } },
      campaign: { select: { id: true, name: true } },
      qcRemarks: {
        include: { qcUser: { select: { id: true, name: true } } },
      },
    },
  });
}

module.exports = {
  createLead,
  verifyLead,
  getLeads,
  getLeadById,
  autoApproveReject,
};
