import { pool } from "./db.js";
import { generateIcebreaker } from "./groq.js";

const THRESHOLD = Number(process.env.MATCH_THRESHOLD || 0.7);

const STOPWORDS = new Set([
  "i",
  "am",
  "is",
  "are",
  "a",
  "an",
  "the",
  "to",
  "for",
  "about",
  "or",
  "someone",
  "something",
  "want",
  "talk",
  "looking",
]);

export function extractKeywords(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w && !STOPWORDS.has(w));
}

// Simple V0 topic score: keyword overlap (Jaccard similarity).
// This gets replaced by embedding cosine similarity in V1 — the interface
// (a function that returns 0..1) stays the same so the rest of the
// pipeline doesn't need to change when you upgrade.
function topicScore(keywordsA, keywordsB) {
  const setA = new Set(keywordsA);
  const setB = new Set(keywordsB);
  const intersection = [...setA].filter((w) => setB.has(w)).length;
  if (intersection < 2) return 0;
  const union = new Set([...setA, ...setB]).size;
  return intersection / union;
}

const EMOTION_MATRIX = {
  curiosity: { curiosity: 1, craving: 0.3, nostalgia: 0.4, boredom: 0.4 },
  craving: { craving: 1, curiosity: 0.3, nostalgia: 0.2, boredom: 0.2 },
  nostalgia: { nostalgia: 1, curiosity: 0.4, craving: 0.2, boredom: 0.3 },
  boredom: { boredom: 1, curiosity: 0.4, craving: 0.2, nostalgia: 0.3 },
};

function emotionScore(a, b) {
  return EMOTION_MATRIX[a]?.[b] ?? 0.2;
}

function score(candidate, incoming) {
  const t = topicScore(candidate.keywords, incoming.keywords);
  const e = emotionScore(candidate.emotion, incoming.emotion);
  const i = candidate.intent_type === incoming.intent_type ? 1 : 0;
  return {
    total: 0.5 * t + 0.3 * e + 0.2 * i,
    topic: t,
    emotion: e,
    intent: i,
  };
}

/**
 * Core matching function. Called every time a user submits a thought.
 *
 * Uses `FOR UPDATE SKIP LOCKED` so two simultaneous submissions can never
 * both claim the same waiting candidate — this is the fix for the race
 * condition we tested earlier. Whoever's transaction commits first wins;
 * the other simply finds the row already gone and proceeds to wait.
 */
export async function submitThought(userId, rawText, emotion, intentType) {
  const keywords = extractKeywords(rawText);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Excludes anyone in either block direction — if A blocked B, or B
    // blocked A, they must never be matched again, regardless of who
    // initiated the block.
    const { rows: candidates } = await client.query(
      `SELECT wp.* FROM waiting_pool wp
       WHERE wp.matched = false AND wp.user_id != $1
       AND NOT EXISTS (
         SELECT 1 FROM blocks
         WHERE (blocker_id = $1 AND blocked_id = wp.user_id)
            OR (blocker_id = wp.user_id AND blocked_id = $1)
       )
       ORDER BY wp.created_at ASC
       FOR UPDATE SKIP LOCKED`,
      [userId],
    );

    let best = null;
    for (const c of candidates) {
      const s = score(c, { keywords, emotion, intent_type: intentType });
      if (!best || s.total > best.score.total)
        best = { candidate: c, score: s };
    }

    if (best && best.score.total >= THRESHOLD) {
      await client.query(
        `UPDATE waiting_pool SET matched = true WHERE id = $1`,
        [best.candidate.id],
      );

      const icebreaker = await generateIcebreaker(
        rawText,
        best.candidate.raw_text,
      );

      const { rows: sessionRows } = await client.query(
        `INSERT INTO sessions (user_a_id, user_b_id, match_type, match_score, icebreaker)
         VALUES ($1, $2, 'tight', $3, $4)
         RETURNING *`,
        [userId, best.candidate.user_id, best.score.total, icebreaker],
      );

      await client.query("COMMIT");
      return {
        matched: true,
        session: sessionRows[0],
        partnerId: best.candidate.user_id,
      };
    }

    // No match — join the pool ourselves for the next arrival to find.
    await client.query(
      `INSERT INTO waiting_pool (user_id, raw_text, keywords, emotion, intent_type)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, rawText, keywords, emotion, intentType],
    );
    await client.query("COMMIT");
    return { matched: false };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Sweep for fallback: anyone unmatched past the matching window gets
 * cluster-paired by emotion. Run this on an interval (see server.js).
 */
export async function sweepFallback(windowSeconds) {
  const client = await pool.connect();
  try {
    // Purge anything abandoned way past the matching window (browser
    // closed mid-wait, crashed tab, etc.) so it can never ghost-match
    // a real user much later.
    await client.query(
      `DELETE FROM waiting_pool WHERE matched = false AND created_at < now() - interval '2 minutes'`,
    );

    // Auto-close any session whose timer has expired but was never
    // explicitly ended (e.g. tab closed, app backgrounded) — prevents
    // stale sessions from being handed back out by /api/current-session.
    await client.query(
      `UPDATE sessions SET ended_at = now(), end_reason = 'timeout'
       WHERE ended_at IS NULL AND started_at < now() - interval '20 minutes'`,
    );

    await client.query("BEGIN");
    const { rows: expired } = await client.query(
      `SELECT * FROM waiting_pool
       WHERE matched = false AND created_at < now() - ($1 || ' seconds')::interval
       FOR UPDATE SKIP LOCKED`,
      [windowSeconds],
    );

    const byEmotion = {};
    for (const row of expired) {
      byEmotion[row.emotion] = byEmotion[row.emotion] || [];
      byEmotion[row.emotion].push(row);
    }

    const results = [];
    for (const emotion in byEmotion) {
      const group = byEmotion[emotion];
      while (group.length >= 2) {
        const a = group.pop();
        const b = group.pop();
        await client.query(
          `UPDATE waiting_pool SET matched = true WHERE id IN ($1, $2)`,
          [a.id, b.id],
        );
        const icebreaker = await generateIcebreaker(a.raw_text, b.raw_text);
        const { rows } = await client.query(
          `INSERT INTO sessions (user_a_id, user_b_id, match_type, icebreaker)
           VALUES ($1, $2, 'cluster', $3) RETURNING *`,
          [a.user_id, b.user_id, icebreaker],
        );
        results.push({ session: rows[0], userA: a.user_id, userB: b.user_id });
      }
    }

    await client.query("COMMIT");
    return results;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Live counts per emotion cluster, with top shared keywords —
 * aggregated only, never individual raw messages. Clusters with
 * fewer than 2 people waiting are hidden entirely, since a chip
 * with only 1 person isn't a real "vibe check," it's just guessing.
 */
export async function getClusterCounts() {
  const { rows: counts } = await pool.query(
    `SELECT emotion, COUNT(*) as count FROM waiting_pool WHERE matched = false GROUP BY emotion`
  );

  const { rows: wordRows } = await pool.query(
    `SELECT emotion, keyword, COUNT(*) as freq FROM (
       SELECT emotion, unnest(keywords) as keyword FROM waiting_pool WHERE matched = false
     ) t GROUP BY emotion, keyword ORDER BY emotion, freq DESC`
  );

  const topWordsByEmotion = {};
  for (const row of wordRows) {
    topWordsByEmotion[row.emotion] = topWordsByEmotion[row.emotion] || [];
    if (topWordsByEmotion[row.emotion].length < 3) {
      topWordsByEmotion[row.emotion].push(row.keyword);
    }
  }

  return counts
    .filter((c) => Number(c.count) >= 2)
    .map((c) => ({
      emotion: c.emotion,
      count: Number(c.count),
      topWords: topWordsByEmotion[c.emotion] || [],
    }));
}

/**
 * Atomic cluster claim — same FOR UPDATE SKIP LOCKED safety pattern
 * as the main matching engine. Picks the longest-waiting person in
 * the chosen cluster, never a specific individual the tapper chose.
 */
export async function claimCluster(userId, targetEmotion) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: selfRows } = await client.query(
      `SELECT * FROM waiting_pool WHERE user_id = $1 AND matched = false FOR UPDATE`,
      [userId]
    );
    if (selfRows.length === 0) {
      await client.query("ROLLBACK");
      return { matched: false, reason: "expired" };
    }
    const self = selfRows[0];

    const { rows: candidates } = await client.query(
      `SELECT * FROM waiting_pool
       WHERE matched = false AND user_id != $1 AND emotion = $2
       AND NOT EXISTS (
         SELECT 1 FROM blocks
         WHERE (blocker_id = $1 AND blocked_id = waiting_pool.user_id)
            OR (blocker_id = waiting_pool.user_id AND blocked_id = $1)
       )
       ORDER BY created_at ASC
       FOR UPDATE SKIP LOCKED LIMIT 1`,
      [userId, targetEmotion]
    );

    if (candidates.length === 0) {
      await client.query("ROLLBACK");
      return { matched: false, reason: "none_available" };
    }

    const partner = candidates[0];
    await client.query(`UPDATE waiting_pool SET matched = true WHERE id IN ($1, $2)`, [
      self.id,
      partner.id,
    ]);

    const icebreaker = await generateIcebreaker(self.raw_text, partner.raw_text);
    const { rows: sessionRows } = await client.query(
      `INSERT INTO sessions (user_a_id, user_b_id, match_type, icebreaker)
       VALUES ($1, $2, 'cluster', $3) RETURNING *`,
      [userId, partner.user_id, icebreaker]
    );

    await client.query("COMMIT");
    return { matched: true, session: sessionRows[0], partnerId: partner.user_id };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
