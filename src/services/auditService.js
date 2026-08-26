/**
 * auditService — centralized audit logging for all mutations to sensitive tables.
 *
 * Design: Every service function that creates/updates/deletes a record in an
 * audited table (leads, docks, users, employees, payroll_runs, campaigns) must
 * call logAudit() INSIDE the same Prisma interactive transaction as the mutation.
 * This makes audit writes atomic with the mutation — if the mutation fails, the
 * audit entry is never written; if it succeeds, the audit entry is guaranteed.
 *
 * Tables that require audit logging:
 *   leads, docks, users, employees, payroll_runs, campaigns
 *
 * This function is the ONLY way to write to the audit_log table.
 * There are no update or delete endpoints for audit_log — it is append-only.
 */

/**
 * Write an audit log entry.
 * @param {PrismaClient} tx — a Prisma transaction client (from prisma.$transaction)
 * @param {Object} params
 * @param {string} params.tableName — the table being mutated
 * @param {string} params.recordId — the ID of the record being mutated
 * @param {'INSERT'|'UPDATE'|'DELETE'} params.action — the mutation type
 * @param {Object|null} params.oldData — the record before mutation (null for INSERT)
 * @param {Object|null} params.newData — the record after mutation (null for DELETE)
 * @param {string|null} params.userId — the acting user's ID (null for system actions)
 * @param {string|null} params.username — the acting user's username (null for system)
 * @param {string|null} params.impersonatorId — the real admin's ID if impersonating
 */
async function logAudit(tx, { tableName, recordId, action, oldData, newData, userId, username, impersonatorId }) {
  await tx.auditLog.create({
    data: {
      tableName,
      recordId,
      action,
      oldData: oldData ? sanitizeForJson(oldData) : null,
      newData: newData ? sanitizeForJson(newData) : null,
      userId: userId || null,
      username: username || null,
      impersonatorId: impersonatorId || null,
    },
  });
}

/**
 * Strip sensitive fields (passwordHash, ssnMedicare) from audit snapshots
 * to avoid storing plaintext secrets in the log.
 */
function sanitizeForJson(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const sanitized = { ...obj };
  delete sanitized.passwordHash;
  delete sanitized.ssnMedicare;
  // Convert Prisma Decimal to string for JSON serialization
  for (const [key, value] of Object.entries(sanitized)) {
    if (value && typeof value === 'object' && value.constructor?.name === 'Decimal') {
      sanitized[key] = value.toString();
    }
  }
  return sanitized;
}

module.exports = { logAudit };
