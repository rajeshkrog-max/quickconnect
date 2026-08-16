# QuickConnect — MVP scaffold (V0)

This is a working V0 skeleton: keyword-based matching (no ML yet), real-time
chat rooms, transaction-safe matching with no race conditions, and the
security basics (server-issued room tokens, rate limiting, CORS lock)
already wired in. Follow the build order — don't add embeddings (V1) or
emotion/intent ML (V2) until this loop is proven with real users.

## Local setup

### 1. Database
- Create a free Postgres instance (Railway, Supabase, or Neon).
- Run `backend/schema.sql` against it once.

### 2. Backend
```
cd backend
npm install
cp .env.example .env
# fill in DATABASE_URL, JWT_SECRET (any long random string), ALLOWED_ORIGIN
npm run dev
```
Runs on http://localhost:4000

### 3. Frontend
No build step needed for now — this is plain HTML/JS. Serve it with any
static server, e.g.:
```
cd frontend
npx serve .
```
Update `API_BASE` in `main.js` before deploying.

## Deploy
- Frontend → Netlify (drag-and-drop the `frontend` folder, or connect the repo).
- Backend → Railway (connect repo, set the same env vars from `.env.example`
  in Railway's dashboard — never in Netlify's frontend env).

## What's deliberately NOT built yet (by design, not oversight)
- Embeddings-based topic matching (V1) — keyword overlap is V0, on purpose.
- Emotion/intent ML classifier — `classify()` in `main.js` is a placeholder
  regex; replace with the clarification-chip flow or a real model call.
- Content moderation on messages — marked with a TODO in `server.js`,
  must be added before any public/semi-public launch.
- College ID / phone OTP verification — `auth/device` endpoint currently
  just tracks an anonymous device ID. Add real verification before opening
  beyond a fully trusted closed group.
- Audio/WebRTC — text chat only for now, per MVP scope.

## Review workflow
Copilot can autocomplete inside these files, but any new file or structural
change should get reviewed here before you merge/deploy it — especially
anything touching `matching.js` (the race-condition-safe transaction logic)
or `server.js` (auth/token issuing). Those two files are the ones most
likely to silently break under load if edited carelessly.
