// VSG Pong API: the server browser's game list, and relay (TURN) logins for WebRTC.
// No dependencies; runs on any Node version from 12 up.
//
//   GET  /api/games          -> [{ code, name, full }]      public games
//   POST /api/games          { code, name, full, key }     list / refresh a game (expires after 15s)
//   POST /api/games/remove   { code, key }                 unlist a game
//   GET  /api/ice            -> { iceServers: [...] }      STUN/TURN config for PeerJS
//   POST /api/online         { id, name, status }          "I'm here" heartbeat (expires after 10s)
//                            -> { players: [{ name, status, you }], total }
//   POST /api/online/leave   { id }                        gone (tab closed)
//
// Environment (put these in /etc/pong-api.env):
//   CF_TURN_KEY_ID, CF_TURN_API_TOKEN   TURN key from Cloudflare dashboard > Realtime > TURN Server
//   CF_ACCOUNT_ID, CF_ANALYTICS_TOKEN   lets the server read how much relay data has been used
//                                       (API token with the "Account Analytics: Read" permission)
//   TURN_LIMIT_GB (default 900)         relay switches off once this much is used in 31 days
//   TURN_NO_CAP=1                       run the relay without a usage cap (not recommended)
//   PORT (default 8091)
//
// The relay is only handed out while usage is known to be under the limit. If the usage
// check isn't set up or keeps failing, players get STUN only (direct connections) instead.
'use strict';
const http = require('http'), https = require('https'), crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8091;
const HOST = '127.0.0.1';             // only nginx (on this machine) can reach it
const GAME_TTL = 15000;               // a listing disappears 15s after its last refresh
const MAX_GAMES = 200, MAX_PER_IP = 5, MAX_BODY = 2048;
const TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const TURN_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const ANALYTICS_TOKEN = process.env.CF_ANALYTICS_TOKEN || '';
const LIMIT_BYTES = (Number(process.env.TURN_LIMIT_GB) || 900) * 1e9;
const NO_CAP = process.env.TURN_NO_CAP === '1';
const TURN_TTL = 2 * 3600;            // seconds a relay login stays valid (short, so a cut-off bites fast)
const TURN_REFRESH = 3600 * 1000;     // hand out fresh logins every hour
const USAGE_EVERY = 5 * 60 * 1000;    // check usage every 5 minutes
const USAGE_STALE = 60 * 60 * 1000;   // no successful check for an hour = assume the worst
const FALLBACK_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

// ---------- Game list ----------
const games = new Map();   // code -> { code, name, full, key, ip, at }
const cleanText = (s, max) => String(s == null ? '' : s)
  .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '')
  .replace(/\s+/g, ' ').trim().slice(0, max);
const CODE_RE = /^[A-HJ-NP-Z2-9]{5}$/;
const sameKey = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function prune() {
  const cutoff = Date.now() - GAME_TTL;
  for (const [code, g] of games) if (g.at < cutoff) games.delete(code);
}
function listGames() {
  prune();
  return [...games.values()].map(g => ({ code: g.code, name: g.name, full: g.full }));
}
function register(d, ip) {
  const code = String(d.code || ''), key = String(d.key || '');
  if (!CODE_RE.test(code) || key.length < 16 || key.length > 64) return 400;
  prune();
  const old = games.get(code);
  if (old && !sameKey(old.key, key)) return 403;   // someone else's listing
  if (!old) {
    if (games.size >= MAX_GAMES) return 503;
    let n = 0; for (const g of games.values()) if (g.ip === ip) n++;
    if (n >= MAX_PER_IP) return 429;
  }
  games.set(code, { code, name: cleanText(d.name, 16) || 'Player', full: !!d.full, key, ip, at: Date.now() });
  return 200;
}
function unregister(d) {
  const g = games.get(String(d.code || ''));
  if (g && sameKey(g.key, String(d.key || ''))) games.delete(g.code);
  return 200;
}

// ---------- Who's online ----------
// Every open game tab posts a heartbeat every few seconds. The id is a random secret per tab:
// it is never sent back out, so nobody can see or fake someone else's entry.
const ONLINE_TTL = 10000, MAX_ONLINE = 2000, MAX_ONLINE_PER_IP = 20, MAX_SHOWN = 100;
const STATUSES = new Set(['menu', 'browsing', 'hosting', 'cpu', 'match']);
const online = new Map();   // id -> { name, status, ip, at }
const ID_RE = /^[0-9a-f]{32}$/;
function pruneOnline() {
  const cutoff = Date.now() - ONLINE_TTL;
  for (const [id, p] of online) if (p.at < cutoff) online.delete(id);
}
function heartbeat(d, ip) {
  const id = String(d.id || '');
  if (!ID_RE.test(id)) return [400];
  pruneOnline();
  if (!online.has(id)) {
    if (online.size >= MAX_ONLINE) return [503];
    let n = 0; for (const p of online.values()) if (p.ip === ip) n++;
    if (n >= MAX_ONLINE_PER_IP) return [429];
  }
  const status = STATUSES.has(d.status) ? d.status : 'menu';
  online.set(id, { name: cleanText(d.name, 16) || 'Guest', status, ip, at: Date.now() });
  const players = [];
  for (const [pid, p] of online) {
    if (players.length >= MAX_SHOWN) break;
    players.push({ name: p.name, status: p.status, you: pid === id });
  }
  return [200, { players, total: online.size }];
}

// ---------- TURN relay logins (Cloudflare) ----------
// Everyone shares one set of relay logins, refreshed hourly. If usage hits the limit, that
// login is revoked at once (cutting off relayed games) and only STUN is handed out after that.
let ice = null, iceAt = 0, iceWaiting = null;
const usage = { bytes: 0, at: 0, over: false };   // at = time of the last successful check
function request(url, method, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = https.request(url, { method, timeout: 10000,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode + ': ' + out.slice(0, 300)));
        if (!out) return resolve(null);
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}
const turnAuth = () => ({ Authorization: 'Bearer ' + TURN_TOKEN });
const turnBase = () => `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(TURN_KEY_ID)}/credentials/`;

async function fetchIce() {
  let d;
  try { d = await request(turnBase() + 'generate-ice-servers', 'POST', { ttl: TURN_TTL }, turnAuth()); }
  catch (e) { d = await request(turnBase() + 'generate', 'POST', { ttl: TURN_TTL }, turnAuth()); }   // older form of the API
  let list = d && d.iceServers;
  if (list && !Array.isArray(list)) list = [list];
  if (!Array.isArray(list) || !list.length) throw new Error('unexpected reply from Cloudflare');
  // Browsers block port 53, so drop any such address (it would only time out)
  for (const s of list) {
    if (Array.isArray(s.urls)) s.urls = s.urls.filter(u => !/:53(\?|$)/.test(u));
  }
  return list.filter(s => !Array.isArray(s.urls) || s.urls.length);
}
async function revokeIce() {   // cut off everyone using the current relay login
  const old = ice; ice = null; iceAt = 0;
  const users = new Set((old || []).map(s => s.username).filter(Boolean));
  for (const u of users) {
    try { await request(turnBase() + encodeURIComponent(u) + '/revoke', 'POST', undefined, turnAuth()); console.log('Relay login revoked.'); }
    catch (e) { console.error('Revoking relay login failed (it will still expire within ' + TURN_TTL / 3600 + 'h):', e.message); }
  }
}
function relayAllowed() {
  if (!TURN_KEY_ID || !TURN_TOKEN) return false;
  if (NO_CAP) return true;
  if (!ACCOUNT_ID || !ANALYTICS_TOKEN) return false;
  return !usage.over && usage.at > 0 && Date.now() - usage.at < USAGE_STALE;
}
async function getIce() {
  if (!relayAllowed()) return FALLBACK_ICE;
  if (ice && Date.now() - iceAt < TURN_REFRESH) return ice;
  if (!iceWaiting) {
    iceWaiting = fetchIce()
      .then(list => { ice = list; iceAt = Date.now(); return list; })
      .catch(e => { console.error('Getting relay logins failed:', e.message); return ice || FALLBACK_ICE; })
      .then(r => { iceWaiting = null; return r; });
  }
  return iceWaiting;
}

// ---------- Usage cap ----------
// Adds up relay data sent over the last 31 days (any billing month fits inside that window,
// whatever day it starts), using Cloudflare's GraphQL analytics.
const USAGE_QUERY = `query ($accountTag: string!, $from: Date!, $to: Date!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    callsTurnUsageAdaptiveGroups(limit: 10000, filter: { date_geq: $from, date_leq: $to }) {
      sum { egressBytes }
    }
  } }
}`;
const day = t => new Date(t).toISOString().slice(0, 10);
async function checkUsage() {
  try {
    const now = Date.now();
    const d = await request('https://api.cloudflare.com/client/v4/graphql', 'POST',
      { query: USAGE_QUERY, variables: { accountTag: ACCOUNT_ID, from: day(now - 30 * 86400e3), to: day(now) } },
      { Authorization: 'Bearer ' + ANALYTICS_TOKEN });
    if (!d || (d.errors && d.errors.length)) throw new Error(JSON.stringify((d && d.errors) || 'empty reply').slice(0, 400));
    const acct = d.data && d.data.viewer && d.data.viewer.accounts && d.data.viewer.accounts[0];
    if (!acct) throw new Error('account not found (check CF_ACCOUNT_ID and the token\'s permissions)');
    const bytes = (acct.callsTurnUsageAdaptiveGroups || []).reduce((n, g) => n + (Number(g.sum && g.sum.egressBytes) || 0), 0);
    const wasOver = usage.over;
    Object.assign(usage, { bytes, at: Date.now(), over: bytes >= LIMIT_BYTES });
    const gb = (bytes / 1e9).toFixed(2);
    if (usage.over && !wasOver) { console.log(`Relay usage ${gb} GB reached the ${LIMIT_BYTES / 1e9} GB limit: relay OFF.`); await revokeIce(); }
    else if (!usage.over && wasOver) console.log(`Relay usage ${gb} GB is back under the limit: relay ON.`);
    else console.log(`Relay usage (last 31 days): ${gb} GB of ${LIMIT_BYTES / 1e9} GB.`);
  } catch (e) {
    console.error('Usage check failed:', e.message);
    if (usage.at && Date.now() - usage.at >= USAGE_STALE && ice) {
      console.log('No usage figures for an hour: relay OFF until checks work again.');
      await revokeIce();
    }
  }
}

// ---------- HTTP ----------
function reply(res, status, obj) {
  const body = JSON.stringify(obj === undefined ? { ok: status === 200 } : obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJSON(req) {
  return new Promise(resolve => {
    let s = '', big = false;
    req.on('data', c => { s += c; if (s.length > MAX_BODY) { big = true; req.destroy(); } });
    req.on('end', () => { if (big) return resolve(null); try { resolve(JSON.parse(s)); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

http.createServer(async (req, res) => {
  const path = req.url.split('?')[0].replace(/\/+$/, '');
  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
  try {
    if (req.method === 'GET' && path === '/api/games') return reply(res, 200, listGames());
    if (req.method === 'GET' && path === '/api/ice') return reply(res, 200, { iceServers: await getIce() });
    if (req.method === 'POST' && (path === '/api/games' || path === '/api/games/remove')) {
      const d = await readJSON(req);   // sendBeacon posts as text/plain, so don't insist on a content type
      if (!d || typeof d !== 'object') return reply(res, 400);
      return reply(res, path === '/api/games' ? register(d, ip) : unregister(d));
    }
    if (req.method === 'POST' && (path === '/api/online' || path === '/api/online/leave')) {
      const d = await readJSON(req);
      if (!d || typeof d !== 'object') return reply(res, 400);
      if (path === '/api/online/leave') { online.delete(String(d.id || '')); return reply(res, 200); }
      const [status, body] = heartbeat(d, ip);
      return reply(res, status, body);
    }
    reply(res, 404);
  } catch (e) {
    console.error(e);
    reply(res, 500);
  }
}).listen(PORT, HOST, () => {
  console.log(`pong-api listening on http://${HOST}:${PORT}`);
  if (!TURN_KEY_ID || !TURN_TOKEN) console.log('Relay: off (no CF_TURN_KEY_ID / CF_TURN_API_TOKEN). Players get STUN only.');
  else if (NO_CAP) console.log('Relay: on, WITHOUT a usage cap (TURN_NO_CAP=1).');
  else if (!ACCOUNT_ID || !ANALYTICS_TOKEN) console.log('Relay: off. Set CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN so usage can be capped (or TURN_NO_CAP=1).');
  else {
    console.log(`Relay: on, capped at ${LIMIT_BYTES / 1e9} GB per 31 days.`);
    checkUsage(); setInterval(checkUsage, USAGE_EVERY);
  }
});
