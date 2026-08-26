const { Router } = require('express');
const authenticate = require('../middleware/auth');
const notificationService = require('../services/notificationService');

const router = Router();
router.use(authenticate);

/**
 * GET /api/notifications
 */
router.get('/', async (req, res, next) => {
  try {
    const { page, pageSize } = req.query;
    const result = await notificationService.getNotifications(req.user.id, {
      page: parseInt(page) || 1,
      pageSize: parseInt(pageSize) || 20,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/notifications/unread-count
 */
router.get('/unread-count', async (req, res, next) => {
  try {
    const count = await notificationService.getUnreadCount(req.user.id);
    res.json({ count });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/notifications/:id/read
 */
router.put('/:id/read', async (req, res, next) => {
  try {
    await notificationService.markRead(req.params.id, req.user.id);
    res.json({ message: 'Marked as read' });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/notifications/read-all
 */
router.put('/read-all', async (req, res, next) => {
  try {
    await notificationService.markAllRead(req.user.id);
    res.json({ message: 'All notifications marked as read' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
