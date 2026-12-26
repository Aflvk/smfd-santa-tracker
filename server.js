const express = require('express');
const compression = require('compression');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const TRACKER_PIN = String(process.env.TRACKER_PIN || '').trim();
if (!TRACKER_PIN) {
  console.error('ERROR: TRACKER_PIN environment variable is required. See .env.example.');
  process.exit(1);
}
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MAX_TRAIL_POINTS = 1500;

// Stewart Manor Fire Department — 120 Covert Ave, Stewart Manor, NY 11530
// Coordinates are resolved dynamically via OpenStreetMap Nominatim on startup
const FIREHOUSE = {
  name: 'Stewart Manor Fire Department',
  address: '120 Covert Ave, Stewart Manor, NY 11530',
  lat: null,
  lng: null
};

const FIREHOUSE_CACHE = path.join(DATA_DIR, 'firehouse.json');

async function resolveFirehouseCoords() {
  // Query OSM Nominatim for the actual Municipal Building / Fire Dept POI (bounded to Stewart Manor south of LIRR tracks)
  const queries = [
    'Stewart Manor Municipal Building, Stewart Manor, NY',
    'Stewart Manor Fire Department, Stewart Manor, NY',
    'Stewart Manor Village Hall, Covert Avenue, NY'
  ];

  for (const query of queries) {
    try {
      const q = encodeURIComponent(query);
      // Bounded box around Stewart Manor village (south of LIRR tracks at ~40.7228)
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=3&bounded=1&viewbox=-73.694,40.7225,-73.681,40.714&q=${q}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'StewartManorFDSantaTracker/1.0' }
      });
      if (res.ok) {
        const results = await res.json();
        const match = Array.isArray(results) && results.find((r) => Number(r.lat) < 40.7225);
        if (match) {
          FIREHOUSE.lat = Number(Number(match.lat).toFixed(6));
          FIREHOUSE.lng = Number(Number(match.lon).toFixed(6));
          fs.writeFileSync(FIREHOUSE_CACHE, JSON.stringify({ lat: FIREHOUSE.lat, lng: FIREHOUSE.lng }));
          console.log(`Geocoded firehouse (${query}): ${FIREHOUSE.lat}, ${FIREHOUSE.lng}`);
          broadcast();
          return;
        }
      }
    } catch {}
  }

  // Fallback to cached coordinates if offline
  try {
    if (fs.existsSync(FIREHOUSE_CACHE)) {
      const cached = JSON.parse(fs.readFileSync(FIREHOUSE_CACHE, 'utf8'));
      if (Number.isFinite(cached?.lat) && Number.isFinite(cached?.lng) && cached.lat < 40.7225) {
        FIREHOUSE.lat = cached.lat;
        FIREHOUSE.lng = cached.lng;
      }
    }
  } catch {}
}

const VALID_STATUSES = {
  staging: 'Staging at Firehouse',
  live: 'Santa is on the Route',
  pitstop: 'Quick Pit Stop',
  complete: 'Back at the Firehouse'
};

app.use(compression());
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: process.env.NODE_ENV === 'production' ? '5m' : 0
}));

// Load persisted state if present
function defaultState() {
  return {
    status: 'staging',
    statusLabel: VALID_STATUSES.staging,
    announcement: 'Santa Run begins Saturday, December 19. Check back here for live updates.',
    location: null, // { lat, lng, accuracy, speedMph, heading, timestamp, street }
    trail: [],      // [[lat, lng], ...]
    updatedAt: new Date().toISOString()
  };
}

let state = defaultState();
let lastGeocodeAt = 0;
let lastGeocodeCoords = null;

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (saved && typeof saved === 'object') {
      state = { ...defaultState(), ...saved };
    }
  }
} catch (err) {
  console.warn('Could not load saved state, starting fresh:', err.message);
}

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (err) {
    console.warn('Could not persist state:', err.message);
  }
}

// Connected Server-Sent Events (SSE) clients
const sseClients = new Set();

function publicPayload() {
  return {
    firehouse: FIREHOUSE,
    viewers: sseClients.size,
    ...state
  };
}

function broadcast() {
  const data = `data: ${JSON.stringify(publicPayload())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Periodically update viewer count & keep SSE connections alive across proxies
setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(`: heartbeat\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}, 25000);

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Throttled reverse geocoding via OpenStreetMap Nominatim (max once every 15s & >25m moved)
async function reverseGeocodeStreet(lat, lng) {
  const now = Date.now();
  if (now - lastGeocodeAt < 15000) return state.location?.street || null;
  if (
    lastGeocodeCoords &&
    haversineMeters(lastGeocodeCoords.lat, lastGeocodeCoords.lng, lat, lng) < 25
  ) {
    return state.location?.street || null;
  }

  lastGeocodeAt = now;
  lastGeocodeCoords = { lat, lng };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=17`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'StewartManorFDSantaTracker/1.0' },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return state.location?.street || null;
    const json = await res.json();
    const addr = json.address || {};
    const road = addr.road || addr.pedestrian || addr.residential || addr.neighbourhood;
    const town = addr.village || addr.town || addr.suburb || '';
    if (road && town) return `${road}, ${town}`;
    if (road) return road;
    return state.location?.street || null;
  } catch {
    return state.location?.street || null;
  }
}

function requirePin(req, res, next) {
  const provided = String(
    req.headers['x-tracker-pin'] || req.body?.pin || req.query?.pin || ''
  ).trim();
  if (!provided || provided !== TRACKER_PIN) {
    return res.status(401).json({ error: 'Invalid tracker PIN.' });
  }
  next();
}

// --- Public API ---

app.get('/health', (_req, res) => {
  res.json({ ok: true, viewers: sseClients.size, status: state.status });
});

app.get('/api/state', (_req, res) => {
  res.json(publicPayload());
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Disable Nginx/proxy buffering
  res.flushHeaders?.();

  sseClients.add(res);
  res.write(`data: ${JSON.stringify(publicPayload())}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// --- Protected Tracker API ---

app.post('/api/verify-pin', requirePin, (_req, res) => {
  res.json({ ok: true });
});

// Accepts standard JSON from /tracker OR OwnTracks HTTP payloads
app.post('/api/location', requirePin, async (req, res) => {
  const body = req.body || {};
  const lat = Number(body.lat);
  const lng = Number(body.lng ?? body.lon);

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: 'Valid lat and lng are required.' });
  }

  const accuracy = Number.isFinite(Number(body.accuracy ?? body.acc))
    ? Math.round(Number(body.accuracy ?? body.acc))
    : null;
  const speedMs = Number(body.speed);
  const speedMph = Number.isFinite(speedMs) && speedMs >= 0 ? Math.round(speedMs * 2.23694) : null;
  const heading = Number.isFinite(Number(body.heading)) ? Math.round(Number(body.heading)) : null;

  // Append to route trail only if moved > 8 meters to keep polyline crisp
  const prev = state.trail[state.trail.length - 1];
  if (!prev || haversineMeters(prev[0], prev[1], lat, lng) >= 8) {
    state.trail.push([Number(lat.toFixed(6)), Number(lng.toFixed(6))]);
    if (state.trail.length > MAX_TRAIL_POINTS) {
      state.trail.shift();
    }
  }

  const street = body.street || (await reverseGeocodeStreet(lat, lng));

  state.location = {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    accuracy,
    speedMph,
    heading,
    street,
    timestamp: new Date().toISOString()
  };

  if (state.status === 'staging') {
    state.status = 'live';
    state.statusLabel = VALID_STATUSES.live;
  }
  state.updatedAt = new Date().toISOString();

  saveState();
  broadcast();
  res.json({ ok: true, street, viewers: sseClients.size });
});

app.post('/api/status', requirePin, (req, res) => {
  const { status, announcement } = req.body || {};

  if (status && VALID_STATUSES[status]) {
    state.status = status;
    state.statusLabel = VALID_STATUSES[status];
  }
  if (typeof announcement === 'string') {
    state.announcement = announcement.trim().slice(0, 220);
  }
  state.updatedAt = new Date().toISOString();

  saveState();
  broadcast();
  res.json({ ok: true, state: publicPayload() });
});

app.post('/api/clear', requirePin, (_req, res) => {
  state.trail = [];
  state.location = null;
  state.status = 'staging';
  state.statusLabel = VALID_STATUSES.staging;
  state.updatedAt = new Date().toISOString();
  lastGeocodeCoords = null;

  saveState();
  broadcast();
  res.json({ ok: true });
});

// Clean route alias for the firefighter phone tracker
app.get('/tracker', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'tracker.html'));
});

resolveFirehouseCoords();

app.listen(PORT, () => {
  console.log(`Stewart Manor FD Santa Tracker listening on http://localhost:${PORT}`);
  console.log(`Firefighter tracker page: http://localhost:${PORT}/tracker`);
});
