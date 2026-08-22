import { pool } from "./db.js";

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

// Tier 1 — instant, no API call. Also reused (via the export below) as
// the fast-path check on the initial thought submission itself, not just
// chat messages — a thought like "i love girls boobs" was reaching the
// matching pool completely unmoderated before, since content moderation
// previously only ran after two people were already matched. Starter
// list only, not exhaustive — expand with product review as real
// patterns of abuse show up; false negatives here are the real risk.
const HARD_BLOCK_PATTERNS = [
  /\b(sex|nude|nudes)\s*(pic|pics|photo|video|call)?\b/i,
  /\b\d{10}\b/, // raw 10-digit phone numbers — push contact-sharing to explicit user choice, not accidental leaks
  /\b(boobs?|tits?|dick|penis|vagina|pussy|blowjob|handjob|hookup|onlyfans)\b/i,
  /\bass\b/i, // word-boundary so this doesn't false-positive on "assignment"/"class"/etc.
];

export function hardBlockCheck(text) {
  for (const pattern of HARD_BLOCK_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

export function hashMessage(text) {
  // Lightweight hash, not cryptographic — just enough to spot exact or
  // near-identical repeated text without storing raw content long-term.
  let hash = 0;
  const normalized = text.toLowerCase().trim();
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash << 5) - hash + normalized.charCodeAt(i);
    hash |= 0;
  }
  return String(hash);
}

/**
 * Tier 2 — nuanced classification, runs async, never blocks message
 * delivery. Returns 'clean', 'flag', or 'severe'.
 */
export async function classifyMessage(text) {
  if (!GROQ_API_KEY) return { level: "clean" };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);

    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_API_KEY}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        reasoning_effort: "low",
        max_tokens: 50,
        messages: [
          {
            role: "system",
            content:
              'Classify this chat message from a stranger-matching app used by Indian college students. Respond with ONLY one word:\n- "clean" — normal conversation, casual compliments, mild flirting, slang, Hinglish, or anything not harmful\n- "flag" — pushy for phone/Instagram/WhatsApp, advertising, repeated contact-seeking, mildly inappropriate or crude but not predatory\n- "severe" — ONLY for clearly sexual solicitation, explicit sexual content, threats of violence, predation, or anything that targets a minor\nA single word like "sexy", "cute", "hot", or mild flirting is NEVER severe. Only escalate to severe when the message is clearly predatory or explicit. No explanation, just the single word.',
          },
          { role: "user", content: text },
        ],
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();
    const raw = data.choices?.[0]?.message?.content?.trim().toLowerCase();
    if (raw?.includes("severe")) return { level: "severe" };
    if (raw?.includes("flag")) return { level: "flag" };
    return { level: "clean" };
  } catch (err) {
    console.error("Moderation classification failed:", err.message);
    return { level: "clean" }; // fail open — never let a moderation outage block chat entirely
  }
}

/**
 * Logs a flag and checks for pattern escalation: repeated flags from
 * the same user, or the same near-identical message sent across
 * multiple different sessions (the promo/spam fingerprint).
 */
export async function logFlagAndCheckEscalation(
  userId,
  sessionId,
  text,
  severity,
) {
  const hash = hashMessage(text);

  await pool.query(
    `INSERT INTO moderation_flags (session_id, message_hash, flag_type, severity)
     VALUES ($1, $2, 'ai_classified', $3)`,
    [sessionId, hash, severity],
  );

  const { rows: recentFlags } = await pool.query(
    `SELECT mf.* FROM moderation_flags mf
     JOIN sessions s ON s.id = mf.session_id
     WHERE (s.user_a_id = $1 OR s.user_b_id = $1)
       AND mf.created_at > now() - interval '24 hours'`,
    [userId],
  );

  const { rows: duplicateAcrossSessions } = await pool.query(
    `SELECT COUNT(DISTINCT session_id) as cnt FROM moderation_flags
     WHERE message_hash = $1 AND created_at > now() - interval '24 hours'`,
    [hash],
  );

  const shouldEscalate =
    recentFlags.length >= 3 ||
    Number(duplicateAcrossSessions[0]?.cnt || 0) >= 3;

  if (shouldEscalate) {
    await pool.query(
      `UPDATE users SET is_banned = true, ban_reason = 'auto-suspended: repeated flagged pattern' WHERE id = $1`,
      [userId],
    );
    await pool.query(
      `DELETE FROM waiting_pool WHERE user_id = $1 AND matched = false`,
      [userId],
    );
  }

  return shouldEscalate;
}
