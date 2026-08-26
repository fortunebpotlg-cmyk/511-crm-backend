/**
 * tunnel-manager.js — Manages cloudflared tunnel.
 * Starts cloudflared, captures the tunnel URL, and updates Railway.
 * Auto-restarts cloudflared if it crashes.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');

const CLOUDFLARED_PATH = path.join(process.env.LOCALAPPDATA || '', 'Temp', 'cloudflared.exe');
const PROXY_PORT = 3099;
const LOG_FILE = path.join(__dirname, 'tunnel.log');
const RAILWAY_TOKEN = ''; // Leave empty — uses `railway` CLI auth
const RAILWAY_SERVICE = 'outstanding-energy';
const RAILWAY_PROJECT = 'd0cf557b-b066-4f1e-9dfe-b265cbce9a93';
const RAILWAY_ENV = '0df10fa0-2cf9-4c1d-a578-1f8d607056d3';

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
}

function extractTunnelUrl(text) {
  const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  return match ? match[0] : null;
}

function updateRailwayEnv(url) {
  return new Promise((resolve, reject) => {
    const { execSync } = require('child_process');
    try {
      log(`Updating Railway: VICIDIAL_PROXY_URL=${url}`);
      execSync(`railway variables set VICIDIAL_PROXY_URL=${url}`, {
        timeout: 30000,
        stdio: 'pipe',
      });
      log('Railway env updated successfully');
      resolve();
    } catch (err) {
      log(`Failed to update Railway: ${err.message}`);
      reject(err);
    }
  });
}

function startCloudflared() {
  if (!fs.existsSync(CLOUDFLARED_PATH)) {
    log(`cloudflared not found at ${CLOUDFLARED_PATH}. Download it first.`);
    process.exit(1);
  }

  log('Starting cloudflared tunnel...');
  const child = spawn(CLOUDFLARED_PATH, ['tunnel', '--url', `http://localhost:${PROXY_PORT}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let urlFound = false;

  child.stdout.on('data', (data) => {
    const text = data.toString();
    process.stdout.write(text);

    if (!urlFound) {
      const url = extractTunnelUrl(text);
      if (url) {
        urlFound = true;
        log(`Tunnel URL found: ${url}`);
        updateRailwayEnv(url).catch(() => {});
      }
    }
  });

  child.stderr.on('data', (data) => {
    const text = data.toString();
    process.stderr.write(text);

    if (!urlFound) {
      const url = extractTunnelUrl(text);
      if (url) {
        urlFound = true;
        log(`Tunnel URL found: ${url}`);
        updateRailwayEnv(url).catch(() => {});
      }
    }
  });

  child.on('exit', (code) => {
    log(`cloudflared exited with code ${code}`);
    if (code !== 0) {
      log('Restarting cloudflared in 10s...');
      setTimeout(startCloudflared, 10000);
    }
  });

  child.on('error', (err) => {
    log(`cloudflared error: ${err.message}`);
    log('Restarting in 10s...');
    setTimeout(startCloudflared, 10000);
  });

  return child;
}

// Keep process alive
startCloudflared();
