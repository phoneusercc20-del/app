# TwoStream

Two people. Two phones. One permanent private room. Synchronized video playback with zero extra features.

## Architecture

- **Frontend (`src/`)**: Pure-black (`#000000`) AMOLED Android-first PWA built with React, TypeScript, Tailwind CSS, `hls.js`, and `vite-plugin-pwa`.
- **Sync & Signaling (`server.ts` + `cloudflare/worker.ts`)**: Handles **only** one-time pairing, two-device access control, connection presence, ordered playback sync events, and WebRTC signaling. **Video traffic never passes through the backend.**
- **Video Engines**:
  - **YouTube**: Official YouTube IFrame Player API with synced play/pause/seek and embedding-restriction detection.
  - **Google Drive**: Firebase Google Sign-In with least-privilege scopes (`drive.file`, `drive.metadata.readonly`), official Google Picker API, and progressive HTTP Range streaming using an in-memory access token (never stored in `localStorage`/`sessionStorage` or URLs, never making private files public). Falls back to Drive's official preview embed for unpicked sharing links or large non-fragmented files.
  - **Direct Video URLs & HLS**: Native `<video preload="metadata">` (HTTP Range requests) for `.mp4`, `.webm`, `.mov`, `.mkv`, and adaptive bitrate `hls.js` with bounded buffering for `.m3u8`.
  - **Local Device Files (WebRTC P2P)**: Streams directly phone-to-phone via `captureStream()` with adaptive data-saver bitrate/FPS scaling, plus automatic bounded-chunk `RTCDataChannel` fallback when `captureStream()` isn't supported.

## Local Development

```bash
npm install
npm run dev
```

Runs the Express + WebSocket server and Vite middleware on `http://localhost:3000`.

## Unit Tests

```bash
npx --yes tsx --test src/utils/pairing.test.ts src/utils/videoSource.test.ts src/utils/syncEngine.test.ts
```

## Free-Tier Cloudflare Deployment

### 1. Deploy the Durable Object sync backend (Cloudflare Workers Free Plan)

```bash
cd cloudflare
npx wrangler login
npx wrangler deploy
```

Note the deployed HTTPS URL (e.g., `https://twostream-sync.<your-subdomain>.workers.dev`).

Optional TURN relay secrets for restrictive mobile carrier NATs (never commit credentials):

```bash
npx wrangler secret put TURN_URL
npx wrangler secret put TURN_USERNAME
npx wrangler secret put TURN_CREDENTIAL
```

### 2. Deploy the PWA frontend (Cloudflare Pages Free Plan)

1. Build the frontend:
   ```bash
   VITE_SYNC_SERVER_URL="https://twostream-sync.<your-subdomain>.workers.dev" npm run build
   ```
2. Deploy `dist/` to Cloudflare Pages:
   ```bash
   npx wrangler pages deploy dist --project-name twostream
   ```
3. Set `ALLOWED_ORIGIN` in `cloudflare/wrangler.toml` to your Pages URL (e.g. `https://twostream.pages.dev`) and redeploy the Worker:
   ```bash
   cd cloudflare && npx wrangler deploy
   ```

## First-Time Pairing

1. Open the app URL in Android Chrome on Phone A and tap **Generate Pairing Code**.
2. Open the same URL on Phone B, enter the 6-character one-time code, and tap **Pair Device**.
3. The code immediately expires and the room permanently locks to those two devices. Future launches open directly into the room.
4. On Android Chrome, tap **Install** (or browser menu -> **Add to Home screen**) to install as a standalone AMOLED PWA.

## Testing Checklist on Two Android Phones

- Verify both devices enter the same room automatically on reload after pairing.
- Verify a third device is rejected with **Room is full**.
- Verify YouTube, direct `.mp4`/`.m3u8`, Google Drive Picker, and local file P2P playback.
- Verify play, pause, resume, forward/backward skip, and scrub seeking from either phone.
- Verify automatic sync recovery after temporarily toggling airplane mode or backgrounding Chrome.
- Verify in Chrome DevTools / Network tab that video data flows directly from the source or peer WebRTC connection and never through `/ws` or `/api/*`.
