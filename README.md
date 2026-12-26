# Stewart Manor FD — Live Santa Run GPS Tracker

Real-time GPS tracking web application built and deployed for the **Stewart Manor Fire Department**'s annual Santa Run (`santa.stewartmanorfire.org`), serving **200–400 live village viewers** via Docker and Cloudflare Tunnel.

## Architecture

```text
[Firefighter Mobile Crew (/tracker)]
   │  HTML5 Geolocation / OwnTracks HTTP (PIN-authenticated)
   ▼
[Node.js + Express Server (Alpine Docker)]
   ├─ Haversine Distance Filter (>8m threshold, 1,500-point rolling polyline)
   ├─ OpenStreetMap Nominatim Reverse Geocoding (throttled + offline cache)
   ├─ JSON State Persistence (/app/data/state.json)
   └─ Server-Sent Events (/api/stream, 25s heartbeats, live viewer counter)
   │
   ▼  Cloudflare Tunnel (HTTPS)
[Public Interactive Map (Leaflet.js + PWA)]
```

## Key Features
- **Real-Time Live Map (`/`):** Interactive Leaflet.js map displaying live truck location, route trail polyline, current street name, live status banner, and concurrent viewer count over **Server-Sent Events (SSE)**.
- **Proxy-Safe Streaming:** Includes 25-second SSE heartbeats, `X-Accel-Buffering: no`, and gzip compression so connections stay resilient through Cloudflare Tunnel and reverse proxies.
- **PIN-Authenticated Crew Console (`/tracker`):** Mobile-friendly broadcaster supporting native HTML5 Geolocation, **OwnTracks** HTTP payloads, live status/announcement updates, and a built-in route simulator for offline testing.
- **Clean Route Polylines & Geocoding:** Applies Haversine distance filtering (`>= 8m` delta, capped at 1,500 points) to avoid GPS jitter, plus rate-limited OpenStreetMap Nominatim reverse geocoding with startup POI caching.
- **Production Container:** Runs as non-root `node` user on `node:20-alpine` with a built-in `/health` Docker `HEALTHCHECK`.

## Quick Start

### Local (Node.js 20+)
```bash
cp .env.example .env
# Edit .env and set TRACKER_PIN
npm install
TRACKER_PIN=your-pin npm start
```
- Public map: `http://localhost:3000/`
- Crew broadcaster console: `http://localhost:3000/tracker`

### Docker
```bash
docker build -t smfd-santa-tracker .
docker run -d --name santa-tracker \
  -p 3000:3000 \
  -e TRACKER_PIN="your-secure-pin" \
  -v santa-data:/app/data \
  smfd-santa-tracker
```
*(Note: Mobile browsers require HTTPS for GPS access — expose port `3000` behind Cloudflare Tunnel, Caddy, or Nginx with TLS.)*

## API Overview
| Endpoint | Auth | Description |
| :--- | :--- | :--- |
| `GET /health` | Public | Health check returning `{ ok, viewers, status }` |
| `GET /api/state` | Public | Current tracker state snapshot & route polyline |
| `GET /api/stream` | Public | Server-Sent Events live broadcast stream |
| `POST /api/verify-pin` | PIN | Verifies crew console PIN |
| `POST /api/location` | PIN | Ingests GPS coordinates (web console or OwnTracks) |
| `POST /api/status` | PIN | Updates run status & public announcement banner |
| `POST /api/clear` | PIN | Resets trail & location back to staging state |
