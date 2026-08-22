# Roadmap

Single source of truth for what's built, what's next, and why — so
priorities don't need re-explaining from scratch next session. Update this
file whenever scope changes; don't let it drift the way `README.md` did
before 2026-08-22.

## Now (shipped 2026-08-22/23, live in production)

- **Crisis/distress routing** — a thought that reads as self-harm/suicide
  risk is pulled out of matching entirely and shown a link to the parent
  company's counselor product, instead of being matched with anyone
  (distressed or not). `backend/crisis.js`, gated in `/api/submit`.
- **Target-type disambiguation** — `classifyThought` now returns a
  `targetType` (`person`/`work`/`topic`/`self`/`other`) so "I love X" (a
  person) and "I love X's performance" (a work) stop being treated as a
  strong match on keyword overlap alone. See `docs/MATCHING_ENGINE.md`.
- **Ban-reason UX** — the ban screen now shows the real `ban_reason`
  instead of a generic message. Ban model itself stays
  permanent-pending-human-review, not auto-expiring (confirmed decision).
- **Session-state hygiene fix** — `currentRoomToken`/`currentSessionId`
  (`frontend/main.js`) were never cleared when a chat ended (end chat,
  report, partner-ended, or timer expiry), so after a user's first
  completed chat, every later socket reconnect (constant on mobile —
  screen lock, backgrounded tab, network switch) tried to rejoin the dead
  room instead of re-registering for a new match. Root-caused and fixed
  via a `leaveRoom()` call on all four end-of-chat paths, plus a 5s
  timeout on the "Stop searching"/"Try again" cleanup call so a hung
  mobile network request can't freeze that button.
- **Duplicate waiting_pool row fix** — `submitThought()` (`backend/matching.js`)
  never removed a user's own previous unmatched row before inserting a
  new one, so a page refresh, back-navigation, or resubmitting without
  the proper cancel flow could leave two live rows for the same user —
  and another user's match could bind to the stale one instead of their
  actually-current thought. Fixed by deleting the caller's own unmatched
  rows at the start of every `submitThought` transaction, guaranteeing
  at most one live row per user at all times.
- **Reconnect/resume fix** — a page reload wiped all client-side session
  state even though the backend never actually ends a chat on a mere
  disconnect (screen lock, backgrounded tab, network switch). Two gaps,
  both frontend-only: `routeToScreen()` never checked for an active
  session on load, so a refresh silently abandoned a live chat and
  dropped the user at the input screen; and the backend's existing
  `partnerOffline`/`partnerOnline` socket events had no frontend
  listeners at all, so the other party's screen just sat frozen with no
  indication anything happened. Both fixed: reload now resumes an active
  session via the existing `/api/current-session` endpoint, and a
  persistent (non-auto-hiding) banner shows "X disconnected — they may
  reconnect" / "X are back". A chat only actually ends on an explicit
  End Chat/Report action or the session's real time limit — never on a
  disconnect alone, which was already true server-side and is now
  correctly reflected client-side too.
  **Known limitation, not fixed here:** chat messages are intentionally
  never persisted server-side (see `docs/SECURITY.md`), so a resumed
  session restores the room/timer/original-thought chips but not the
  live message transcript from before the reload — that would require
  actually storing messages, a bigger, separate decision.

## Next

- **Election/political-derail moderation** — `backend/moderation.js`
  currently classifies chat messages into generic `clean`/`flag`/`severe`
  tiers with no dedicated category for political arguments escalating.
  Needs its own tier or prompt extension, plus a decision on what action
  it triggers (soft-flag vs. session end vs. ban).
- **Coins/payment system** — the core monetization mechanism: free
  chat time is limited, users buy coins to extend a specific
  conversation. Nothing exists yet — no schema, no payment dependency
  (no stripe/razorpay in `backend/package.json`). Needs its own schema
  design (balances, transactions, idempotent purchase flow) and its own
  plan before starting.

## Later

- **AI silent conversation-hint layer** — while two matched users chat, an
  AI silently observes and can suggest something to say/ask, framed as
  anti-ghosting rather than a bot participant. Nothing built yet.
- **Org "campaign" feature** — organizations can run a campaign through
  the app to gauge sentiment/opinion on a topic at scale (B2B). Nothing
  built yet; likely reuses the classification engine but needs its own
  data model (a campaign isn't a 1:1 match).
- **Embeddings-based topic matching (V1)** — replace `topicScore()`'s
  Jaccard keyword overlap with real embedding cosine similarity. Already
  flagged in code comments (`matching.js`) as the planned successor; the
  function signature (`(a, b) => 0..1`) is kept stable on purpose so this
  swap doesn't ripple elsewhere.

## Scale readiness (before real launch — not needed for the current trial)

Explicitly deferred by the product owner's own sequencing: get the
feature set right for a small trial group first, then harden for volume.
This is the concrete list for when that time comes — not a rewrite to do
now.

- **Confirm the database connection path.** `DATABASE_URL` currently
  points at Supabase. Check whether it's using the direct connection
  host (`db.<project>.supabase.co`) or the pooler/pgbouncer host
  (`*.pooler.supabase.com`) — the direct path has a low connection cap
  (Supabase's free tier is ~60 total), and `backend/db.js`'s `pg.Pool`
  has no explicit `max` set (defaults to 10 per running instance). At
  real concurrency this needs both a deliberate `max` and, almost
  certainly, the pooler endpoint instead of the direct one.
- **Retention for ever-growing tables.** `sweepFallback()` already
  deletes stale `waiting_pool` rows after 2 minutes — that one's fine.
  `sessions`, `moderation_flags`, and `crisis_flags` have no cleanup
  policy at all and will grow forever. Not a problem at trial volume;
  needs an actual retention/archival decision before real volume.
- **Load-test the matching transaction.** `submitThought`'s `FOR UPDATE
  SKIP LOCKED` transaction (see `docs/MATCHING_ENGINE.md`) is designed to
  be race-safe, but it's only been exercised by manual two-user testing
  so far — verify it actually holds up under real concurrent submission
  volume before trusting it at scale.

## Why this order

Crisis routing and the target-type fix were pulled ahead of coins/AI-hints
because they were live correctness/safety gaps in already-shipped matching
logic (two distressed users could get paired; unrelated thoughts could
false-positive match), not missing features. Coins and the AI hint layer
are real product surface but net-new — no existing behavior is wrong
without them, so they're sequenced after the safety gaps are closed.
