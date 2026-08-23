import { pool } from "./db.js";
import { generateIcebreaker } from "./groq.js";
import { extractKeywords } from "./keywords.js";

const THRESHOLD = Number(process.env.MATCH_THRESHOLD || 0.7);

// Simple V0 topic score: keyword overlap (Jaccard similarity).
// This gets replaced by embedding cosine similarity in V1 — the interface
// (a function that returns 0..1) stays the same so the rest of the
// pipeline doesn't need to change when you upgrade.
function topicScore(keywordsA, keywordsB) {
  const setA = new Set(keywordsA);
  const setB = new Set(keywordsB);
  const intersection = [...setA].filter((w) => setB.has(w)).length;
  const union = new Set([...setA, ...setB]).size;

  if (union === 0) return 0;

  // Soft scoring for short thoughts (common in Gen-Z)
  // Previously: intersection < 2 → hard 0. That killed matching.
  if (intersection === 0) return 0;
  if (intersection === 1) {
    // Single strong shared keyword still gets partial credit
    return Math.min(0.45, 1 / union);
  }

  return intersection / union;
}

const EMOTION_MATRIX = {
  curiosity: { curiosity: 1, craving: 0.3, nostalgia: 0.4, boredom: 0.4, excitement: 0.4, anxiety: 0.2, sadness: 0.2, energetic: 0.3 },
  craving: { craving: 1, curiosity: 0.3, nostalgia: 0.2, boredom: 0.2, excitement: 0.3, anxiety: 0.2, sadness: 0.2, energetic: 0.3 },
  nostalgia: { nostalgia: 1, curiosity: 0.4, craving: 0.2, boredom: 0.3, excitement: 0.2, anxiety: 0.2, sadness: 0.5, energetic: 0.2 },
  boredom: { boredom: 1, curiosity: 0.4, craving: 0.2, nostalgia: 0.3, excitement: 0.2, anxiety: 0.3, sadness: 0.3, energetic: 0.2 },
  excitement: { excitement: 1, energetic: 0.5, curiosity: 0.4, craving: 0.3, nostalgia: 0.2, boredom: 0.2, anxiety: 0.2, sadness: 0.1 },
  anxiety: { anxiety: 1, sadness: 0.4, boredom: 0.3, curiosity: 0.2, craving: 0.2, nostalgia: 0.2, excitement: 0.2, energetic: 0.2 },
  sadness: { sadness: 1, anxiety: 0.4, nostalgia: 0.5, boredom: 0.3, curiosity: 0.2, craving: 0.2, excitement: 0.1, energetic: 0.1 },
  energetic: { energetic: 1, excitement: 0.5, curiosity: 0.3, craving: 0.3, nostalgia: 0.2, boredom: 0.2, anxiety: 0.2, sadness: 0.1 },
};

function emotionScore(a, b) { return EMOTION_MATRIX[a]?.[b] ?? 0.2; }

// Gates the topic score when two thoughts are about incompatible kinds of
// things despite overlapping keywords — e.g. "I love Ana de Armas" (person)
// vs "I love Ana de Armas' performance" (work) share "ana"/"armas" but
// mean very different things. "other"/missing is the neutral default and
// never gates — targetType is a lower-confidence LLM field than
// emotion/intent, so only the concrete person/work collision is hard-gated.
const CONCRETE_TARGET_TYPES = new Set(["person", "work"]);
function targetTypeCompatible(a, b) {
  if (!a || !b || a === "other" || b === "other") return true;
  if (a === b) return true;
  return !(CONCRETE_TARGET_TYPES.has(a) && CONCRETE_TARGET_TYPES.has(b));
}

function score(candidate, incoming) {
  const rawTopic = topicScore(candidate.keywords, incoming.keywords);
  const gated = targetTypeCompatible(candidate.target_type, incoming.target_type);
  const t = gated ? rawTopic : 0;
  const e = emotionScore(candidate.emotion, incoming.emotion);
  const i = candidate.intent_type === incoming.intent_type ? 1 : 0;

  // Slightly higher weight on topic for short real-time thoughts
  return {
    total: 0.55 * t + 0.25 * e + 0.20 * i,
    topic: t,
    emotion: e,
    intent: i,
  };
}

const VALID_TARGET_TYPES = new Set(["person", "work", "topic", "self", "other"]);

export async function submitThought(userId, rawText, emotion, intentType, topicKeywords, targetType) {
  const keywords = Array.isArray(topicKeywords) && topicKeywords.length > 0 ? topicKeywords : extractKeywords(rawText);
  const safeTargetType = VALID_TARGET_TYPES.has(targetType) ? targetType : "other";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // A user must never have more than one live row — otherwise a stale
    // row from an earlier submission (page refresh, back button, a
    // second submit without going through the proper cancel flow) can
    // still be sitting there and get matched by someone else instead of
    // this, the actually-current, thought. This is the fix for exactly
    // that: whatever this user was previously waiting on is superseded
    // the moment they submit again, full stop.
    await client.query(`DELETE FROM waiting_pool WHERE user_id = $1 AND matched = false`, [userId]);
    const { rows: candidates } = await client.query(
      `SELECT wp.*, u.username AS candidate_username FROM waiting_pool wp JOIN users u ON u.id = wp.user_id
       WHERE wp.matched = false AND wp.user_id != $1
         AND u.is_banned = false
         AND NOT EXISTS (
         SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = wp.user_id) OR (blocker_id = wp.user_id AND blocked_id = $1)
       ) ORDER BY wp.created_at ASC FOR UPDATE SKIP LOCKED`, [userId]);
    let best = null;
    for (const c of candidates) { const s = score(c, { keywords, emotion, intent_type: intentType, target_type: safeTargetType }); if (!best || s.total > best.score.total) best = { candidate: c, score: s }; }
    if (best && best.score.total >= THRESHOLD) {
      await client.query(`UPDATE waiting_pool SET matched = true WHERE id = $1`, [best.candidate.id]);
      const icebreaker = await generateIcebreaker(rawText, best.candidate.raw_text);
      const { rows: sessionRows } = await client.query(`INSERT INTO sessions (user_a_id, user_b_id, match_type, match_score, icebreaker) VALUES ($1, $2, 'tight', $3, $4) RETURNING *`, [userId, best.candidate.user_id, best.score.total, icebreaker]);
      await client.query("COMMIT");
      return { matched: true, session: sessionRows[0], partnerId: best.candidate.user_id, partnerUsername: best.candidate.candidate_username, partnerText: best.candidate.raw_text };
    }
    await client.query(`INSERT INTO waiting_pool (user_id, raw_text, keywords, emotion, intent_type, target_type) VALUES ($1, $2, $3, $4, $5, $6)`, [userId, rawText, keywords, emotion, intentType, safeTargetType]);
    await client.query("COMMIT");
    return { matched: false };
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
}

// Fallback bar for the sweep below — deliberately lower than the tight-match
// THRESHOLD and topic-only, not blended with emotion/intent. Real case that
// forced this: two people both mentioning "pizza" and "chandrapur" scored
// craving vs curiosity (0.3 in EMOTION_MATRIX) and were never even compared
// on topic, because the old fallback bucketed strictly by exact emotion
// label. After this long a wait, sharing a real concrete subject is a
// stronger, more human reason to connect two strangers than matching mood
// labels exactly — see docs/MATCHING_ENGINE.md.
const FALLBACK_TOPIC_THRESHOLD = 0.3;

export async function sweepFallback(windowSeconds) {
  const client = await pool.connect();
  try {
    await client.query(`DELETE FROM waiting_pool WHERE matched = false AND created_at < now() - interval '2 minutes'`);
    await client.query(`UPDATE sessions SET ended_at = now(), end_reason = 'timeout' WHERE ended_at IS NULL AND started_at < now() - interval '20 minutes'`);
    await client.query("BEGIN");
    const { rows: expired } = await client.query(`SELECT wp.*, u.username FROM waiting_pool wp JOIN users u ON u.id = wp.user_id WHERE wp.matched = false AND u.is_banned = false AND wp.created_at < now() - ($1 || ' seconds')::interval FOR UPDATE SKIP LOCKED`, [windowSeconds]);

    // Greedy max-topic pairing: repeatedly pair whichever two remaining
    // people currently share the most concrete overlap, until no pair left
    // clears the bar. O(n^2) per round — trivial at trial-scale pool sizes.
    const remaining = [...expired];
    const results = [];
    while (remaining.length >= 2) {
      let best = null;
      for (let i = 0; i < remaining.length; i++) {
        for (let j = i + 1; j < remaining.length; j++) {
          const t = topicScore(remaining[i].keywords, remaining[j].keywords);
          if (!best || t > best.score) best = { i, j, score: t };
        }
      }
      if (!best || best.score < FALLBACK_TOPIC_THRESHOLD) break;
      const a = remaining[best.i];
      const b = remaining[best.j];
      remaining.splice(best.j, 1);
      remaining.splice(best.i, 1);
      await client.query(`UPDATE waiting_pool SET matched = true WHERE id IN ($1, $2)`, [a.id, b.id]);
      const icebreaker = await generateIcebreaker(a.raw_text, b.raw_text);
      const { rows } = await client.query(`INSERT INTO sessions (user_a_id, user_b_id, match_type, icebreaker) VALUES ($1, $2, 'cluster', $3) RETURNING *`, [a.user_id, b.user_id, icebreaker]);
      results.push({ session: rows[0], userA: a.user_id, userB: b.user_id, userAUsername: a.username, userBUsername: b.username, userAText: a.raw_text, userBText: b.raw_text });
    }
    await client.query("COMMIT"); return results;
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
}

export async function getClusterCounts() {
  const { rows: counts } = await pool.query(`SELECT emotion, COUNT(*) as count FROM waiting_pool WHERE matched = false GROUP BY emotion`);
  const { rows: wordRows } = await pool.query(`SELECT emotion, keyword, COUNT(*) as freq FROM (SELECT emotion, unnest(keywords) as keyword FROM waiting_pool WHERE matched = false) t GROUP BY emotion, keyword ORDER BY emotion, freq DESC`);
  const topWordsByEmotion = {};
  for (const row of wordRows) { (topWordsByEmotion[row.emotion] ||= []); if (topWordsByEmotion[row.emotion].length < 3) topWordsByEmotion[row.emotion].push(row.keyword); }
  return counts.filter((c) => Number(c.count) >= 2).map((c) => ({ emotion: c.emotion, count: Number(c.count), topWords: topWordsByEmotion[c.emotion] || [] }));
}

// Ambient "proof of life" signal for the no-match screen's echoes and the
// input screen's live pill — same privacy shape as getClusterCounts
// (aggregate emotion + top keywords + count, never raw text), just widened
// from "currently waiting right now" to a rolling window so it still says
// something true even when the live waiting pool is empty.
export async function getActivityPulse() {
  const { rows: counts } = await pool.query(
    `SELECT emotion, COUNT(*) as count FROM waiting_pool
     WHERE created_at > now() - interval '6 hours' GROUP BY emotion ORDER BY count DESC LIMIT 5`,
  );
  const { rows: wordRows } = await pool.query(
    `SELECT emotion, keyword, COUNT(*) as freq FROM (
       SELECT emotion, unnest(keywords) as keyword FROM waiting_pool
       WHERE created_at > now() - interval '6 hours'
     ) t GROUP BY emotion, keyword ORDER BY emotion, freq DESC`,
  );
  const topWordsByEmotion = {};
  for (const row of wordRows) {
    (topWordsByEmotion[row.emotion] ||= []);
    if (topWordsByEmotion[row.emotion].length < 3) topWordsByEmotion[row.emotion].push(row.keyword);
  }
  const echoes = counts.map((c) => ({
    emotion: c.emotion,
    count: Number(c.count),
    topWords: topWordsByEmotion[c.emotion] || [],
  }));

  const { rows: hourRows } = await pool.query(
    `SELECT COUNT(*) as count FROM waiting_pool WHERE created_at > now() - interval '1 hour'`,
  );
  const { rows: onlineRows } = await pool.query(
    `SELECT COUNT(*) as count FROM users WHERE is_online = true AND deleted_at IS NULL`,
  );
  const { rows: matchRows } = await pool.query(
    `SELECT COUNT(*) as count FROM sessions WHERE started_at > now() - interval '1 hour'`,
  );

  return {
    echoes,
    thoughtsLastHour: Number(hourRows[0].count),
    onlineNow: Number(onlineRows[0].count),
    matchesLastHour: Number(matchRows[0].count),
  };
}

export async function claimCluster(userId, targetEmotion) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: selfRows } = await client.query(`SELECT wp.*, u.username FROM waiting_pool wp JOIN users u ON u.id = wp.user_id WHERE wp.user_id = $1 AND wp.matched = false FOR UPDATE`, [userId]);
    if (selfRows.length === 0) { await client.query("ROLLBACK"); return { matched: false, reason: "expired" }; }
    const self = selfRows[0];
    const { rows: candidates } = await client.query(`SELECT wp.*, u.username AS candidate_username FROM waiting_pool wp JOIN users u ON u.id = wp.user_id WHERE wp.matched = false AND wp.user_id != $1 AND wp.emotion = $2 AND u.is_banned = false AND NOT EXISTS (SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = wp.user_id) OR (blocker_id = wp.user_id AND blocked_id = $1)) ORDER BY wp.created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`, [userId, targetEmotion]);
    if (candidates.length === 0) { await client.query("ROLLBACK"); return { matched: false, reason: "none_available" }; }
    const partner = candidates[0];
    await client.query(`UPDATE waiting_pool SET matched = true WHERE id IN ($1, $2)`, [self.id, partner.id]);
    const icebreaker = await generateIcebreaker(self.raw_text, partner.raw_text);
    const { rows: sessionRows } = await client.query(`INSERT INTO sessions (user_a_id, user_b_id, match_type, icebreaker) VALUES ($1, $2, 'cluster', $3) RETURNING *`, [userId, partner.user_id, icebreaker]);
    await client.query("COMMIT");
    return { matched: true, session: sessionRows[0], partnerId: partner.user_id, partnerUsername: partner.candidate_username, partnerText: partner.raw_text, selfText: self.raw_text, selfUsername: self.username };
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
}
