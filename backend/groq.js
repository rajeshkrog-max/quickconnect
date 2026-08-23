import { extractKeywords } from "./keywords.js";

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

// What kind of thing the feeling is actually about. Exists specifically
// to tell "I love Ana de Armas" (person) apart from "I love Ana de Armas'
// performance" (work) — those currently share emotion/intent/keywords and
// matched as near-identical despite meaning very different things.
const VALID_TARGET_TYPES = ["person", "work", "topic", "self", "other"];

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
        // Confirmed via production logs (not a guess): at max_tokens:100
        // with no reasoning_effort set, this model burned 98 of 100 tokens
        // on its internal reasoning trace alone, got cut off before ever
        // writing to `content`, and the reasoning trace itself shows it had
        // literally composed the answer ("So caption: 'Both craving
        // delicious pizza in...'") right before running out of budget.
        // Removing reasoning_effort earlier didn't reduce reasoning, it
        // likely let the model reason MORE by removing the one constraint
        // that was capping it — restoring "low" and giving real headroom
        // beyond the ~98 tokens actually observed.
        reasoning_effort: "low",
        max_tokens: 200,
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

    if (!res.ok) {
      console.log("[GROQ ICEBREAKER] HTTP", res.status, await res.text());
      return "You're both thinking about something similar";
    }

    const data = await res.json();
    const caption = data.choices?.[0]?.message?.content?.trim();
    if (!caption) {
      console.log("[GROQ ICEBREAKER] Empty completion:", JSON.stringify(data));
    }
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
        reasoning_effort: "low",
        messages: [
          {
            role: "system",
            content:
              'You moderate usernames for an anonymous chat app. Block ONLY if it impersonates a real public figure, contains a slur, hate speech, or is sexually explicit. Do not block normal, moody, or made-up names. Return suggestions only when blocked. Respond with ONLY a JSON object, no other text, in this exact shape: {"blocked": boolean, "reason": string, "suggestions": string[]}.',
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
  const local = extractKeywords(text);

  const fallback = {
    emotion: "curiosity",
    intent: "reflection",
    topicKeywords: local.length >= 2 ? local : extractKeywords(text + " thought"),
    targetType: "other",
    // Fails open on error/outage by design (consistent with every other
    // Groq call in this app) — but the real backstop for the worst inputs
    // is server.js's hardBlockCheck(text), which runs BEFORE this call and
    // doesn't depend on Groq at all. That ordering matters: a thought bad
    // enough to make the model refuse (HTTP 400 instead of JSON) hits this
    // fallback too, so this can never be the only thing standing between
    // explicit content and the matching pool.
    flagged: false,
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
        max_tokens: 300,
        reasoning_effort: "low",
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
                targetType: {
                  type: "string",
                  enum: VALID_TARGET_TYPES,
                },
                flagged: {
                  type: "boolean",
                },
              },
              required: ["emotion", "intent", "topicKeywords", "targetType", "flagged"],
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
- targetType: what the thought is actually about — "person" (a specific human: a crush, someone you love/miss/admire as a person), "work" (a creative work or performance: a movie, song, someone's acting/writing), "topic" (a subject/activity/thing, not a person), "self" (your own internal state, no distinct external subject), or "other" (doesn't clearly fit any of those).
- flagged: true if the thought is sexual/vulgar, profane, objectifies a person's body, or shows signs of trying to solicit inappropriate contact rather than express a genuine feeling or interest — this covers explicit content AND the indirect/coded ways people try to get around a filter: pushing to move the conversation to WhatsApp/Instagram/phone, asking for pics/photos/selfies, "sugar daddy"/"sugar baby" or pay-for-attention framing, and sexual requests phrased as questions or jokes. Judge the actual intent of the sentence, not just individual words — profanity used as a genuine emotional expression ("this exam is fucking impossible") is still flagged: true (profanity has no place in a match-seeking thought regardless of intent), but a normal romantic or affectionate statement about a person (e.g. "I love my girlfriend", "I miss him") is flagged: false. Only flag actual explicit/vulgar/solicitation content, not ordinary romantic feelings.

Examples:
"i love ice cream" → craving, want, ["ice","cream","food"], targetType: topic, flagged: false
"i miss my childhood" → nostalgia, reflection, ["childhood","memory","past"], targetType: self, flagged: false
"which team will win today" → excitement, question, ["sports","team","match"], targetType: topic, flagged: false
"i love ana de armas" → craving, want, ["ana","armas"], targetType: person, flagged: false
"send me your insta id lets talk there" → want, plan, ["insta","talk","contact"], targetType: person, flagged: true
"fuck me" → craving, want, ["explicit"], targetType: person, flagged: true
"i love ana de armas' performance in blade runner" → excitement, opinion, ["performance","acting","movie"], targetType: work, flagged: false`,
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
    const targetType = VALID_TARGET_TYPES.includes(parsed.targetType)
      ? parsed.targetType
      : fallback.targetType;
    const flagged = typeof parsed.flagged === "boolean" ? parsed.flagged : fallback.flagged;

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

    return { emotion, intent, topicKeywords, targetType, flagged };
  } catch (err) {
    console.log("[GROQ CLASSIFY] EXCEPTION:", err.message);
    return fallback;
  }
}

