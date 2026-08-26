/**
 * vicidial-proxy.js — Local relay server.
 * Forwards requests from Railway to Vicidial (which Railway can't reach directly).
 *
 * Usage:
 *   node vicidial-proxy.js
 *
 * Then expose via cloudflare tunnel:
 *   cloudflared tunnel --url http://localhost:3099
 *
 * Set the resulting URL as VICIDIAL_PROXY_URL in Railway env vars.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');

const PORT = process.env.PROXY_PORT || 3099;
const SECRET = process.env.PROXY_SECRET || '511-vicidial-proxy-secret-2024';
const VICIDIAL_BASE = process.env.VICIDIAL_BASE_URL || 'https://511enterprise.flexodialer.com';

const server = http.createServer((req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Proxy-Secret');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // Health check
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', proxy: 'vicidial-relay' }));
  }

  // Verify secret
  const secret = req.headers['x-proxy-secret'];
  if (secret !== SECRET) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }

  // Collect request body
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    // Build target URL — forward the query string
    const targetUrl = `${VICIDIAL_BASE}/vicidial/non_agent_api.php${req.url || ''}`;

    const urlObj = new URL(targetUrl);
    const lib = urlObj.protocol === 'https:' ? https : http;

    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: req.method,
      headers: {
        'Content-Type': req.headers['content-type'] || 'application/x-www-form-urlencoded',
      },
      timeout: 30000,
    };

    if (body) {
      options.headers['Content-Length'] = Buffer.byteLength(body);
    }

    const proxyReq = lib.request(options, (proxyRes) => {
      let data = '';
      proxyRes.on('data', (chunk) => { data += chunk; });
      proxyRes.on('end', () => {
        res.writeHead(proxyRes.statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(data);
      });
    });

    proxyReq.on('error', (err) => {
      console.error('[PROXY ERROR]', err.message);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Proxy error', message: err.message }));
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy();
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Vicidial API timeout' }));
    });

    if (body) proxyReq.write(body);
    proxyReq.end();
  });
});

server.listen(PORT, () => {
  console.log(`[Vicidial Proxy] Listening on http://localhost:${PORT}`);
  console.log(`[Vicidial Proxy] Forwarding to ${VICIDIAL_BASE}`);
  console.log(`[Vicidial Proxy] Secret: ${SECRET.substring(0, 8)}...`);
  console.log('');
  console.log('Next steps:');
  console.log(`  1. Run: cloudflared tunnel --url http://localhost:${PORT}`);
  console.log('  2. Copy the *.trycloudflare.com URL');
  console.log('  3. Set VICIDIAL_PROXY_URL env var in Railway to that URL');
});
