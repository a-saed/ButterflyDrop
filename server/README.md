# Butterfly Drop - Signaling Server

WebSocket signaling server for WebRTC peer-to-peer file sharing.

## Quick Start

```bash
# Install dependencies
pnpm install

# Development
pnpm dev

# Build
pnpm build

# Production
pnpm start
```

## Deployment (Render)

This server is set up for deployment to **Render** as a Web Service (free tier).

- The repo includes a root [`render.yaml`](../render.yaml) for Render Blueprint deploys.
- The service runs the Docker image from [`server/Dockerfile`](./Dockerfile) and exposes a health check at `/health`.

### Render setup

1. In Render, create a new **Web Service** from this repo (or use Blueprint with `render.yaml`).
2. Use the `server` directory / the provided Dockerfile.
3. Set environment variables:
   - `NODE_ENV=production`
   - `PORT=8080` (the server also reads Render-provided `PORT`)
   - `ALLOWED_ORIGINS=https://<your-vercel-domain>` (comma-separated for multiple origins)
4. Confirm the health check path is `/health`.

### Frontend configuration

Set the frontend (Vercel) environment variable to your Render service URL:

```env
VITE_SIGNALING_URL=wss://<your-service>.onrender.com
```

If `VITE_SIGNALING_URL` is not set in production, the frontend falls back to the current host (`wss://<hostname>`), which only works when the signaling server is reverse-proxied behind the same domain.

## Environment Variables

- `NODE_ENV` - Set to `production` for production
- `PORT` - Server port (default: 8080)
- `ALLOWED_ORIGINS` - Comma-separated list of allowed CORS origins

## How It Works

The signaling server facilitates WebRTC connection setup by:
1. Managing WebSocket connections for peers
2. Exchanging SDP offers/answers
3. Relaying ICE candidates
4. Broadcasting peer lists

**Important**: No file data ever touches this server - it only handles signaling for WebRTC connection setup.

## Features

- WebSocket-based signaling for SDP/ICE exchange
- In-memory session management
- Automatic session cleanup (30min timeout)
- No file data touches the server (privacy-first)

## Message Protocol

### Session Creation
- **Sender**: `{ type: 'session-create', sessionId: '...' }`
- **Receiver**: `{ type: 'session-join', sessionId: '...' }`

### WebRTC Signaling
- **Offer**: `{ type: 'offer', sessionId: '...', data: RTCSessionDescriptionInit }`
- **Answer**: `{ type: 'answer', sessionId: '...', data: RTCSessionDescriptionInit }`
- **ICE Candidate**: `{ type: 'ice-candidate', sessionId: '...', data: RTCIceCandidateInit }`

### Session Cleanup
- **Leave**: `{ type: 'session-leave', sessionId: '...' }`

## Architecture

- **No file data** ever touches the server
- Sessions are **ephemeral** (in-memory only)
- **Automatic cleanup** of stale sessions
- **Peer-to-peer** file transfer via WebRTC DataChannels
