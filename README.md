# SPIDEY TRACKER — Multi-User Web App

Full-stack **SPIDEY TRACKER** anonymous country-only chat, 3D Globe & Street Map (2km GPS privacy zone), 100m Mutual Radar, Saved Chats, Profile Unveiling, and Voice Comms.

## Run Locally or Deploy

```bash
npm install
npm start
```

Open `http://localhost:3000` in two browser windows (or deploy to Render / Railway / Fly.io).
`app.set('trust proxy', true)` resolves each visitor's country from `X-Forwarded-For` via `geoip-lite` without storing or exposing IP addresses.
