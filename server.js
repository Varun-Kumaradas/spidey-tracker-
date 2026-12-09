const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const geoip = require('geoip-lite');

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

const ADMIN_KEY_FILE = path.join(__dirname, '.admin-key.json');
let ADMIN_KEY = process.env.ADMIN_KEY || 'spidey-admin-123';
try {
  if (fs.existsSync(ADMIN_KEY_FILE)) {
    const saved = JSON.parse(fs.readFileSync(ADMIN_KEY_FILE, 'utf8'));
    if (saved && typeof saved.adminKey === 'string' && saved.adminKey.trim().length >= 6) {
      ADMIN_KEY = saved.adminKey.trim();
    }
  }
} catch (_) {}

function serveHtml(res, filename) {
  const pubFile = path.join(__dirname, 'public', filename);
  const rootFile = path.join(__dirname, filename);
  res.sendFile(fs.existsSync(pubFile) ? pubFile : rootFile);
}

app.get('/', (req, res) => serveHtml(res, 'index.html'));
app.get('/admin', (req, res) => serveHtml(res, 'admin.html'));
app.get('/admin.html', (req, res) => serveHtml(res, 'admin.html'));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let waitingClient = null;
let sessionSeq = 1;
const clientsById = new Map();
const clientsBySession = new Map();
const pendingDirectMessages = new Map();
const bannedClients = new Set();
const bannedIps = new Set();
const registeredNames = new Map();
const profilesByClientId = new Map(); // clientId -> { clientId, name, handle, avatarId, country, updatedAt }
const friendRequests = []; // { id, fromClientId, toClientId, source: 'qr'|'saved_chat', createdAt }
let friendReqSeq = 1;
const friendsMap = new Map(); // clientId -> Set<friendClientId>
const locationShareMap = new Map(); // `${ownerClientId}::${viewerClientId}` -> boolean

function upsertClientProfile(clientId, data) {
  const cid = String(clientId || '').trim();
  if (!cid) return;
  const prev = profilesByClientId.get(cid) || {};
  profilesByClientId.set(cid, {
    clientId: cid,
    name: String((data && data.name) || prev.name || 'SPIDEY').slice(0, 60),
    handle: String((data && data.handle) || prev.handle || 'SPIDEY #ANON').slice(0, 40),
    avatarId: typeof (data && data.avatarId) === 'number' ? data.avatarId : (typeof prev.avatarId === 'number' ? prev.avatarId : 0),
    country: (data && data.country && typeof data.country === 'object') ? data.country : (prev.country || { code: '', name: 'UNKNOWN' }),
    updatedAt: new Date().toISOString()
  });
}

function getFriendProfile(clientId, viewerClientId, forceShowLocation) {
  const cid = String(clientId || '').trim();
  if (!cid) return null;
  let online = false;
  let live = null;
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.clientId === cid) {
      online = true;
      live = c;
      break;
    }
  }
  const stored = profilesByClientId.get(cid);
  const rawCountry = (live && live.country) || (stored && stored.country) || { code: '', name: 'UNKNOWN' };
  const sharesLoc = typeof forceShowLocation === 'boolean'
    ? forceShowLocation
    : (viewerClientId ? Boolean(locationShareMap.get(cid + '::' + viewerClientId)) : false);
  const iShareLoc = viewerClientId ? Boolean(locationShareMap.get(viewerClientId + '::' + cid)) : false;
  return {
    clientId: cid,
    name: (live && live.name) || (stored && stored.name) || 'SPIDEY',
    handle: (live && live.handle) || (stored && stored.handle) || 'SPIDEY #ANON',
    avatarId: (live && typeof live.avatarId === 'number') ? live.avatarId : (stored && typeof stored.avatarId === 'number' ? stored.avatarId : 0),
    country: sharesLoc ? rawCountry : { code: '', name: 'LOCATION HIDDEN' },
    locationShared: sharesLoc,
    iShareLocation: iShareLoc,
    online
  };
}

function sendToClientId(clientId, payloadObj) {
  const raw = JSON.stringify(payloadObj);
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.clientId === clientId) {
      c.send(raw);
    }
  }
}

function claimSpideyName({ name, clientId, handle, avatarId, country }) {
  const norm = String(name || '').trim().toUpperCase().slice(0, 24);
  if (!norm) return { ok: false, error: 'Please enter a valid Spidey name.' };
  const cid = String(clientId || '').trim().slice(0, 80);
  const existing = registeredNames.get(norm);
  if (existing && (!cid || existing.clientId !== cid)) {
    return { ok: false, error: 'SPIDEY NAME "' + norm + '" IS ALREADY TAKEN. CHOOSE A DIFFERENT NAME.' };
  }
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    const cName = String(client.name || '').trim().toUpperCase();
    if (cName === norm && (!cid || client.clientId !== cid)) {
      return { ok: false, error: 'SPIDEY NAME "' + norm + '" IS ALREADY TAKEN. CHOOSE A DIFFERENT NAME.' };
    }
  }
  if (cid) {
    for (const [k, v] of registeredNames.entries()) {
      if (v.clientId === cid && k !== norm) {
        registeredNames.delete(k);
      }
    }
  }
  const now = new Date().toISOString();
  registeredNames.set(norm, {
    name: norm,
    clientId: cid,
    handle: String(handle || (existing && existing.handle) || 'SPIDEY').slice(0, 40),
    avatarId: typeof avatarId === 'number' ? avatarId : (existing ? existing.avatarId : 0),
    country: country && typeof country === 'object' ? country : (existing ? existing.country : { code: '', name: 'UNKNOWN' }),
    registeredAt: existing ? existing.registeredAt : now,
    lastSeen: now
  });
  return { ok: true, name: norm };
}

const crimeAlerts = [];
let alertSeq = 1;
let commentSeq = 1;

function serializeAlert(a, viewerLat, viewerLng, viewerClientId, isAdmin) {
  let dist = null;
  if (typeof viewerLat === 'number' && !isNaN(viewerLat) && typeof viewerLng === 'number' && !isNaN(viewerLng)) {
    dist = Math.round(distanceMeters(a.lat, a.lng, viewerLat, viewerLng));
  }
  const isOwner = Boolean(viewerClientId && a.clientId && viewerClientId === a.clientId);
  const approvedList = Array.isArray(a.approvedProfileViewers) ? a.approvedProfileViewers : [];
  const reqList = Array.isArray(a.profileRequests) ? a.profileRequests : [];
  const profileApproved = Boolean(isAdmin || isOwner || (viewerClientId && approvedList.includes(viewerClientId)));
  const profileRequested = Boolean(viewerClientId && reqList.some((r) => r.clientId === viewerClientId));
  return {
    id: a.id,
    alertType: a.alertType,
    clientId: a.clientId,
    handle: a.handle,
    authorName: profileApproved ? a.authorName : null,
    avatarId: a.avatarId,
    country: profileApproved ? a.country : null,
    profileRevealed: profileApproved,
    profileRequested,
    profileApproved: Boolean(viewerClientId && approvedList.includes(viewerClientId)),
    profileRequests: isOwner ? reqList : [],
    lat: a.lat,
    lng: a.lng,
    text: a.text,
    images: Array.isArray(a.images) ? a.images : [],
    resolved: Boolean(a.resolved),
    editedAt: a.editedAt || null,
    createdAt: a.createdAt,
    onMyWay: Array.isArray(a.onMyWay) ? a.onMyWay.map((r) => ({ clientId: r.clientId, handle: r.handle, reactedAt: r.reactedAt })) : [],
    comments: Array.isArray(a.comments) ? a.comments.map((c) => ({ id: c.id, clientId: c.clientId, handle: c.handle, text: c.text, createdAt: c.createdAt })) : [],
    distanceMeters: dist
  };
}

function broadcastAlertsUpdate() {
  const payload = JSON.stringify({ type: 'alerts_updated' });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload);
  }
}
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

function getCleanIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const rawIp = (typeof forwarded === 'string' ? forwarded.split(',')[0] : req.socket.remoteAddress) || '';
  return rawIp.replace(/^::ffff:/, '').trim();
}

function getClientCountry(req) {
  const cleanIp = getCleanIp(req);
  const lookup = geoip.lookup(cleanIp);
  if (lookup && lookup.country) {
    const code = lookup.country.toUpperCase();
    let name = code;
    try { name = (regionNames.of(code) || code).toUpperCase(); } catch (_) {}
    return { code, name };
  }
  return { code: '', name: 'UNKNOWN' };
}

function broadcastOnlineCount() {
  const payload = JSON.stringify({ type: 'online', count: wss.clients.size });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload);
  }
}

function unpair(ws, notifyPartner = true) {
  if (waitingClient === ws) waitingClient = null;
  if (ws.partner) {
    const partner = ws.partner;
    ws.partner = null;
    partner.partner = null;
    if (notifyPartner && partner.readyState === 1) {
      partner.send(JSON.stringify({ type: 'partner_left' }));
    }
  }
}

function findTargetClient(toClientId, toHandle) {
  if (toClientId) {
    const byId = clientsById.get(String(toClientId));
    if (byId && byId.readyState === 1) return byId;
  }
  if (toHandle) {
    for (const client of wss.clients) {
      if (client.readyState === 1 && client.handle === toHandle) return client;
    }
  }
  return null;
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// --- Admin Auth Middleware & Endpoints ---
function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || '';
  if (key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Invalid admin key' });
  }
  next();
}

app.post('/api/admin/password', requireAdmin, (req, res) => {
  const currentPassword = String((req.body && req.body.currentPassword) || '').trim();
  const newPassword = String((req.body && req.body.newPassword) || '').trim();
  if (currentPassword !== ADMIN_KEY) {
    return res.status(403).json({ error: 'Current password is incorrect.' });
  }
  if (newPassword.length < 6 || newPassword.length > 128) {
    return res.status(400).json({ error: 'New password must be 6 to 128 characters.' });
  }
  ADMIN_KEY = newPassword;
  try {
    fs.writeFileSync(ADMIN_KEY_FILE, JSON.stringify({ adminKey: ADMIN_KEY, updatedAt: Date.now() }, null, 2));
  } catch (_) {}
  res.json({ ok: true, message: 'Admin password updated.' });
});

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const users = [];
  let activePairs = 0;
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (client.partner) activePairs += 1;
    users.push({
      sessionId: client.sessionId,
      clientId: client.clientId || '',
      handle: client.handle,
      name: client.name || '',
      intro: client.intro || '',
      country: client.country || { code: '', name: 'UNKNOWN' },
      avatarId: client.avatarId || 0,
      status: client.partner ? 'connected' : (waitingClient === client ? 'searching' : 'idle'),
      partnerHandle: client.partner ? client.partner.handle : '',
      radarActive: Boolean(client.radar && client.radar.active),
      connectedAt: client.connectedAt
    });
  }
  res.json({
    onlineCount: users.length,
    waitingInQueue: waitingClient ? 1 : 0,
    activePairs: Math.floor(activePairs / 2),
    bannedClients: Array.from(bannedClients),
    bannedIps: Array.from(bannedIps),
    alertsCount: crimeAlerts.length,
    alerts: crimeAlerts.map((a) => serializeAlert(a, null, null, null, true)),
    registeredNamesCount: registeredNames.size,
    registeredNames: Array.from(registeredNames.values()).map((entry) => {
      const liveClient = entry.clientId ? clientsById.get(entry.clientId) : null;
      return Object.assign({}, entry, {
        online: Boolean(liveClient && liveClient.readyState === 1)
      });
    }),
    users
  });
});

app.post('/api/admin/unpair', requireAdmin, (req, res) => {
  const target = clientsBySession.get(String(req.body.sessionId || ''));
  if (!target) return res.status(404).json({ error: 'User session not found' });
  unpair(target, true);
  if (target.readyState === 1) {
    target.send(JSON.stringify({ type: 'partner_left' }));
    target.send(JSON.stringify({ type: 'admin_notice', message: 'Your chat session was ended by an admin.' }));
  }
  res.json({ ok: true });
});

app.post('/api/admin/kick', requireAdmin, (req, res) => {
  const target = clientsBySession.get(String(req.body.sessionId || ''));
  if (!target) return res.status(404).json({ error: 'User session not found' });
  unpair(target, true);
  if (target.readyState === 1) {
    target.send(JSON.stringify({ type: 'kicked', reason: 'You were removed by an admin.' }));
    target.close(4001, 'Kicked by admin');
  }
  res.json({ ok: true });
});

app.post('/api/admin/ban', requireAdmin, (req, res) => {
  const target = clientsBySession.get(String(req.body.sessionId || ''));
  if (!target) return res.status(404).json({ error: 'User session not found' });
  if (target.clientId) bannedClients.add(target.clientId);
  if (req.body.banIp && target.clientIp) bannedIps.add(target.clientIp);
  unpair(target, true);
  if (target.readyState === 1) {
    target.send(JSON.stringify({ type: 'banned', reason: 'You have been banned by an admin.' }));
    target.close(4003, 'Banned by admin');
  }
  res.json({ ok: true });
});

app.post('/api/admin/unban', requireAdmin, (req, res) => {
  const val = String(req.body.target || '').trim();
  if (!val) return res.status(400).json({ error: 'Missing target' });
  bannedClients.delete(val);
  bannedIps.delete(val);
  res.json({ ok: true });
});

app.post('/api/admin/broadcast', requireAdmin, (req, res) => {
  const message = String(req.body.message || '').trim().slice(0, 300);
  if (!message) return res.status(400).json({ error: 'Empty message' });
  const payload = JSON.stringify({ type: 'admin_notice', message });
  let sent = 0;
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(payload);
      sent += 1;
    }
  }
  res.json({ ok: true, sent });
});

// --- Unique Spidey Name Registry Endpoints ---
app.post('/api/names/claim', (req, res) => {
  const result = claimSpideyName({
    name: req.body.name,
    clientId: req.body.clientId,
    handle: req.body.handle,
    avatarId: req.body.avatarId,
    country: req.body.country
  });
  if (!result.ok) {
    return res.status(409).json(result);
  }
  upsertClientProfile(req.body.clientId, { name: result.name, handle: req.body.handle, avatarId: req.body.avatarId, country: req.body.country });
  res.json(result);
});

app.post('/api/admin/names/release', requireAdmin, (req, res) => {
  const norm = String(req.body.name || '').trim().toUpperCase();
  if (!norm || !registeredNames.has(norm)) {
    return res.status(404).json({ error: 'Name not found' });
  }
  registeredNames.delete(norm);
  res.json({ ok: true });
});

// --- Crime & Help 3km Radius Alert Endpoints ---
app.get('/api/alerts', (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const clientId = String(req.query.clientId || '').trim();
  const hasCoords = !isNaN(lat) && !isNaN(lng) && req.query.lat !== '' && req.query.lng !== '';
  const radiusMeters = 3000;
  const list = [];
  for (const a of crimeAlerts) {
    if (hasCoords) {
      const dist = distanceMeters(a.lat, a.lng, lat, lng);
      if (dist <= radiusMeters || (clientId && a.clientId === clientId)) {
        list.push(serializeAlert(a, lat, lng, clientId));
      }
    } else if (clientId && a.clientId === clientId) {
      list.push(serializeAlert(a, null, null, clientId));
    }
  }
  res.json({ hasCoords, radiusMeters, totalActive: crimeAlerts.length, alerts: list });
});

app.post('/api/alerts', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if ((cleanIp && bannedIps.has(cleanIp)) || (clientId && bannedClients.has(clientId))) {
    return res.status(403).json({ error: 'You are banned from posting alerts.' });
  }
  const alertType = req.body.alertType === 'help' ? 'help' : 'crime';
  const text = String(req.body.text || '').trim().replace(/\s+/g, ' ');
  const words = text ? text.split(/\s+/).length : 0;
  const lat = Number(req.body.lat);
  const lng = Number(req.body.lng);
  if (words === 0) return res.status(400).json({ error: 'Please enter crime or help details.' });
  if (words > 20) return res.status(400).json({ error: 'Report must be 20 words or fewer.' });
  if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Valid GPS location is required.' });
  }
  const rawImages = Array.isArray(req.body.images) ? req.body.images : [];
  const images = rawImages
    .filter((img) => typeof img === 'string' && img.startsWith('data:image/') && img.length <= 1500000)
    .slice(0, 2);

  const alert = {
    id: 'alt_' + (alertSeq++),
    alertType,
    clientId,
    handle: String(req.body.handle || 'SPIDEY #ANON').trim().slice(0, 40),
    authorName: String(req.body.authorName || req.body.handle || 'SPIDEY').trim().slice(0, 60),
    avatarId: typeof req.body.avatarId === 'number' ? req.body.avatarId : 0,
    country: req.body.country && typeof req.body.country === 'object'
      ? { code: String(req.body.country.code || '').slice(0, 8), name: String(req.body.country.name || 'UNKNOWN').slice(0, 40) }
      : { code: '', name: 'UNKNOWN' },
    lat,
    lng,
    text,
    images,
    resolved: false,
    onMyWay: [],
    comments: [],
    profileRequests: [],
    approvedProfileViewers: [],
    createdAt: new Date().toISOString()
  };

  crimeAlerts.unshift(alert);
  if (crimeAlerts.length > 100) crimeAlerts.pop();

  let notifiedCount = 0;
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (clientId && client.clientId === clientId) continue;
    if (client.coords && typeof client.coords.lat === 'number' && !isNaN(client.coords.lat) && typeof client.coords.lng === 'number' && !isNaN(client.coords.lng)) {
      const dist = distanceMeters(alert.lat, alert.lng, client.coords.lat, client.coords.lng);
      if (dist <= 3000) {
        notifiedCount += 1;
        client.send(JSON.stringify({
          type: 'crime_alert_nearby',
          alert: serializeAlert(alert, client.coords.lat, client.coords.lng, client.clientId),
          distanceMeters: Math.round(dist)
        }));
      }
    }
  }
  broadcastAlertsUpdate();
  res.status(201).json({ ok: true, notifiedCount, alert: serializeAlert(alert, lat, lng, clientId) });
});

app.post('/api/alerts/:id/edit', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const alert = crimeAlerts.find((a) => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  if (!alert.clientId || alert.clientId !== clientId) {
    return res.status(403).json({ error: 'Only the Spidey who posted can edit this report.' });
  }
  const text = String(req.body.text || '').trim().replace(/\s+/g, ' ');
  const words = text ? text.split(/\s+/).length : 0;
  if (words === 0) return res.status(400).json({ error: 'Report text cannot be empty.' });
  if (words > 20) return res.status(400).json({ error: 'Report must be 20 words or fewer.' });
  alert.text = text;
  alert.editedAt = new Date().toISOString();
  broadcastAlertsUpdate();
  res.json({ ok: true, alert: serializeAlert(alert) });
});

app.post('/api/alerts/:id/resolve', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const alert = crimeAlerts.find((a) => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  if (!alert.clientId || alert.clientId !== clientId) {
    return res.status(403).json({ error: 'Only the Spidey who posted can mark this solved.' });
  }
  alert.resolved = true;
  broadcastAlertsUpdate();
  res.json({ ok: true, alert: serializeAlert(alert) });
});

app.post('/api/alerts/:id/on-my-way', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if ((cleanIp && bannedIps.has(cleanIp)) || (clientId && bannedClients.has(clientId))) {
    return res.status(403).json({ error: 'You are banned from reacting to alerts.' });
  }
  if (!clientId) return res.status(400).json({ error: 'Missing clientId.' });
  const alert = crimeAlerts.find((a) => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  if (alert.clientId && alert.clientId === clientId) {
    return res.status(400).json({ error: 'Post creator cannot react ON MY WAY.' });
  }
  if (!Array.isArray(alert.onMyWay)) alert.onMyWay = [];
  const idx = alert.onMyWay.findIndex((r) => r.clientId === clientId);
  let active = false;
  if (idx >= 0) {
    alert.onMyWay.splice(idx, 1);
    active = false;
  } else {
    alert.onMyWay.push({
      clientId,
      authorName: String(req.body.authorName || req.body.handle || 'SPIDEY').trim().slice(0, 60),
      handle: String(req.body.handle || 'SPIDEY #ANON').trim().slice(0, 40),
      avatarId: typeof req.body.avatarId === 'number' ? req.body.avatarId : 0,
      reactedAt: new Date().toISOString()
    });
    active = true;
  }
  broadcastAlertsUpdate();
  res.json({ ok: true, active, alert: serializeAlert(alert) });
});

app.post('/api/alerts/:id/comments', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if ((cleanIp && bannedIps.has(cleanIp)) || (clientId && bannedClients.has(clientId))) {
    return res.status(403).json({ error: 'You are banned from commenting on alerts.' });
  }
  const text = String(req.body.text || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  if (!text) return res.status(400).json({ error: 'Comment cannot be empty.' });
  const alert = crimeAlerts.find((a) => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  if (!Array.isArray(alert.comments)) alert.comments = [];
  const comment = {
    id: 'cmt_' + (commentSeq++),
    clientId,
    authorName: String(req.body.authorName || req.body.handle || 'SPIDEY').trim().slice(0, 60),
    handle: String(req.body.handle || 'SPIDEY #ANON').trim().slice(0, 40),
    avatarId: typeof req.body.avatarId === 'number' ? req.body.avatarId : 0,
    text,
    createdAt: new Date().toISOString()
  };
  alert.comments.push(comment);
  if (alert.comments.length > 50) alert.comments.shift();
  broadcastAlertsUpdate();
  res.status(201).json({ ok: true, comment, alert: serializeAlert(alert, null, null, clientId) });
});

// --- Friend System (QR Scan & Saved Chat Only) ---
app.get('/api/friends', (req, res) => {
  const clientId = String(req.query.clientId || '').trim();
  if (!clientId) return res.status(400).json({ error: 'Missing clientId' });
  const set = friendsMap.get(clientId) || new Set();
  const friends = Array.from(set).map((fid) => getFriendProfile(fid, clientId)).filter(Boolean);
  const incomingRequests = friendRequests
    .filter((r) => r.toClientId === clientId)
    .map((r) => ({ id: r.id, fromClientId: r.fromClientId, source: r.source, shareLocation: Boolean(r.shareLocation), createdAt: r.createdAt, profile: getFriendProfile(r.fromClientId, clientId, Boolean(r.shareLocation)) }));
  const outgoingRequests = friendRequests
    .filter((r) => r.fromClientId === clientId)
    .map((r) => ({ id: r.id, toClientId: r.toClientId, source: r.source, shareLocation: Boolean(r.shareLocation), createdAt: r.createdAt, profile: getFriendProfile(r.toClientId, clientId, false) }));
  res.json({ friends, incomingRequests, outgoingRequests });
});

app.post('/api/friends/request', (req, res) => {
  const cleanIp = getCleanIp(req);
  const fromClientId = String(req.body.fromClientId || '').trim().slice(0, 80);
  const toClientId = String(req.body.toClientId || '').trim().slice(0, 80);
  const source = req.body.source === 'qr' ? 'qr' : (req.body.source === 'saved_chat' ? 'saved_chat' : '');
  const shareLocation = Boolean(req.body.shareLocation);
  if ((cleanIp && bannedIps.has(cleanIp)) || (fromClientId && bannedClients.has(fromClientId))) {
    return res.status(403).json({ error: 'You are banned.' });
  }
  if (!source) {
    return res.status(403).json({ error: 'Friend requests are only allowed via QR scan or Saved Chat.' });
  }
  if (!fromClientId || !toClientId) return res.status(400).json({ error: 'Missing Spidey ID.' });
  if (fromClientId === toClientId) return res.status(400).json({ error: 'You cannot add yourself as a friend.' });
  const fromSet = friendsMap.get(fromClientId);
  if (fromSet && fromSet.has(toClientId)) {
    return res.status(400).json({ error: 'Already friends with this Spidey.' });
  }
  if (friendRequests.some((r) => r.fromClientId === fromClientId && r.toClientId === toClientId)) {
    return res.json({ ok: true, alreadyPending: true });
  }
  const reverseIdx = friendRequests.findIndex((r) => r.fromClientId === toClientId && r.toClientId === fromClientId);
  if (reverseIdx >= 0) {
    const reverseReq = friendRequests[reverseIdx];
    friendRequests.splice(reverseIdx, 1);
    if (!friendsMap.has(fromClientId)) friendsMap.set(fromClientId, new Set());
    if (!friendsMap.has(toClientId)) friendsMap.set(toClientId, new Set());
    friendsMap.get(fromClientId).add(toClientId);
    friendsMap.get(toClientId).add(fromClientId);
    locationShareMap.set(fromClientId + '::' + toClientId, shareLocation);
    locationShareMap.set(toClientId + '::' + fromClientId, Boolean(reverseReq.shareLocation));
    sendToClientId(toClientId, { type: 'friend_request_accepted', friend: getFriendProfile(fromClientId, toClientId) });
    sendToClientId(fromClientId, { type: 'friends_updated' });
    sendToClientId(toClientId, { type: 'friends_updated' });
    return res.json({ ok: true, autoAccepted: true });
  }
  const reqObj = {
    id: 'fr_' + (friendReqSeq++),
    fromClientId,
    toClientId,
    source,
    shareLocation,
    createdAt: new Date().toISOString()
  };
  friendRequests.unshift(reqObj);
  sendToClientId(toClientId, {
    type: 'friend_request_received',
    from: getFriendProfile(fromClientId, toClientId, shareLocation),
    source
  });
  sendToClientId(fromClientId, { type: 'friends_updated' });
  sendToClientId(toClientId, { type: 'friends_updated' });
  res.status(201).json({ ok: true, request: reqObj });
});

app.post('/api/friends/respond', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const fromClientId = String(req.body.fromClientId || '').trim();
  const accept = Boolean(req.body.accept);
  const shareLocation = Boolean(req.body.shareLocation);
  const idx = friendRequests.findIndex((r) => r.fromClientId === fromClientId && r.toClientId === clientId);
  if (idx === -1) return res.status(404).json({ error: 'Friend request not found.' });
  const reqObj = friendRequests[idx];
  friendRequests.splice(idx, 1);
  if (accept) {
    if (!friendsMap.has(clientId)) friendsMap.set(clientId, new Set());
    if (!friendsMap.has(fromClientId)) friendsMap.set(fromClientId, new Set());
    friendsMap.get(clientId).add(fromClientId);
    friendsMap.get(fromClientId).add(clientId);
    locationShareMap.set(clientId + '::' + fromClientId, shareLocation);
    locationShareMap.set(fromClientId + '::' + clientId, Boolean(reqObj.shareLocation));
    sendToClientId(fromClientId, { type: 'friend_request_accepted', friend: getFriendProfile(clientId, fromClientId) });
  }
  sendToClientId(clientId, { type: 'friends_updated' });
  sendToClientId(fromClientId, { type: 'friends_updated' });
  res.json({ ok: true, accepted: accept });
});

app.post('/api/friends/location-share', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const targetClientId = String(req.body.targetClientId || '').trim();
  const shareLocation = Boolean(req.body.shareLocation);
  if (!clientId || !targetClientId) return res.status(400).json({ error: 'Missing Spidey ID.' });
  locationShareMap.set(clientId + '::' + targetClientId, shareLocation);
  sendToClientId(clientId, { type: 'friends_updated' });
  sendToClientId(targetClientId, { type: 'friends_updated' });
  res.json({ ok: true, shareLocation });
});

app.post('/api/friends/remove', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const targetClientId = String(req.body.targetClientId || '').trim();
  if (friendsMap.has(clientId)) friendsMap.get(clientId).delete(targetClientId);
  if (friendsMap.has(targetClientId)) friendsMap.get(targetClientId).delete(clientId);
  locationShareMap.delete(clientId + '::' + targetClientId);
  locationShareMap.delete(targetClientId + '::' + clientId);
  sendToClientId(clientId, { type: 'friends_updated' });
  sendToClientId(targetClientId, { type: 'friends_updated' });
  res.json({ ok: true });
});

app.post('/api/alerts/:id/delete', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const idx = crimeAlerts.findIndex((a) => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Alert not found' });
  if (!crimeAlerts[idx].clientId || crimeAlerts[idx].clientId !== clientId) {
    return res.status(403).json({ error: 'Only the Spidey who posted can remove this report.' });
  }
  crimeAlerts.splice(idx, 1);
  broadcastAlertsUpdate();
  res.json({ ok: true });
});

app.post('/api/alerts/:id/request-profile', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if ((cleanIp && bannedIps.has(cleanIp)) || (clientId && bannedClients.has(clientId))) {
    return res.status(403).json({ error: 'You are banned.' });
  }
  if (!clientId) return res.status(400).json({ error: 'Missing clientId.' });
  const alert = crimeAlerts.find((a) => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  if (alert.clientId && alert.clientId === clientId) {
    return res.status(400).json({ error: 'Cannot request your own profile.' });
  }
  if (!Array.isArray(alert.profileRequests)) alert.profileRequests = [];
  if (!Array.isArray(alert.approvedProfileViewers)) alert.approvedProfileViewers = [];
  if (alert.approvedProfileViewers.includes(clientId)) {
    return res.json({ ok: true, alreadyApproved: true, alert: serializeAlert(alert, null, null, clientId) });
  }
  if (!alert.profileRequests.some((r) => r.clientId === clientId)) {
    alert.profileRequests.push({
      clientId,
      handle: String(req.body.handle || 'SPIDEY #ANON').trim().slice(0, 40),
      requestedAt: new Date().toISOString()
    });
    broadcastAlertsUpdate();
  }
  res.json({ ok: true, alert: serializeAlert(alert, null, null, clientId) });
});

app.post('/api/alerts/:id/respond-profile', (req, res) => {
  const clientId = String(req.body.clientId || '').trim();
  const targetClientId = String(req.body.targetClientId || '').trim();
  const approve = Boolean(req.body.approve);
  const alert = crimeAlerts.find((a) => a.id === req.params.id);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  if (!alert.clientId || alert.clientId !== clientId) {
    return res.status(403).json({ error: 'Only the post creator can respond to profile requests.' });
  }
  if (!Array.isArray(alert.profileRequests)) alert.profileRequests = [];
  if (!Array.isArray(alert.approvedProfileViewers)) alert.approvedProfileViewers = [];
  alert.profileRequests = alert.profileRequests.filter((r) => r.clientId !== targetClientId);
  if (approve && targetClientId && !alert.approvedProfileViewers.includes(targetClientId)) {
    alert.approvedProfileViewers.push(targetClientId);
  }
  broadcastAlertsUpdate();
  res.json({ ok: true, alert: serializeAlert(alert, null, null, clientId) });
});

app.post('/api/admin/alerts/delete', requireAdmin, (req, res) => {
  const alertId = String(req.body.alertId || '').trim();
  const idx = crimeAlerts.findIndex((a) => a.id === alertId);
  if (idx === -1) return res.status(404).json({ error: 'Alert not found' });
  crimeAlerts.splice(idx, 1);
  broadcastAlertsUpdate();
  res.json({ ok: true });
});

app.post('/api/admin/alerts/clear', requireAdmin, (req, res) => {
  crimeAlerts.length = 0;
  broadcastAlertsUpdate();
  res.json({ ok: true });
});

wss.on('connection', (ws, req) => {
  const cleanIp = getCleanIp(req);
  if (cleanIp && bannedIps.has(cleanIp)) {
    ws.send(JSON.stringify({ type: 'banned', reason: 'You have been banned by an admin.' }));
    ws.close(4003, 'Banned');
    return;
  }

  const country = getClientCountry(req);
  ws.sessionId = 'sess_' + (sessionSeq++);
  ws.clientIp = cleanIp;
  ws.connectedAt = new Date().toISOString();
  ws.handle = 'SPIDEY #' + Math.random().toString(16).slice(2, 6).toUpperCase();
  ws.clientId = '';
  ws.name = '';
  ws.intro = '';
  ws.badge = false;
  ws.country = country;
  ws.avatarId = 0;
  ws.partner = null;
  ws.radar = { active: false, lat: null, lng: null, savedNames: [] };
  ws.coords = { lat: null, lng: null };

  clientsBySession.set(ws.sessionId, ws);
  ws.send(JSON.stringify({ type: 'identity', handle: ws.handle, country: ws.country }));
  broadcastOnlineCount();

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'register') {
      const cid = String(msg.clientId || '').trim().slice(0, 80);
      if (cid && bannedClients.has(cid)) {
        ws.send(JSON.stringify({ type: 'banned', reason: 'You have been banned by an admin.' }));
        ws.close(4003, 'Banned');
        return;
      }
      if (cid) {
        ws.clientId = cid;
        clientsById.set(cid, ws);
      }
      if (typeof msg.name === 'string' && msg.name.trim()) {
        const claim = claimSpideyName({
          name: msg.name,
          clientId: ws.clientId,
          handle: ws.handle,
          avatarId: typeof msg.avatarId === 'number' ? msg.avatarId : ws.avatarId,
          country: ws.country
        });
        if (!claim.ok) {
          ws.send(JSON.stringify({ type: 'name_taken', name: msg.name.trim().toUpperCase(), message: claim.error }));
          return;
        }
        ws.name = claim.name;
      }
      if (typeof msg.intro === 'string') ws.intro = msg.intro.trim().slice(0, 200);
      if (typeof msg.avatarId === 'number') ws.avatarId = msg.avatarId;
      ws.badge = Boolean(msg.badge);
      upsertClientProfile(ws.clientId, { name: ws.name, handle: ws.handle, avatarId: ws.avatarId, country: ws.country });

      if (ws.clientId && pendingDirectMessages.has(ws.clientId)) {
        const queued = pendingDirectMessages.get(ws.clientId) || [];
        pendingDirectMessages.delete(ws.clientId);
        queued.forEach((payload) => {
          if (ws.readyState === 1) ws.send(JSON.stringify(payload));
        });
      }
    } else if (msg.type === 'find') {
      if (msg.clientId && bannedClients.has(String(msg.clientId))) {
        ws.send(JSON.stringify({ type: 'banned', reason: 'You have been banned by an admin.' }));
        ws.close(4003, 'Banned');
        return;
      }
      if (msg.clientId && !ws.clientId) {
        ws.clientId = String(msg.clientId).trim().slice(0, 80);
        if (ws.clientId) clientsById.set(ws.clientId, ws);
      }
      ws.avatarId = typeof msg.avatarId === 'number' ? msg.avatarId : 0;
      unpair(ws, true);
      if (waitingClient && waitingClient !== ws && waitingClient.readyState === 1) {
        const partner = waitingClient;
        waitingClient = null;
        ws.partner = partner;
        partner.partner = ws;
        ws.send(JSON.stringify({
          type: 'matched',
          handle: partner.handle,
          partnerClientId: partner.clientId || '',
          country: partner.country,
          avatarId: partner.avatarId
        }));
        partner.send(JSON.stringify({
          type: 'matched',
          handle: ws.handle,
          partnerClientId: ws.clientId || '',
          country: ws.country,
          avatarId: ws.avatarId
        }));
      } else {
        waitingClient = ws;
        ws.send(JSON.stringify({ type: 'searching' }));
      }
    } else if (msg.type === 'chat' && ws.partner && ws.partner.readyState === 1) {
      const text = String(msg.text || '').trim().slice(0, 500);
      if (text) ws.partner.send(JSON.stringify({ type: 'chat', text }));
    } else if (msg.type === 'seen' && ws.partner && ws.partner.readyState === 1) {
      ws.partner.send(JSON.stringify({ type: 'seen' }));
    } else if (msg.type === 'typing' && ws.partner && ws.partner.readyState === 1) {
      ws.partner.send(JSON.stringify({ type: 'typing' }));
    } else if (msg.type === 'unveil' && ws.partner && ws.partner.readyState === 1) {
      const shareLoc = Boolean(msg.shareLocation);
      if (ws.clientId && ws.partner.clientId) {
        locationShareMap.set(ws.clientId + '::' + ws.partner.clientId, shareLoc);
      }
      ws.partner.send(JSON.stringify({
        type: 'unveil',
        name: msg.name,
        intro: msg.intro,
        badge: Boolean(msg.badge),
        shareLocation: shareLoc,
        clientId: ws.clientId || ''
      }));
    } else if (msg.type === 'direct_chat') {
      const text = String(msg.text || '').trim().slice(0, 500);
      const image = (typeof msg.image === 'string' && msg.image.startsWith('data:image/') && msg.image.length <= 1500000) ? msg.image : '';
      if (!text && !image) return;
      const target = findTargetClient(msg.toClientId, msg.toHandle);
      const toCid = String(msg.toClientId || (target && target.clientId) || '').trim();
      const canShareLoc = (ws.clientId && toCid) ? Boolean(locationShareMap.get(ws.clientId + '::' + toCid)) : false;
      const payload = {
        type: 'direct_chat',
        fromClientId: ws.clientId || '',
        fromHandle: ws.handle,
        fromName: ws.name || msg.fromName || ws.handle,
        country: canShareLoc ? ws.country : { code: '', name: 'LOCATION HIDDEN' },
        locationShared: canShareLoc,
        avatarId: ws.avatarId,
        intro: ws.intro,
        badge: ws.badge,
        text,
        image
      };
      if (target) {
        target.send(JSON.stringify(payload));
      } else if (msg.toClientId) {
        const key = String(msg.toClientId);
        const list = pendingDirectMessages.get(key) || [];
        if (list.length < 50) list.push(payload);
        pendingDirectMessages.set(key, list);
        ws.send(JSON.stringify({ type: 'direct_queued', toClientId: key }));
      }
    } else if (msg.type === 'direct_typing' || msg.type === 'direct_seen') {
      const target = findTargetClient(msg.toClientId, msg.toHandle);
      if (target) {
        target.send(JSON.stringify({
          type: msg.type,
          fromClientId: ws.clientId || '',
          fromHandle: ws.handle,
          fromName: ws.name || msg.fromName || ws.handle
        }));
      }
    } else if (msg.type === 'location_update') {
      const lat = Number(msg.lat);
      const lng = Number(msg.lng);
      if (!isNaN(lat) && !isNaN(lng)) {
        ws.coords = { lat, lng };
      }
    } else if (msg.type === 'proximity_ping') {
      ws.radar = {
        active: Boolean(msg.active),
        lat: Number(msg.lat),
        lng: Number(msg.lng),
        savedNames: Array.isArray(msg.savedNames) ? msg.savedNames : []
      };
      if (!isNaN(ws.radar.lat) && !isNaN(ws.radar.lng)) {
        ws.coords = { lat: ws.radar.lat, lng: ws.radar.lng };
      }
      if (ws.radar.active && !isNaN(ws.radar.lat) && !isNaN(ws.radar.lng)) {
        const myNames = new Set(ws.radar.savedNames.map((n) => String(n).toUpperCase()));
        for (const other of wss.clients) {
          if (other === ws || other.readyState !== 1 || !other.radar || !other.radar.active) continue;
          const dist = distanceMeters(ws.radar.lat, ws.radar.lng, other.radar.lat, other.radar.lng);
          if (dist <= 100) {
            const mutuals = other.radar.savedNames.filter((n) => myNames.has(String(n).toUpperCase()));
            if (mutuals.length > 0) {
              ws.send(JSON.stringify({ type: 'proximity_match', handle: other.handle, country: other.country, avatarId: other.avatarId, dist: Math.round(dist), mutuals }));
            }
          }
        }
      }
    } else if (msg.type === 'leave') {
      unpair(ws, true);
    }
  });

  ws.on('close', () => {
    unpair(ws, true);
    clientsBySession.delete(ws.sessionId);
    if (ws.clientId && clientsById.get(ws.clientId) === ws) {
      clientsById.delete(ws.clientId);
    }
    broadcastOnlineCount();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`SPIDEY TRACKER listening on http://localhost:${PORT}`);
});
