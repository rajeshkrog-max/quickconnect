# Matching engine reference

How `backend/matching.js` actually decides who gets paired with whom.
Reference-style, not a tutorial — read the function bodies alongside this.

## The race condition it avoids

Two people can submit a thought within milliseconds of each other. Without
care, both could see the same candidate in the waiting pool and both try to
claim it, double-matching one person. `submitThought()` avoids this with a
single Postgres transaction per submission:

```
BEGIN
SELECT ... FROM waiting_pool ... FOR UPDATE SKIP LOCKED
-- score candidates, pick best
UPDATE waiting_pool SET matched = true WHERE id = best.id   -- only if matched
INSERT INTO sessions (...)                                   -- only if matched
COMMIT
```

`FOR UPDATE SKIP LOCKED` locks every candidate row it reads for the duration
of the transaction, and any concurrent submission's own `SELECT ... FOR
UPDATE SKIP LOCKED` simply skips rows already locked by another in-flight
transaction instead of blocking on them. So two simultaneous submissions
never see (and therefore never both claim) the same candidate — worst case,
one of them just doesn't find a match this pass and falls through to
`sweepFallback` a few seconds later. The same pattern is reused in
`sweepFallback()` and `claimCluster()`.

## Scoring formula

```
score.total = 0.55 * topic + 0.25 * emotion + 0.20 * intent
```

- **topic** — Jaccard-style keyword overlap (`topicScore()`), with soft
  partial credit for a single shared keyword. This is the highest-weighted
  term and, since keywords are just words, the one most prone to false
  positives from meaning-blind overlap (see the `targetType` gate below).
  Comment in the code flags this as V0 — planned to become embedding
  cosine similarity in V1 (interface stays `(a, b) => 0..1`, so nothing
  downstream needs to change when that lands).
- **emotion** — looked up from a hand-authored 8x8 `EMOTION_MATRIX`
  (e.g. `nostalgia`↔`sadness` = 0.5, most cross-pairs default lower).
  Unlisted pairs fall back to 0.2.
- **intent** — binary exact match (`want`/`reflection`/`question`/
  `opinion`/`plan`).

A candidate becomes a "tight" real-time match when `score.total >=
MATCH_THRESHOLD` (env var, default `0.7`). Otherwise the thought sits in
`waiting_pool` until either another submission scores high enough against
it, or `sweepFallback()` (every 5s, see `server.js`'s `setInterval`) expires
it past `MATCHING_WINDOW_SECONDS` and buckets it with others sharing the
exact same `emotion` label as a lower-bar fallback pairing.

## The `targetType` gate

`classifyThought` (`backend/groq.js`) also returns a `targetType` —
`person | work | topic | self | other` — describing *what kind of thing*
the feeling is about, not just what the feeling is. This exists because
keyword overlap alone can't tell "I love Ana de Armas" (a person) from "I
love Ana de Armas' performance" (a work): both share the keywords "ana"/
"armas" despite meaning very differently.

`targetTypeCompatible(a, b)` in `matching.js` zeroes the **topic** score
component (not the total, not an additive penalty) when both sides are
`person`/`work` but don't match — the two mutually-exclusive "concrete"
categories. `topic`, `self`, and `other` never gate anything; `targetType`
is a lower-confidence LLM field than `emotion`/`intent`, so only the
reported collision is hard-gated, not every possible mismatch. Zeroing the
0.55-weighted topic term caps a gated pair at 0.45 total — below the
default 0.7 threshold — so it can't sneak through on a hot emotion/intent
match alone.

## Crisis short-circuit

Before any of the above runs, `/api/submit` (`server.js`) calls
`checkCrisis()` (`backend/crisis.js`) on the raw text. A flagged thought
returns `{status: "support_redirect"}` immediately and is never inserted
into `waiting_pool` — so `submitThought`, `sweepFallback`,
`getClusterCounts`, and `claimCluster` never see it; there's nothing extra
to gate in any of those four functions. See `docs/SECURITY.md`'s "Crisis /
distress handling" section for the fail-safe rules around this.
