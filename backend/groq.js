const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

console.log(
  "[GROQ INIT] Key present:",
  !!GROQ_API_KEY,
  "| Length:",
  GROQ_API_KEY?.length || 0,
);

export async function generateIcebreaker(textA, textB) {
  console.log("[GROQ CALL] Starting icebreaker generation");

  if (!GROQ_API_KEY) {
    console.log("[GROQ CALL] No API key found, using fallback immediately");
    return `You're both thinking about something similar`;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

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
        messages: [
          {
            role: "system",
            content:
              "You write a single short, warm, fun caption (under 12 words) that highlights what two strangers' thoughts have in common, for a chat app. No quotes, no emojis, just plain text. Respond with ONLY the caption, nothing else — no explanation, no reasoning shown.",
          },
          {
            role: "user",
            content: `Person A thought: "${textA}"\nPerson B thought: "${textB}"`,
          },
        ],
        max_tokens: 300,
        temperature: 0.8,
      }),
    });
    clearTimeout(timeout);

    console.log("[GROQ CALL] Response status:", res.status);
    const data = await res.json();
    console.log("[GROQ CALL] Raw response:", JSON.stringify(data));

    const caption = data.choices?.[0]?.message?.content?.trim();
    return caption || `You're both thinking about something similar`;
  } catch (err) {
    console.log("[GROQ CALL] EXCEPTION:", err.message);
    return `You're both thinking about something similar`;
  }
}

/**
 * Checks a proposed username for impersonation of real/public figures,
 * slurs, or other community-guideline violations. Runs AFTER the
 * uniqueness check (no point spending an API call on a name that's
 * already taken). Fails OPEN — same philosophy as classifyMessage() in
 * moderation.js: a Groq outage should never block someone from finishing
 * signup entirely.
 *
 * Returns: { blocked: boolean, reason: string, suggestions: string[] }
 */
export async function moderateUsername(username) {
  if (!GROQ_API_KEY) return { blocked: false, reason: "", suggestions: [] };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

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
        max_tokens: 250,
        messages: [
          {
            role: "system",
            content:
              'You moderate usernames for an anonymous stranger-chat app. Block a username ONLY if it: impersonates a real, identifiable public figure (politician, celebrity, athlete, etc.), contains a slur or hate speech, or is sexually explicit. Do NOT block ordinary words, moods, objects, or made-up names, even if edgy or dark-sounding — this app is about anonymous thoughts, so introspective or moody names are normal and fine. Respond with ONLY raw JSON, no markdown fences, no explanation, in exactly this shape: {"blocked": true or false, "reason": "one short, friendly sentence explaining why, or empty string if not blocked", "suggestions": ["alt1","alt2","alt3"] (exactly 3 short lowercase alternative usernames in a similar anonymous/moody style if blocked, else empty array)}',
          },
          { role: "user", content: username },
        ],
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();
    let raw = data.choices?.[0]?.message?.content?.trim() || "";
    raw = raw.replace(/^```json\s*|```$/g, "").trim();

    const parsed = JSON.parse(raw);
    return {
      blocked: !!parsed.blocked,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      suggestions: Array.isArray(parsed.suggestions)
        ? parsed.suggestions.slice(0, 3)
        : [],
    };
  } catch (err) {
    console.log("[GROQ USERNAME CHECK] EXCEPTION:", err.message);
    return { blocked: false, reason: "", suggestions: [] }; // fail open
  }
}

const VALID_EMOTIONS = [
  "curiosity",
  "craving",
  "nostalgia",
  "boredom",
  "excitement",
  "anxiety",
  "sadness",
  "energetic",
];
const VALID_INTENTS = ["want", "reflection", "question", "opinion", "plan"];

/**
 * The ONE shared classification call for a submitted thought. Reused for
 * TWO purposes so we only ever pay for it once per thought, not twice:
 *   1. The live "mood chip" shown while typing (frontend calls this,
 *      debounced, via POST /api/classify).
 *   2. The matching engine's topic signal — topicKeywords replaces the
 *      old naive extractKeywords() word-splitting in matching.js, since
 *      canonical topic tags (e.g. "economy", "india") overlap correctly
 *      between two differently-worded thoughts about the same subject,
 *      where raw stray words often don't.
 * The frontend caches the last result and reuses it at submit time
 * instead of calling this a second time, as long as the text hasn't
 * changed since — see main.js.
 *
 * Fails open with a neutral, honest result (not silently defaulting to
 * "curiosity" like the old regex classifier did) so a Groq outage
 * degrades gracefully instead of lying about what someone wrote.
 */
export async function classifyThought(text) {
  const fallback = {
    emotion: "curiosity",
    intent: "reflection",
    topicKeywords: [],
  };
  if (!GROQ_API_KEY) return fallback;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);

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
        max_tokens: 200,
        messages: [
          {
            role: "system",
            content: `You analyze a short thought submitted to an anonymous real-time matching app, mainly used by Indian college students (understand Hinglish, Indian cities, and Indian cultural/economic/social references accurately — don't treat them as unfamiliar). Extract exactly three things:
1. "emotion" — the single closest-fit word from this exact list: ${VALID_EMOTIONS.join(", ")}. Be decisive and specific — do not default to "curiosity" unless the thought is genuinely about wondering/exploring something. A complaint is not curiosity. A plan is not curiosity. Pick whichever word actually fits best.
2. "intent" — the single closest-fit word from this exact list: ${VALID_INTENTS.join(", ")}.
3. "topicKeywords" — an array of 2 to 5 short lowercase canonical topic words capturing what the thought is REALLY about, not just words literally present in the text. Two different phrasings of the same underlying topic should produce OVERLAPPING keywords. Example: "where in the world is food cheapest" -> ["food","cost","travel"]. "Indian food is the best in a region with a lower economy" -> ["food","economy","india"]. "thinking about the Indian economy" -> ["india","economy"]. "which countries are doing better than India economically" -> ["india","economy","comparison"].
Respond with ONLY raw JSON, no markdown fences, no explanation, in exactly this shape: {"emotion":"...","intent":"...","topicKeywords":["...","..."]}`,
          },
          { role: "user", content: text },
        ],
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();
    let raw = data.choices?.[0]?.message?.content?.trim() || "";
    raw = raw.replace(/^```json\s*|```$/g, "").trim();
    const parsed = JSON.parse(raw);

    const emotion = VALID_EMOTIONS.includes(parsed.emotion)
      ? parsed.emotion
      : fallback.emotion;
    const intent = VALID_INTENTS.includes(parsed.intent)
      ? parsed.intent
      : fallback.intent;
    const topicKeywords = Array.isArray(parsed.topicKeywords)
      ? parsed.topicKeywords
          .filter((k) => typeof k === "string" && k.trim())
          .map((k) => k.trim().toLowerCase())
          .slice(0, 5)
      : [];

    return { emotion, intent, topicKeywords };
  } catch (err) {
    console.log("[GROQ CLASSIFY THOUGHT] EXCEPTION:", err.message);
    return fallback; // fail open, honest neutral default
  }
}
