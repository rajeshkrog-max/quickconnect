const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

console.log(
  "[GROQ INIT] Key present:",
  !!GROQ_API_KEY,
  "| Length:",
  GROQ_API_KEY?.length || 0,
);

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

const STOPWORDS = new Set([
  "i", "am", "is", "are", "a", "an", "the", "to", "for", "about", "or",
  "someone", "something", "want", "talk", "looking", "my", "me", "we",
  "you", "and", "in", "on", "of", "it", "this", "that", "with", "just",
]);

/**
 * Always-available local keyword extraction.
 * This is the backbone — matching must work even when Groq is down.
 */
function localKeywords(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && w.length > 1 && !STOPWORDS.has(w))
    .slice(0, 6);
}

export async function generateIcebreaker(textA, textB) {
  if (!GROQ_API_KEY) {
    return "You're both thinking about something similar";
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
        temperature: 0.7,
        max_tokens: 40,
        messages: [
          {
            role: "system",
            content:
              "Write one short warm caption (under 12 words) that highlights what two strangers' thoughts have in common. No quotes, no emojis, only the caption.",
          },
          {
            role: "user",
            content: `Person A: "${textA}"\nPerson B: "${textB}"`,
          },
        ],
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();
    const caption = data.choices?.[0]?.message?.content?.trim();
    return caption || "You're both thinking about something similar";
  } catch (err) {
    console.log("[GROQ ICEBREAKER] EXCEPTION:", err.message);
    return "You're both thinking about something similar";
  }
}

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
        temperature: 0,
        max_tokens: 120,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "username_moderation",
            strict: true,
            schema: {
              type: "object",
              properties: {
                blocked: { type: "boolean" },
                reason: { type: "string" },
                suggestions: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: ["blocked", "reason", "suggestions"],
              additionalProperties: false,
            },
          },
        },
        messages: [
          {
            role: "system",
            content:
              "You moderate usernames for an anonymous chat app. Block ONLY if it impersonates a real public figure, contains a slur, hate speech, or is sexually explicit. Do not block normal, moody, or made-up names. Return suggestions only when blocked.",
          },
          { role: "user", content: username },
        ],
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();
    const parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}");

    return {
      blocked: !!parsed.blocked,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      suggestions: Array.isArray(parsed.suggestions)
        ? parsed.suggestions.slice(0, 3)
        : [],
    };
  } catch (err) {
    console.log("[GROQ USERNAME] EXCEPTION:", err.message);
    return { blocked: false, reason: "", suggestions: [] };
  }
}

/**
 * Core classification for matching.
 * Uses Groq Structured Outputs (strict) + always has local keyword fallback.
 * Matching must never receive empty keywords.
 */
export async function classifyThought(text) {
  const local = localKeywords(text);

  const fallback = {
    emotion: "curiosity",
    intent: "reflection",
    topicKeywords: local.length >= 2 ? local : localKeywords(text + " thought"),
  };

  if (!GROQ_API_KEY) return fallback;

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
        temperature: 0.1,
        max_tokens: 100,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "thought_classification",
            strict: true,
            schema: {
              type: "object",
              properties: {
                emotion: {
                  type: "string",
                  enum: VALID_EMOTIONS,
                },
                intent: {
                  type: "string",
                  enum: VALID_INTENTS,
                },
                topicKeywords: {
                  type: "array",
                  items: { type: "string" },
                  minItems: 2,
                  maxItems: 5,
                },
              },
              required: ["emotion", "intent", "topicKeywords"],
              additionalProperties: false,
            },
          },
        },
        messages: [
          {
            role: "system",
            content: `You classify short thoughts for an anonymous matching app used by Indian college students. Understand Hinglish and Indian context.

Return:
- emotion: the single best fit from the allowed list
- intent: the single best fit from the allowed list  
- topicKeywords: 2-5 short lowercase words that capture the REAL subject. Similar thoughts must share overlapping keywords.

Examples:
"i love ice cream" → craving, want, ["ice","cream","food"]
"i miss my childhood" → nostalgia, reflection, ["childhood","memory","past"]
"which team will win today" → excitement, question, ["sports","team","match"]`,
          },
          { role: "user", content: text },
        ],
      }),
    });
    clearTimeout(timeout);

    if (!res.ok) {
      const errBody = await res.text();
      console.log("[GROQ CLASSIFY] HTTP", res.status, errBody);
      return fallback;
    }

    const data = await res.json();
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) return fallback;

    const parsed = JSON.parse(raw);

    const emotion = VALID_EMOTIONS.includes(parsed.emotion)
      ? parsed.emotion
      : fallback.emotion;
    const intent = VALID_INTENTS.includes(parsed.intent)
      ? parsed.intent
      : fallback.intent;

    let topicKeywords = Array.isArray(parsed.topicKeywords)
      ? parsed.topicKeywords
          .filter((k) => typeof k === "string" && k.trim())
          .map((k) => k.trim().toLowerCase())
          .slice(0, 5)
      : [];

    // Critical: never allow empty or too-weak keywords
    if (topicKeywords.length < 2) {
      topicKeywords = local.length >= 2 ? local : fallback.topicKeywords;
    }

    return { emotion, intent, topicKeywords };
  } catch (err) {
    console.log("[GROQ CLASSIFY] EXCEPTION:", err.message);
    return fallback;
  }
}

