const prisma = require('../lib/prisma');

/**
 * chatService — conversation-based chat (1:1 DMs + ad-hoc group chats).
 *
 * Rules:
 * - Conversation with 2 participants = DM, 3+ = group
 * - Only Admin, HR, Super Admin can create conversations
 * - Group membership is fixed at creation (no add/remove in this version)
 * - Messages support reply, edit, soft-delete, reactions
 */

/**
 * Create a new conversation (DM or group).
 *
 * @param {Object} params
 * @param {string} params.createdById
 * @param {string[]} params.participantIds — includes the creator
 * @param {string} [params.title] — optional group title
 * @returns {Object} conversation with participants
 */
async function createConversation({ createdById, participantIds, title }) {
  // Ensure creator is in the participant list
  const allParticipantIds = [...new Set([createdById, ...participantIds])];

  if (allParticipantIds.length < 2) {
    throw { status: 400, message: 'A conversation requires at least 2 participants' };
  }

  // For DMs (exactly 2 participants), check if one already exists atomically
  if (allParticipantIds.length === 2) {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await findExistingDM(allParticipantIds[0], allParticipantIds[1]);
      if (existing) return existing;

      return tx.conversation.create({
        data: {
          createdById,
          title: null,
          participants: {
            create: allParticipantIds.map((userId) => ({ userId })),
          },
        },
        include: {
          participants: {
            include: { user: { select: { id: true, name: true, username: true, role: true } } },
          },
        },
      });
    });
    return result;
  }

  const conversation = await prisma.conversation.create({
    data: {
      createdById,
      title: allParticipantIds.length > 2 ? (title || null) : null,
      participants: {
        create: allParticipantIds.map((userId) => ({ userId })),
      },
    },
    include: {
      participants: {
        include: { user: { select: { id: true, name: true, username: true, role: true } } },
      },
    },
  });

  return conversation;
}

/**
 * Find an existing DM conversation between two users.
 * Uses a single efficient query instead of N+1 loops.
 */
async function findExistingDM(userId1, userId2) {
  // Find conversations where userId1 is a participant
  const user1Participations = await prisma.conversationParticipant.findMany({
    where: { userId: userId1 },
    select: { conversationId: true },
  });

  if (user1Participations.length === 0) return null;

  const convIds = user1Participations.map((p) => p.conversationId);

  // Find a conversation that also has userId2 and has exactly 2 participants
  // Single query: find conversations with both users, then check participant count
  const candidateConversations = await prisma.conversationParticipant.findMany({
    where: {
      conversationId: { in: convIds },
      userId: userId2,
    },
    select: { conversationId: true },
  });

  if (candidateConversations.length === 0) return null;

  // Check each candidate for exactly 2 participants (batch query)
  const candidateIds = candidateConversations.map((c) => c.conversationId);
  const participantCounts = await prisma.conversationParticipant.groupBy({
    by: ['conversationId'],
    where: { conversationId: { in: candidateIds } },
    _count: { id: true },
  });

  const twoPersonConv = participantCounts.find((pc) => pc._count.id === 2);
  if (!twoPersonConv) return null;

  return prisma.conversation.findUnique({
    where: { id: twoPersonConv.conversationId },
    include: {
      participants: {
        include: { user: { select: { id: true, name: true, username: true, role: true } } },
      },
    },
  });
}

/**
 * Get all conversations for a user, sorted by most recent message.
 */
async function getConversations(userId) {
  const participations = await prisma.conversationParticipant.findMany({
    where: { userId },
    include: {
      conversation: {
        include: {
          participants: {
            include: { user: { select: { id: true, name: true, username: true, role: true } } },
          },
          messages: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: { sender: { select: { id: true, name: true } } },
          },
        },
      },
    },
  });

  // Build conversation list with last message and unread count
  const conversations = await Promise.all(
    participations.map(async (p) => {
      const conv = p.conversation;
      const lastMessage = conv.messages[0] || null;

      // Count unread messages (messages after lastReadAt)
      const unreadCount = await prisma.chatMessage.count({
        where: {
          conversationId: conv.id,
          createdAt: { gt: p.lastReadAt || new Date(0) },
          senderId: { not: userId },
          isDeleted: false,
        },
      });

      // For DMs, find the other participant
      const otherParticipant = conv.participants.length === 2
        ? conv.participants.find((pp) => pp.userId !== userId)
        : null;

      return {
        id: conv.id,
        title: conv.title,
        participants: conv.participants,
        lastMessage,
        unreadCount,
        isGroup: conv.participants.length > 2,
        dmUser: otherParticipant?.user || null,
        updatedAt: lastMessage?.createdAt || conv.createdAt,
      };
    })
  );

  // Sort by most recent activity
  conversations.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

  return conversations;
}

/**
 * Get messages for a conversation (paginated, newest first).
 */
async function getMessages(conversationId, { userId, cursor, pageSize = 50 }) {
  const participant = await prisma.conversationParticipant.findFirst({
    where: { conversationId, userId },
  });
  if (!participant) throw { status: 403, message: 'Not a participant' };

  const where = { conversationId };

  // Cursor-based pagination: load messages older than cursor
  if (cursor) {
    const cursorMessage = await prisma.chatMessage.findUnique({ where: { id: cursor } });
    if (cursorMessage) {
      where.createdAt = { lt: cursorMessage.createdAt };
    }
  }

  const messages = await prisma.chatMessage.findMany({
    where,
    include: {
      sender: { select: { id: true, name: true, username: true, role: true } },
      replyTo: {
        include: { sender: { select: { id: true, name: true } } },
      },
      reactions: {
        include: { user: { select: { id: true, name: true } } },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: pageSize,
  });

  // Check if there are more messages
  const hasMore = messages.length === pageSize;

  return { messages, hasMore };
}

/**
 * Send a message to a conversation.
 */
async function sendMessage({ conversationId, senderId, message, replyToId }) {
  // Verify sender is a participant
  const participation = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId, userId: senderId } },
  });

  if (!participation) {
    throw { status: 403, message: 'You are not a participant in this conversation' };
  }

  const msg = await prisma.chatMessage.create({
    data: {
      conversationId,
      senderId,
      message,
      replyToId: replyToId || null,
    },
    include: {
      sender: { select: { id: true, name: true, username: true, role: true } },
      replyTo: {
        include: { sender: { select: { id: true, name: true } } },
      },
      reactions: true,
    },
  });

  // Update sender's lastReadAt
  await prisma.conversationParticipant.update({
    where: { conversationId_userId: { conversationId, userId: senderId } },
    data: { lastReadAt: new Date() },
  });

  return msg;
}

/**
 * Edit a message (sender only).
 */
async function editMessage({ messageId, userId, newMessage }) {
  const msg = await prisma.chatMessage.findUnique({ where: { id: messageId } });

  if (!msg) throw { status: 404, message: 'Message not found' };
  if (msg.senderId !== userId) throw { status: 403, message: 'Can only edit your own messages' };

  return prisma.chatMessage.update({
    where: { id: messageId },
    data: {
      message: newMessage,
      isEdited: true,
      editedAt: new Date(),
    },
    include: {
      sender: { select: { id: true, name: true, username: true, role: true } },
      reactions: true,
    },
  });
}

/**
 * Soft-delete a message (sender or Admin/Super Admin).
 */
async function deleteMessage({ messageId, userId, userRole }) {
  const msg = await prisma.chatMessage.findUnique({ where: { id: messageId } });

  if (!msg) throw { status: 404, message: 'Message not found' };
  if (msg.senderId !== userId && !['ADMIN', 'SUPER_ADMIN'].includes(userRole)) {
    throw { status: 403, message: 'Not authorized to delete this message' };
  }

  return prisma.chatMessage.update({
    where: { id: messageId },
    data: { isDeleted: true },
  });
}

/**
 * Toggle a reaction on a message.
 */
async function toggleReaction({ messageId, userId, emoji }) {
  const msg = await prisma.chatMessage.findUnique({ where: { id: messageId } });
  if (!msg) throw { status: 404, message: 'Message not found' };

  const participant = await prisma.conversationParticipant.findFirst({
    where: { conversationId: msg.conversationId, userId },
  });
  if (!participant) throw { status: 403, message: 'Not a participant' };

  const existing = await prisma.chatReaction.findUnique({
    where: { messageId_userId_emoji: { messageId, userId, emoji } },
  });

  if (existing) {
    await prisma.chatReaction.delete({ where: { id: existing.id } });
    return { action: 'removed', emoji };
  } else {
    await prisma.chatReaction.create({
      data: { messageId, userId, emoji },
    });
    return { action: 'added', emoji };
  }
}

/**
 * Mark a conversation as read for a user.
 */
async function markRead({ conversationId, userId }) {
  const participant = await prisma.conversationParticipant.findFirst({
    where: { conversationId, userId },
  });
  if (!participant) throw { status: 403, message: 'Not a participant' };

  return prisma.conversationParticipant.update({
    where: { conversationId_userId: { conversationId, userId } },
    data: { lastReadAt: new Date() },
  });
}

module.exports = {
  createConversation,
  getConversations,
  getMessages,
  sendMessage,
  editMessage,
  deleteMessage,
  toggleReaction,
  markRead,
};
