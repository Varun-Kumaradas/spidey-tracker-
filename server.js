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

const ADMIN_KEY = process.env.ADMIN_KEY || 'spidey-admin-123';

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
const feedPosts = [];
let feedSeq = 1;
let commentSeq = 1;

function countWords(str) {
  const trimmed = String(str || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function sanitizeImages(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr.slice(0, 2)) {
    if (typeof item === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(item) && item.length <= 1500000) {
      out.push(item);
    }
  }
  return out;
}

function serializePost(post, viewerClientId) {
  const cid = String(viewerClientId || '');
  return {
    id: post.id,
    clientId: post.clientId,
    handle: post.handle,
    authorName: post.authorName,
    avatarId: post.avatarId,
    country: post.country,
    location: post.location || { country: '', state: '', district: '' },
    text: post.text,
    images: post.images || [],
    createdAt: post.createdAt,
    likeCount: post.likes.size,
    dislikeCount: post.dislikes.size,
    userReaction: cid ? (post.likes.has(cid) ? 'like' : (post.dislikes.has(cid) ? 'dislike' : null)) : null,
    comments: post.comments
  };
}

function broadcastFeedUpdate() {
  const payload = JSON.stringify({ type: 'feed_updated' });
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
    feedsCount: feedPosts.length,
    feeds: feedPosts.map((p) => serializePost(p, '')),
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

// --- Public Offence Feed Endpoints ---
app.get('/api/feeds', (req, res) => {
  const viewerId = String(req.query.clientId || '');
  res.json({
    posts: feedPosts.map((p) => serializePost(p, viewerId))
  });
});

app.post('/api/feeds', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if ((cleanIp && bannedIps.has(cleanIp)) || (clientId && bannedClients.has(clientId))) {
    return res.status(403).json({ error: 'You are banned from posting.' });
  }
  const text = String(req.body.text || '').trim().replace(/\s+/g, ' ');
  const words = countWords(text);
  if (words === 0) {
    return res.status(400).json({ error: 'Report text cannot be empty.' });
  }
  if (words > 20) {
    return res.status(400).json({ error: 'Report text must be 20 words or fewer.' });
  }
  if (Array.isArray(req.body.images) && req.body.images.length > 2) {
    return res.status(400).json({ error: 'Maximum 2 pictures allowed per post.' });
  }
  const loc = req.body.location && typeof req.body.location === 'object' ? req.body.location : {};
  const locCountry = String(loc.country || '').trim().slice(0, 60);
  const locState = String(loc.state || '').trim().slice(0, 60);
  const locDistrict = String(loc.district || '').trim().slice(0, 60);
  if (!locCountry || !locState || !locDistrict) {
    return res.status(400).json({ error: 'Country, State, and District are required to post.' });
  }
  const images = sanitizeImages(req.body.images);
  const post = {
    id: 'post_' + (feedSeq++),
    clientId,
    handle: String(req.body.handle || 'SPIDEY #ANON').trim().slice(0, 40),
    authorName: String(req.body.authorName || req.body.handle || 'SPIDEY').trim().slice(0, 60),
    avatarId: typeof req.body.avatarId === 'number' ? req.body.avatarId : 0,
    country: req.body.country && typeof req.body.country === 'object'
      ? { code: String(req.body.country.code || '').slice(0, 8), name: String(req.body.country.name || 'UNKNOWN').slice(0, 40) }
      : { code: '', name: 'UNKNOWN' },
    location: { country: locCountry, state: locState, district: locDistrict },
    text,
    images,
    createdAt: new Date().toISOString(),
    likes: new Set(),
    dislikes: new Set(),
    comments: []
  };
  feedPosts.unshift(post);
  if (feedPosts.length > 150) feedPosts.pop();
  broadcastFeedUpdate();
  res.status(201).json({ ok: true, post: serializePost(post, clientId) });
});

app.post('/api/feeds/:id/react', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if (!clientId) return res.status(400).json({ error: 'Missing clientId' });
  if ((cleanIp && bannedIps.has(cleanIp)) || bannedClients.has(clientId)) {
    return res.status(403).json({ error: 'You are banned.' });
  }
  const post = feedPosts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  const reaction = req.body.reaction;
  if (reaction === 'like') {
    if (post.likes.has(clientId)) {
      post.likes.delete(clientId);
    } else {
      post.likes.add(clientId);
      post.dislikes.delete(clientId);
    }
  } else if (reaction === 'dislike') {
    if (post.dislikes.has(clientId)) {
      post.dislikes.delete(clientId);
    } else {
      post.dislikes.add(clientId);
      post.likes.delete(clientId);
    }
  } else {
    return res.status(400).json({ error: 'Invalid reaction' });
  }
  broadcastFeedUpdate();
  res.json({ ok: true, post: serializePost(post, clientId) });
});

app.post('/api/feeds/:id/comments', (req, res) => {
  const cleanIp = getCleanIp(req);
  const clientId = String(req.body.clientId || '').trim().slice(0, 80);
  if ((cleanIp && bannedIps.has(cleanIp)) || (clientId && bannedClients.has(clientId))) {
    return res.status(403).json({ error: 'You are banned from commenting.' });
  }
  const post = feedPosts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  const text = String(req.body.text || '').trim().replace(/\s+/g, ' ');
  const words = countWords(text);
  if (words === 0) return res.status(400).json({ error: 'Comment cannot be empty.' });
  if (words > 20) return res.status(400).json({ error: 'Comment must be 20 words or fewer.' });
  const comment = {
    id: 'cmt_' + (commentSeq++),
    clientId,
    handle: String(req.body.handle || 'SPIDEY #ANON').trim().slice(0, 40),
    authorName: String(req.body.authorName || req.body.handle || 'SPIDEY').trim().slice(0, 60),
    avatarId: typeof req.body.avatarId === 'number' ? req.body.avatarId : 0,
    country: req.body.country && typeof req.body.country === 'object'
      ? { code: String(req.body.country.code || '').slice(0, 8), name: String(req.body.country.name || 'UNKNOWN').slice(0, 40) }
      : { code: '', name: 'UNKNOWN' },
    text,
    createdAt: new Date().toISOString()
  };
  post.comments.push(comment);
  if (post.comments.length > 100) post.comments.shift();
  broadcastFeedUpdate();
  res.status(201).json({ ok: true, post: serializePost(post, clientId) });
});

// --- Admin Feed Control Endpoints ---
app.post('/api/admin/feeds/delete', requireAdmin, (req, res) => {
  const postId = String(req.body.postId || '').trim();
  const idx = feedPosts.findIndex((p) => p.id === postId);
  if (idx === -1) return res.status(404).json({ error: 'Post not found' });
  feedPosts.splice(idx, 1);
  broadcastFeedUpdate();
  res.json({ ok: true });
});

app.post('/api/admin/feeds/comment/delete', requireAdmin, (req, res) => {
  const postId = String(req.body.postId || '').trim();
  const commentId = String(req.body.commentId || '').trim();
  const post = feedPosts.find((p) => p.id === postId);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  const idx = post.comments.findIndex((c) => c.id === commentId);
  if (idx === -1) return res.status(404).json({ error: 'Comment not found' });
  post.comments.splice(idx, 1);
  broadcastFeedUpdate();
  res.json({ ok: true });
});

app.post('/api/admin/feeds/clear', requireAdmin, (req, res) => {
  feedPosts.length = 0;
  broadcastFeedUpdate();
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
      if (typeof msg.name === 'string') ws.name = msg.name.trim().slice(0, 60);
      if (typeof msg.intro === 'string') ws.intro = msg.intro.trim().slice(0, 200);
      if (typeof msg.avatarId === 'number') ws.avatarId = msg.avatarId;
      ws.badge = Boolean(msg.badge);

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
      ws.partner.send(JSON.stringify({
        type: 'unveil',
        name: msg.name,
        intro: msg.intro,
        badge: Boolean(msg.badge),
        clientId: ws.clientId || ''
      }));
    } else if (msg.type === 'direct_chat') {
      const text = String(msg.text || '').trim().slice(0, 500);
      if (!text) return;
      const target = findTargetClient(msg.toClientId, msg.toHandle);
      const payload = {
        type: 'direct_chat',
        fromClientId: ws.clientId || '',
        fromHandle: ws.handle,
        fromName: ws.name || msg.fromName || ws.handle,
        country: ws.country,
        avatarId: ws.avatarId,
        intro: ws.intro,
        badge: ws.badge,
        text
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
    } else if (msg.type === 'proximity_ping') {
      ws.radar = {
        active: Boolean(msg.active),
        lat: Number(msg.lat),
        lng: Number(msg.lng),
        savedNames: Array.isArray(msg.savedNames) ? msg.savedNames : []
      };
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
