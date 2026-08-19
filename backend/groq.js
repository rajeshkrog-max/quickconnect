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
