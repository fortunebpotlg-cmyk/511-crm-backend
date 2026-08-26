const prisma = require('../lib/prisma');
const { broadcastToUser } = require('../lib/sse');

/**
 * notificationService — creates in-app notifications and pushes via SSE.
 *
 * Usage: notificationService.notify(app, userId, { title, message, type, referenceType, referenceId })
 * The `app` parameter is the Express app instance (has sseClients).
 */

/**
 * Create a notification and push it via SSE.
 */
async function notify(app, userId, { title, message, type, referenceType, referenceId }) {
  const notification = await prisma.notification.create({
    data: {
      userId,
      title,
      message,
      type,
      referenceType: referenceType || null,
      referenceId: referenceId || null,
    },
  });

  broadcastToUser(app, userId, 'notification', notification);
  return notification;
}

/**
 * Notify multiple users at once.
 */
async function notifyMany(app, userIds, params) {
  const results = [];
  for (const userId of userIds) {
    const n = await notify(app, userId, params);
    results.push(n);
  }
  return results;
}

/**
 * Notify all users with a given role.
 */
async function notifyRole(app, role, params) {
  const users = await prisma.user.findMany({
    where: { role },
    select: { id: true },
  });
  return notifyMany(app, users.map((u) => u.id), params);
}

/**
 * Get paginated notifications for a user.
 */
async function getNotifications(userId, { page = 1, pageSize = 20 } = {}) {
  const skip = (page - 1) * pageSize;
  const [notifications, total] = await Promise.all([
    prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      skip,
      take: pageSize,
    }),
    prisma.notification.count({ where: { userId } }),
  ]);

  return {
    notifications,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

/**
 * Get unread count for a user.
 */
async function getUnreadCount(userId) {
  return prisma.notification.count({
    where: { userId, isRead: false },
  });
}

/**
 * Mark a notification as read.
 */
async function markRead(notificationId, userId) {
  return prisma.notification.updateMany({
    where: { id: notificationId, userId },
    data: { isRead: true },
  });
}

/**
 * Mark all notifications for a user as read.
 */
async function markAllRead(userId) {
  return prisma.notification.updateMany({
    where: { userId, isRead: false },
    data: { isRead: true },
  });
}

module.exports = {
  notify,
  notifyMany,
  notifyRole,
  getNotifications,
  getUnreadCount,
  markRead,
  markAllRead,
};
