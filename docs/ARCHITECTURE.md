# Architecture

## Why this split

Netlify hosts the frontend — static, fast, free CDN. It cannot run
persistent WebSocket connections or long-running background workers
(the matching sweep, socket state), so the backend runs on Railway
instead. Never try to move the matching engine or socket server onto
Netlify Functions — they're stateless and die per-request.

```
Frontend (Netlify)  <--HTTPS/WSS-->  Backend (Railway)  <-->  Postgres
                                            |
                                      Cloudflare (in front of the
                                      Railway domain, DDoS + WAF)
```

## The trust boundary

The browser is never trusted with anything sensitive:
- No API keys, DB credentials, or JWT secret ever ship in frontend code.
- The client sends raw text; the server decides emotion, intent, score,
  and match — never the reverse.
- Room access requires a server-signed JWT the client cannot forge.

See `SECURITY.md` for the full checklist.

## Data flow for one match

1. User submits a thought → `POST /api/submit`
2. Server extracts keywords, scores against the waiting pool inside a
   single Postgres transaction using `FOR UPDATE SKIP LOCKED` — this is
   what prevents two simultaneous submissions from both claiming the same
   candidate (see `docs/MATCHING_ENGINE.md` for the full race-condition
   walkthrough, the scoring formula, and the `targetType`/crisis gates).
3. On match: server issues a short-lived signed room token to both users,
   creates a `sessions` row, notifies the waiting user over their
   `waiting:{userId}` socket room.
4. Both clients call `joinRoom` with their token; server verifies it and
   joins them to `session:{sessionId}`.
5. Messages relay through that socket room only — never persisted in
   plain text.
6. After `SESSION_LENGTH_SECONDS`, the room token expires and the client
   returns to the input screen.

## Build order (do not skip ahead)

V0 → keyword matching only (current state of this repo)
V1 → replace `topicScore()` in `matching.js` with real embedding cosine
     similarity — the function signature stays the same on purpose

Emotion/intent/target-type classification (what was originally scoped as
V2, "a real classifier instead of a frontend regex") already shipped —
it's server-side in `backend/groq.js`'s `classifyThought`, called from
`POST /api/classify`. See `docs/ROADMAP.md` for what's actually next
(coins, election-moderation, the AI hint layer, org campaigns).
