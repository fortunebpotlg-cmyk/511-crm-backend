/**
 * sse.js — Server-Sent Events helper for real-time notifications.
 *
 * Replaces Socket.io for all broadcast needs. Uses the sseClients map
 * stored on the Express app instance.
 *
 * Usage:
 *   const sse = require('../lib/sse');
 *   sse.broadcastToUser(app, userId, 'notification', { ... });
 *   sse.broadcastToAll(app, 'presence:update', { ... });
 */

function broadcastToUser(app, userId, event, data) {
  const sseClients = app.get('sseClients');
  if (!sseClients) return;
  const clients = sseClients.get(userId);
  if (!clients) return;
  // Atomic single write — prevents interleaving with other SSE events
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.write(payload);
    } catch (_) { /* client disconnected */ }
  }
}

function broadcastToAll(app, event, data) {
  const sseClients = app.get('sseClients');
  if (!sseClients) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [, clients] of sseClients) {
    for (const client of clients) {
      try {
        client.write(payload);
      } catch (_) { /* client disconnected */ }
    }
  }
}

function broadcastToConversation(app, conversationId, event, data) {
  // For SSE, we broadcast to ALL connected clients — frontend filters by conversationId
  const broadcast = app.get('broadcastToConversation');
  if (broadcast) broadcast(conversationId, event, data);
}

module.exports = { broadcastToUser, broadcastToAll, broadcastToConversation };
