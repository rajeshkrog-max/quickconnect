# Security checklist

Check every item before deploying to real users. This is not aspirational
— each item maps to a specific line of code already in this repo.

## Secrets
- [ ] `.env` is in `.gitignore` and never committed
- [ ] No environment variable with a frontend build prefix (`VITE_*`,
      `REACT_APP_*`) ever holds a real secret — those get baked into the
      shipped JS bundle in plain text
- [ ] `JWT_SECRET` is a long random string, unique per environment
      (different for local/staging/production)
- [ ] `DATABASE_URL` lives only in Railway's server-side environment

## Auth & tokens
- [ ] Every protected route uses `requireAuth` — check `server.js` for
      any route missing it
- [ ] Room tokens are server-signed JWTs, never client-constructed room
      IDs (`joinRoom` handler verifies via `jwt.verify`, never trusts a
      raw `sessionId` from the client)
- [ ] Room tokens expire at session end, not indefinitely

## Data
- [ ] Chat messages are never written to the database in plain text —
      only moderation hashes, see `moderation_flags` table
- [ ] Blocked pairs are excluded at the SQL level in `matching.js`
      (`NOT EXISTS` subquery against `blocks`) — not just filtered in
      the frontend, which a modified client could bypass
- [ ] Account deletion (`DELETE /api/account`) actually scrubs
      `device_id` and `auth_identifier`, not just a soft flag

## Network
- [ ] CORS locked to the exact frontend domain, not `*`
- [ ] Cloudflare sits in front of the Railway backend domain
- [ ] Rate limiting active on `/api/submit` (one per 3s) and
      `/api/auth/device`
- [ ] HTTPS/WSS only, no `http://`/`ws://` fallback in production

## Input handling
- [ ] Chat message length capped, rendered as `textContent` never
      `innerHTML` (see `escapeHtml` in `main.js`)
- [ ] Thought submission capped at 280 chars server-side, not just in
      the frontend `maxlength` attribute — a modified client can bypass
      HTML attributes

## Crisis / distress handling
- [ ] Crisis check (`backend/crisis.js`'s `checkCrisis`) runs in
      `/api/submit` before `submitThought()` — a flagged thought must
      never reach `waiting_pool`
- [ ] Tier-1 local pattern check (`hardCrisisCheck`) has no external
      dependency — it is the actual safety net, not the LLM tier
- [ ] A Groq outage degrades tier-2 nuance detection only; tier 1 still
      runs unconditionally on every submission
- [ ] Crisis signal never writes to `is_banned`/`ban_reason` — this is a
      support path, not a moderation path
- [ ] `crisis_flags` never stores raw thought text, only a hash — same
      rule as `moderation_flags`

## Before every deploy
- [ ] Run through this list again — it's cheap insurance, five minutes
      against a much worse afternoon later
