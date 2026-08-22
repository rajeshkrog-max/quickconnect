import { pool } from "./db.js";
import { hashMessage, hardBlockCheck } from "./moderation.js";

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
  /\bcan'?t (go on|do this anymore)\b/i,
];

export function hardCrisisCheck(text) {
  return CRISIS_PATTERNS.some((pattern) => pattern.test(text));
}

// Tier 2 — nuanced, async, single combined Groq call for both signals
// (crisis risk and explicit/predatory content) so a submission only ever
// costs one Groq round-trip, not two. Only reached if neither tier-1
// check (hardCrisisCheck above, hardBlockCheck from moderation.js)
// already caught it. Fails to "none"/"clean" on any error/timeout —
// acceptable because both tier-1 checks already ran unconditionally
// first, so an LLM outage degrades detection to "obvious cases only,"
// never to "nothing at all."
export async function detectSubmissionSafetyLLM(text) {
  if (!GROQ_API_KEY) return { risk: "none", content: "clean" };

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
        max_tokens: 20,
        reasoning_effort: "low",
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "submission_safety_check",
            strict: true,
            schema: {
              type: "object",
              properties: {
                risk: { type: "string", enum: ["none", "distress"] },
                content: { type: "string", enum: ["clean", "explicit"] },
              },
              required: ["risk", "content"],
              additionalProperties: false,
            },
          },
        },
        messages: [
          {
            role: "system",
            content:
              'You screen a short first-person "thought" submitted to an anonymous matching app, before it is shown to anyone. Judge two independent things:\n- risk: "distress" ONLY for genuine self-harm/suicide ideation or crisis-level hopelessness (not just sadness, boredom, or a bad day) — otherwise "none".\n- content: "explicit" if the thought is sexual/vulgar, objectifies a person (e.g. focuses on someone\'s body sexually), or is clearly trying to solicit inappropriate contact rather than express a genuine feeling or interest — otherwise "clean". A normal romantic or affectionate statement about a person (e.g. "I love my girlfriend", "I miss him") is "clean", not "explicit" — only flag actual sexual/vulgar content.',
          },
          { role: "user", content: text },
        ],
      }),
    });
    clearTimeout(timeout);

    if (!res.ok) return { risk: "none", content: "clean" };

    const data = await res.json();
    const parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}");
    return {
      risk: parsed.risk === "distress" ? "distress" : "none",
      content: parsed.content === "explicit" ? "explicit" : "clean",
    };
  } catch (err) {
    console.log("[SUBMISSION SAFETY LLM] EXCEPTION:", err.message);
    return { risk: "none", content: "clean" };
  }
}

// Single gate called from /api/submit before a thought is classified or
// matched. Re-derives everything from the raw text server-side — never
// trusts anything the client claims about its own text, same principle
// as the rest of this app's trust boundary (see docs/ARCHITECTURE.md).
export async function checkSubmissionSafety(text) {
  if (hardCrisisCheck(text)) return { crisis: true, explicit: false, source: "pattern" };
  if (hardBlockCheck(text)) return { crisis: false, explicit: true, source: "pattern" };
  const llm = await detectSubmissionSafetyLLM(text);
  if (llm.risk === "distress") return { crisis: true, explicit: false, source: "llm" };
  if (llm.content === "explicit") return { crisis: false, explicit: true, source: "llm" };
  return { crisis: false, explicit: false, source: "llm" };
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
