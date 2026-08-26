/**
 * vicidialService.js — Client for Vicidial Non-Agent API.
 * Pulls campaign stats, agent performance, hopper data, and recordings.
 * Supports optional proxy for when Railway can't reach Vicidial directly.
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');
const prisma = require('../lib/prisma');

const API_PATH = '/vicidial/non_agent_api.php';
const PROXY_SECRET = process.env.VICIDIAL_PROXY_SECRET || '511-vicidial-proxy-secret-2024';

async function getConfig() {
  const keys = ['vicidial_server_url', 'vicidial_api_user', 'vicidial_api_pass'];
  const configs = await prisma.systemConfig.findMany({
    where: { configKey: { in: keys } },
  });
  const map = {};
  configs.forEach((c) => { map[c.configKey] = c.configValue; });
  return {
    serverUrl: map.vicidial_server_url || '',
    apiUser: map.vicidial_api_user || '',
    apiPass: map.vicidial_api_pass || '',
    proxyUrl: process.env.VICIDIAL_PROXY_URL || '',
  };
}

async function apiCall(functionName, params = {}) {
  const config = await getConfig();
  if (!config.serverUrl || !config.apiUser || !config.apiPass) {
    throw new Error('Vicidial not configured. Set server URL, API user, and password in Settings.');
  }

  const qs = new URLSearchParams({
    function: functionName,
    user: config.apiUser,
    pass: config.apiPass,
    source: 'crm',
    ...params,
  });

  // Route through proxy if configured (for when Railway can't reach Vicidial directly)
  if (config.proxyUrl) {
    const proxyUrl = `${config.proxyUrl}?${qs.toString()}`;
    const proxyParsed = new URL(proxyUrl);
    const proxyLib = proxyParsed.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = proxyLib.get(proxyUrl, {
        headers: { 'X-Proxy-Secret': PROXY_SECRET },
        timeout: 30000,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (data.startsWith('ERROR:')) {
            reject(new Error(data.trim()));
          } else {
            resolve(data.trim());
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Vicidial proxy timeout')); });
    });
  }

  // Direct connection (when Vicidial is reachable)
  const url = new URL(config.serverUrl);
  const fullUrl = `${url.protocol}//${url.host}${API_PATH}?${qs.toString()}`;
  const lib = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = lib.get(fullUrl, { timeout: 30000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (data.startsWith('ERROR:')) {
          reject(new Error(data.trim()));
        } else {
          resolve(data.trim());
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Vicidial API timeout')); });
  });
}

function parsePipeDelimited(text, headers) {
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length === 0) return [];

  // If no headers provided, check if first line is a header row
  // (Vicidial sometimes returns data without headers)
  let dataLines = lines;
  let cols = headers;

  if (!cols) {
    // Check if first line looks like a header (contains letters, not just numbers/codes)
    const firstLine = lines[0];
    const firstParts = firstLine.split('|').map((p) => p.trim());
    const looksLikeHeader = firstParts.some((p) => /^[A-Z_]+$/.test(p) && p.length > 2);

    if (looksLikeHeader) {
      cols = firstParts;
      dataLines = lines.slice(1);
    }
  }

  return dataLines.map((line) => {
    const values = line.split('|').map((v) => v.trim());
    if (!cols) {
      // No headers at all — return array-like object with index keys
      const obj = {};
      values.forEach((v, i) => { obj[i] = v; });
      obj._raw = values;
      return obj;
    }
    const obj = {};
    cols.forEach((h, i) => { obj[h] = (values[i] || '').trim(); });
    obj._raw = values;
    return obj;
  });
}

function parsePipeDelimitedWithMeta(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length === 0) return { data: [], meta: {} };
  // First line might be metadata or header
  const firstLine = lines[0];
  // Check if first line contains pipe characters (it's a header row)
  if (firstLine.includes('|')) {
    const headers = firstLine.split('|').map((h) => h.trim());
    const data = lines.slice(1).map((line) => {
      const values = line.split('|');
      const obj = {};
      headers.forEach((h, i) => { obj[h] = (values[i] || '').trim(); });
      return obj;
    });
    return { data, meta: {} };
  }
  // Otherwise first line is metadata
  const meta = {};
  firstLine.split('|').forEach((pair) => {
    const [k, v] = pair.split(':').map((s) => s.trim());
    if (k && v) meta[k] = v;
  });
  if (lines.length < 2) return { data: [], meta };
  const headers = lines[1].split('|').map((h) => h.trim());
  const data = lines.slice(2).map((line) => {
    const values = line.split('|');
    const obj = {};
    headers.forEach((h, i) => { obj[h] = (values[i] || '').trim(); });
    return obj;
  });
  return { data, meta };
}

async function getCampaigns() {
  const CAMPAIGN_HEADERS = ['campaign_id', 'campaign_name', 'active', 'allow_closers', 'dial_method', 'dial_level', 'adaptive_dropped_percentage', 'hopper_level'];
  const raw = await apiCall('campaigns_list');
  return parsePipeDelimited(raw, CAMPAIGN_HEADERS);
}

async function getHopper(campaignId) {
  const HOPPER_HEADERS = ['lead_id', 'phone_number', 'status', 'priority', 'campaign_id', 'list_id', 'gmt_offset_now', 'source_id'];
  const params = {};
  if (campaignId) params.campaign_id = campaignId;
  const raw = await apiCall('hopper_list', params);
  return parsePipeDelimited(raw, HOPPER_HEADERS);
}

async function getAgentStats(dateStart, dateEnd) {
  const raw = await apiCall('agent_stats_export', {
    date_start: dateStart,
    date_end: dateEnd,
  });
  if (raw.includes('INVALID SEARCH PARAMETERS') || raw.includes('Invalid Source')) {
    throw { status: 400, message: 'Agent stats require Vicidial admin to configure a custom report (repid). Use CRM Agent Performance report instead.' };
  }
  return parsePipeDelimited(raw);
}

async function getCallDispo(dateStart, dateEnd, campaignId) {
  const params = {
    date_start: dateStart,
    date_end: dateEnd,
  };
  if (campaignId) params.campaign_id = campaignId;
  const raw = await apiCall('call_dispo_report', params);
  if (raw.includes('Invalid Source') || raw.includes('INVALID')) {
    throw { status: 400, message: 'Call disposition report requires the "crm" source to be registered in Vicidial admin > Admin > Sources.' };
  }
  return parsePipeDelimited(raw);
}

async function getRecordingLookup(userId, dateStart, dateEnd) {
  const params = {};
  if (userId) params.user = userId;
  if (dateStart) params.date_start = dateStart;
  if (dateEnd) params.date_end = dateEnd;
  const raw = await apiCall('recording_lookup', params);
  if (raw.includes('INVALID SEARCH PARAMETERS') || raw.includes('Invalid Source')) {
    throw { status: 400, message: 'Recording lookup requires Vicidial admin configuration.' };
  }
  return parsePipeDelimited(raw);
}

async function testConnection() {
  try {
    const raw = await apiCall('version');
    return { success: true, version: raw };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = {
  getConfig,
  getCampaigns,
  getHopper,
  getAgentStats,
  getCallDispo,
  getRecordingLookup,
  testConnection,
};
