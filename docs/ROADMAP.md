# Roadmap

Single source of truth for what's built, what's next, and why — so
priorities don't need re-explaining from scratch next session. Update this
file whenever scope changes; don't let it drift the way `README.md` did
before 2026-08-22.

## Now (in progress / just landed)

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

## Why this order

Crisis routing and the target-type fix were pulled ahead of coins/AI-hints
because they were live correctness/safety gaps in already-shipped matching
logic (two distressed users could get paired; unrelated thoughts could
false-positive match), not missing features. Coins and the AI hint layer
are real product surface but net-new — no existing behavior is wrong
without them, so they're sequenced after the safety gaps are closed.
