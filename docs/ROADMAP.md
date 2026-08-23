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
- **Thought-submission content moderation (real gap, now closed — v2)**
  — content moderation previously only ran on chat messages *after* a
  match; the initial "thought" text had zero moderation, so an
  explicit/vulgar thought could reach another person as a "you both
  think alike" match. First pass (2026-08-23 AM) added a separate
  submit-time safety check, but that created a *second* bug: the live
  typing hint (`classifyThought`'s `flagged` field) and the submit-time
  gate were two independently-worded prompts that could disagree — e.g.
  "fuck me" showed the red warning glow while typing but still got
  matched, because the two checks judged it differently. Fixed properly
  (2026-08-23 PM) by making `classifyThought` the single source of truth
  for `flagged`, called both for the live hint (via `/api/classify`) and
  re-run fresh server-side in `/api/submit` as the actual gate — same
  function, same prompt, can't structurally disagree anymore. This also
  closes a separate, previously-noted gap: `/api/submit` no longer
  trusts *any* client-supplied emotion/intent/topicKeywords/targetType —
  it re-classifies from the raw text every time and uses that for
  matching too. **Cost trade-off, made knowingly:** this means
  `/api/submit` always pays for a full classification call now (it
  previously reused the client's cached one for free) — roughly doubles
  Groq spend per submission. Chosen deliberately over the cheaper
  option for the correctness guarantee.
  New `backend/vocabulary.js` holds the shared tier-1 word/phrase list
  (English profanity/explicit terms, Hindi/Hinglish slang, and
  solicitation phrasing like pushing to WhatsApp/Instagram or "sugar
  daddy" framing) — reused by both chat moderation and thought
  submission instead of two separate narrow lists. Explicitly a living,
  incomplete list; paired with the LLM tier for everything a word list
  can't catch.
  **Deliberately not done in this pass:** no persistent logging of
  rejected-explicit-content events (unlike crisis events, which do log
  to `crisis_flags`) and no escalation/ban for repeat offenders — kept
  schema-free for this round. If predatory submissions turn out to be a
  recurring pattern rather than rare, add tracking + escalation as a
  follow-up, mirroring `moderation.js`'s existing repeat-offender logic
  for chat messages.
- **Icebreaker generation likely-fix** — `generateIcebreaker` (`groq.js`)
  was always falling back to the generic "You're both thinking about
  something similar" caption instead of a real Groq-generated one.
  Hypothesis, not confirmed via logs yet: `max_tokens: 40` combined with
  `reasoning_effort: "low"` on this reasoning-capable model can exhaust
  the token budget on internal reasoning before writing the actual
  caption, leaving the completion empty — the same failure class already
  fixed once for `classifyThought` (see git history). Bumped
  `max_tokens` to 100 and dropped `reasoning_effort` for this call
  (simple creative text, doesn't need it), and added logging for both an
  HTTP failure and an empty completion so if this *isn't* the full fix,
  Railway's logs will show exactly why on the very next real match
  instead of needing another guess-and-deploy cycle.
- **UX pass** — clearer input placeholder/hint for first-time users (was
  a single example with no framing; now shows two short example thoughts
  and says explicitly "type a genuine thought or feeling"), "Send it
  out" renamed to "Find my match", and a live green/red glow on the
  input box while typing based on the `flagged` field from
  `classifyThought` — cosmetic only, the actual moderation gate is the
  server-side re-check above, not this. Also fixed: the mood chip
  ("craving", etc.) no longer shows for a flagged thought — showing an
  emotion label next to a red warning box was a confusing, contradictory
  signal.

- **Fallback matching was topic-blind, now fixed.** `sweepFallback()` used to
  bucket everyone waiting purely by exact emotion label and pair within a
  bucket — topic keywords were never even looked at in the fallback path.
  Real case that exposed this: two users both naming "pizza" and
  "chandrapur" (same city, same food) scored craving vs curiosity (0.3 in
  `EMOTION_MATRIX`) and were never compared on topic at all, because they
  landed in different emotion buckets and the fallback never cross-checks
  between buckets. Replaced with greedy max-topic-overlap pairing (bar:
  `FALLBACK_TOPIC_THRESHOLD = 0.3`, topic-only, not blended with
  emotion/intent) — after this long a wait, sharing a real concrete
  subject is a stronger, more human reason to connect two strangers than
  matching mood labels exactly. `getClusterCounts`/`claimCluster` (the
  manual "browse by mood" chip UI) intentionally left emotion-based — that's
  a user-chosen exploration affordance, a different UX purpose than the
  automatic, invisible fallback sweep.

- **Safety-gate fail-open bug, found from production logs, now closed.**
  After consolidating explicit-content detection onto `classifyThought`
  alone (see the "one authoritative safety check" entry above), a real
  production log showed the model *refusing* to classify a thought
  (HTTP 400, "I'm sorry, but I can't help with that" instead of JSON) —
  and `groq.js`'s error handling fails open to `flagged: false` on any
  HTTP error. The exact input bad enough to make the model refuse was
  the input most likely to sail through. Restored `hardBlockCheck(text)`
  (the instant, zero-dependency word-list check) as a tier-1 gate in
  `/api/submit`, running before `classifyThought` — same fail-safe
  principle already used correctly for crisis detection, just missing
  here after today's earlier consolidation. `classifyThought`'s own
  fallback still fails open on error (consistent with every other Groq
  call in this app — an outage shouldn't take down all submissions);
  the tier-1 check is what makes that safe.
- **Icebreaker fix, confirmed via production logs, not a guess this time.**
  The earlier max_tokens bump (40→100) wasn't enough — Railway logs showed
  this model burning 98 of 100 tokens on internal reasoning alone with
  `reasoning_effort` unset, getting cut off before writing to `content`,
  with the actual caption visible mid-reasoning-trace ("So caption: 'Both
  craving delicious pizza in...'") right before running out of budget.
  Removing `reasoning_effort` earlier likely made this worse, not better,
  by removing the one constraint capping reasoning length. Restored
  `reasoning_effort: "low"` and bumped `max_tokens` to 200 for real
  headroom beyond the ~98 tokens actually observed.
- **Client-side match-timeout left the server-side waiting_pool row
  alive, stranding matched users.** The 35s auto-timeout
  (`renderNoMatchScreen`, `frontend/main.js`) never called
  `/api/cancel-wait`, unlike the explicit "Stop searching" button — so a
  user's thought could still get paired by the fallback sweep (window:
  25s, shorter than the client's 35s patience) or another user's submit
  *after* the client had already shown "No exact match yet" and torn
  down its poll interval / `isWaitingForMatch` flag. Found from a live
  report: a mobile submission matched successfully against a thought
  typed in a second session, but that second session stayed stuck on
  the no-match screen forever, deaf to its own match. Fixed by having
  the timeout call `cancelWaitOnServer()` too (fire-and-forget, same as
  the explicit path), so giving up client-side and server-side happen
  together.
- **Crisis detector (tier 2) was silently failing open on every real
  call, not just a missed phrase.** Found from a live report — a user
  wrote "i am not feeling good i am done" and was routed into matching
  instead of the support screen. Root cause: `detectCrisisSignalLLM`'s
  `max_tokens: 20` (`backend/crisis.js`) was too small for this model's
  `reasoning_effort: "low"` trace to ever reach the JSON output, so
  every real call hit HTTP 400 (empty `failed_generation`) and fell
  through the existing fail-open path to `risk: "none"` — the exact
  same root cause as the icebreaker bug above, just never applied to
  this file. Confirmed directly against Groq: at 20 tokens, 9/9 test
  phrases (including genuine crisis language) 400'd; at 150, 9/9
  classified correctly, with no regressions on ordinary
  sadness/venting. Fixed by bumping to `max_tokens: 150`. Also hardened
  tier 1 with two more idioms ("i'm done", "nothing matters") as
  defense-in-depth so this can't fully depend on the LLM tier again —
  deliberately left out "what's the point" (too common in mundane
  grumbling like "what's the point of this meeting"; left to tier 2's
  context-awareness, verified it handles that correctly). **Open gap,
  not code:** `COUNSELOR_URL` still isn't set, so even a correctly
  detected crisis currently shows the support screen with no actual
  link out.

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
