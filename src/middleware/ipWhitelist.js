/**
 * ipWhitelist.js — Restrict access to known IPs stored in DB.
 *
 * Reads from system_config table (key: 'allowed_ips').
 * If no IPs configured, all IPs are allowed (open mode).
 * Health check (/api/health) and SSE (/api/sse) are always exempt.
 * Caches IPs for 60s to avoid DB hit on every request.
 */

const prisma = require('../lib/prisma');

const IP_CONFIG_KEY = 'allowed_ips';
let cachedIps = null;
let cacheTime = 0;
const CACHE_TTL = 60000; // 60 seconds

async function getAllowedIps() {
  const now = Date.now();
  if (cachedIps && now - cacheTime < CACHE_TTL) return cachedIps;

  try {
    const config = await prisma.systemConfig.findUnique({ where: { configKey: IP_CONFIG_KEY } });
    cachedIps = config ? JSON.parse(config.configValue).map((e) => e.ip) : [];
    cacheTime = now;
    return cachedIps;
  } catch (_) {
    return cachedIps || [];
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.ip || req.connection?.remoteAddress || '';
}

async function ipWhitelist(req, res, next) {
  // OPTIONS preflight always passes
  if (req.method === 'OPTIONS') return next();

  // Health check always exempt
  if (req.path === '/api/health') return next();

  const allowed = await getAllowedIps();

  // If no IPs configured, allow all (open mode)
  if (allowed.length === 0) return next();

  const clientIp = getClientIp(req);

  if (allowed.includes(clientIp)) return next();

  console.warn(`[IP BLOCKED] ${clientIp} - ${req.method} ${req.path}`);
  return res.status(403).json({
    error: 'Access denied',
    message: 'Your IP address is not authorized to access this resource',
  });
}

// Export for manual cache invalidation
ipWhitelist.invalidateCache = function () { cachedIps = null; cacheTime = 0; };

module.exports = ipWhitelist;
