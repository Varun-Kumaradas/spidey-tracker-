const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const geoip = require('geoip-lite');

const app = express();
app.set('trust proxy', true);
app.use(express.static(__dirname));
app.get('/', (req, res) => {
  const pubIndex = path.join(__dirname, 'public', 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  res.sendFile(require('fs').existsSync(pubIndex) ? pubIndex : rootIndex);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let waitingClient = null;
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

function getClientCountry(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const rawIp = (typeof forwarded === 'string' ? forwarded.split(',')[0] : req.socket.remoteAddress) || '';
  const cleanIp = rawIp.replace(/^::ffff:/, '').trim();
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

function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

wss.on('connection', (ws, req) => {
  const country = getClientCountry(req); // IP is never stored or exposed
  ws.handle = 'SPIDEY #' + Math.random().toString(16).slice(2, 6).toUpperCase();
  ws.country = country;
  ws.avatarId = 0;
  ws.partner = null;
  ws.radar = { active: false, lat: null, lng: null, savedNames: [] };

  ws.send(JSON.stringify({ type: 'identity', handle: ws.handle, country: ws.country }));
  broadcastOnlineCount();

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'find') {
      ws.avatarId = typeof msg.avatarId === 'number' ? msg.avatarId : 0;
      unpair(ws, true);
      if (waitingClient && waitingClient !== ws && waitingClient.readyState === 1) {
        const partner = waitingClient;
        waitingClient = null;
        ws.partner = partner;
        partner.partner = ws;
        ws.send(JSON.stringify({ type: 'matched', handle: partner.handle, country: partner.country, avatarId: partner.avatarId }));
        partner.send(JSON.stringify({ type: 'matched', handle: ws.handle, country: ws.country, avatarId: ws.avatarId }));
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
      ws.partner.send(JSON.stringify({ type: 'unveil', name: msg.name, intro: msg.intro, badge: Boolean(msg.badge) }));
    } else if ((msg.type === 'voice_start' || msg.type === 'voice_end') && ws.partner && ws.partner.readyState === 1) {
      ws.partner.send(JSON.stringify({ type: msg.type }));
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
    broadcastOnlineCount();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`SPIDEY TRACKER listening on http://localhost:${PORT}`);
});
