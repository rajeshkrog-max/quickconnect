const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

console.log("[GROQ INIT] Key present:", !!GROQ_API_KEY, "| Length:", GROQ_API_KEY?.length || 0);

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