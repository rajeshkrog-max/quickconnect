import { pool } from "./db.js";
import { hashMessage } from "./moderation.js";

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

// Tier 1 — instant, zero dependency, cannot go down. This is the actual
// safety net, not the LLM tier below. False negatives here are the real
// risk; false positives just show a supportive message, which is cheap.
// Starter list only — review/expand with the product owner before relying
// on this in production, this is not a finished clinical wordlist.
const CRISIS_PATTERNS = [
  /\b(kill myself|end my life|end it all|want to die|better off dead)\b/i,
  /\bsuicid(e|al)\b/i,
  /\b(self.?harm|cutting myself|hurt myself)\b/i,
  /\bno reason to (live|go on)\b/i,
  /\bcan'?t (go on|do this anymore|take (it|this) anymore|handle (it|this) anymore)\b/i,
  // Added 2026-08-23 after the tier-2 LLM was found silently failing open
  // (see max_tokens comment below) - these idioms are common enough real
  // crisis phrasing that they shouldn't depend on the LLM tier at all.
  // ("what's the point" deliberately left out - too common in mundane
  // grumbling, e.g. "what's the point of this meeting" - the now-fixed
  // tier 2 LLM correctly distinguishes that from real hopelessness using
  // context a regex can't see.)
  /\bi'?m done\b|\bi am done\b/i,
  /\bnothing matters (anymore)?\b/i,
];

export function hardCrisisCheck(text) {
  return CRISIS_PATTERNS.some((pattern) => pattern.test(text));
}

// Tier 2 — nuanced, async, Groq-backed. Only reached if tier 1 didn't
// already catch it. Fails to "none" on any error/timeout — acceptable
// here because tier 1 already ran unconditionally first, so an LLM
// outage degrades detection to "obvious phrasing only," never to
// "nothing at all." This prompt only judges crisis risk — explicit/
// predatory content judgment deliberately lives in one place only,
// groq.js's classifyThought (flagged field), so the live typing hint and
// the actual submit-time gate can never disagree the way two separate
// prompts could (and did — see server.js's submit route for how it's
// re-run server-side as the single source of truth).
export async function detectCrisisSignalLLM(text) {
  if (!GROQ_API_KEY) return { risk: "none" };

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
        temperature: 0,
        // Was 20 - starved this model's reasoning_effort:"low" trace of
        // room to ever reach the actual JSON output, so every real call
        // hit HTTP 400 (empty failed_generation) and fell through to
        // risk:"none" below - the crisis detector was silently a no-op in
        // production. Confirmed via direct Groq calls: at 20 tokens, 9/9
        // test phrases (including genuine crisis language) 400'd; at 150,
        // 9/9 classified correctly. Same root cause already fixed once in
        // groq.js's icebreaker call - this file just never got the memo.
        max_tokens: 150,
        reasoning_effort: "low",
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "crisis_check",
            strict: true,
            schema: {
              type: "object",
              properties: { risk: { type: "string", enum: ["none", "distress"] } },
              required: ["risk"],
              additionalProperties: false,
            },
          },
        },
        messages: [
          {
            role: "system",
            content:
              'You detect whether a short first-person thought from an anonymous matching app expresses active self-harm or suicide risk, or severe hopelessness/depression (not just sadness, boredom, or a bad day). Return risk:"distress" ONLY for genuine self-harm/suicide ideation or crisis-level hopelessness. Ordinary sadness, breakup pain, stress, or venting is risk:"none".',
          },
          { role: "user", content: text },
        ],
      }),
    });
    clearTimeout(timeout);

    if (!res.ok) return { risk: "none" };

    const data = await res.json();
    const parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}");
    return { risk: parsed.risk === "distress" ? "distress" : "none" };
  } catch (err) {
    console.log("[CRISIS LLM] EXCEPTION:", err.message);
    return { risk: "none" };
  }
}

export async function checkCrisis(text) {
  if (hardCrisisCheck(text)) return { crisis: true, source: "pattern" };
  const llm = await detectCrisisSignalLLM(text);
  return { crisis: llm.risk === "distress", source: "llm" };
}

// Observability only — a support signal, never a punitive one. This must
// never write to is_banned/ban_reason; that's a hard rule, not an
// oversight to "fix" later. Never stores raw text, only a hash, same
// convention as moderation_flags.
export async function logCrisisEvent(userId, text, source) {
  await pool.query(
    `INSERT INTO crisis_flags (user_id, detection_source, text_hash) VALUES ($1, $2, $3)`,
    [userId, source, hashMessage(text)],
  );
}
