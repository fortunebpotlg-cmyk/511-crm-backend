const { Router } = require('express');
const prisma = require('../lib/prisma');
const authenticate = require('../middleware/auth');
const requireRole = require('../middleware/rbac');
const chatService = require('../services/chatService');
const { logAudit } = require('../services/auditService');

const router = Router();
router.use(authenticate);

/**
 * GET /api/chat/conversations
 */
router.get('/conversations', async (req, res, next) => {
  try {
    const conversations = await chatService.getConversations(req.user.id);
    res.json({ conversations });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/chat/conversations
 * Only Admin, HR, Super Admin can create conversations.
 */
router.post('/conversations', requireRole('ADMIN', 'HR', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { participantIds, title } = req.body;

    if (!Array.isArray(participantIds) || participantIds.length < 1) {
      return res.status(400).json({ error: 'participantIds must be a non-empty array (creator is auto-included)' });
    }

    const conversation = await chatService.createConversation({
      createdById: req.user.id,
      participantIds,
      title,
    });

    logAudit(prisma, {
      tableName: 'chat_conversations',
      recordId: conversation.id,
      action: 'INSERT',
      oldData: null,
      newData: { id: conversation.id, title: conversation.title, createdById: req.user.id },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.status(201).json({ conversation });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * GET /api/chat/conversations/:id/messages
 */
router.get('/conversations/:id/messages', async (req, res, next) => {
  try {
    const { cursor, pageSize } = req.query;
    const result = await chatService.getMessages(req.params.id, {
      userId: req.user.id,
      cursor,
      pageSize: parseInt(pageSize) || 50,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/chat/conversations/:id/messages
 */
router.post('/conversations/:id/messages', async (req, res, next) => {
  try {
    const { message, replyToId } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Message cannot be empty' });
    }

    const msg = await chatService.sendMessage({
      conversationId: req.params.id,
      senderId: req.user.id,
      message: message.trim(),
      replyToId,
    });

    logAudit(prisma, {
      tableName: 'chat_messages',
      recordId: msg.id,
      action: 'INSERT',
      oldData: null,
      newData: { id: msg.id, conversationId: req.params.id, senderId: req.user.id },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    // Broadcast via SSE (replaces Socket.io)
    const broadcast = req.app.get('broadcastToConversation');
    if (broadcast) broadcast(req.params.id, 'chat:message', msg);

    res.status(201).json({ message: msg });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * PUT /api/chat/messages/:id
 * Edit message (sender only).
 */
router.put('/messages/:id', async (req, res, next) => {
  try {
    const { message } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Message cannot be empty' });
    }

    const msg = await chatService.editMessage({
      messageId: req.params.id,
      userId: req.user.id,
      newMessage: message.trim(),
    });

    logAudit(prisma, {
      tableName: 'chat_messages',
      recordId: msg.id,
      action: 'UPDATE',
      oldData: null,
      newData: { id: msg.id, isEdited: true },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    const broadcast = req.app.get('broadcastToConversation');
    if (broadcast) broadcast(msg.conversationId, 'chat:message:updated', msg);

    res.json({ message: msg });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * DELETE /api/chat/messages/:id
 * Soft-delete (sender or Admin/Super Admin).
 */
router.delete('/messages/:id', async (req, res, next) => {
  try {
    const msg = await chatService.deleteMessage({
      messageId: req.params.id,
      userId: req.user.id,
      userRole: req.user.role,
    });

    logAudit(prisma, {
      tableName: 'chat_messages',
      recordId: req.params.id,
      action: 'UPDATE',
      oldData: null,
      newData: { id: req.params.id, isDeleted: true },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    const broadcast = req.app.get('broadcastToConversation');
    if (broadcast) broadcast(msg.conversationId, 'chat:message:deleted', {
      messageId: msg.id,
      conversationId: msg.conversationId,
    });

    res.json({ message: 'Message deleted' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * POST /api/chat/messages/:id/reactions
 * Toggle reaction.
 */
router.post('/messages/:id/reactions', async (req, res, next) => {
  try {
    const { emoji } = req.body;
    if (!emoji) return res.status(400).json({ error: 'emoji is required' });

    const result = await chatService.toggleReaction({
      messageId: req.params.id,
      userId: req.user.id,
      emoji,
    });

    const broadcast = req.app.get('broadcastToConversation');
    const message = await prisma.chatMessage.findUnique({
      where: { id: req.params.id },
      select: { conversationId: true },
    });
    if (broadcast && message) {
      broadcast(message.conversationId, 'chat:reaction', {
        messageId: req.params.id,
        emoji,
        userId: req.user.id,
        action: result.action,
      });
    }

    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/chat/conversations/:id/read
 */
router.put('/conversations/:id/read', async (req, res, next) => {
  try {
    await chatService.markRead({
      conversationId: req.params.id,
      userId: req.user.id,
    });
    res.json({ message: 'Marked as read' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/chat/typing/:conversationId
 * Broadcast typing indicator via SSE.
 */
router.post('/typing/:conversationId', async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    const participant = await prisma.conversationParticipant.findFirst({
      where: { conversationId, userId: req.user.id },
    });
    if (!participant) return res.status(403).json({ error: 'Not a participant' });

    const broadcast = req.app.get('broadcastToConversation');
    if (broadcast) {
      broadcast(conversationId, 'chat:typing', {
        conversationId,
        username: req.user.username,
        userId: req.user.id,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/chat/conversations/:id/leave
 * Leave a group conversation.
 */
router.delete('/conversations/:id/leave', async (req, res, next) => {
  try {
    const conversation = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      include: { participants: true },
    });

    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
    if (conversation.participants.length <= 2) return res.status(400).json({ error: 'Cannot leave a direct message' });

    const isParticipant = conversation.participants.some(p => p.userId === req.user.id);
    if (!isParticipant) return res.status(400).json({ error: 'Not a participant' });

    await prisma.conversationParticipant.deleteMany({
      where: { conversationId: req.params.id, userId: req.user.id },
    });

    res.json({ message: 'Left conversation' });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/chat/conversations/:id/participants
 * List participants of a conversation.
 */
router.get('/conversations/:id/participants', async (req, res, next) => {
  try {
    const conversation = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      include: { participants: { include: { user: { select: { id: true, name: true, username: true, role: true } } } } },
    });
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    const isParticipant = conversation.participants.some(p => p.userId === req.user.id);
    if (!isParticipant) return res.status(403).json({ error: 'Not a participant' });

    res.json({ participants: conversation.participants });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/chat/conversations/:id/participants
 * Add member(s) to a group conversation. Admin/HR only.
 */
router.post('/conversations/:id/participants', requireRole('ADMIN', 'HR', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { userIds } = req.body;
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ error: 'userIds must be a non-empty array' });
    }

    const conversation = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      include: { participants: true },
    });
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
    if (conversation.participants.length < 3) {
      return res.status(400).json({ error: 'Cannot add members to a direct message' });
    }

    const existingIds = new Set(conversation.participants.map(p => p.userId));
    const newUserIds = userIds.filter(id => !existingIds.has(id));

    if (newUserIds.length === 0) {
      return res.status(400).json({ error: 'All users are already members' });
    }

    await prisma.conversationParticipant.createMany({
      data: newUserIds.map(userId => ({ conversationId: req.params.id, userId })),
    });

    logAudit(prisma, {
      tableName: 'chat_conversations',
      recordId: req.params.id,
      action: 'UPDATE',
      oldData: null,
      newData: { addedParticipants: newUserIds },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    const updated = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      include: { participants: { include: { user: { select: { id: true, name: true, username: true, role: true } } } } },
    });

    res.json({ participants: updated.participants });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/chat/conversations/:id/participants/:userId
 * Remove a member from a group conversation. Admin/HR only.
 */
router.delete('/conversations/:id/participants/:userId', requireRole('ADMIN', 'HR', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { id, userId } = req.params;

    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: { participants: true },
    });
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
    if (conversation.participants.length < 3) {
      return res.status(400).json({ error: 'Cannot remove members from a direct message' });
    }

    const isParticipant = conversation.participants.some(p => p.userId === userId);
    if (!isParticipant) return res.status(400).json({ error: 'User is not a participant' });

    await prisma.conversationParticipant.deleteMany({
      where: { conversationId: id, userId },
    });

    logAudit(prisma, {
      tableName: 'chat_conversations',
      recordId: id,
      action: 'UPDATE',
      oldData: null,
      newData: { removedParticipant: userId },
      userId: req.user.id,
      username: req.user.username,
      impersonatorId: req.impersonatorId,
    }).catch(() => {});

    res.json({ message: 'Member removed' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
